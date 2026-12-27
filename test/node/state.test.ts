import { expect, it } from "vitest";
// @ts-expect-error plain JS module shared with the browser
import { addSending, emptyState, forgetSending, lastMessage, MAIN_CONVERSATION, reduce, transcript } from "../../public/app/state.js";

const snapshot = (conversationId: number | undefined, text: string) => ({
	type: "snapshot",
	...(conversationId === undefined ? {} : { conversationId }),
	snapshot: { type: "snapshot", entries: [{ id: 1, kind: "pi.user", model: [{ role: "user", content: text }] }], agent: { model: { provider: "p", modelId: text } } },
	truncated: 0,
	runners: [],
	choices: [],
});
const runStart = (conversationId: number | undefined) => ({ type: "events", ...(conversationId === undefined ? {} : { conversationId }), events: [{ type: "run_start" }] });

it("drops snapshots and events about a conversation it isn't showing, and keeps frames that name none", () => {
	const state = reduce(emptyState(), snapshot(1, "main"));
	reduce(state, snapshot(7, "elsewhere"));
	reduce(state, runStart(7));
	expect(state.agent.model.modelId).toBe("main");
	expect(state.busy).toBe(false);

	// An older server names no conversation: everything it sends is the main chat's.
	reduce(state, runStart(undefined));
	expect(state.busy).toBe(true);
	reduce(state, snapshot(undefined, "older"));
	expect(state.agent.model.modelId).toBe("older");

	// Focused elsewhere, the main chat's frames are the ones dropped.
	state.focusId = 7;
	reduce(state, snapshot(1, "main again"));
	expect(state.agent.model.modelId).toBe("older");
	reduce(state, snapshot(7, "thread"));
	expect(state.agent.model.modelId).toBe("thread");
	expect(state.focusId).toBe(7);
});

it("still takes frames about everything, whatever it shows", () => {
	const state = { ...emptyState(), focusId: 7 };
	reduce(state, { type: "approvals", pending: [{ id: "a" }] });
	reduce(state, { type: "notice", message: "hello" });
	reduce(state, { type: "runners", runners: [{ runnerId: "mac", hostname: "m", online: true, models: [] }] });
	expect(state.approvals).toEqual([{ id: "a" }]);
	expect(state.notices.map((n: { text: string }) => n.text)).toEqual(["hello"]);
	expect(state.runners).toHaveLength(1);
});

it("follows the conversation the server says it opened, and keeps the chat list", () => {
	const state = reduce(emptyState(), snapshot(1, "main"));
	state.pendingReactions = [{ key: "k", entry: 1, emoji: "👍", on: true }];
	const list = [{ id: 7, kind: "thread", title: "Trip", updatedAt: 1, pinned: false, busy: false }];
	reduce(state, { type: "conversations", list });
	expect(state.conversations).toEqual(list);

	// `opened` comes before the new conversation's snapshot, which must not be dropped as another conversation's.
	reduce(state, { type: "opened", conversationId: 7, kind: "thread", title: "Trip" });
	expect(state.focusId).toBe(7);
	expect(state.focus).toEqual({ kind: "thread", title: "Trip" });
	expect(state.pendingReactions).toEqual([]);
	reduce(state, snapshot(7, "thread"));
	expect(state.agent.model.modelId).toBe("thread");
	expect(state.conversations).toEqual(list);
	reduce(state, { type: "conversations", list: [{ ...list[0], title: "Trip to Rome" }] });
	expect(state.focus.title).toBe("Trip to Rome");

	reduce(state, { type: "opened", conversationId: MAIN_CONVERSATION, kind: "main", title: "" });
	reduce(state, snapshot(1, "main again"));
	expect(state.agent.model.modelId).toBe("main again");
	expect(state.focus.kind).toBe("main");
});

const user = (id: number, text: string) => ({ id, kind: "pi.user", model: [{ role: "user", content: text }] });
const events = (...list: unknown[]) => ({ type: "events", conversationId: 1, events: list });
const record = (requestId: string, id: number, status: string, more: object = {}) => ({ type: "submission", record: { id, conversationId: 1, requestId, type: "input", status, ...more } });
const ack = (requestId: string, submissionId: number, status?: string, entry?: number) => ({ type: "ack", conversationId: 1, requestId, submissionId, ...(status && { status }), ...(entry !== undefined && { entry }) });
const snapshotWith = (entries: unknown[], inbox: { id: number; mode: string }[] = []) => {
	const frame = snapshot(1, "hi");
	frame.snapshot.entries.push(...(entries as never[]));
	Object.assign(frame.snapshot, { inbox, run: inbox.length > 0 ? {} : undefined });
	return frame;
};
const shown = (state: unknown) => (transcript(state) as { kind: string; text?: string; sending?: boolean }[]).filter((i) => i.kind === "user").map((i) => `${i.text}${i.sending ? " (sending)" : ""}`);

it("shows a sent message at once, and swaps it for its entry when the server places it", () => {
	const state = reduce(emptyState(), snapshot(1, "hi"));
	addSending(state, { requestId: "r1", conversationId: 1, text: "top assists" });
	expect(shown(state)).toEqual(["hi", "top assists (sending)"]);
	// The ack may come before the events: the copy stays until its submission says it is placed.
	reduce(state, ack("r1", 9));
	expect(shown(state)).toEqual(["hi", "top assists (sending)"]);
	reduce(state, events({ type: "message_end", entry: user(2, "top assists") }, record("r1", 9, "placed", { entry: 2 })));
	expect(shown(state)).toEqual(["hi", "top assists"]);
});

it("keeps a queued message shown until it is placed, and drops one the server refused or never answered", () => {
	const state = reduce(emptyState(), snapshot(1, "hi"));
	addSending(state, { requestId: "r1", conversationId: 1, text: "later" });
	addSending(state, { requestId: "r2", conversationId: 1, text: "bad" });
	reduce(state, events(record("r1", 9, "queued")));
	reduce(state, { type: "error", requestId: "r2", message: "empty message" });
	expect(shown(state)).toEqual(["hi", "later (sending)"]);
	reduce(state, events(record("r1", 9, "unanswered", { reason: "aborted" })));
	expect(state.sending).toEqual([]);
});

it("settles copies by their submission, never by words another device sent", () => {
	const state = reduce(emptyState(), snapshot(1, "hi"));
	// A photo with no words, and a message whose words another device sends too (with more after them).
	addSending(state, { requestId: "r1", conversationId: 1, text: "" }, ["data:image/jpeg;base64,AA"]);
	addSending(state, { requestId: "r2", conversationId: 1, text: "ok" });
	reduce(state, events({ type: "message_end", entry: user(2, "ok") }, { type: "message_end", entry: user(3, "ok\n\nmore") }, record("other", 5, "placed", { entry: 2 })));
	expect(shown(state)).toEqual(["hi", "ok", "ok\n\nmore", " (sending)", "ok (sending)"]);
});

it("keeps a copy the ack says is queued, even when the ack overtakes the events after a snapshot", () => {
	const state = reduce(emptyState(), snapshot(1, "hi"));
	addSending(state, { requestId: "r1", conversationId: 1, text: "queued" });
	reduce(state, snapshotWith([]));
	reduce(state, ack("r1", 9, "queued"));
	reduce(state, events(record("r1", 9, "queued"), { type: "inbox_update", items: [{ id: 9, mode: "followUp" }] }));
	expect(shown(state)).toEqual(["hi", "queued (sending)"]);
});

it("takes a copy the ack says is placed off once its entry is shown, not before", () => {
	const state = reduce(emptyState(), snapshot(1, "hi"));
	addSending(state, { requestId: "r1", conversationId: 1, text: "now" });
	reduce(state, ack("r1", 9, "placed", 2));
	expect(shown(state)).toEqual(["hi", "now (sending)"]);
	reduce(state, events({ type: "message_end", entry: user(2, "now") }));
	expect(shown(state)).toEqual(["hi", "now"]);
	// Never answered (a replay of one stopped meanwhile): it goes at its ack.
	addSending(state, { requestId: "r2", conversationId: 1, text: "stopped" });
	reduce(state, ack("r2", 10, "unanswered"));
	expect(state.sending).toEqual([]);
});

it("checks queued copies against the queue when a snapshot comes (a reconnect, or the chat opened again)", () => {
	const state = reduce(emptyState(), snapshot(1, "hi"));
	addSending(state, { requestId: "queued", conversationId: 1, text: "still queued" });
	addSending(state, { requestId: "aborted", conversationId: 1, text: "aborted elsewhere" });
	addSending(state, { requestId: "placed", conversationId: 1, text: "placed meanwhile" });
	reduce(state, ack("queued", 7, "queued"));
	reduce(state, ack("aborted", 8, "queued"));
	// Another chat opened, and acks for this one still come: the copies wait for it.
	reduce(state, { type: "opened", conversationId: 4, kind: "thread", title: "T" });
	expect(shown(state).filter((text) => text.endsWith("(sending)"))).toEqual([]);
	expect(state.sending).toHaveLength(3);
	reduce(state, { type: "opened", conversationId: 1, kind: "main", title: "" });
	// Meanwhile 8 was aborted (no entry), and the third was placed but its ack lost with the socket.
	reduce(state, snapshotWith([user(2, "placed meanwhile")], [{ id: 7, mode: "followUp" }]));
	expect(shown(state)).toEqual(["hi", "placed meanwhile", "still queued (sending)", "placed meanwhile (sending)"]);
	// Its replay is answered with the submission the server already had, and no events.
	reduce(state, ack("placed", 9, "placed", 2));
	expect(shown(state)).toEqual(["hi", "placed meanwhile", "still queued (sending)"]);
	// Added once, however often it is replayed.
	addSending(state, { requestId: "queued", conversationId: 1, text: "still queued" });
	expect(state.sending).toHaveLength(1);
});

it("forgets the copies of chats that are gone", () => {
	const state = reduce(emptyState(), snapshot(1, "hi"));
	addSending(state, { requestId: "r1", conversationId: 1, text: "main" });
	addSending(state, { requestId: "r2", conversationId: 6, text: "temp" });
	const before = state.sending;
	forgetSending(state, (id: number) => id === 9);
	expect(state.sending).toBe(before);
	forgetSending(state, (id: number) => id === 6);
	expect(state.sending.map((s: { requestId: string }) => s.requestId)).toEqual(["r1"]);
});

it("keeps older entries read since across a snapshot of the same chat, and says when the server holds more", async () => {
	// @ts-expect-error plain JS module shared with the browser
	const { readEarlier } = await import("../../public/app/state.js");
	const entry = (id: number, conversationId = 1) => ({ id, conversationId, kind: "pi.user", model: [{ role: "user", content: `m${id}` }] });
	const frame = (ids: number[], truncated: number, conversationId = 1) => ({ type: "snapshot", conversationId, snapshot: { type: "snapshot", entries: ids.map((id) => entry(id, conversationId)), agent: {} }, truncated, runners: [], choices: [] });
	const state = reduce(emptyState(), frame([50, 51], 49));
	expect(state.earlier).toBe(true);
	readEarlier(state, 1, { entries: [entry(30), entry(40)], more: true });
	expect(state.entries.map((e: { id: number }) => e.id)).toEqual([30, 40, 50, 51]);
	expect(state.earlier).toBe(true);
	// A reconnect's snapshot has only the newest: what was read stays, and there is still more.
	reduce(state, frame([50, 51, 52], 49));
	expect(state.entries.map((e: { id: number }) => e.id)).toEqual([30, 40, 50, 51, 52]);
	expect(state.earlier).toBe(true);
	// The last page: the chat is whole here, also after another snapshot.
	readEarlier(state, 1, { entries: [entry(1), entry(40)], more: false });
	expect(state.entries.map((e: { id: number }) => e.id)).toEqual([1, 30, 40, 50, 51, 52]);
	expect(state.earlier).toBe(false);
	reduce(state, frame([50, 51, 52], 49));
	expect(state.earlier).toBe(false);
	expect(state.entries).toHaveLength(6);
	// A page for a chat no longer shown is dropped; a snapshot that left nothing out has no earlier.
	readEarlier(state, 7, { entries: [entry(0, 7)], more: false });
	expect(state.entries).toHaveLength(6);
	reduce(state, frame([1, 2], 0));
	expect(state.entries.map((e: { id: number }) => e.id)).toEqual([1, 2]);
	expect(state.earlier).toBe(false);
	// Another chat's entries are never kept in front of this one's.
	const other = reduce(emptyState(), frame([50], 49));
	readEarlier(other, 1, { entries: [entry(10)], more: true });
	other.focusId = 7;
	reduce(other, frame([60], 59, 7));
	expect(other.entries.map((e: { id: number }) => e.id)).toEqual([60]);
});

it("shows a compaction in its place, with the messages it summarizes still above it, across a reconnect", async () => {
	// @ts-expect-error plain JS module shared with the browser
	const { readEarlier, transcript } = await import("../../public/app/state.js");
	const said = (id: number) => ({ id, conversationId: 1, kind: "pi.user", model: [{ role: "user", content: `m${id}` }] });
	// The summary (52) is what the model reads in place of everything before 51.
	const compaction = { id: 52, conversationId: 1, kind: "pi.compaction", head: 51, model: [{ role: "user", content: [{ type: "text", text: "The conversation history before this point was compacted" }] }] };
	const frame = (entries: object[]) => ({ type: "snapshot", conversationId: 1, snapshot: { type: "snapshot", entries, agent: {} }, truncated: 10 });
	const shows = (state: unknown) => transcript(state).map((item: { text: string }) => item.text);
	const state = reduce(emptyState(), frame([said(50), said(51)]));
	reduce(state, { type: "events", conversationId: 1, events: [{ type: "message_end", entry: compaction }, { type: "message_end", entry: said(53) }] });
	expect(shows(state)).toEqual(["m50", "m51", "Older context summarized", "m53"]);
	readEarlier(state, 1, { entries: [said(40), said(45)], more: false }, 50);
	reduce(state, frame([said(51), compaction, said(53), said(54)]));
	expect(shows(state)).toEqual(["m40", "m45", "m50", "m51", "Older context summarized", "m53", "m54"]);
	expect(state.earlier).toBe(false);
});

it("knows while a run waits for its context to be compacted, also when it opens the chat then", () => {
	const events = (...list: object[]) => ({ type: "events", conversationId: 1, events: list });
	const state = reduce(emptyState(), snapshot(1, "hi"));
	expect(state.compacting).toEqual([]);
	reduce(state, events({ type: "compaction_start", taskId: 7, reason: "threshold", blocking: true }));
	expect(state.compacting).toEqual([7]);
	expect(state.notices).toEqual([]);
	reduce(state, events({ type: "compaction_end", taskId: 7, reason: "threshold" }));
	expect(state.compacting).toEqual([]);
	reduce(state, { type: "snapshot", conversationId: 1, snapshot: { type: "snapshot", entries: [], agent: {}, run: { inputs: [] }, compactions: [{ taskId: 9, trigger: "threshold", reason: "threshold", blocking: true, attempt: 1 }] }, truncated: 0 });
	expect(state.compacting).toEqual([9]);
});

it("says once that a compaction failed: the run that waited for it ends with its words, in the chat", () => {
	const state = reduce(emptyState(), snapshot(1, "hi"));
	reduce(state, {
		type: "events",
		conversationId: 1,
		events: [
			{ type: "task_failed", taskId: 7, kind: "pi.compaction", message: "Summarization failed: overloaded" },
			{ type: "submission", record: { id: 3, status: "unanswered", reason: "model_error", detail: "Compaction failed: Summarization failed: overloaded" } },
		],
	});
	expect(state.notices).toEqual([]);
	expect(transcript(state).filter((row: { kind: string }) => row.kind === "error")).toMatchObject([{ title: "Couldn't shorten this chat", text: "Compaction failed: Summarization failed: overloaded" }]);
});

it("drops the history held when a snapshot no longer joins onto it, so no gap shows", async () => {
	// @ts-expect-error plain JS module shared with the browser
	const { readEarlier } = await import("../../public/app/state.js");
	const entry = (id: number) => ({ id, conversationId: 1, kind: "pi.user", model: [] });
	const frame = (ids: number[]) => ({ type: "snapshot", conversationId: 1, snapshot: { type: "snapshot", entries: ids.map(entry), agent: {} }, truncated: 40 });
	const state = reduce(emptyState(), frame([50, 51]));
	readEarlier(state, 1, { entries: [entry(40)], more: true });
	// Back after a long while: the snapshot starts at 90; 52–89 aren't held, so 40–51 go, and the server has the rest.
	reduce(state, frame([90, 91]));
	expect(state.entries.map((e: { id: number }) => e.id)).toEqual([90, 91]);
	expect(state.earlier).toBe(true);
});

it("drops a page asked before a reconnect's snapshot moved the chat's oldest entry, so no gap is left", async () => {
	// @ts-expect-error plain JS module shared with the browser
	const { readEarlier } = await import("../../public/app/state.js");
	const entry = (id: number) => ({ id, conversationId: 1, kind: "pi.user", model: [] });
	const frame = (ids: number[]) => ({ type: "snapshot", conversationId: 1, snapshot: { type: "snapshot", entries: ids.map(entry), agent: {} }, truncated: 40 });
	const state = reduce(emptyState(), frame([50, 51]));
	// Asked before 50; meanwhile a reconnect's snapshot starts at 90.
	reduce(state, frame([90, 91]));
	readEarlier(state, 1, { entries: [entry(1), entry(49)], more: false }, 50);
	expect(state.entries.map((e: { id: number }) => e.id)).toEqual([90, 91]);
	expect(state.earlier).toBe(true);
	// Asked from where the chat starts now, it joins.
	readEarlier(state, 1, { entries: [entry(80), entry(89)], more: true }, 90);
	expect(state.entries.map((e: { id: number }) => e.id)).toEqual([80, 89, 90, 91]);
});

it("previews live words across blocks with the same whitespace and ellipsis rules as settled messages", () => {
	for (const parts of [[" a ", "  b"], [" ".repeat(320), "Hello"], ["a".repeat(140), " ".repeat(500)], ["a".repeat(139), "\n".repeat(500), "b"], ["long reply ".repeat(500)]]) {
		const message = { role: "assistant", content: parts.map((text) => ({ type: "text", text })) };
		expect(lastMessage([], message)).toEqual(lastMessage([{ id: 1, kind: "pi.assistant", model: [message] }], null));
	}
});
