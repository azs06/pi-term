import type { Context as ChordContext } from "@earendil-works/chord/context";
import type { Message, SystemMessage } from "@earendil-works/pi-ai";
import {
	type Conversation,
	type ConversationId,
	defineExtension,
	defineTool,
	GenerationTask,
	type Harness,
	type HookApi,
	hook,
	LiveDoc,
	section,
} from "@earendil-works/pi-durable";
import { Type } from "typebox";
import { localTime } from "../jobs/schedule.ts";
import { INSTRUCTIONS_FILE, WORKSPACE_FOLDER } from "../runner/protocol.ts";
import type { LogKind } from "./log.ts";
import type { Memory } from "./memory.ts";
import { DATE_DESCRIPTION, MASTER, RECALL_DESCRIPTION, VIEW_DOC, ZOOM_DESCRIPTION } from "./prompts.ts";

/**
 * Collapse system messages into one equivalent leading message: later messages replace sections by name (null
 * removes), add and remove tools, and append instructions. The transcript keeps every prompt change ever made; folding
 * them keeps each request's prefix at one message, which changes only when the prompt really does.
 */
export function mergeSystemMessages(messages: readonly SystemMessage[]): SystemMessage | undefined {
	if (messages.length === 0) return undefined;
	const [first, ...rest] = messages;
	const sections: Record<string, string> = {};
	const tools = new Map<string, NonNullable<SystemMessage["toolsAdded"]>[number]>();
	const contents: string[] = [];
	for (const message of [first, ...rest]) {
		const text = typeof message.content === "string" ? message.content : message.content.map((block) => block.text).join("");
		if (text) contents.push(text);
		for (const [name, value] of Object.entries(message.sections ?? {})) {
			if (value === null) delete sections[name];
			else sections[name] = value;
		}
		// Removals first: a message that removes and adds the same tool is replacing its definition, not dropping it.
		for (const removed of message.toolsRemoved ?? []) tools.delete(removed.name);
		for (const tool of message.toolsAdded ?? []) tools.set(tool.name, tool);
	}
	const merged: SystemMessage = { role: "system", content: contents.join("\n\n"), timestamp: first.timestamp };
	if (Object.keys(sections).length > 0) merged.sections = sections;
	if (tools.size > 0) merged.toolsAdded = [...tools.values()];
	return merged;
}

/**
 * Rewrite one request of a run to the OptChat layout (spec §7, §8):
 *   [system] [view of everything before the run + the run's first message] [the rest of the run]
 * Everything before the run lives in the view instead; the run itself (tool loop, mid-run steers) stays verbatim.
 * `view` is the view's text blocks (memory.ts `runView`).
 */
export function rewriteRequest(messages: readonly Message[], runStart: number, view: readonly string[]): Message[] {
	const system = mergeSystemMessages(messages.slice(0, runStart).filter((m): m is SystemMessage => m.role === "system"));
	const first = messages[runStart] as Extract<Message, { role: "user" }>;
	const original = typeof first.content === "string" ? [{ type: "text" as const, text: first.content }] : first.content;
	const withView: Message = { ...first, content: [...view.map((text) => ({ type: "text" as const, text })), ...original] };
	return [...(system ? [system] : []), withView, ...messages.slice(runStart + 1)];
}

type Stamped = { role: string; timestamp?: number; content?: unknown };

/**
 * Where the run starts in a request: the position its first entry maps to (from the transcript's own entry-to-message
 * accounting), confirmed against that entry's stored message. Timestamps alone are not identity: two messages can share
 * a millisecond. When the position does not confirm, only a single unambiguous match is accepted.
 */
export function locateRunStart(messages: readonly Stamped[], expected: number, first: Stamped): number | undefined {
	const same = (m: Stamped | undefined) =>
		m !== undefined && m.role === "user" && m.timestamp === first.timestamp && JSON.stringify(m.content) === JSON.stringify(first.content);
	if (same(messages[expected])) return expected;
	const matches = messages.flatMap((m, index) => (same(m) ? [index] : []));
	return matches.length === 1 ? matches[0] : undefined;
}

export type MemoryExtensionDeps = {
	readonly memory: () => Memory;
	readonly harness: () => Harness;
	readonly root: () => Conversation;
	readonly log?: (message: string) => void;
	/**
	 * Propose forgetting memory messages from..from+n-1; the AgentDO records it with a code the user must send back
	 * ("confirm forget <code>") before anything is erased.
	 */
	readonly propose?: (from: number, n: number) => { code: string; messages: number; repeating: number; first: number; last: number; agentCopies?: number };
	/**
	 * Whether a conversation is an agent's `ask_main` reader (src/agents/profile.ts), which may read Main's memory with
	 * recall, zoom and date too (docs/threads.md §18.4). Nothing else of the memory is a reader's: not its prompt, the
	 * request rewrite, or forget.
	 */
	readonly memoryReader?: (conversationId: ConversationId) => boolean;
};

const ZoomParameters = Type.Object({
	id: Type.Integer({ description: "First message id of the line" }),
	n: Type.Integer({ description: "Number of messages the line covers (a power of 2)" }),
});
const DateParameters = Type.Object({ id: Type.Integer({ description: "Message id" }) });
const RecallParameters = Type.Object({
	query: Type.String({ description: 'Words that must all appear, e.g. issues.md push, or "live ticker" as a phrase; empty to list by kind or dates' }),
	kind: Type.Optional(Type.Union(["user", "talk", "tool", "echo", "note"].map((kind) => Type.Literal(kind)), { description: "Only messages of this kind" })),
	since: Type.Optional(Type.String({ description: "Only from this date or time on, in the user's time zone as today's date is given: 2026-10-14, 2026-10-14 09:30, or a time as date gives it" })),
	until: Type.Optional(Type.String({ description: "Only before this date or time (the same form)" })),
	older_than: Type.Optional(Type.Integer({ description: "Only messages before this id: the next page of a long result", minimum: 0 })),
	limit: Type.Optional(Type.Integer({ description: "Messages at most (default 10, at most 30)", minimum: 1, maximum: 30 })),
});
const ForgetParameters = Type.Object({
	id: Type.Integer({ description: "First message id to forget (a line's id, or a message's from zoom)", minimum: 0 }),
	n: Type.Integer({ description: "How many messages from id on (a line's n)", minimum: 1 }),
});


/**
 * The OptChat memory for the root conversation: prompt, tools, and the request rewrite. Other conversations are untouched,
 * but for an agent's reader, which may read it (`memoryReader`).
 */
export function memoryExtension({ memory, harness, root, propose, memoryReader = () => false, log = (m) => console.log(`[memory] ${m}`) }: MemoryExtensionDeps) {
	const isRoot = (conversationId: ConversationId) => conversationId === root().id;
	/** Who may read the memory: the main chat, and an agent's reader. */
	const reads = (conversationId: ConversationId) => isRoot(conversationId) || memoryReader(conversationId);

	/** The root conversation's run underway, and the transcript entry it starts at (its first message). */
	async function runUnderway(api: Pick<HookApi, "snapshot" | "conversationId">, context: ChordContext) {
		const live = await api.snapshot(LiveDoc, api.conversationId, context);
		const run = live?.run?.inputs[0];
		if (run === undefined) return {};
		const submission = await harness().submission(run, context);
		const record = submission ? await submission.status(context) : undefined;
		return { run, firstEntry: record && "entry" in record ? record.entry : undefined };
	}

	const zoom = defineTool({
		name: "zoom",
		description: ZOOM_DESCRIPTION,
		parameters: ZoomParameters,
		replay: "safe",
		async execute(args, api) {
			if (!reads(api.conversationId)) return { content: [{ type: "text", text: "Memory is only available in the main chat." }], isError: true };
			return { content: [{ type: "text", text: memory().zoom(args.id, args.n) }] };
		},
	});

	const date = defineTool({
		name: "date",
		description: DATE_DESCRIPTION,
		parameters: DateParameters,
		replay: "safe",
		async execute(args, api) {
			if (!reads(api.conversationId)) return { content: [{ type: "text", text: "Memory is only available in the main chat." }], isError: true };
			return { content: [{ type: "text", text: memory().date(args.id) }] };
		},
	});

	const recall = defineTool({
		name: "recall",
		description: RECALL_DESCRIPTION,
		parameters: RecallParameters,
		replay: "safe",
		async execute(args, api, context) {
			if (!reads(api.conversationId)) return { content: [{ type: "text", text: "Memory is only available in the main chat." }], isError: true };
			// The main chat's run is in its request word for word, so recall leaves it out. A reader's run is its own: cut
			// at it, recall would lose Main's newest messages (store.ts `firstIndexFromEntry`), so it reads all of them.
			const firstEntry = isRoot(api.conversationId) ? (await runUnderway(api, context)).firstEntry : undefined;
			const runEntry = firstEntry as unknown as number | undefined;
			const text = memory().recall(args.query, { kind: args.kind as LogKind | undefined, since: args.since, until: args.until, olderThan: args.older_than, limit: args.limit, runEntry });
			return { content: [{ type: "text", text }] };
		},
	});

	const forgetTool = defineTool({
		name: "forget",
		description:
			`Propose permanently erasing messages from the conversation's storage (transcript, records, memory). Use it only when the user asks you to forget something. First find exactly the stretch with recall and zoom; propose no more than it. Nothing is erased until the user confirms by sending the code you are given; they see what will go first. A later message that repeats the text word for word goes with it, but a paraphrase does not: look for those and propose them too. Files (the workspace, the standing instructions in ~/${WORKSPACE_FOLDER}/${INSTRUCTIONS_FILE}, shared files) are separate: change those with your file tools if the user wants.`,
		parameters: ForgetParameters,
		async execute(args, api) {
			if (!isRoot(api.conversationId) || propose === undefined) return { content: [{ type: "text", text: "Forgetting is only available in the main chat." }], isError: true };
			try {
				const plan = propose(args.id, args.n);
				const repeated = plan.repeating > 0 ? `, plus ${plan.repeating} later message${plan.repeating === 1 ? "" : "s"} repeating it word for word` : "";
				const agents = (plan.agentCopies ?? 0) > 0 ? ` Copies in the user's agents (${plan.agentCopies} in their chats, briefs or notes) are erased too, leaving the rest of what they say.` : "";
				const text = `Proposed: forget ${plan.messages} message${plan.messages === 1 ? "" : "s"} (${memory().timeZone} time) from ${localTime(plan.first, memory().timeZone)} to ${localTime(plan.last, memory().timeZone)}${repeated}.${agents} Nothing is erased yet. Tell the user what this covers, by topic and without repeating it, and that to go ahead they send exactly: confirm forget ${plan.code} (valid for an hour). It is erased once this turn ends; PiTerm restarts for a moment to do it. Text already sent to a model provider can't be recalled.`;
				return { content: [{ type: "text", text }] };
			} catch (error) {
				return { content: [{ type: "text", text: `Could not propose that: ${error instanceof Error ? error.message : String(error)}` }], isError: true };
			}
		},
	});

	return defineExtension({
		name: "memory",
		tools: [zoom, date, recall, forgetTool],
		sections: [section("memory", ({ conversationId }) => (isRoot(conversationId) ? `${MASTER}\n\n${VIEW_DOC}` : undefined), { tag: false })],
		hooks: [
			hook(GenerationTask, {
				async beforeRequest(request, api, context) {
					if (!isRoot(api.conversationId)) return undefined;
					const { run, firstEntry } = await runUnderway(api, context);
					if (run === undefined || firstEntry === undefined) return undefined;
					const transcript = await root().context(context);
					const at = transcript.entries.findIndex((entry) => entry.id === firstEntry);
					const first = transcript.entries[at]?.model?.[0] as Stamped | undefined;
					const expected = transcript.contributions.slice(0, Math.max(at, 0)).reduce((sum, c) => sum + c.length, 0);
					const runStart = first === undefined ? undefined : locateRunStart(request.messages as Stamped[], expected, first);
					if (runStart === undefined) {
						log(`run ${run}: could not place its first message in the request; sending it unchanged`);
						return undefined;
					}
					const view = await memory().runView(run as unknown as number, firstEntry as unknown as number, context.abortSignal);
					return { messages: rewriteRequest(request.messages, runStart, view) };
				},
			}),
		],
	});
}
