import type { Context as ChordContext } from "@earendil-works/chord/context";
import type { Message, SystemMessage } from "@earendil-works/pi-ai";
import {
	AssistantEntry,
	CompactionEntry,
	CompactionTask,
	type Conversation,
	type ConversationId,
	defineExtension,
	defineTool,
	type EntryId,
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

/**
 * The most characters of one text block of a run's first message sent again beside its summary, and how much of a longer
 * one's end is kept. No compaction can shrink that message, so a long one (a pasted log) sent whole could keep every
 * request over the limit, and pay for a summary at each tool round.
 */
export const COMPACTED_FIRST_MAX_CHARS = 20_000;
const COMPACTED_FIRST_TAIL_CHARS = 5_000;

function cutFirst(text: string): string {
	if (text.length <= COMPACTED_FIRST_MAX_CHARS) return text;
	const start = text.slice(0, COMPACTED_FIRST_MAX_CHARS - COMPACTED_FIRST_TAIL_CHARS).toWellFormed();
	const end = text.slice(-COMPACTED_FIRST_TAIL_CHARS).toWellFormed();
	return `${start}\n[… ${text.length - COMPACTED_FIRST_MAX_CHARS} characters of this message left out here; the summary below was written from all of it …]\n${end}`;
}

/**
 * `rewriteRequest` for a run whose older part was compacted (src/conversations/compaction.ts): its request starts at the
 * summary, so its first message is not in it. The message goes back in front of the summary, with the view: [system]
 * [view + the run's first message + summary] [the rest of the run]. One message, since some providers refuse two of the
 * user's in a row. The first message is word for word, but for the middle of a very long one (`cutFirst`).
 */
export function rewriteCompactedRequest(messages: readonly Message[], first: Extract<Message, { role: "user" }>, view: readonly string[]): Message[] {
	const start = messages.findIndex((message) => message.role !== "system");
	const at = start < 0 ? messages.length : start;
	const blocks = (content: typeof first.content) => (typeof content === "string" ? [{ type: "text" as const, text: content }] : content);
	// The summary, and a message sent during the run when what is kept starts with one.
	let rest = at;
	while (messages[rest]?.role === "user") rest++;
	const following = messages.slice(at, rest) as Extract<Message, { role: "user" }>[];
	const opening = {
		...first,
		content: [
			...blocks(first.content).map((block) => (block.type === "text" ? { ...block, text: cutFirst(block.text) } : block)),
			...following.flatMap((message) => blocks(message.content)),
		],
	};
	return rewriteRequest([...messages.slice(0, at), opening, ...messages.slice(rest)], at, view);
}

type Stamped = { role: string; timestamp?: number; content?: unknown };

const sameUserMessage = (candidate: Stamped | undefined, first: Stamped) =>
	candidate !== undefined && candidate.role === "user" && candidate.timestamp === first.timestamp && JSON.stringify(candidate.content) === JSON.stringify(first.content);

/**
 * Silent head marker for Main chat's `pi-durable` active context. OptChat's memory view replaces older turns on every
 * request, and Main compacts only within a long run, so without advancing a head marker `pi-durable`'s `context()` would
 * scan every entry ever written to Main (including base64 screenshots) and exceed the 128 MB Durable Object memory limit.
 * The full transcript stays intact in SQLite for history, memory indexing/rebuilds, recall/zoom, and forgetting.
 */
export const MEMORY_HEAD_KIND = "pt.memory-head";
export const MAIN_CONTEXT_MAX_ENTRIES = 100;
export const MAIN_CONTEXT_MAX_BYTES = 2 * 1024 * 1024;
export const MAIN_CONTEXT_KEEP_ENTRIES = 20;
export const MAIN_CONTEXT_KEEP_BYTES = 512 * 1024;

/**
 * Failed runs kept whole and in place, with their images, for the app's Retry (src/agent-do.ts `retryRun`). Not one that
 * kept being cut off (`interrupted`, `restart_limit`): it may be what ran the object out of memory, so it is trimmed.
 */
export const KEPT_FOR_RETRY: ReadonlySet<string> = new Set(["model_error", "no_model", "turn_limit", "faulted", "orphaned"]);

export type MainContextLimits = {
	readonly maxEntries?: number;
	readonly maxBytes?: number;
	readonly keepEntries?: number;
	readonly keepBytes?: number;
	/**
	 * Only safe at boot before `harness.resume()`: trimming a busy conversation while `GenerationTask.prepare` is in
	 * flight can hide the previous `pi.system` entry after `prepare` already planned no new baseline.
	 */
	readonly allowBusy?: boolean;
};

/**
 * Advance Main chat's `pi-durable` head marker when its active range grows past `maxEntries` or `maxBytes`, keeping
 * only a small recent slice (or the active run's entries from `live.run.first` onward when `allowBusy` is set at boot,
 * or a failed run's that can be retried: `KEPT_FOR_RETRY`).
 */
export async function trimMainContext(
	root: Conversation,
	context: ChordContext,
	limits: MainContextLimits = {},
	log: (message: string) => void = (message) => console.log(`[memory] ${message}`),
): Promise<boolean> {
	const maxEntries = limits.maxEntries ?? MAIN_CONTEXT_MAX_ENTRIES;
	const maxBytes = limits.maxBytes ?? MAIN_CONTEXT_MAX_BYTES;
	const keepEntries = limits.keepEntries ?? MAIN_CONTEXT_KEEP_ENTRIES;
	const keepBytes = limits.keepBytes ?? MAIN_CONTEXT_KEEP_BYTES;
	const allowBusy = limits.allowBusy === true;
	return await root.commit(async (tx) => {
		const tail = await tx.latestEntryId(root.id);
		if (tail === undefined) return false;
		const head = await tx.latestHeadMarker(root.id);
		const live = await tx.doc(LiveDoc, root.id);
		const minEntryId = head?.head;
		const activeRunFirst = live.run?.first;
		if (live.run !== undefined) {
			if (!allowBusy || activeRunFirst === undefined) return false;
			if (minEntryId !== undefined && minEntryId >= activeRunFirst) return false;
		}
		const retryFirst = live.run === undefined && live.runFailure !== undefined && KEPT_FOR_RETRY.has(live.runFailure.reason) ? live.runFailure.first : undefined;
		// At the run already, or at a summary of its older part.
		if (retryFirst !== undefined && minEntryId !== undefined && minEntryId >= retryFirst) return false;
		const scanned: { id: EntryId; kind: string; size: number }[] = [];
		let totalBytes = 0;
		let overLimit = false;
		let cursor: Parameters<typeof tx.scanEntries>[2];
		// Small page size: a screenshot tool result can be ~1.9 MB, so reading 4 at a time bounds peak scan memory.
		const pageSize = Math.min(4, Math.max(1, maxEntries + 1));
		do {
			const page = await tx.scanEntries({ conversationId: root.id, ...(minEntryId === undefined ? {} : { minEntryId }), order: "descending" }, pageSize, cursor);
			for (const entry of page.items) {
				const size = JSON.stringify(entry).length;
				scanned.push({ id: entry.id, kind: entry.kind, size });
				totalBytes += size;
				if (scanned.length > maxEntries || totalBytes > maxBytes) {
					overLimit = true;
					break;
				}
			}
			cursor = page.next;
		} while (!overLimit && cursor !== undefined);
		if (!overLimit) return false;

		let target: EntryId | "self";
		if (live.run !== undefined) {
			target = activeRunFirst!;
		} else if (retryFirst !== undefined) {
			target = retryFirst;
		} else {
			let keptBytes = 0;
			let keepUser: EntryId | undefined;
			for (let index = 0; index < scanned.length && index < keepEntries; index++) {
				const entry = scanned[index]!;
				if (keptBytes + entry.size > keepBytes) break;
				keptBytes += entry.size;
				if (entry.kind === "pi.user") keepUser = entry.id;
			}
			if (keepUser !== undefined && (minEntryId === undefined || keepUser > minEntryId)) {
				target = keepUser;
			} else if (head !== undefined && head.id === tail) {
				return false;
			} else {
				target = "self";
			}
		}
		await tx.appendEntry(root.id, { kind: MEMORY_HEAD_KIND, head: target });
		log(`trimmed main active context to ${target === "self" ? "self" : target} (was ${scanned.length}+ entries, ~${Math.round(totalBytes / 1024)} KB)`);
		return true;
	}, context);
}

/**
 * Where the run starts in a request: the position its first entry maps to (from the transcript's own entry-to-message
 * accounting), confirmed against that entry's stored message. Timestamps alone are not identity: two messages can share
 * a millisecond. When the position does not confirm, only a single unambiguous match is accepted.
 */
export function locateRunStart(messages: readonly Stamped[], expected: number, first: Stamped): number | undefined {
	if (sameUserMessage(messages[expected], first)) return expected;
	const matches = messages.flatMap((m, index) => (sameUserMessage(m, first) ? [index] : []));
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
	const reads = (conversationId: ConversationId) => isRoot(conversationId) || memoryReader(conversationId);

	/**
	 * The root conversation's run underway, and the transcript entry it starts at: its first message, or for a retry
	 * (a `continue`, which has none; src/agent-do.ts `retryRun`) the failed run's, whose work it goes on with. Messages
	 * left queued by the failed run join the retry before it, so any of its inputs may be the `continue`.
	 */
	async function runUnderway(api: Pick<HookApi, "snapshot" | "conversationId">, context: ChordContext) {
		const live = await api.snapshot(LiveDoc, api.conversationId, context);
		const run = live?.run?.inputs[0];
		if (run === undefined) return {};
		const records = await Promise.all(live!.run!.inputs.map(async (input) => (await harness().submission(input, context))?.status(context)));
		if (records.some((record) => record?.type === "continue")) return { run, firstEntry: live!.run!.first };
		const record = records[0];
		return { run, firstEntry: record && "entry" in record ? record.entry : undefined };
	}

	const zoom = defineTool({
		name: "zoom",
		description: ZOOM_DESCRIPTION,
		parameters: ZoomParameters,
		replay: "safe",
		async execute(args, api) {
			if (!reads(api.conversationId)) return { output: [{ type: "text", text: "Memory is only available in the main chat." }], isError: true };
			return { output: [{ type: "text", text: memory().zoom(args.id, args.n) }] };
		},
	});

	const date = defineTool({
		name: "date",
		description: DATE_DESCRIPTION,
		parameters: DateParameters,
		replay: "safe",
		async execute(args, api) {
			if (!reads(api.conversationId)) return { output: [{ type: "text", text: "Memory is only available in the main chat." }], isError: true };
			return { output: [{ type: "text", text: memory().date(args.id) }] };
		},
	});

	const recall = defineTool({
		name: "recall",
		description: RECALL_DESCRIPTION,
		parameters: RecallParameters,
		replay: "safe",
		async execute(args, api, context) {
			if (!reads(api.conversationId)) return { output: [{ type: "text", text: "Memory is only available in the main chat." }], isError: true };
			// The main chat's run is in its request word for word, so recall leaves it out. A reader's run is its own: cut
			// at it, recall would lose Main's newest messages (store.ts `firstIndexFromEntry`), so it reads all of them.
			const firstEntry = isRoot(api.conversationId) ? (await runUnderway(api, context)).firstEntry : undefined;
			const runEntry = firstEntry as unknown as number | undefined;
			const text = memory().recall(args.query, { kind: args.kind as LogKind | undefined, since: args.since, until: args.until, olderThan: args.older_than, limit: args.limit, runEntry });
			return { output: [{ type: "text", text }] };
		},
	});

	const forgetTool = defineTool({
		name: "forget",
		description:
			`Propose permanently erasing messages from the conversation's storage (transcript, records, memory). Use it only when the user asks you to forget something. First find exactly the stretch with recall and zoom; propose no more than it. Nothing is erased until the user confirms by sending the code you are given; they see what will go first. A later message that repeats the text word for word goes with it, but a paraphrase does not: look for those and propose them too. Files (the workspace, the standing instructions in ~/${WORKSPACE_FOLDER}/${INSTRUCTIONS_FILE}, shared files) are separate: change those with your file tools if the user wants.`,
		parameters: ForgetParameters,
		async execute(args, api) {
			if (!isRoot(api.conversationId) || propose === undefined) return { output: [{ type: "text", text: "Forgetting is only available in the main chat." }], isError: true };
			try {
				const plan = propose(args.id, args.n);
				const repeated = plan.repeating > 0 ? `, plus ${plan.repeating} later message${plan.repeating === 1 ? "" : "s"} repeating it word for word` : "";
				const agents = (plan.agentCopies ?? 0) > 0 ? ` Copies in the user's agents (${plan.agentCopies} in their chats, briefs or notes) are erased too, leaving the rest of what they say.` : "";
				const text = `Proposed: forget ${plan.messages} message${plan.messages === 1 ? "" : "s"} (${memory().timeZone} time) from ${localTime(plan.first, memory().timeZone)} to ${localTime(plan.last, memory().timeZone)}${repeated}.${agents} Nothing is erased yet. Tell the user what this covers, by topic and without repeating it, and that to go ahead they send exactly: confirm forget ${plan.code} (valid for an hour). It is erased once this turn ends; PiTerm restarts for a moment to do it. Text already sent to a model provider can't be recalled.`;
				return { output: [{ type: "text", text }] };
			} catch (error) {
				return { output: [{ type: "text", text: `Could not propose that: ${error instanceof Error ? error.message : String(error)}` }], isError: true };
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
					// Read only the run's first entry rather than calling `root().context()` — scanning the full uncached
					// context a second time while GenerationTask holds its own copy can exceed the DO's 128 MB memory limit.
					const firstRecord = await api.entry(firstEntry, context);
					const first = firstRecord?.model?.[0] as Stamped | undefined;
					let runStart: number | undefined;
					if (first !== undefined) {
						const matches = (request.messages as Stamped[]).flatMap((m, index) => (sameUserMessage(m, first) ? [index] : []));
						if (matches.length === 1) {
							runStart = matches[0];
						} else if (matches.length > 1) {
							let after = 0;
							let cursor: Awaited<ReturnType<HookApi["entries"]>>["next"];
							do {
								const page = await api.entries({ minEntryId: firstEntry, order: "descending" }, 32, cursor, context);
								for (const entry of page.items) {
									if (entry.id === firstEntry) continue;
									for (const message of entry.model ?? []) if (sameUserMessage(message as Stamped, first)) after++;
								}
								cursor = page.next;
							} while (cursor !== undefined);
							runStart = matches[matches.length - 1 - after];
						}
					}
					if (runStart === undefined && first !== undefined) {
						// Its first message is behind a summary of the run's older part.
						const head = await root().commit((tx) => tx.latestHeadMarker(api.conversationId), context);
						if (head !== undefined && head.kind === CompactionEntry.kind && head.id > firstEntry && head.head > firstEntry) {
							const view = await memory().runView(run as unknown as number, firstEntry as unknown as number, context.abortSignal);
							return { messages: rewriteCompactedRequest(request.messages, first as Extract<Message, { role: "user" }>, view) };
						}
					}
					if (runStart === undefined) {
						log(`run ${run}: could not place its first message in the request; sending it unchanged`);
						return undefined;
					}
					const view = await memory().runView(run as unknown as number, firstEntry as unknown as number, context.abortSignal);
					return { messages: rewriteRequest(request.messages, runStart, view) };
				},
			}),
			hook(CompactionTask, {
				/**
				 * Main compacts only a run's own work. What came before the run is left out of its requests anyway (the view
				 * stands for it), but pi-durable counts it at a run's first request: the run before may have ended near the
				 * limit. Declined, that request goes out as it is, with no summary paid for.
				 */
				async beforeCompact(compaction, api, context) {
					if (!isRoot(api.conversationId)) return undefined;
					const { run, firstEntry } = await runUnderway(api, context);
					if (run === undefined) return undefined;
					// A run with no message of its own (a continue after a run older than `run.first`) has no work told apart from the run before.
					if (firstEntry === undefined) return { kind: "decline" };
					return compaction.entries.some((entry) => entry.kind === AssistantEntry.kind && entry.id > firstEntry) ? undefined : { kind: "decline" };
				},
			}),
		],
	});
}
