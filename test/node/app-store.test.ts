import { beforeEach, expect, it } from "vitest";
import { app } from "../../public/app/store/app.ts";
import { commit, current, flush, notify, receive, resetBridge, same } from "../../public/app/store/conversation.ts";
import type { Frame } from "../../public/app/store/types.ts";

/** Flushes waiting for a frame; run by hand, so a test sees exactly when the view is published. */
let frames: (() => void)[] = [];
const nextFrame = () => {
	const due = frames;
	frames = [];
	for (const run of due) run();
};

beforeEach(() => {
	frames = [];
	// verify: every row the fast path keeps is checked against a full comparison, which throws if it was wrong to.
	resetBridge({ schedule: (run) => frames.push(run), verify: true });
});

const user = (id: number, text: string) => ({ id, kind: "pi.user", model: [{ role: "user", content: text }] });
const reply = (id: number, content: object[]) => ({ id, kind: "pi.assistant", model: [{ role: "assistant", content, provider: "p", model: "m" }] });
const result = (id: number, toolCallId: string, text: string) => ({ id, kind: "pi.tool-result", model: [{ role: "toolResult", toolCallId, toolName: "bash", content: [{ type: "text", text }], isError: false }] });
const snapshot = (entries: object[]): Frame => ({ type: "snapshot", snapshot: { entries, tools: [], agent: {}, usage: { models: {}, tools: {} } }, runners: [], choices: [] });
const events = (...list: object[]): Frame => ({ type: "events", events: list as Frame["events"] });
const update = (...changes: object[]) => events({ type: "message_update", changes });

const chat = [user(1, "hi"), reply(2, [{ type: "text", text: "Hello **there**" }]), reply(3, [{ type: "toolCall", id: "c1", name: "bash", arguments: { command: "ls" } }]), result(4, "c1", "a b")];
const view = () => app.getState().conv;

it("publishes once per frame, however many frames came in it", () => {
	receive(snapshot(chat));
	receive(events({ type: "run_start" }));
	receive(events({ type: "message_start", message: { role: "assistant", content: [] } }));
	expect(frames).toHaveLength(1);
	expect(view().ids).toEqual([]);
	nextFrame();
	expect(view().version).toBe(3);
	expect(view().busy).toBe(true);
	expect(view().ids).toEqual(["1", "2:0", "group:3:0"]);
	// Nothing changed since: a second flush publishes nothing new.
	const shown = view();
	flush();
	expect(view()).toBe(shown);
});

it("a sync commit publishes before it returns", () => {
	receive(snapshot(chat));
	commit((s) => void (s.focus = { kind: "thread", title: "x" }), { sync: true });
	expect(view().focus).toEqual({ kind: "thread", title: "x" });
	expect(view().ids).toHaveLength(3);
});

it("while a reply streams, only its row changes: the others, and the row order, keep their objects", () => {
	receive(snapshot(chat));
	nextFrame();
	const before = view();
	receive(events({ type: "run_start" }, { type: "message_start", message: { role: "assistant", content: [] } }));
	receive(update({ type: "text_start", contentIndex: 0, block: { type: "text", text: "" } }, { type: "text_delta", contentIndex: 0, delta: "Hel" }));
	nextFrame();
	const first = view();
	expect(first.ids).toEqual(["1", "2:0", "group:3:0", "live:0"]);
	for (const id of before.ids) expect(first.items.get(id)).toBe(before.items.get(id));
	const live = first.items.get("live:0");
	expect(live).toMatchObject({ kind: "assistant", text: "Hel", live: true });

	receive(update({ type: "text_delta", contentIndex: 0, delta: "lo" }));
	nextFrame();
	const second = view();
	expect(second.ids).toBe(first.ids);
	for (const id of before.ids) expect(second.items.get(id)).toBe(before.items.get(id));
	expect(second.items.get("live:0")).not.toBe(live);
	expect(second.items.get("live:0")).toMatchObject({ text: "Hello" });
	// The tool group and the meter don't move with a delta.
	expect(second.meter).toBe(first.meter);

	// A frame that changes nothing a row shows keeps every row, the live one too.
	receive({ type: "status" });
	nextFrame();
	expect(view().items.get("live:0")).toBe(second.items.get("live:0"));
	expect(view().ids).toBe(first.ids);
});

it("a tool call's arguments streaming in place reach its row, which never shares an object with the reducer's", () => {
	receive(snapshot(chat));
	receive(events({ type: "run_start" }, { type: "message_start", message: { role: "assistant", content: [] } }));
	receive(update({ type: "toolcall_start", contentIndex: 0, block: { type: "toolCall", id: "c2", name: "bash", arguments: {} } }, { type: "toolcall_delta", contentIndex: 0, path: ["arguments", "command"], delta: "ec" }));
	nextFrame();
	// Right after the settled call, the live one joins its group: a row part settled, part live.
	expect(view().ids).toEqual(["1", "2:0", "group:3:0"]);
	const group = view().items.get("group:3:0");
	expect(group).toMatchObject({ kind: "tools", tools: [{ args: { command: "ls" } }, { id: "live:0", args: { command: "ec" } }] });

	// reduce appends to the same arguments object the row was built from.
	receive(update({ type: "toolcall_delta", contentIndex: 0, path: ["arguments", "command"], delta: "ho" }));
	nextFrame();
	const grown = view().items.get("group:3:0");
	expect(grown).not.toBe(group);
	expect(grown).toMatchObject({ tools: [{}, { args: { command: "echo" } }] });
	expect(group).toMatchObject({ tools: [{}, { args: { command: "ec" } }] });
	expect((grown as { tools: { args: unknown }[] }).tools[1]?.args).not.toBe(current().live?.content[0].arguments);
});

it("a running tool's output and its end change its group's row only", () => {
	receive(snapshot(chat));
	receive(events({ type: "run_start" }));
	receive(events({ type: "entry_appended", entry: reply(5, [{ type: "toolCall", id: "c2", name: "bash", arguments: { command: "make" } }]) }));
	receive(events({ type: "tool_execution_start", toolCallId: "c2", toolName: "bash", args: { command: "make" } }));
	nextFrame();
	const before = view();
	expect(before.ids).toEqual(["1", "2:0", "group:3:0"]);
	const group = before.items.get("group:3:0");

	receive(events({ type: "tool_execution_update", toolCallId: "c2", output: { append: "building" } }));
	nextFrame();
	expect(view().items.get("1")).toBe(before.items.get("1"));
	expect(view().items.get("group:3:0")).not.toBe(group);
	expect(view().items.get("group:3:0")).toMatchObject({ active: true, tools: [{ status: "done" }, { status: "running", output: "building" }] });

	receive(events({ type: "tool_execution_end", toolCallId: "c2", entry: result(6, "c2", "built") }));
	nextFrame();
	expect(view().items.get("1")).toBe(before.items.get("1"));
	expect(view().items.get("group:3:0")).toMatchObject({ active: false, tools: [{ status: "done" }, { status: "done", result: "built" }] });
});

it("a reaction, a reply or new summaries reach the rows they change, and leave the rest", () => {
	receive(snapshot(chat));
	nextFrame();
	const before = view();
	commit((s) => void (s.pendingReactions = [{ key: "r1", entry: 2, emoji: "👍", on: true }]));
	nextFrame();
	expect(view().items.get("2:0")).not.toBe(before.items.get("2:0"));
	expect(view().items.get("2:0")).toMatchObject({ reactions: [{ emoji: "👍", user: true }] });
	expect(view().items.get("1")).toBe(before.items.get("1"));
	expect(view().ids).toBe(before.ids);

	receive({ type: "summaries", list: [{ id: 1, kind: "main", title: "", updatedAt: 1, pinned: false, busy: false }] });
	nextFrame();
	expect(view().items.get("1")).toBe(before.items.get("1"));

	receive(events({ type: "entry_appended", entry: user(7, "again") }));
	nextFrame();
	expect(view().ids).toEqual(["1", "2:0", "group:3:0", "7"]);
	expect(view().items.get("1")).toBe(before.items.get("1"));
});

it("keeps the notices' array until one comes", () => {
	receive(snapshot(chat));
	nextFrame();
	const notices = view().notices;
	receive({ type: "status" });
	nextFrame();
	expect(view().notices).toBe(notices);
	notify("error", "Could not attach a.pdf");
	nextFrame();
	expect(view().notices).not.toBe(notices);
	expect(view().notices.at(-1)).toMatchObject({ level: "error", text: "Could not attach a.pdf" });
});

it("same() is JSON equality for the rows transcript() builds", () => {
	expect(same({ a: 1, b: [1, { c: "x" }] }, { b: [1, { c: "x" }], a: 1 })).toBe(true);
	expect(same({ a: 1, b: undefined }, { a: 1 })).toBe(true);
	expect(same({ a: [1, 2] }, { a: [1, 2, 3] })).toBe(false);
	expect(same({ a: { b: 1 } }, { a: { b: 2 } })).toBe(false);
	expect(same([1], { 0: 1 })).toBe(false);
	expect(same(null, {})).toBe(false);
});

it("distinguishes reconnect history from a new message or streamed delta", () => {
	receive(snapshot([user(1, "hi")]), { sync: true });
	const initial = view().historyVersion;
	receive(events({ type: "entry_appended", entry: user(2, "again") }), { sync: true });
	expect(view().historyVersion).toBe(initial);
	receive(events({ type: "message_start", message: { role: "assistant", content: [] } }), { sync: true });
	receive(update({ type: "text_start", contentIndex: 0, block: { type: "text", text: "" } }, { type: "text_delta", contentIndex: 0, delta: "Hello" }), { sync: true });
	expect(view().historyVersion).toBe(initial);
	receive(snapshot([user(1, "hi"), user(2, "again"), reply(3, [{ type: "text", text: "Hello" }])]), { sync: true });
	expect(view().historyVersion).toBeGreaterThan(initial);
});

it("publishes batched text and thinking updates without rebuilding settled rows", () => {
	receive(snapshot(chat), { sync: true });
	receive(events({ type: "message_start", message: { role: "assistant", content: [{ type: "thinking", thinking: "Plan" }, { type: "text", text: "Hi" }] } }), { sync: true });
	const before = view();
	receive(update({ type: "text_delta", contentIndex: 1, delta: " there" }));
	receive(update({ type: "text_delta", contentIndex: 1, delta: "!" }));
	nextFrame();
	expect(view().structureVersion).toBe(before.structureVersion);
	expect(view().ids).toBe(before.ids);
	expect(view().items.get("live:1")).toMatchObject({ text: "Hi there!" });
	expect(view().last?.text).toBe("Hi there!");
	expect(before.items.get("live:1")).toMatchObject({ text: "Hi" });
	receive(update({ type: "thinking_delta", contentIndex: 0, delta: " more" }), { sync: true });
	expect(view().structureVersion).toBe(before.structureVersion);
	expect(view().items.get("live:0")).toMatchObject({ text: "Plan more" });
	receive({ ...update({ type: "text_delta", contentIndex: 1, delta: "wrong" }), conversationId: 99 }, { sync: true });
	expect(view().items.get("live:1")).toMatchObject({ text: "Hi there!" });
});

it("uses the whole reducer view for new blocks, multiple blocks and commits mixed with deltas", () => {
	receive(snapshot(chat));
	receive(events({ type: "message_start", message: { role: "assistant", content: [{ type: "text", text: "" }, { type: "text", text: "B" }] } }));
	nextFrame();
	const before = view();
	receive(update({ type: "text_delta", contentIndex: 0, delta: "A" }), { sync: true });
	expect(view().ids).not.toBe(before.ids);
	expect(view().items.get("live:0")).toMatchObject({ text: "A" });
	receive(update({ type: "text_delta", contentIndex: 0, delta: "1" }));
	receive(update({ type: "text_delta", contentIndex: 1, delta: "2" }));
	nextFrame();
	expect(view().items.get("live:0")).toMatchObject({ text: "A1" });
	expect(view().items.get("live:1")).toMatchObject({ text: "B2" });
	receive(update({ type: "text_delta", contentIndex: 0, delta: "!" }));
	commit((s) => { s.busy = true; });
	receive(update({ type: "text_delta", contentIndex: 0, delta: "!" }));
	nextFrame();
	expect(view().busy).toBe(true);
	expect(view().items.get("live:0")).toMatchObject({ text: "A1!!" });
});

it("keeps old snapshots immutable across two live blocks and the next complete publication", () => {
	receive(snapshot(chat));
	receive(events({ type: "message_start", message: { role: "assistant", content: [{ type: "thinking", thinking: "A" }, { type: "text", text: "B" }] } }));
	nextFrame();
	const first = view();
	receive(update({ type: "thinking_delta", contentIndex: 0, delta: "1" }), { sync: true });
	const second = view();
	receive(update({ type: "text_delta", contentIndex: 1, delta: "2" }), { sync: true });
	const third = view();
	receive({ type: "status" }, { sync: true });
	expect(view().wordRow).toBeUndefined();
	expect(first.items.get("live:0")).toMatchObject({ text: "A" });
	expect(second.items.get("live:0")).toMatchObject({ text: "A1" });
	expect(second.items.get("live:1")).toMatchObject({ text: "B" });
	expect(third.items.get("live:1")).toMatchObject({ text: "B2" });
	for (const id of third.ids) expect(view().items.get(id)).toBe(third.items.get(id));
});
