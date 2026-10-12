import type { Message, SystemMessage } from "@earendil-works/pi-ai";
import {
	type Conversation,
	type ConversationId,
	defineExtension,
	defineTool,
	GenerationTask,
	type Harness,
	hook,
	LiveDoc,
	section,
} from "@earendil-works/pi-durable";
import { Type } from "typebox";
import { INSTRUCTIONS_FILE, WORKSPACE_FOLDER } from "../runner/protocol.ts";
import type { Memory } from "./memory.ts";
import { DATE_DESCRIPTION, MASTER, VIEW_DOC, ZOOM_DESCRIPTION } from "./prompts.ts";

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
	readonly propose?: (from: number, n: number) => { code: string; messages: number; repeating: number; first: number; last: number };
};

const ZoomParameters = Type.Object({
	id: Type.Integer({ description: "First message id of the line" }),
	n: Type.Integer({ description: "Number of messages the line covers (a power of 2)" }),
});
const DateParameters = Type.Object({ id: Type.Integer({ description: "Message id" }) });
const ForgetParameters = Type.Object({
	id: Type.Integer({ description: "First message id to forget (a line's id, or a message's from zoom)", minimum: 0 }),
	n: Type.Integer({ description: "How many messages from id on (a line's n)", minimum: 1 }),
});

/** Plain dates for a forget's report. */
function day(ms: number): string {
	return new Date(ms).toISOString().slice(0, 16).replace("T", " ");
}

/** The OptChat memory for the root conversation: prompt, tools, and the request rewrite. Other conversations are untouched. */
export function memoryExtension({ memory, harness, root, propose, log = (m) => console.log(`[memory] ${m}`) }: MemoryExtensionDeps) {
	const isRoot = (conversationId: ConversationId) => conversationId === root().id;

	const zoom = defineTool({
		name: "zoom",
		description: ZOOM_DESCRIPTION,
		parameters: ZoomParameters,
		replay: "safe",
		async execute(args, api) {
			if (!isRoot(api.conversationId)) return { content: [{ type: "text", text: "Memory is only available in the main chat." }], isError: true };
			return { content: [{ type: "text", text: memory().zoom(args.id, args.n) }] };
		},
	});

	const date = defineTool({
		name: "date",
		description: DATE_DESCRIPTION,
		parameters: DateParameters,
		replay: "safe",
		async execute(args, api) {
			if (!isRoot(api.conversationId)) return { content: [{ type: "text", text: "Memory is only available in the main chat." }], isError: true };
			return { content: [{ type: "text", text: memory().date(args.id) }] };
		},
	});

	const forgetTool = defineTool({
		name: "forget",
		description:
			`Propose permanently erasing messages from the conversation's storage (transcript, records, memory). Use it only when the user asks you to forget something. First find exactly the stretch with zoom; propose no more than it. Nothing is erased until the user confirms by sending the code you are given; they see what will go first. A later message that repeats the text word for word goes with it, but a paraphrase does not: look for those and propose them too. Files (the workspace, the standing instructions in ~/${WORKSPACE_FOLDER}/${INSTRUCTIONS_FILE}, shared files) are separate: change those with your file tools if the user wants.`,
		parameters: ForgetParameters,
		async execute(args, api) {
			if (!isRoot(api.conversationId) || propose === undefined) return { content: [{ type: "text", text: "Forgetting is only available in the main chat." }], isError: true };
			try {
				const plan = propose(args.id, args.n);
				const repeated = plan.repeating > 0 ? `, plus ${plan.repeating} later message${plan.repeating === 1 ? "" : "s"} repeating it word for word` : "";
				const text = `Proposed: forget ${plan.messages} message${plan.messages === 1 ? "" : "s"} from ${day(plan.first)} to ${day(plan.last)} UTC${repeated}. Nothing is erased yet. Tell the user what this covers, by topic and without repeating it, and that to go ahead they send exactly: confirm forget ${plan.code} (valid for an hour). It is erased once this turn ends; pi-term restarts for a moment to do it. Text already sent to a model provider can't be recalled.`;
				return { content: [{ type: "text", text }] };
			} catch (error) {
				return { content: [{ type: "text", text: `Could not propose that: ${error instanceof Error ? error.message : String(error)}` }], isError: true };
			}
		},
	});

	return defineExtension({
		name: "memory",
		tools: [zoom, date, forgetTool],
		sections: [section("memory", ({ conversationId }) => (isRoot(conversationId) ? `${MASTER}\n\n${VIEW_DOC}` : undefined), { tag: false })],
		hooks: [
			hook(GenerationTask, {
				async beforeRequest(request, api, context) {
					if (!isRoot(api.conversationId)) return undefined;
					const live = await api.snapshot(LiveDoc, api.conversationId, context);
					const run = live?.run?.inputs[0];
					if (run === undefined) return undefined;
					const submission = await harness().submission(run, context);
					const record = submission ? await submission.status(context) : undefined;
					const firstEntry = record && "entry" in record ? record.entry : undefined;
					if (firstEntry === undefined) return undefined;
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
