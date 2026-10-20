import { describe, expect, it } from "vitest";
// @ts-expect-error plain JS module shared with the browser
import { draftOnOpened, emptyState, focusHash, forgetEnd, isFreshChat, keepAnswer, keepFailedText, keepReady, LEGACY_PENDING_ENDS_KEY, leavesTemp, markUnread, parseRoute, pendingEndKey,previewText, queueEnd, reduce, settleEnd, storeEnd, storedEnds, tempHasMessages, tempLeave, unreadOf, urlFocus } from "../../public/app/state.js";

const known = { views: ["agent", "files", "today", "artifacts", "memory", "usage"], pages: ["settings", "diff"] };
const user = (id: number) => ({ id, kind: "pi.user", model: [{ role: "user", content: "hi" }] });
const last = (entryId: number, from: "user" | "assistant", text = "words") => ({ text, at: 1000 + entryId, from, entryId });
const row = (id: number, l?: ReturnType<typeof last>) => ({ id, kind: id === 1 ? "main" : "thread", title: "", updatedAt: l?.at ?? 0, pinned: id === 1, busy: false, ...(l && { last: l }) });

describe("the temporary chat in the URL", () => {
	it("reads #temp as the temporary chat, and keeps its id out of the hash", () => {
		expect(parseRoute("#temp", known)).toEqual({ kind: "temp" });
		const state = emptyState();
		reduce(state, { type: "opened", conversationId: 42, kind: "temp", title: "" });
		expect(focusHash(state)).toBe("#temp");
	});

	it("names #temp while one is on its way, and the chat's own hash otherwise", () => {
		const state = emptyState();
		state.focusId = 0;
		state.focus = { kind: "temp", title: "" };
		expect(focusHash(state)).toBe("#temp");
		reduce(state, { type: "opened", conversationId: 7, kind: "thread", title: "Trip" });
		expect(focusHash(state)).toBe("#c/7");
		reduce(state, { type: "opened", conversationId: 1, kind: "main", title: "" });
		expect(focusHash(state)).toBe("");
	});

	it("comes back to it from a view: the view keeps the chat, and going back names #temp again", () => {
		const state = emptyState();
		reduce(state, { type: "opened", conversationId: 42, kind: "temp", title: "" });
		expect(leavesTemp(parseRoute("#files", known))).toBe(false);
		expect(leavesTemp(parseRoute("#settings", known))).toBe(false);
		expect(leavesTemp(parseRoute("#temp", known))).toBe(false);
		// Back to the chat: the hash it is given, and the route that hash reads as, are the temporary chat's.
		expect(parseRoute(focusHash(state), known)).toEqual({ kind: "temp" });
	});

	it("leaves it for another chat", () => {
		expect(leavesTemp(parseRoute("", known))).toBe(true);
		expect(leavesTemp(parseRoute("#c/7", known))).toBe(true);
	});

	it("reconnects to it by id within the grace period (the socket's URL names it)", () => {
		expect(urlFocus(42)).toBe(42);
	});
});

describe("leaving a temporary chat", () => {
	it("ends an empty one without asking", () => {
		expect(tempLeave({ messages: false, threads: true, made: true })).toEqual({ ask: false });
	});

	it("asks with Keep it as a chat only where a kept chat would show, and once it is made", () => {
		expect(tempLeave({ messages: true, threads: true, made: true })).toEqual({ ask: true, keep: true });
		expect(tempLeave({ messages: true, threads: false, made: true })).toEqual({ ask: true, keep: false });
		expect(tempLeave({ messages: true, threads: true, made: false })).toEqual({ ask: true, keep: false });
	});

	it("counts a message, a run, a queued message or one sent before it was made", () => {
		const state = emptyState();
		expect(tempHasMessages(state)).toBe(false);
		expect(tempHasMessages(state, 1)).toBe(true);
		expect(tempHasMessages({ ...state, entries: [user(3)] })).toBe(true);
		expect(tempHasMessages({ ...state, busy: true })).toBe(true);
		expect(tempHasMessages({ ...state, inbox: [{ id: 1, mode: "follow_up" }] })).toBe(true);
		expect(tempHasMessages({ ...state, entries: [{ id: 2, kind: "pi.reset" }] })).toBe(false);
	});

	it("is never a new chat to stay in, so New chat leaves it", () => {
		const state = emptyState();
		reduce(state, { type: "opened", conversationId: 42, kind: "temp", title: "" });
		expect(isFreshChat(state, { pendingChat: 0, loaded: 42, opening: false })).toBe(false);
		state.focusId = 0;
		expect(isFreshChat(state, { pendingChat: 0, loaded: undefined, opening: true })).toBe(false);
	});
});

describe("the summaries frame", () => {
	it("is kept across a snapshot, and its rows replace the last frame's", () => {
		const state = emptyState();
		reduce(state, { type: "summaries", list: [row(1, last(5, "user"))] });
		reduce(state, { type: "snapshot", conversationId: 1, snapshot: { entries: [] }, runners: [], choices: [] });
		expect(state.summaries).toHaveLength(1);
		reduce(state, { type: "summaries", list: [row(1), row(7)] });
		expect(state.summaries.map((r: { id: number }) => r.id)).toEqual([1, 7]);
	});

	it("previews the user's own words with You:", () => {
		expect(previewText(last(1, "user", "Plan Lisbon"))).toBe("You: Plan Lisbon");
		expect(previewText(last(2, "assistant", "Day one: Alfama"))).toBe("Day one: Alfama");
		expect(previewText(undefined)).toBe("");
	});
});

describe("unread", () => {
	it("reads what the page opens with", () => {
		const marks = markUnread({}, [row(1, last(9, "assistant")), row(7, last(4, "assistant"))], undefined);
		expect(unreadOf(marks[1], row(1, last(9, "assistant")))).toBe(0);
		expect(unreadOf(marks[7], row(7, last(4, "assistant")))).toBe(0);
	});

	it("counts each reply that comes to a conversation out of sight, once", () => {
		let marks = markUnread({}, [row(1, last(9, "assistant"))], 7);
		marks = markUnread(marks, [row(1, last(12, "assistant"))], 7);
		marks = markUnread(marks, [row(1, last(12, "assistant"))], 7);
		expect(unreadOf(marks[1], row(1, last(12, "assistant")))).toBe(1);
		marks = markUnread(marks, [row(1, last(15, "assistant"))], 7);
		expect(unreadOf(marks[1], row(1, last(15, "assistant")))).toBe(2);
	});

	it("clears when the conversation is in sight", () => {
		let marks = markUnread({}, [row(1, last(9, "assistant"))], undefined);
		marks = markUnread(marks, [row(1, last(12, "assistant"))], undefined);
		marks = markUnread(marks, [row(1, last(12, "assistant"))], 1);
		expect(marks[1]).toEqual({ seen: 12, n: 0 });
		expect(unreadOf(marks[1], row(1, last(12, "assistant")))).toBe(0);
	});

	it("is not unread when the last word is the user's (sent here or on another device)", () => {
		let marks = markUnread({}, [row(1, last(9, "assistant"))], undefined);
		marks = markUnread(marks, [row(1, last(12, "assistant"))], undefined);
		marks = markUnread(marks, [row(1, last(13, "user"))], undefined);
		expect(unreadOf(marks[1], row(1, last(13, "user")))).toBe(0);
		marks = markUnread(marks, [row(1, last(14, "assistant"))], undefined);
		expect(unreadOf(marks[1], row(1, last(14, "assistant")))).toBe(1);
	});

	it("shows one for a reply newer than a mark kept from before a reload, which has no count", () => {
		expect(unreadOf({ seen: 9, n: 0 }, row(1, last(12, "assistant")))).toBe(1);
	});

	it("drops conversations no longer listed (deleted) and starts a new one as read", () => {
		let marks = markUnread({}, [row(1, last(9, "assistant")), row(7, last(4, "assistant"))], undefined);
		marks = markUnread(marks, [row(1, last(9, "assistant")), row(8, last(20, "assistant"))], undefined);
		expect(Object.keys(marks).sort()).toEqual(["1", "8"]);
		expect(unreadOf(marks[8], row(8, last(20, "assistant")))).toBe(0);
	});
});

describe("keeping a temporary chat", () => {
	it("is pressed only with the server there to answer, and says why not offline", () => {
		expect(keepReady({ keep: true, connected: true })).toEqual({ enabled: true });
		expect(keepReady({ keep: true, connected: false })).toEqual({ enabled: false, reason: "Reconnect to keep this chat" });
		expect(keepReady({ keep: false, connected: true })).toEqual({ enabled: false });
	});

	it("is kept only on the server's ack, and stays temporary on its error", () => {
		const keeping = { id: 42, requestId: "k1" };
		// Nothing yet: other frames, other requests, the chat's `opened` as a thread (refocus) settle nothing.
		expect(keepAnswer(keeping, { type: "ack", conversationId: 42, requestId: "other" })).toBeUndefined();
		expect(keepAnswer(keeping, { type: "opened", conversationId: 42, kind: "thread", title: "" })).toBeUndefined();
		expect(keepAnswer(undefined, { type: "ack", conversationId: 42, requestId: "k1" })).toBeUndefined();
		expect(keepAnswer(keeping, { type: "ack", conversationId: 42, requestId: "k1" })).toBe("kept");
		expect(keepAnswer(keeping, { type: "error", requestId: "k1", message: "only a temporary chat can be kept" })).toBe("failed");
	});
});

describe("ending a temporary chat", () => {
	it("is asked once per chat, and kept until the server answers", () => {
		const ends = new Map();
		const end = queueEnd(ends, 42, "e1");
		expect(end).toEqual({ type: "end", conversationId: 42, requestId: "e1" });
		// Asked again (offline twice, say): still the one request.
		expect(queueEnd(ends, 42, "e2")).toBe(end);
		expect([...ends.values()]).toEqual([end]);
		// Other frames, and an error that isn't about the chat being gone, keep it for the next socket.
		expect(settleEnd(ends, { type: "ack", conversationId: 42, requestId: "other" })).toBeUndefined();
		expect(settleEnd(ends, { type: "error", requestId: "e1", message: "storage unavailable" })).toBeUndefined();
		expect(ends.has(42)).toBe(true);
		expect(settleEnd(ends, { type: "ack", conversationId: 42, requestId: "e1" })).toBe(42);
		expect(ends.size).toBe(0);
	});

	it("is settled by an error saying there is nothing left to end", () => {
		const ends = new Map();
		queueEnd(ends, 42, "e1");
		queueEnd(ends, 43, "e2");
		expect(settleEnd(ends, { type: "error", requestId: "e1", message: "only a temporary chat can be ended" })).toBe(42);
		expect(settleEnd(ends, { type: "error", requestId: "e2", message: "unknown conversation" })).toBe(43);
		expect(ends.size).toBe(0);
	});
});

describe("ends kept on this device", () => {
	const now = 1_000_000_000;
	/** localStorage as a tab sees it: one store, shared by every tab on the device. */
	const fakeStorage = (entries: Record<string, string> = {}) => {
		const items = new Map(Object.entries(entries));
		return {
			items,
			get length() {
				return items.size;
			},
			key: (i: number) => [...items.keys()][i] ?? null,
			getItem: (key: string) => items.get(key) ?? null,
			setItem: (key: string, value: string) => void items.set(key, String(value)),
			removeItem: (key: string) => void items.delete(key),
		};
	};
	const ids = (ends: { conversationId: number; requestId: string }[]) => ends.map((end) => [end.conversationId, end.requestId]);

	it("survive a reload: ids and requestIds only, a key each, read back as the messages to send", () => {
		const storage = fakeStorage({ other: "x" });
		storeEnd(storage, queueEnd(new Map(), 42, "e1", now - 5));
		expect(storage.items.get(pendingEndKey(42))).toBe(JSON.stringify({ requestId: "e1", at: now - 5 }));
		expect(pendingEndKey(42)).toBe("pi-term.pending-end.42");
		expect(storedEnds(storage)).toEqual([{ type: "end", conversationId: 42, requestId: "e1", at: now - 5 }]);
		forgetEnd(storage, 42);
		expect(storedEnds(storage)).toEqual([]);
		expect([...storage.items.keys()]).toEqual(["other"]);
	});

	it("aren't written over by another tab adding one at the same time", () => {
		const storage = fakeStorage();
		// Two tabs, both offline, read what is kept, then each ends a different chat.
		const [a, b] = [new Map(), new Map()];
		for (const end of storedEnds(storage)) a.set(end.conversationId, end);
		for (const end of storedEnds(storage)) b.set(end.conversationId, end);
		storeEnd(storage, queueEnd(a, 42, "e1", now));
		storeEnd(storage, queueEnd(b, 43, "e2", now + 1));
		expect(ids(storedEnds(storage))).toEqual([[42, "e1"], [43, "e2"]]);
	});

	it("stay however old, until settled: another device can keep the chat going", () => {
		const storage = fakeStorage();
		storeEnd(storage, { conversationId: 42, requestId: "old", at: now - 30 * 24 * 60 * 60 * 1000 });
		storeEnd(storage, { conversationId: 43, requestId: "new", at: now });
		expect(ids(storedEnds(storage))).toEqual([[42, "old"], [43, "new"]]);
	});

	it("keep every one, however many, until the server answers", () => {
		const storage = fakeStorage();
		for (let i = 0; i < 80; i++) storeEnd(storage, { conversationId: 100 + i, requestId: `e${i}`, at: now - i });
		expect(storedEnds(storage)).toHaveLength(80);
		expect(storage.items.has(pendingEndKey(179))).toBe(true);
	});

	it("take in the earlier single list once, a chat's end already kept staying, and remove it", () => {
		const storage = fakeStorage({
			[LEGACY_PENDING_ENDS_KEY]: JSON.stringify([
				{ conversationId: 42, requestId: "e1", at: now },
				{ conversationId: 43, requestId: "e2", at: now + 1 },
				{ conversationId: "44", requestId: "e3", at: now },
			]),
			[pendingEndKey(43)]: JSON.stringify({ requestId: "kept", at: now + 2 }),
		});
		expect(ids(storedEnds(storage))).toEqual([[42, "e1"], [43, "kept"]]);
		expect(storage.items.has(LEGACY_PENDING_ENDS_KEY)).toBe(false);
		expect([...storage.items.keys()].sort()).toEqual([pendingEndKey(42), pendingEndKey(43)]);
		// Malformed, it goes all the same.
		const bad = fakeStorage({ [LEGACY_PENDING_ENDS_KEY]: "not json" });
		expect(storedEnds(bad)).toEqual([]);
		expect(bad.items.size).toBe(0);
	});

	it("drop anything malformed", () => {
		const storage = fakeStorage({
			[pendingEndKey(42)]: "not json",
			[pendingEndKey(43)]: JSON.stringify({ requestId: "", at: now }),
			[pendingEndKey(44)]: JSON.stringify({ requestId: "e" }),
			"pi-term.pending-end.x": JSON.stringify({ requestId: "e", at: now }),
			"pi-term.pending-end.07": JSON.stringify({ requestId: "e", at: now }),
			"pi-term.pending-end.-1": JSON.stringify({ requestId: "e", at: now }),
			[pendingEndKey(45)]: JSON.stringify({ requestId: "e5", at: now }),
		});
		expect(ids(storedEnds(storage))).toEqual([[45, "e5"]]);
		expect([...storage.items.keys()]).toEqual([pendingEndKey(45)]);
	});
});

describe("a keep refused", () => {
	it("says the chat is still temporary only when the server didn't say it no longer is one", () => {
		expect(keepFailedText("couldn't index its words")).toBe("Couldn't keep this chat: couldn't index its words. It's still temporary.");
		expect(keepFailedText(undefined)).toBe("Couldn't keep this chat: the server refused. It's still temporary.");
		// Kept or ended meanwhile, on another device.
		expect(keepFailedText("only a temporary chat can be kept")).toBe("Couldn't keep this chat: only a temporary chat can be kept.");
	});
});

describe("the draft when the server shows another chat", () => {
	const PENDING = 0;
	const at = (focusId: number, kind: string) => ({ focusId, focus: { kind, title: "" } });

	it("discards a temporary chat's draft when it ended meanwhile, instead of carrying it into Main", () => {
		// Offline past the grace period: on reconnecting the server shows Main.
		expect(draftOnOpened(at(42, "temp"), { type: "opened", kind: "main", title: "" }, PENDING)).toBe("discard");
		expect(draftOnOpened(at(42, "temp"), { type: "opened", conversationId: 1, kind: "main", title: "" }, PENDING)).toBe("discard");
		// One still on its way, not made.
		expect(draftOnOpened(at(PENDING, "temp"), { type: "opened", conversationId: 1, kind: "main", title: "" }, PENDING)).toBe("discard");
	});

	it("keeps it for the temporary chat made, or kept as a thread", () => {
		expect(draftOnOpened(at(PENDING, "temp"), { type: "opened", conversationId: 42, kind: "temp", title: "" }, PENDING)).toBe("keep");
		expect(draftOnOpened(at(42, "temp"), { type: "opened", conversationId: 42, kind: "thread", title: "" }, PENDING)).toBe("keep");
	});

	it("still carries a deleted thread's draft along, and swaps otherwise", () => {
		expect(draftOnOpened(at(7, "thread"), { type: "opened", conversationId: 1, kind: "main", title: "" }, PENDING)).toBe("carry");
		expect(draftOnOpened(at(PENDING, "thread"), { type: "opened", conversationId: 9, kind: "thread", title: "" }, PENDING)).toBe("keep");
		expect(draftOnOpened(at(PENDING, "thread"), { type: "opened", conversationId: 1, kind: "main", title: "" }, PENDING)).toBe("swap");
	});
});
