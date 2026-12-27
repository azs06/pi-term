import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import { applyImmutable } from "@earendil-works/chord/delta";
import { expect, it, vi } from "vitest";
// @ts-expect-error -- the app's reducer is plain JS
import { emptyState, reduce, resetConversation, transcript } from "../../public/app/state.js";
import { type AgentEvent, type AgentEventStream, MAX_PENDING, watchEvents } from "../../src/conversations/events.ts";

type Ops = Parameters<typeof applyImmutable>[1];
const CONVERSATION = { id: 1 };
const user = (id: number) => ({ id, conversationId: 1, kind: "pi.user", model: [{ role: "user", content: "hi", timestamp: 0 }] });
const assistant = (id: number, text: string, extra: unknown[] = []) => ({
	id,
	conversationId: 1,
	kind: "pi.assistant",
	model: [{ role: "assistant", content: [{ type: "text", text }, ...extra], usage: {}, stopReason: "stop", timestamp: 0 }],
});
const toolResult = (id: number, callId: string) => ({ id, conversationId: 1, kind: "pi.tool-result", model: [{ role: "toolResult", toolCallId: callId, content: [{ type: "text", text: "ok" }], timestamp: 0 }] });
const partial = (text: string) => ({ role: "assistant", content: [{ type: "text", text }], usage: { input: 1 }, timestamp: 0 });
const live = (...path: (string | number)[]) => ["docs", "pi.live", ...path];
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

/**
 * A stream over a view that starts as `first`, with the harness's observer in hand: `commit` is one commit (its ops on
 * the view), handed to the observer synchronously as the harness does. `records` are the submissions' records.
 */
async function streamOf(first: unknown, records: Record<number, unknown> = {}, context: Context = BACKGROUND_CONTEXT) {
	let view = first as { entries: { id: number }[] };
	let observer: { advance(call: unknown, context: Context): void; end(end: unknown): void } | undefined;
	let detached = 0;
	const harness = {
		conversation: async () => ({
			id: 1,
			entries: async (query: { maxEntryId?: number }) => ({ items: view.entries.filter((entry) => query.maxEntryId === undefined || entry.id <= query.maxEntryId).toReversed(), next: undefined }),
		}),
		submission: async (id: number) => (records[id] === undefined ? undefined : { status: async () => records[id] }),
		observeConversation: async (_id: unknown, given: typeof observer) => {
			observer = given;
			return { value: view, detach: () => void detached++ };
		},
	};
	const stream = await watchEvents(harness as never, 1 as never, context);
	return {
		stream,
		commit(ops: unknown[]) {
			view = applyImmutable(view as never, ops as unknown as Ops) as never;
			observer!.advance({ kind: "value", value: view, ops, retired: false }, BACKGROUND_CONTEXT);
		},
		end: (end: unknown) => observer!.end(end),
		detached: () => detached,
	};
}

/** Starts `stream` with a listener that is busy (does not return) from its first batch until `release`. */
function busyListener(stream: AgentEventStream) {
	const batches: (readonly AgentEvent[])[] = [];
	let release!: () => void;
	const gate = new Promise<void>((resolve) => (release = resolve));
	stream.start(async (events) => {
		batches.push(events);
		if (batches.length === 1) await gate;
	});
	return { batches, release, types: () => batches.flat().map((event) => event.type) };
}

it("sends a turn's end, its whole tool round and the next turn's text in order, though all of it came while the listener was busy", async () => {
	const { stream, commit } = await streamOf({ conversation: CONVERSATION, entries: [user(1)], docs: { "pi.live": { run: { taskId: 5, inputs: [10], turns: 0 }, generation: { attempt: 1, message: partial("Calling") } } } });
	const heard = busyListener(stream);
	const call = { type: "toolCall", id: "c1", name: "publish_app", arguments: { name: "x" } };
	commit([["a", live("generation", "message", "content", 0, "text"), " a"]]); // the listener is busy from here
	await tick();
	commit([["d", live("generation")], ["s", live("tools"), [{ callId: "c1", name: "publish_app", status: "pending", taskId: 7 }]], ["p", ["entries"], 1, 0, [assistant(2, "Calling a tool", [call])]]]);
	commit([["s", live("tools", 0, "status"), "running"]]);
	commit([["s", live("tools", 0, "status"), "done"], ["s", live("tools", 0, "entry"), 3], ["p", ["entries"], 2, 0, [toolResult(3, "c1")]]]);
	commit([["d", live("tools")], ["s", live("run", "taskId"), 6], ["s", live("run", "turns"), 1]]);
	commit([["s", live("generation"), { attempt: 1, message: partial("Second") }]]);
	commit([["a", live("generation", "message", "content", 0, "text"), " turn"]]);
	await tick();
	expect(heard.batches).toHaveLength(1);
	heard.release();
	await tick();
	// One batch a commit, and the first turn ends before the second starts.
	expect(heard.batches.map((batch) => batch.map((event) => event.type))).toEqual([
		["message_update"],
		["message_end"],
		["tool_execution_start"],
		["tool_execution_end", "message_start", "message_end"],
		["turn_end", "turn_start"],
		["message_start"],
		["message_update"],
	]);
	expect(heard.batches[2][0]).toMatchObject({ toolCallId: "c1", toolName: "publish_app", args: { name: "x" } });
	expect(heard.batches[3][0]).toMatchObject({ toolName: "publish_app", entry: { id: 3 } });
	// The app, fed the same batches, shows the second turn's text as the server has it.
	let state = reduce(emptyState(), { type: "snapshot", conversationId: 1, snapshot: stream.snapshot, truncated: 0 });
	for (const events of heard.batches) state = reduce(state, { type: "events", conversationId: 1, events });
	expect(state.live?.content?.[0]?.text).toBe("Second turn");
	await stream.stop();
});

it("starts a tool once, though it sleeps or waits and then runs again", async () => {
	const { stream, commit } = await streamOf({ conversation: CONVERSATION, entries: [user(1)], docs: { "pi.live": { run: { taskId: 5, inputs: [10], turns: 0 }, tools: [{ callId: "c1", name: "bash", status: "pending", taskId: 7 }] } } });
	const types: string[] = [];
	stream.start(async (events) => void types.push(...events.map((event) => event.type)));
	const status = live("tools", 0, "status");
	for (const next of ["running", "sleeping", "running", "waiting", "running"]) commit([["s", status, next]]);
	// The same id in a later round is another call.
	commit([["d", live("tools")]]);
	commit([["s", live("tools"), [{ callId: "c1", name: "bash", status: "running", taskId: 9 }]]]);
	await tick();
	expect(types.filter((type) => type === "tool_execution_start")).toHaveLength(2);
	await stream.stop();
	// One that was already past its start in the snapshot is not started again either.
	const parked = await streamOf({ conversation: CONVERSATION, entries: [user(1)], docs: { "pi.live": { run: { taskId: 5, inputs: [10], turns: 0 }, tools: [{ callId: "c1", name: "bash", status: "sleeping", taskId: 7 }] } } });
	const later: string[] = [];
	parked.stream.start(async (events) => void later.push(...events.map((event) => event.type)));
	parked.commit([["s", status, "running"]]);
	await tick();
	expect(later).not.toContain("tool_execution_start");
	await parked.stream.stop();
});

it("keeps a tool's sliding output right across commits that each trim and append", async () => {
	const slot = { callId: "c1", name: "bash", status: "running", taskId: 7, output: "0123456789" };
	const { stream, commit } = await streamOf({ conversation: CONVERSATION, entries: [user(1)], docs: { "pi.live": { run: { taskId: 5, inputs: [10], turns: 0 }, tools: [slot] } } });
	const heard = busyListener(stream);
	const output = live("tools", 0, "output");
	commit([["s", live("tools", 0, "details"), { n: 1 }]]);
	await tick();
	commit([["t", output, 8], ["a", output, "abcdefgh"]]);
	commit([["t", output, 6], ["a", output, "ijklmn"]]);
	heard.release();
	await tick();
	let state = reduce(emptyState(), { type: "snapshot", conversationId: 1, snapshot: stream.snapshot, truncated: 0 });
	for (const events of heard.batches) state = reduce(state, { type: "events", conversationId: 1, events });
	expect(state.tools.get("c1")?.output).toBe("efghijklmn");
	await stream.stop();
});

it("sends a whole run's start and end though the run came and went while the listener was busy", async () => {
	const idle = { conversation: CONVERSATION, entries: [user(1), assistant(2, "earlier")], docs: { "pi.live": {}, "pi.usage": { a: 1 } } };
	const failed = await streamOf(idle, { 11: { id: 11, conversationId: 1, status: "unanswered", reason: "model_error", requestId: "r" } });
	let heard = busyListener(failed.stream);
	failed.commit([["s", ["docs", "pi.usage", "a"], 2]]);
	await tick();
	failed.commit([["s", live("run"), { taskId: 8, inputs: [11], turns: 0 }], ["p", ["entries"], 2, 0, [user(3)]]]);
	failed.commit([["d", live("run")], ["s", live("runFailure"), { taskId: 8, inputs: [11], reason: "model_error", detail: "boom" }]]);
	heard.release();
	await tick();
	expect(heard.types()).toEqual(["usage_changed", "message_start", "message_end", "submission", "run_start", "turn_start", "turn_end", "run_end"]);
	expect(heard.batches.flat().filter((event) => event.type === "run_start" || event.type === "run_end")).toEqual([{ type: "run_start", inputs: [11] }, { type: "run_end", inputs: [11] }]);
	await failed.stream.stop();

	const answered = await streamOf(idle, { 11: { id: 11, conversationId: 1, status: "done", requestId: "r" } });
	heard = busyListener(answered.stream);
	answered.commit([["s", ["docs", "pi.usage", "a"], 2]]);
	await tick();
	answered.commit([["s", live("run"), { taskId: 8, inputs: [11], turns: 0 }], ["p", ["entries"], 2, 0, [user(3)]]]);
	answered.commit([["s", live("generation"), { attempt: 1, message: partial("Hi") }]]);
	answered.commit([["d", live("generation")], ["d", live("run")], ["p", ["entries"], 3, 0, [assistant(4, "Hi there")]]]);
	heard.release();
	await tick();
	expect(heard.types()).toEqual(["usage_changed", "message_start", "message_end", "submission", "run_start", "turn_start", "message_start", "message_end", "turn_end", "run_end"]);
	await answered.stream.stop();
});

it("sends a snapshot to a stream that fell too far behind, then goes on from it", async () => {
	const { stream, commit } = await streamOf({ conversation: CONVERSATION, entries: [user(1)], docs: { "pi.live": {}, "pi.usage": { a: 0 } } });
	const heard = busyListener(stream);
	commit([["s", ["docs", "pi.usage", "a"], 1]]);
	await tick();
	for (let n = 0; n <= MAX_PENDING; n++) commit([["s", ["docs", "pi.usage", "a"], n + 2]]);
	commit([["p", ["entries"], 1, 0, [user(2)]]]);
	heard.release();
	await tick();
	// The commits it was behind are dropped for one snapshot of the view then; what came after follows as events.
	expect(heard.batches.map((batch) => batch.map((event) => event.type))).toEqual([["usage_changed"], ["snapshot"], ["message_start", "message_end"]]);
	expect(heard.batches[1][0]).toMatchObject({ type: "snapshot", usage: { a: MAX_PENDING + 2 }, entries: [{ id: 1 }] });
	await stream.stop();
});

it("ends once: stopped, aborted, when its listener throws, and after the last commits when the conversation ends", async () => {
	const first = { conversation: CONVERSATION, entries: [user(1)], docs: { "pi.live": {}, "pi.usage": { a: 0 } } };
	const change = (n: number) => [["s", ["docs", "pi.usage", "a"], n]];

	// Stopped: detached, and nothing is delivered afterwards.
	const stopped = await streamOf(first);
	const seen: unknown[] = [];
	stopped.stream.start(async (events) => void seen.push(events));
	stopped.commit(change(1));
	expect(seen).toEqual([]); // never inline
	expect(await stopped.stream.stop()).toEqual({ kind: "stopped" });
	stopped.commit(change(2));
	await tick();
	expect(seen).toEqual([]);
	expect(stopped.detached()).toBe(1);
	expect(await stopped.stream.closed).toEqual({ kind: "stopped" });

	const abort = new AbortController();
	const aborted = await streamOf(first, {}, { abortSignal: abort.signal } as Context);
	abort.abort();
	expect(await aborted.stream.closed).toEqual({ kind: "aborted" });
	expect(aborted.detached()).toBe(1);

	// A listener that throws ends the stream, which says so.
	const logged = vi.spyOn(console, "error").mockImplementation(() => {});
	const thrown = await streamOf(first);
	thrown.stream.start(async () => {
		throw new Error("listener broke");
	});
	thrown.commit(change(1));
	expect(await thrown.stream.closed).toMatchObject({ kind: "listener_error", error: { message: "listener broke" } });
	expect(logged).toHaveBeenCalledWith(expect.stringContaining("listener broke"));
	expect(thrown.detached()).toBe(1);
	logged.mockRestore();

	// The conversation's own end waits for what is pending.
	const ended = await streamOf(first);
	const heard = busyListener(ended.stream);
	ended.commit(change(1));
	await tick();
	ended.commit(change(2));
	ended.end({ kind: "ended" });
	heard.release();
	expect(await ended.stream.closed).toEqual({ kind: "ended" });
	expect(heard.batches).toHaveLength(2);
});

it("does not scan conversation.entries() on attach or overflow resnapshot, and preserves window metadata", async () => {
	let entryReads = 0;
	let observer: { advance(call: unknown, context: Context): void; end(end: unknown): void } | undefined;
	const compaction = { id: 105, conversationId: 1, kind: "pi.compaction", head: 103, data: { summary: "old" } };
	let view: { conversation: typeof CONVERSATION; before?: number; entries: unknown[]; docs: Record<string, unknown> } = {
		conversation: CONVERSATION,
		before: 100,
		entries: [user(101), user(102), user(103), user(104), compaction, user(106)],
		docs: { "pi.live": {}, "pi.usage": { a: 0 } },
	};
	const harness = {
		conversation: async () => ({
			id: 1,
			entries: async () => {
				entryReads++;
				throw new Error("watchEvents should never scan conversation.entries()");
			},
		}),
		submission: async () => undefined,
		observeConversation: async (_id: unknown, given: typeof observer) => {
			observer = given;
			return { value: view, detach: () => {} };
		},
	};
	const stream = await watchEvents(harness as never, 1 as never, BACKGROUND_CONTEXT);
	expect(entryReads).toBe(0);
	// The window as it is: a compaction is one entry of it, in its place, and what it summarizes stays to be read.
	expect(stream.snapshot.entries.map((e) => e.id)).toEqual([101, 102, 103, 104, 105, 106]);
	expect(stream.snapshot.tail).toBe(106);
	expect(stream.snapshot.before).toBe(100);

	// Overflow resnapshot also uses view.entries directly with zero storage reads.
	const heard = busyListener(stream);
	view = { ...view, docs: { "pi.live": {}, "pi.usage": { a: 1 } } };
	observer!.advance({ kind: "value", value: view, ops: [["s", ["docs", "pi.usage", "a"], 1]], retired: false }, BACKGROUND_CONTEXT);
	await tick();
	for (let n = 0; n <= MAX_PENDING; n++) {
		view = { ...view, before: 200, entries: [user(201), user(202)], docs: { "pi.live": {}, "pi.usage": { a: n + 2 } } };
		observer!.advance({ kind: "value", value: view, ops: [["s", ["docs", "pi.usage", "a"], n + 2]], retired: false }, BACKGROUND_CONTEXT);
	}
	heard.release();
	await tick();
	expect(entryReads).toBe(0);
	const resnap = heard.batches.flat().find((e) => e.type === "snapshot");
	expect(resnap).toMatchObject({ type: "snapshot", tail: 202, before: 200, entries: [{ id: 201 }, { id: 202 }] });
	await stream.stop();
});

it("carries runFailure in snapshots, emits task_failed for restart_limit/interrupted, and renders a durable error row in the transcript", async () => {
	const call = { type: "toolCall", id: "c1", name: "github_api", arguments: { path: "/repos/x" } };
	const failure = { taskId: 42, inputs: [11], reason: "restart_limit", detail: "The generation was interrupted 5 times in its request phase" };
	const { stream, commit } = await streamOf({
		conversation: CONVERSATION,
		entries: [user(1), assistant(2, "Let me check.", [call]), toolResult(3, "c1")],
		docs: { "pi.live": { run: { taskId: 42, inputs: [11], turns: 1 } } },
	});
	const received: AgentEvent[] = [];
	stream.start(async (events) => void received.push(...events));
	commit([["d", live("run")], ["s", live("runFailure"), failure]]);
	await tick();
	expect(received.some((e) => e.type === "task_failed" && e.kind === "pi.generation" && e.message === failure.detail)).toBe(true);
	await stream.stop();

	// Reconnecting after a DO crash receives a fresh snapshot carrying runFailure; the UI renders it durably after tool calls.
	const reconnected = await streamOf({
		conversation: CONVERSATION,
		entries: [user(1), assistant(2, "Let me check.", [call]), toolResult(3, "c1")],
		docs: { "pi.live": { runFailure: failure } },
	});
	expect(reconnected.stream.snapshot.runFailure).toEqual(failure);
	let state = reduce(emptyState(), { type: "snapshot", conversationId: 1, snapshot: reconnected.stream.snapshot, truncated: 0 });
	let rows = transcript(state);
	expect(rows.at(-1)).toMatchObject({ kind: "error", text: "The turn was interrupted before the model finished replying. Send a message to continue." });

	// Starting the next run clears the failure row, and switching chats clears it too.
	state = reduce(state, { type: "events", conversationId: 1, events: [{ type: "run_start", inputs: [12] }] });
	expect(transcript(state).some((r: { kind: string }) => r.kind === "error")).toBe(false);
	state = reduce(state, { type: "snapshot", conversationId: 1, snapshot: reconnected.stream.snapshot, truncated: 0 });
	resetConversation(state);
	expect(state.runFailure).toBeNull();

	// When an assistant entry already carries stopReason: "error" (even if a non-run entry lands after it), don't duplicate
	// the error row (and handle empty errorMessage).
	const withAssistantError = reduce(emptyState(), {
		type: "snapshot",
		conversationId: 1,
		snapshot: {
			entries: [
				user(1),
				{ id: 2, conversationId: 1, kind: "pi.assistant", model: [{ role: "assistant", content: [], usage: {}, stopReason: "error", errorMessage: "", timestamp: 0 }] },
				{ id: 3, conversationId: 1, kind: "pt.job-report", data: { title: "Digest", text: "Morning summary", at: 1 } },
			],
			runFailure: { taskId: 43, inputs: [12], reason: "model_error", detail: "boom" },
			tools: [],
			compactions: [],
			inbox: [],
			agent: {},
			usage: {},
		},
		truncated: 0,
	});
	rows = transcript(withAssistantError);
	expect(rows.filter((r: { kind: string }) => r.kind === "error")).toHaveLength(1);
	expect(rows.find((r: { kind: string }) => r.kind === "error")).toMatchObject({ kind: "error", text: "The model request failed." });

	// An earlier retried provider error in the same turn must not hide a subsequent restart_limit/interrupted crash.
	const afterRetriedError = reduce(emptyState(), {
		type: "snapshot",
		conversationId: 1,
		snapshot: {
			entries: [
				user(1),
				{ id: 2, conversationId: 1, kind: "pi.assistant", model: [{ role: "assistant", content: [], usage: {}, stopReason: "error", errorMessage: "Overloaded", timestamp: 0 }] },
				assistant(3, "Let me check."),
			],
			runFailure: failure,
			tools: [],
			compactions: [],
			inbox: [],
			agent: {},
			usage: {},
		},
		truncated: 0,
	});
	rows = transcript(afterRetriedError);
	expect(rows.map((r: { kind: string; text?: string }) => (r.kind === "error" ? `error:${r.text}` : r.kind))).toEqual([
		"user",
		"error:Overloaded",
		"assistant",
		"error:The turn was interrupted before the model finished replying. Send a message to continue.",
	]);

	// An earlier retried error must not hide a later model_error that writes no assistant entry (such as "Compaction failed: ...").
	const afterCompactionFailure = reduce(emptyState(), {
		type: "snapshot",
		conversationId: 1,
		snapshot: {
			entries: [
				user(1),
				{ id: 2, conversationId: 1, kind: "pi.assistant", model: [{ role: "assistant", content: [], usage: {}, stopReason: "error", errorMessage: "Overloaded", timestamp: 0 }] },
				assistant(3, "step"),
			],
			runFailure: { taskId: 44, inputs: [13], reason: "model_error", detail: "Compaction failed: no credit" },
			tools: [],
			compactions: [],
			inbox: [],
			agent: {},
			usage: {},
		},
		truncated: 0,
	});
	rows = transcript(afterCompactionFailure);
	expect(rows.map((r: { kind: string; text?: string }) => (r.kind === "error" ? `error:${r.text}` : r.kind))).toEqual([
		"user",
		"error:Overloaded",
		"assistant",
		"error:Compaction failed: no credit",
	]);

	// Same when the step after the retried error was a tool call with no assistant text.
	const afterToolOnlyStep = reduce(emptyState(), {
		type: "snapshot",
		conversationId: 1,
		snapshot: {
			entries: [
				user(1),
				{ id: 2, conversationId: 1, kind: "pi.assistant", model: [{ role: "assistant", content: [], usage: {}, stopReason: "error", errorMessage: "Overloaded", timestamp: 0 }] },
				{ id: 3, conversationId: 1, kind: "pi.assistant", model: [{ role: "assistant", content: [call], usage: {}, stopReason: "toolUse", timestamp: 0 }] },
				toolResult(4, "c1"),
			],
			runFailure: { taskId: 45, inputs: [14], reason: "model_error", detail: "Compaction failed: no credit" },
			tools: [],
			compactions: [],
			inbox: [],
			agent: {},
			usage: {},
		},
		truncated: 0,
	});
	rows = transcript(afterToolOnlyStep);
	expect(rows.map((r: { kind: string; text?: string }) => (r.kind === "error" ? `error:${r.text}` : r.kind))).toEqual([
		"user",
		"error:Overloaded",
		"tool",
		"error:Compaction failed: no credit",
	]);

	// pi.user inputs that render as agent-message, report or brief start a new run, so an earlier error must not hide a
	// later model_error (such as "Compaction failed: x") on that run.
	const assistantErr = { id: 2, conversationId: 1, kind: "pi.assistant", model: [{ role: "assistant", content: [], usage: {}, stopReason: "error", errorMessage: "Overloaded", timestamp: 0 }] };
	const compactionFail = { taskId: 46, inputs: [15], reason: "model_error", detail: "Compaction failed: x" };
	const baseSnapshot = { tools: [], compactions: [], inbox: [], agent: {}, usage: {} };

	const afterAgentMessage = reduce(emptyState(), {
		type: "snapshot",
		conversationId: 1,
		snapshot: {
			...baseSnapshot,
			entries: [
				user(1),
				assistantErr,
				{ id: 3, conversationId: 1, kind: "pi.user", model: [{ role: "user", content: "[Message from agent Main (main), not from the user · ref r1]\nCheck the build.", timestamp: 0 }] },
			],
			runFailure: compactionFail,
		},
		truncated: 0,
	});
	expect(transcript(afterAgentMessage).map((r: { kind: string; text?: string }) => (r.kind === "error" ? `error:${r.text}` : r.kind))).toEqual([
		"user",
		"error:Overloaded",
		"agent-message",
		"error:Compaction failed: x",
	]);

	const afterReport = reduce(emptyState(), {
		type: "snapshot",
		conversationId: 1,
		snapshot: {
			...baseSnapshot,
			entries: [
				user(1),
				assistantErr,
				{ id: 3, conversationId: 1, kind: "pi.user", model: [{ role: "user", content: "[Message from agent Scout (a1), not from the user · ref r2]\nDone.", timestamp: 0 }] },
			],
			runFailure: compactionFail,
		},
		truncated: 0,
	});
	expect(transcript(afterReport).map((r: { kind: string; text?: string }) => (r.kind === "error" ? `error:${r.text}` : r.kind))).toEqual([
		"user",
		"error:Overloaded",
		"report",
		"error:Compaction failed: x",
	]);

	const afterBrief = reduce(emptyState(), {
		type: "snapshot",
		conversationId: 1,
		snapshot: {
			...baseSnapshot,
			entries: [
				user(1),
				assistantErr,
				{ id: 3, conversationId: 1, kind: "pi.user", model: [{ role: "user", content: "[pi-term, not the user: the user asked for a brief for their new agent Scout (a1), from Main]\nWrite a brief.", timestamp: 0 }] },
			],
			runFailure: compactionFail,
		},
		truncated: 0,
	});
	expect(transcript(afterBrief).map((r: { kind: string; text?: string }) => (r.kind === "error" ? `error:${r.text}` : r.kind))).toEqual([
		"user",
		"error:Overloaded",
		"brief",
		"error:Compaction failed: x",
	]);

	// By contrast, pt.mention-answer renders as report (in Main) or agent-message (in another chat) without starting a
	// run, so it must still not cause a duplicate error row for the preceding assistant error.
	const mentionAnswer = { id: 3, conversationId: 1, kind: "pt.mention-answer", data: { agentId: "a1", name: "Scout", text: "Handled.", at: 1 } };
	const afterMentionInMain = reduce(emptyState(), {
		type: "snapshot",
		conversationId: 1,
		snapshot: {
			...baseSnapshot,
			entries: [user(1), assistantErr, mentionAnswer],
			runFailure: { taskId: 47, inputs: [16], reason: "model_error", detail: "Overloaded" },
		},
		truncated: 0,
	});
	expect(transcript(afterMentionInMain).map((r: { kind: string; text?: string }) => (r.kind === "error" ? `error:${r.text}` : r.kind))).toEqual([
		"user",
		"error:Overloaded",
		"report",
	]);

	const threadState = reduce(emptyState(), { type: "opened", conversationId: 2, kind: "thread", title: "T" });
	const afterMentionInThread = reduce(threadState, {
		type: "snapshot",
		conversationId: 2,
		snapshot: {
			...baseSnapshot,
			entries: [
				{ ...user(1), conversationId: 2 },
				{ ...assistantErr, conversationId: 2 },
				{ ...mentionAnswer, conversationId: 2 },
			],
			runFailure: { taskId: 48, inputs: [17], reason: "model_error", detail: "Overloaded" },
		},
		truncated: 0,
	});
	expect(transcript(afterMentionInThread).map((r: { kind: string; text?: string }) => (r.kind === "error" ? `error:${r.text}` : r.kind))).toEqual([
		"user",
		"error:Overloaded",
		"agent-message",
	]);
	await reconnected.stream.stop();
});
