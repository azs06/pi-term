import type { Context } from "@earendil-works/chord/context";
import type { Op } from "@earendil-works/chord/delta";
import type { JsonValue } from "@earendil-works/chord/json";
import type { WatchEnd } from "@earendil-works/chord/watch";
import type { AssistantMessage, Message, Usage } from "@earendil-works/pi-ai";
import {
	AgentDoc,
	type AgentState,
	type CompactionReason,
	type CompactionStatus,
	type Conversation,
	type ConversationId,
	type ConversationView,
	type EntryId,
	type EntryRecord,
	type Harness,
	type InboxState,
	type JsonObject,
	type LiveState,
	type SubmissionId,
	type SubmissionRecord,
	type TaskId,
	type ToolDiagnostic,
	type ToolSlot,
	UsageDoc,
	type UsageState,
} from "@earendil-works/pi-durable";

/**
 * A conversation's agent events, as pi-durable 1.0 streamed them (`watchEvents`, spec §9.4 then): a snapshot, then a
 * batch of events per commit. pi-durable 1.5 removed them for its conversation view, which holds the same state; the
 * app, the CLI and the watchers here still speak events, so this builds them from the view.
 *
 * Each commit is translated by itself, from the view's synchronous observer (`Harness.observeConversation()`), as 1.0
 * delivered them. `Conversation.watch()` would not do: it folds the commits made while its listener is busy into one
 * call, and what started and ended inside a fold (a tool call, a turn, a whole run) shows in neither of the two views
 * around it, so its events would never be sent, and a next turn's text would arrive before the last one's end.
 *
 * What differs from 1.0, all of it for data the view no longer carries:
 * - `tool_execution_start.args` are the call's arguments as the model sent them (its assistant entry, or the streamed
 *   answer), not as they ran after repair and `beforeTool`.
 * - `submission` events come from the submissions the view names (queued in `pi.inbox`, a run's inputs, a failed run's
 *   inputs): each time one of them joins or leaves, its record is read and sent if its status changed. A submission
 *   that never shows there (a display-only write, settled at once) gets none.
 * - `task_failed` comes from the failures the view keeps: a run that ended `faulted` or `orphaned`, a compaction that
 *   failed, and a tool call that ended without a result.
 * - `turn_start` and `turn_end` follow the run's task (`pi.live.run.taskId`) moving on.
 * - An overflow (a listener `MAX_PENDING` commits behind, or the view's own root replacement) sends a snapshot, as 1.0
 *   did when a stream fell behind.
 */

type Block = AssistantMessage["content"][number];
type QueuedItem = { id: SubmissionId; mode: "steer" | "followUp" | "write" };

/** One change to the in-flight assistant message, relative to that message. */
export type MessageChange =
	| { type: "text_start" | "thinking_start" | "toolcall_start"; contentIndex: number; block: Block }
	| { type: "text_delta" | "thinking_delta"; contentIndex: number; delta: string }
	| { type: "toolcall_delta"; contentIndex: number; path: readonly (string | number)[]; delta: string }
	| { type: "block"; contentIndex: number; block: Block }
	| { type: "message"; message: AssistantMessage };

export type SnapshotEvent = {
	type: "snapshot";
	/** The observed transcript window (or a bounded snapshot in ClientHub): newest entries, oldest first. */
	entries: readonly EntryRecord[];
	/** Newest entry ID at this observed revision (even when `entries` is empty or trimmed). */
	tail?: EntryId;
	/** Entry ID immediately preceding the observed window, if older entries exist. */
	before?: EntryId;
	run?: { inputs: readonly SubmissionId[] };
	/** Current generation attempt: its in-flight partial, retry backoff, or deferred poll. */
	generation?: { attempt: number; message?: AssistantMessage; retry?: { at: number; error: string }; deferred?: { pollAt: number } };
	tools: readonly ToolSlot[];
	/** `pi.live.compactions`, each with its `trigger` also as `reason`, as 1.0 named it. */
	compactions: readonly (CompactionStatus & { reason: CompactionReason })[];
	inbox: readonly QueuedItem[];
	/** `pi.agent`; its initial value when absent. */
	agent: AgentState;
	usage: UsageState;
};

export type AgentEvent =
	| SnapshotEvent
	| { type: "run_start"; inputs: readonly SubmissionId[] }
	| { type: "run_end"; inputs: readonly SubmissionId[] }
	| { type: "turn_start" }
	| { type: "turn_end" }
	| { type: "message_start"; message: Message }
	/** `usage` is the partial's current usage. */
	| { type: "message_update"; usage: Usage; changes: readonly MessageChange[] }
	| { type: "message_end"; entry: EntryRecord }
	| { type: "tool_execution_start"; toolCallId: string; toolName: string; args: JsonObject }
	| {
			type: "tool_execution_update";
			toolCallId: string;
			toolName: string;
			/** A front trim and then an append of the retained window, or its replacement. */
			output?: { trimStart?: number; append?: string } | { set: string };
			details?: JsonValue;
			diagnostics?: readonly ToolDiagnostic[];
	  }
	/** `entry` is absent when the tool task faulted or was orphaned. */
	| { type: "tool_execution_end"; toolCallId: string; toolName: string; entry?: EntryRecord }
	| { type: "inbox_update"; items: readonly QueuedItem[] }
	| { type: "submission"; record: SubmissionRecord }
	| { type: "auto_retry_start"; attempt: number; at: number; errorMessage: string }
	| { type: "auto_retry_end"; attempt: number }
	| { type: "deferred_poll"; pollAt: number }
	| { type: "entry_appended"; entry: EntryRecord }
	| { type: "agent_changed"; agent: AgentState }
	| { type: "usage_changed"; usage: UsageState }
	| { type: "task_failed"; taskId: TaskId; kind: string; message: string }
	| { type: "compaction_start"; taskId: TaskId; reason: CompactionReason; blocking: boolean }
	| { type: "compaction_end"; taskId: TaskId; reason: CompactionReason };

/** One conversation's event batches, one per commit that changed its view, in order, one at a time. */
export interface AgentEventStream {
	/** The `snapshot` event at attachment. */
	readonly snapshot: SnapshotEvent;
	start(listener: (events: readonly AgentEvent[], context: Context) => Promise<void>): void;
	stop(): Promise<WatchEnd>;
	readonly closed: Promise<WatchEnd>;
}

/** The view's window: more entries than one commit adds. */
const WINDOW = { min: 50, max: 400 } as const;
/**
 * How many commits a stream may be behind before it gets a snapshot instead, as in 1.0. Each one waiting keeps its
 * view, which holds that commit's own copy of whatever is streaming (an answer's text, a tool's output window of up to
 * 50 KB), and every socket, watcher and job has a queue of its own in the one Durable Object: 100 bounds that at a few
 * MB a stream. A streamed answer commits about ten times a second, so this is a listener some ten seconds behind.
 */
export const MAX_PENDING = 100;
const PAGE = 200;

type Parts = { live: LiveState; inbox: InboxState | undefined; agent: AgentState | undefined; usage: UsageState | undefined };

function parts(view: ConversationView): Parts {
	return {
		live: (view.docs["pi.live"] ?? {}) as LiveState,
		inbox: view.docs["pi.inbox"] as InboxState | undefined,
		agent: view.docs["pi.agent"] as AgentState | undefined,
		usage: view.docs["pi.usage"] as UsageState | undefined,
	};
}

function queued(inbox: InboxState | undefined): QueuedItem[] {
	return (inbox?.items ?? []).map((item) => ({ id: item.id, mode: item.mode }));
}

/**
 * Active entries within the observed window alone (no storage reads): if a compaction head marker is present in
 * `view.entries`, return `[newestMarker, ...activeFromHead]` and keep `before` only if older active entries remain
 * before the window. Otherwise return the window entries and `view.before` as-is.
 */
function activeWindow(view: ConversationView): { readonly entries: readonly EntryRecord[]; readonly before?: EntryId } {
	let marker: EntryRecord | undefined;
	for (let i = view.entries.length - 1; i >= 0; i--) {
		if (view.entries[i]!.head !== undefined) {
			marker = view.entries[i];
			break;
		}
	}
	if (marker === undefined) {
		return { entries: view.entries, ...(view.before === undefined ? {} : { before: view.before }) };
	}
	const minId = marker.head as unknown as number;
	const active = view.entries.filter((entry) => entry.head === undefined && (entry.id as unknown as number) >= minId);
	const beforeId = view.before as unknown as number | undefined;
	const hasBefore = beforeId !== undefined && beforeId >= minId;
	return {
		entries: [marker, ...active],
		...(hasBefore ? { before: view.before } : {}),
	};
}

function snapshotOf(view: ConversationView): SnapshotEvent {
	const { live, inbox, agent, usage } = parts(view);
	const tail = tailOf(view);
	const { entries, before } = activeWindow(view);
	return {
		type: "snapshot",
		entries,
		...(tail === undefined ? {} : { tail }),
		...(before === undefined ? {} : { before }),
		...(live.run === undefined ? {} : { run: { inputs: live.run.inputs } }),
		...(live.generation === undefined ? {} : { generation: live.generation as SnapshotEvent["generation"] }),
		tools: live.tools ?? [],
		compactions: (live.compactions ?? []).map((status) => ({ ...status, reason: status.trigger })),
		inbox: queued(inbox),
		agent: agent ?? AgentDoc.definition.initial(),
		usage: usage ?? UsageDoc.definition.initial(),
	};
}

/** Highest entry ID across `entries` and an explicit tail watermark, without spreading into Math.max. */
function maxEntryId(entries: readonly EntryRecord[], tail: EntryId | undefined): number {
	let max = (tail as unknown as number | undefined) ?? 0;
	for (const entry of entries) {
		const id = entry.id as unknown as number;
		if (id > max) max = id;
	}
	return max;
}

/** The newest entry a view has seen: its window's last, else the one before its window. */
function tailOf(view: ConversationView): EntryId | undefined {
	return view.entries.at(-1)?.id ?? view.before;
}

/**
 * The active transcript up to entry `tail`, as pi-durable 1.0's view held it: the newest head marker, then the entries
 * from its head on that are not head markers; without a marker, every entry. Oldest first.
 */
export async function activeEntries(conversation: Conversation, tail: EntryId | undefined, context: Context): Promise<EntryRecord[]> {
	if (tail === undefined) return [];
	const newestFirst: EntryRecord[] = [];
	let marker: EntryRecord | undefined;
	let cursor: Parameters<Conversation["entries"]>[2];
	scan: do {
		const page = await conversation.entries({ maxEntryId: tail }, PAGE, cursor, context);
		for (const entry of page.items) {
			// Past the newest marker's head: what the marker summarizes.
			if (marker?.head !== undefined && entry.id < marker.head) break scan;
			if (entry.head === undefined) newestFirst.push(entry);
			else marker ??= entry;
		}
		cursor = page.next;
	} while (cursor !== undefined);
	const entries = newestFirst.reverse();
	return marker === undefined ? entries : [marker, ...entries];
}

/**
 * Attach to one conversation's agent events: the snapshot, then a batch per change. Like a watch, aborting `context`
 * ends the stream. Throws for a conversation that does not exist.
 */
export async function watchEvents(harness: Harness, conversationId: ConversationId, context: Context): Promise<AgentEventStream> {
	const conversation = await harness.conversation(conversationId, context);
	if (conversation === undefined) throw new Error(`Conversation ${conversationId} does not exist`);

	/** The commits not yet translated, oldest first; `behind` stands for all that were dropped when they passed `MAX_PENDING`. */
	const pending: { view: ConversationView; ops: readonly Op[]; context: Context; behind?: true }[] = [];
	let listener: ((events: readonly AgentEvent[], context: Context) => Promise<void>) | undefined;
	let translator: Translator | undefined;
	let observation: { detach(): void } | undefined;
	let running = false;
	let end: WatchEnd | undefined;
	/** The source's own end, waiting for what is pending to be delivered first. */
	let ending: WatchEnd | undefined;
	let settle!: (end: WatchEnd) => void;
	const closed = new Promise<WatchEnd>((resolve) => (settle = resolve));
	const signal = context.abortSignal;
	const onAbort = () => finish({ kind: "aborted" });
	const finish = (result: WatchEnd) => {
		if (end !== undefined) return;
		end = result;
		pending.length = 0;
		observation?.detach();
		signal?.removeEventListener("abort", onAbort);
		settle(result);
	};
	const pump = async () => {
		if (running || end !== undefined || listener === undefined || translator === undefined) return;
		running = true;
		try {
			while (end === undefined && pending.length > 0) {
				const frame = pending.shift()!;
				const events = frame.behind ? [translator.resnapshot(frame.view)] : await translator.next(frame.view, frame.ops);
				if (events.length > 0 && end === undefined) await listener(events, frame.context);
			}
			if (ending !== undefined) finish(ending);
		} catch (error) {
			// A stream that ends this way is not restarted, and nothing else would say it stopped.
			console.error(`events of conversation ${conversationId} stopped: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
			finish({ kind: "listener_error", error: error instanceof Error ? error : new Error(String(error)) });
		} finally {
			running = false;
		}
	};
	// Never inline: the observer is called inside the commit, and a listener is never called from `start()`.
	const schedule = () => queueMicrotask(() => void pump());

	// The queue is ready first: a commit may arrive before the attachment resolves, and its ops apply from its value.
	const attached = await harness.observeConversation(
		conversationId,
		{
			// Only records, as an observer must: one call per commit that changed the view.
			advance(call, frameContext) {
				if (end !== undefined || ending !== undefined || call.kind !== "value") return;
				if (pending.length >= MAX_PENDING) {
					pending.length = 0;
					pending.push({ view: call.value, ops: [], context: frameContext, behind: true });
				} else {
					pending.push({ view: call.value, ops: call.ops, context: frameContext });
				}
				schedule();
			},
			end(result) {
				// The conversation's own end comes after its last commits: they are delivered first, when anyone listens.
				if (result.kind === "ended" && listener !== undefined && (running || pending.length > 0)) ending = result;
				else finish(result);
			},
		},
		context,
		WINDOW,
	);
	observation = attached;
	if (end !== undefined) attached.detach();
	if (signal?.aborted) {
		finish({ kind: "aborted" });
		throw signal.reason;
	}
	signal?.addEventListener("abort", onAbort, { once: true });
	// Keep the observed window directly instead of scanning the full active transcript on every watch; ClientHub
	// backfills older entries within its byte budget, and internal watchers only need live state and the tail watermark.
	const snapshot = snapshotOf(attached.value);
	translator = new Translator(harness, conversation.id, attached.value, snapshot.entries, context);
	return {
		snapshot,
		start: (next) => {
			if (listener !== undefined) throw new Error("This event stream already has its listener");
			listener = next;
			schedule();
		},
		stop: () => {
			finish({ kind: "stopped" });
			return closed;
		},
		closed,
	};
}

/** Turns each next view of the conversation into the events between it and the one before. */
class Translator {
	private view: ConversationView;
	/** The newest entry already in a snapshot or an event. */
	private seen: number;
	/** The current run's inputs as last seen with any (they empty out while an answered run finishes its last tasks). */
	private runInputs: readonly SubmissionId[] = [];
	/** Each submission's status as last sent, while the view names it, so a record is sent once per change. */
	private readonly statuses = new Map<SubmissionId, string>();
	/** The calls in the view whose start was sent or was in a snapshot: one that sleeps or waits and runs again starts once. */
	private readonly started = new Set<string>();

	private readonly harness: Harness;
	private readonly conversationId: ConversationId;
	private readonly context: Context;

	constructor(harness: Harness, conversationId: ConversationId, view: ConversationView, entries: readonly EntryRecord[], context: Context) {
		this.harness = harness;
		this.conversationId = conversationId;
		this.context = context;
		this.view = view;
		this.seen = maxEntryId(entries, tailOf(view));
		this.runInputs = parts(view).live.run?.inputs ?? [];
		this.known(view);
	}

	/** What the view says of each submission it names is what a snapshot of it told: only later changes are sent. */
	private known(view: ConversationView): void {
		this.started.clear();
		for (const slot of parts(view).live.tools ?? []) if (slot.status !== "pending") this.started.add(slot.callId);
		this.statuses.clear();
		for (const [id, place] of placesOf(parts(view))) this.statuses.set(id, SETTLED_AS[place]);
	}

	async next(after: ConversationView, ops: readonly Op[]): Promise<AgentEvent[]> {
		const before = this.view;
		const fresh = after.entries.filter((entry) => (entry.id as unknown as number) > this.seen);
		const missed = after.before !== undefined && (after.before as unknown as number) > this.seen;
		if (missed || ops[0]?.[0] === "r") return [this.resnapshot(after)];
		this.view = after;
		if (fresh.length > 0) this.seen = fresh.at(-1)!.id as unknown as number;
		const was = parts(before);
		const now = parts(after);
		const { ending, documents } = translate(before, after, ops, fresh, this.started);
		// A run starts with its inputs and ends when it is gone or another starts; an answered run's inputs empty out
		// while its last tasks finish, so it ends with the inputs it had.
		const run = now.live.run;
		const started = run !== undefined && (was.live.run === undefined || (run.inputs.length > 0 && run.inputs[0] !== this.runInputs[0]));
		const ended = was.live.run !== undefined && (run === undefined || started);
		const endedInputs = this.runInputs;
		if (run === undefined) this.runInputs = [];
		else if (run.inputs.length > 0) this.runInputs = run.inputs;
		const runEnd: AgentEvent[] = ended ? [{ type: "run_end", inputs: endedInputs }] : [];
		const starts: AgentEvent[] = [];
		if (started) starts.push({ type: "run_start", inputs: run.inputs });
		if (run !== undefined && run.taskId !== was.live.run?.taskId) starts.push({ type: "turn_start" });
		return [...ending, ...runEnd, ...(await this.submissions(was, now)), ...documents, ...starts];
	}

	/** A snapshot of the view now, after the stream fell behind it; what it holds counts as sent. */
	resnapshot(view: ConversationView): SnapshotEvent {
		this.view = view;
		this.seen = Math.max(this.seen, maxEntryId(view.entries, tailOf(view)));
		this.runInputs = parts(view).live.run?.inputs ?? [];
		this.known(view);
		return snapshotOf(view);
	}

	/** The records of the submissions that moved (queued, in the run, in a failed run's inputs, or none of these), whose status changed. */
	private async submissions(was: Parts, now: Parts): Promise<AgentEvent[]> {
		const before = placesOf(was);
		const after = placesOf(now);
		const moved = [...new Set([...before.keys(), ...after.keys()])].filter((id) => before.get(id) !== after.get(id));
		const events: AgentEvent[] = [];
		for (const id of moved.sort((a, b) => (a as unknown as number) - (b as unknown as number))) {
			const record = await (await this.harness.submission(id, this.context))?.status(this.context);
			if (record === undefined || record.conversationId !== this.conversationId || this.statuses.get(id) === record.status) continue;
			this.statuses.set(id, record.status);
			events.push({ type: "submission", record });
		}
		// Only what the view still names can be sent again.
		for (const id of this.statuses.keys()) if (!after.has(id)) this.statuses.delete(id);
		return events;
	}
}

/** The status a submission has where the view names it. */
const SETTLED_AS = { queued: "queued", run: "placed", failed: "unanswered" } as const;

/** Where the view names each submission: queued, among the run's inputs, or among a failed run's. */
function placesOf({ live, inbox }: Parts): Map<SubmissionId, "queued" | "run" | "failed"> {
	const places = new Map<SubmissionId, "queued" | "run" | "failed">();
	for (const id of live.runFailure?.inputs ?? []) places.set(id, "failed");
	for (const id of live.run?.inputs ?? []) places.set(id, "run");
	for (const item of inbox?.items ?? []) places.set(item.id, "queued");
	return places;
}

/** The tool result entry among `entries` for call `callId`. */
function resultOf(entries: readonly EntryRecord[], callId: string): EntryRecord | undefined {
	return entries.find((entry) => {
		const message = entry.model?.[0] as { role?: string; toolCallId?: string } | undefined;
		return message?.role === "toolResult" && message.toolCallId === callId;
	});
}

/** The arguments the model gave call `callId`: in an assistant entry of the window, or the streamed answer. */
function argumentsOf(view: ConversationView, callId: string): JsonObject {
	const messages = [...view.entries.map((entry) => entry.model?.[0] as Message | undefined), parts(view).live.generation?.message as Message | undefined];
	for (const message of messages.toReversed()) {
		if (message?.role !== "assistant") continue;
		const call = message.content.find((block) => block.type === "toolCall" && block.id === callId);
		if (call?.type === "toolCall") return call.arguments as JsonObject;
	}
	return {};
}

/**
 * The events of one change but the run's ends and starts and the submissions, in 1.0's order: `ending` (tool starts,
 * the in-flight message, tool updates, retry and deferred state, entries with a tool's end before its result, tool ends
 * without a result, compaction ends, failures, the turn's end) goes before a run's end and the submissions, and
 * `documents` (the queue, the agent, usage, compaction starts) after them.
 */
function translate(before: ConversationView, after: ConversationView, viewOps: readonly Op[], entries: readonly EntryRecord[], started: Set<string>): { ending: AgentEvent[]; documents: AgentEvent[] } {
	const was = parts(before);
	const now = parts(after);
	const events: AgentEvent[] = [];
	const slotsBefore = new Map((was.live.tools ?? []).map((slot) => [slot.callId, slot]));
	const slots = now.live.tools ?? [];
	// A call's slot leaves the view when the call is over; an id is not used twice while it is there.
	for (const callId of started) if (!slots.some((slot) => slot.callId === callId)) started.delete(callId);
	for (const slot of slots) {
		// Once per call: one that parked (sleeping, waiting) is running again, not started again.
		if (slot.status !== "running" || started.has(slot.callId)) continue;
		started.add(slot.callId);
		events.push({ type: "tool_execution_start", toolCallId: slot.callId, toolName: slot.name, args: argumentsOf(after, slot.callId) });
	}
	const partialBefore = was.live.generation?.message as AssistantMessage | undefined;
	const partial = now.live.generation?.message as AssistantMessage | undefined;
	if (partial !== undefined && partialBefore === undefined) events.push({ type: "message_start", message: partial });
	else if (partial !== undefined && partial !== partialBefore) events.push({ type: "message_update", usage: partial.usage, changes: messageChanges(viewOps, partial) });
	for (const [index, slot] of slots.entries()) {
		const previous = slotsBefore.get(slot.callId);
		if (slot.status !== "running" || previous?.status !== "running") continue;
		const update = toolUpdate(viewOps, index, slot, previous);
		if (update !== undefined) events.push({ type: "tool_execution_update", toolCallId: slot.callId, toolName: slot.name, ...update });
	}
	const generation = now.live.generation;
	const generationBefore = was.live.generation;
	if (generation?.retry !== undefined && generationBefore?.retry === undefined) {
		events.push({ type: "auto_retry_start", attempt: generation.attempt, at: generation.retry.at, errorMessage: generation.retry.error });
	}
	if (generationBefore?.retry !== undefined && generation?.retry === undefined) events.push({ type: "auto_retry_end", attempt: generationBefore.attempt });
	if (generation?.deferred !== undefined && generation.deferred.pollAt !== generationBefore?.deferred?.pollAt) events.push({ type: "deferred_poll", pollAt: generation.deferred.pollAt });

	// Tools that end in this change: a slot that becomes done, one created done, or an unfinished one that vanishes
	// because its run ended. A done slot that vanishes ended earlier.
	const toolEnds: { event: AgentEvent & { type: "tool_execution_end" }; slot: ToolSlot }[] = [];
	const endTool = (slot: ToolSlot, entryId: EntryId | undefined) => {
		const entry = entries.find((candidate) => candidate.id === entryId);
		toolEnds.push({ event: { type: "tool_execution_end", toolCallId: slot.callId, toolName: slot.name, ...(entry === undefined ? {} : { entry }) }, slot });
	};
	for (const previous of slotsBefore.values()) {
		if (previous.status === "done") continue;
		const slot = slots.find((candidate) => candidate.callId === previous.callId);
		if (slot?.status === "done") endTool(slot, slot.entry);
		else if (slot === undefined) endTool(previous, resultOf(entries, previous.callId)?.id);
	}
	for (const slot of slots) if (slot.status === "done" && !slotsBefore.has(slot.callId)) endTool(slot, slot.entry);

	// Entries in append order; a tool's end directly precedes its result's message.
	let assistantAppended = false;
	for (const entry of entries) {
		events.push(...toolEnds.filter(({ event }) => event.entry === entry).map(({ event }) => event));
		const message = entry.model?.[0] as Message | undefined;
		if (message === undefined) {
			events.push({ type: "entry_appended", entry });
			continue;
		}
		// A streamed answer already started with its first partial.
		const streamed = message.role === "assistant" && partialBefore !== undefined && !assistantAppended;
		if (message.role === "assistant") assistantAppended = true;
		if (!streamed) events.push({ type: "message_start", message });
		events.push({ type: "message_end", entry });
	}
	const unresolved = toolEnds.filter(({ event }) => event.entry === undefined);
	events.push(...unresolved.map(({ event }) => event));

	const compactionsBefore = was.live.compactions ?? [];
	const compactions = now.live.compactions ?? [];
	for (const { taskId, trigger } of compactionsBefore) {
		if (!compactions.some((status) => status.taskId === taskId)) events.push({ type: "compaction_end", taskId, reason: trigger });
	}
	// Failures the view keeps: a run's, a compaction's, and a tool call that ended without its result (after a fault).
	const failure = now.live.runFailure;
	if (failure !== undefined && (failure.reason === "faulted" || failure.reason === "orphaned") && failure.taskId !== was.live.runFailure?.taskId) {
		events.push({ type: "task_failed", taskId: failure.taskId, kind: "pi.generation", message: failure.detail ?? failure.reason });
	}
	const compactionFailure = now.live.compactionFailure;
	if (compactionFailure !== undefined && compactionFailure.taskId !== was.live.compactionFailure?.taskId) {
		events.push({ type: "task_failed", taskId: compactionFailure.taskId, kind: "pi.compaction", message: compactionFailure.error });
	}
	for (const { slot } of unresolved) {
		if (slot.status !== "done" || slot.taskId === undefined) continue;
		const why = slot.diagnostics?.findLast((diagnostic) => diagnostic.severity === "error")?.message ?? "it ended without a result";
		events.push({ type: "task_failed", taskId: slot.taskId, kind: "pi.tool", message: why });
	}
	const runBefore = was.live.run;
	if (runBefore !== undefined && runBefore.taskId !== now.live.run?.taskId) events.push({ type: "turn_end" });

	const documents: AgentEvent[] = [];
	if (now.inbox !== was.inbox) documents.push({ type: "inbox_update", items: queued(now.inbox) });
	// A retired document reads as its initial value, as in a snapshot.
	if (now.agent !== was.agent) documents.push({ type: "agent_changed", agent: now.agent ?? AgentDoc.definition.initial() });
	if (now.usage !== was.usage) documents.push({ type: "usage_changed", usage: now.usage ?? UsageDoc.definition.initial() });
	for (const { taskId, trigger, blocking } of compactions) {
		if (!compactionsBefore.some((status) => status.taskId === taskId)) documents.push({ type: "compaction_start", taskId, reason: trigger, blocking });
	}
	return { ending: events, documents };
}

const PARTIAL_PATH = ["docs", "pi.live", "generation", "message"] as const;

/** The view operations on the in-flight message as message changes. */
function messageChanges(viewOps: readonly Op[], message: AssistantMessage): MessageChange[] {
	const changes: MessageChange[] = [];
	// A block sent whole already holds every later change to it in this batch.
	const whole = new Set<number>();
	for (const op of viewOps) {
		if (op[0] === "r") return [{ type: "message", message }];
		const path = op[1] as readonly (string | number)[];
		if (!startsWith(path, PARTIAL_PATH)) {
			// The whole message or generation was replaced.
			if (startsWith(PARTIAL_PATH, path)) return [{ type: "message", message }];
			continue;
		}
		const rest = path.slice(PARTIAL_PATH.length);
		if (rest[0] === "usage") continue;
		if (rest[0] !== "content") return [{ type: "message", message }];
		if (rest.length === 1) {
			if (op[0] !== "p" || op[3] !== 0) return [{ type: "message", message }];
			for (const [offset, block] of (op[4] as unknown as Block[]).entries()) {
				const type = block.type === "text" ? "text_start" : block.type === "thinking" ? "thinking_start" : "toolcall_start";
				changes.push({ type, contentIndex: op[2] + offset, block });
			}
			continue;
		}
		const contentIndex = rest[1] as number;
		const field = rest[2];
		if (whole.has(contentIndex)) continue;
		if (op[0] === "a" && rest.length === 3 && (field === "text" || field === "thinking")) {
			changes.push({ type: field === "text" ? "text_delta" : "thinking_delta", contentIndex, delta: op[2] });
		} else if (op[0] === "a" && field === "arguments") {
			changes.push({ type: "toolcall_delta", contentIndex, path: rest.slice(3), delta: op[2] });
		} else {
			whole.add(contentIndex);
			const block = message.content[contentIndex];
			if (block !== undefined) changes.push({ type: "block", contentIndex, block });
		}
	}
	return changes;
}

/** Output, details, and diagnostics changes of a running slot, from the view operations on it. */
function toolUpdate(viewOps: readonly Op[], index: number, slot: ToolSlot, previous: ToolSlot): Omit<AgentEvent & { type: "tool_execution_update" }, "type" | "toolCallId" | "toolName"> | undefined {
	const outputPath = ["docs", "pi.live", "tools", index, "output"] as const;
	let trimStart = 0;
	let append = "";
	let set = false;
	for (const op of viewOps) {
		if (op[0] === "r") {
			set = true;
			continue;
		}
		if (!startsWith(op[1] as readonly (string | number)[], outputPath)) continue;
		if (op[0] === "t") trimStart += op[2];
		else if (op[0] === "a") append += op[2];
		else set = true;
	}
	let output: { trimStart?: number; append?: string } | { set: string } | undefined;
	if (set || (slot.output !== previous.output && trimStart === 0 && append === "")) output = { set: slot.output ?? "" };
	else if (trimStart > 0 || append !== "") output = { ...(trimStart > 0 ? { trimStart } : {}), ...(append === "" ? {} : { append }) };
	// A safe replay clears a running slot's progress: removed details send `null`, removed diagnostics `[]`.
	const update = {
		...(output === undefined ? {} : { output }),
		...(slot.details === previous.details ? {} : { details: slot.details ?? null }),
		...(slot.diagnostics === previous.diagnostics ? {} : { diagnostics: slot.diagnostics ?? [] }),
	};
	return Object.keys(update).length === 0 ? undefined : update;
}

function startsWith(path: readonly (string | number)[], prefix: readonly (string | number)[]): boolean {
	return prefix.length <= path.length && prefix.every((segment, index) => path[index] === segment);
}
