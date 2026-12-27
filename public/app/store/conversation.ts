/*
 * The bridge between state.js's reducer and React. `reduce` mutates one State in place (the CLI and its tests rely on
 * that), so reference equality says nothing about it. Each change runs on the
 * private State, bumps a version and schedules one flush per animation frame. The flush builds the transcript's rows
 * once and publishes an immutable view (`conv`, store/app.ts): a row that didn't change keeps its object, so only the
 * rows that did re-render (during streaming, just the live reply).
 *
 * Changes go through `commit` or `receive`. `current()` reads it live for imperative code (what
 * to send, which chat is shown) that must not wait for a frame.
 */
import { emptyState, groupTools, lastMessage, meter, reduce, transcript } from "../state.js";
import { app, type ConvView } from "./app.ts";
import type { Frame, LastMessage, Meter, Notice, State, ToolsItem, TranscriptItem } from "./types.ts";

let state = emptyState() as State;
let version = 0;
let published = 0;
let queued = false;
/** Defined only when every change since publication appended words to the same live block. */
let pendingBlock: number | undefined;

type Schedule = (run: () => void) => void;
/** One flush per frame; outside a browser (tests), a timer. */
let schedule: Schedule = (run) => (typeof requestAnimationFrame === "function" ? requestAnimationFrame(() => run()) : setTimeout(run, 0));

/**
 * `sync` publishes before returning (opening another chat clears the old one's rows before the next paint); otherwise
 * at the next frame. Arrays and objects the view publishes are replaced, not changed in place (`s.conversations = s.conversations.map(…)`),
 * except `notices`, which reduce pushes to and the flush copies.
 */
export function commit(change: (state: State) => void, { sync = false } = {}): void {
	change(state);
	scheduleFlush(sync);
}

function scheduleFlush(sync: boolean, block?: number): void {
	pendingBlock = published === version || pendingBlock === block ? block : undefined;
	version++;
	if (sync) return flush();
	if (queued) return;
	queued = true;
	schedule(() => {
		queued = false;
		flush();
	});
}

export function receive(message: Frame, { sync = false } = {}): void {
	reduce(state, message);
	scheduleFlush(sync, deltaBlock(message));
}

function deltaBlock(message: Frame): number | undefined {
	if (message.type !== "events" || !message.events) return;
	let index: number | undefined;
	for (const event of message.events) {
		if (event.type !== "message_update" || !event.changes) return;
		for (const change of event.changes) {
			if (change.type !== "text_delta" && change.type !== "thinking_delta") return;
			if (change.contentIndex === undefined || (index !== undefined && index !== change.contentIndex)) return;
			index = change.contentIndex;
		}
	}
	return index;
}

export function current(): Readonly<State> {
	return state;
}

export function notify(level: Notice["level"], text: string): void {
	commit((s) => {
		s.notices.push({ level, text, at: Date.now() });
		if (s.notices.length > 20) s.notices.shift();
	});
}

type Inputs = { entries: State["entries"]; length: number; summaries: State["summaries"]; reactions: State["pendingReactions"]; sending: State["sending"]; handoffs: State["handoffs"]; choices: State["choices"]; focusId: number; calls: Set<string> };
/** What the last flush built its rows from. */
let inputs: Inputs | undefined;
let rows = new Map<string, TranscriptItem>();
let edits = new Map<string, TranscriptItem>();
let ids: readonly string[] = [];
/** Tests: check every row the fast path keeps against a full comparison. */
let verifyFastPath = false;

/** Whether a row takes anything from the live reply, a running tool or how the run ended: only those can change while nothing else did. */
function moves(item: TranscriptItem, calls: Set<string>): boolean {
	if (String(item.id).startsWith("live")) return true;
	// A failed reply is the card the chat ended on or not, and a retry's line counts, by the run alone (state.js markLatestError).
	if (item.kind === "error" || item.id === "retrying") return true;
	if ("callId" in item && item.callId !== undefined && calls.has(item.callId)) return true;
	return item.kind === "tools" && (item as ToolsItem).tools.some((tool) => moves(tool, calls));
}

/**
 * Whether a row is (or holds) part of the live reply. reduce grows the live message's blocks in place (a tool call's
 * arguments as they stream), and its rows share those objects: such a row is compared in full and published as a
 * copy, so no row on screen holds an object that changes under it.
 */
function isLive(item: TranscriptItem): boolean {
	return String(item.id).startsWith("live") || (item.kind === "tools" && (item as ToolsItem).tools.some((tool) => String(tool.id).startsWith("live")));
}

/** The first words can create a row. Once it exists, subsequent deltas need neither a history
 * walk nor tool regrouping. Read the reduced block so ignored frames never append anything. */
function publishWords(index: number): boolean {
	if (inputs?.sending !== state.sending || inputs?.handoffs !== state.handoffs) return false;
	const key = `live:${index}`;
	const before = app.getState().conv;
	// Copy only edits since the last full frame (usually one block), never the settled
	// history. Each published lookup captures two immutable maps, never another lookup.
	const old = before.items.get(key);
	if (!old || (old.kind !== "assistant" && old.kind !== "thinking") || !old.live) return false;
	const block = state.live?.content[index] as { type: string; text?: string; thinking?: string } | undefined;
	const text = block?.type === "text" ? block.text : block?.thinking;
	if (!text) return false;
	const base = rows;
	const item = old.text === text ? old : { ...old, text };
	const changes = new Map(edits).set(key, item);
	edits = changes;
	const items = { get: (id: string) => changes.get(id) ?? base.get(id) };
	if (verifyFastPath && !same(groupTools(transcript(state)), ids.map(items.get))) {
		throw new Error("streamed row differs from full transcript");
	}
	const last = old.kind === "thinking" ? before.last : keep(before.last, lastMessage(state.entries, state.live) as LastMessage | undefined);
	app.setState({ conv: { ...before, version, items, wordRow: key, last } });
	return true;
}

/**
 * Publish the view. A row keeps its previous object when it is equal to it. While the settled inputs are the same
 * objects as last time (no entry appended, no new summaries, reactions, handoffs or choices: a streamed delta, a tool's output),
 * only the rows that take something from the live reply or a running tool are compared at all; the rest are kept as
 * they were. Entries are never changed once appended (a snapshot or a reset replaces the array), which is what makes
 * that safe.
 */
export function flush(): void {
	if (published === version) return;
	published = version;
	if (pendingBlock !== undefined && publishWords(pendingBlock)) return;
	const replaced = inputs?.entries !== state.entries;
	const items = groupTools(transcript(state)) as TranscriptItem[];
	const calls = new Set(state.tools.keys());
	const settled =
		inputs !== undefined &&
		inputs.entries === state.entries &&
		inputs.length === state.entries.length &&
		inputs.summaries === state.summaries &&
		inputs.reactions === state.pendingReactions &&
		inputs.sending === state.sending &&
		inputs.handoffs === state.handoffs &&
		inputs.choices === state.choices &&
		inputs.focusId === state.focusId;
	// A tool that stopped running since last time changes its row too.
	const touched = settled ? new Set([...calls, ...(inputs?.calls ?? [])]) : calls;
	const before = app.getState().conv;
	const next = new Map<string, TranscriptItem>();
	const order: string[] = [];
	for (const item of items) {
		const key = String(item.id);
		const old = before.items.get(key);
		let kept: TranscriptItem = item;
		if (isLive(item)) kept = old !== undefined && same(old, item) ? old : (copy(item) as TranscriptItem);
		else if (old !== undefined) {
			if (settled && !moves(item, touched)) {
				if (verifyFastPath && !same(old, item)) throw new Error(`the fast path kept a changed row: ${key}`);
				kept = old;
			} else if (same(old, item)) kept = old;
		}
		next.set(key, kept);
		order.push(key);
	}
	rows = next;
	edits = new Map();
	if (order.length !== ids.length || order.some((id, i) => id !== ids[i])) ids = order;
	inputs = { entries: state.entries, length: state.entries.length, summaries: state.summaries, reactions: state.pendingReactions, sending: state.sending, handoffs: state.handoffs, choices: state.choices, focusId: state.focusId, calls };

	const view: ConvView = {
		version,
		structureVersion: version,
		historyVersion: replaced ? version : before.historyVersion,
		ids,
		items: rows,
		hasItems: items.length > 0,
		earlier: state.earlier === true,
		busy: state.busy,
		compacting: (state.compacting?.length ?? 0) > 0,
		focusId: state.focusId,
		focus: state.focus,
		summaries: state.summaries,
		conversations: state.conversations,
		approvals: state.approvals ?? EMPTY,
		tickers: state.tickers ?? EMPTY,
		tickerSkew: state.tickerSkew ?? 0,
		task: keep(before.task, state.task ?? null),
		runners: state.runners,
		machine: keep(before.machine, state.machine ?? null),
		choices: state.choices,
		plugins: state.plugins ?? EMPTY,
		agent: state.agent,
		usage: state.usage,
		inbox: state.inbox,
		notices: sameNotices(before.notices, state.notices) ? before.notices : [...state.notices],
		meter: keep(before.meter, meter(state) as Meter),
		last: keep(before.last, lastMessage(state.entries, state.live) as LastMessage | undefined),
	};
	app.setState({ conv: view });
}

const EMPTY: never[] = [];

/** The notices copy is kept while reduce has pushed or shifted none. */
function sameNotices(shown: readonly Notice[], now: Notice[]): boolean {
	return shown.length === now.length && shown[0] === now[0] && shown.at(-1) === now.at(-1);
}

function keep<T>(before: T, now: T): T {
	return same(before, now) ? before : now;
}

/**
 * A copy of plain data, down to its strings (shared: they never change), with undefined fields left out as JSON's
 * round trip, which this replaces, left them: without re-encoding a streaming reply's whole text each frame.
 */
function copy(value: unknown): unknown {
	if (typeof value !== "object" || value === null) return value;
	if (Array.isArray(value)) return value.map(copy);
	const out: Record<string, unknown> = {};
	for (const [key, field] of Object.entries(value)) if (field !== undefined) out[key] = copy(field);
	return out;
}

/** Deep equality of plain data (what transcript() builds): stops at the first difference, allocates nothing. */
export function same(a: unknown, b: unknown): boolean {
	if (a === b) return true;
	if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
	if (Array.isArray(a)) {
		if (!Array.isArray(b) || a.length !== b.length) return false;
		for (let i = 0; i < a.length; i++) if (!same(a[i], b[i])) return false;
		return true;
	}
	if (Array.isArray(b)) return false;
	const x = a as Record<string, unknown>;
	const y = b as Record<string, unknown>;
	let count = 0;
	for (const key in x) {
		if (!Object.hasOwn(x, key)) continue;
		// An undefined field and a missing one are the same row (JSON.stringify, which this replaces, drops both).
		if (x[key] === undefined) continue;
		count++;
		if (!same(x[key], y[key])) return false;
	}
	for (const key in y) if (Object.hasOwn(y, key) && y[key] !== undefined) count--;
	return count === 0;
}

/** Start over with an empty State (tests), and choose how flushes are scheduled. */
export function resetBridge(options: { schedule?: Schedule; verify?: boolean } = {}): void {
	state = emptyState() as State;
	version = 0;
	published = 0;
	queued = false;
	pendingBlock = undefined;
	inputs = undefined;
	rows = new Map();
	edits = new Map();
	ids = [];
	verifyFastPath = options.verify ?? false;
	if (options.schedule) schedule = options.schedule;
	app.setState({ conv: { ...app.getState().conv, version: 0, structureVersion: 0, historyVersion: 0, wordRow: undefined, ids: [], items: new Map(), hasItems: false, earlier: false } });
}
