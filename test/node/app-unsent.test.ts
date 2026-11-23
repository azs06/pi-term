import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { app, newDraft, patch } from "../../public/app/store/app.ts";
import { publishOutbox, send } from "../../public/app/store/connection.ts";
import { commit, current, resetBridge } from "../../public/app/store/conversation.ts";
import { releaseHeld } from "../../public/app/store/chat.ts";
import { PENDING_CHAT, protocol } from "../../public/app/store/protocol.ts";
import type { Draft } from "../../public/app/store/types.ts";
import {
	DRAFT_MAX_AGE_MS,
	DRAFT_PREFIX,
	type DraftRecord,
	draftRecord,
	goneDrafts,
	keepUnsent,
	keptElsewhere,
	LISTED_THREADS,
	MAX_DRAFTS,
	OUTBOX_MAX_AGE_MS,
	OUTBOX_PREFIX,
	pruneDrafts,
	readDrafts,
	readOutbox,
	resetUnsent,
	restoreUnsent,
	type SentRecord,
	writeDrafts,
	writeOutbox,
} from "../../public/app/store/unsent.ts";
import { submit } from "../../public/app/ui/composer/compose.ts";

/** localStorage as a page has it: string values, enumerable keys. Every key set is logged; `refuse` makes it full. */
class MemoryStorage implements Storage {
	readonly items = new Map<string, string>();
	readonly writes: string[] = [];
	refuse = false;
	get length(): number {
		return this.items.size;
	}
	key(index: number): string | null {
		return [...this.items.keys()][index] ?? null;
	}
	getItem(key: string): string | null {
		return this.items.get(key) ?? null;
	}
	setItem(key: string, value: string): void {
		if (this.refuse) throw new Error("QuotaExceededError");
		this.writes.push(key);
		this.items.set(key, String(value));
	}
	removeItem(key: string): void {
		this.items.delete(key);
	}
	clear(): void {
		this.items.clear();
	}
}

let storage: MemoryStorage;
const photo = { url: "data:image/jpeg;base64,AAAA", mimeType: "image/jpeg", data: "AAAA" };
const file = { id: "f1", name: "notes.pdf", size: 2048 };
const draftOf = (change: Partial<Draft>): Draft => ({ ...newDraft(), ...change });
const kept = (key: string) => JSON.parse(storage.getItem(key) ?? "null");

/** A new page: what the last one held in memory is gone, only the device's storage is left. */
function reload(): void {
	resetUnsent();
	resetBridge({ schedule: () => {} });
	protocol.outbox.clear();
	protocol.drafts.clear();
	protocol.heldForChat.clear();
	protocol.temp = undefined;
	patch("composer", { draft: newDraft() });
	patch("session", { unsent: 0 });
	patch("ui", { toast: undefined });
}

beforeEach(() => {
	storage = new MemoryStorage();
	vi.stubGlobal("localStorage", storage);
	reload();
});

afterEach(() => {
	vi.unstubAllGlobals();
});

it("keeps a draft's words, tags and uploaded files, and only counts its photos", () => {
	const mention = { kind: "agent" as const, id: "w", label: "Writer" };
	const record = draftRecord(draftOf({ text: "hi @Writer", photos: [photo], attachments: [file], mentions: [mention], busy: 1, request: "r" }), "thread");
	expect(record).toEqual({ text: "hi @Writer", mentions: [mention], attachments: [file], photos: 1, kind: "thread" });
	// Nothing in it: nothing kept. A pasted log over the limit stays on the page only.
	expect(draftRecord(draftOf({ text: "  \n" }))).toBeUndefined();
	expect(draftRecord(draftOf({ text: "x".repeat(50_001) }))).toBeUndefined();

	const written = new Map<number, DraftRecord>();
	writeDrafts(storage, new Map([[7, record!]]), written, 1000);
	const raw = storage.getItem(`${DRAFT_PREFIX}7`) ?? "";
	// No photo data and nothing of the upload in flight reaches the device.
	expect(raw).not.toContain("AAAA");
	expect(raw).not.toContain("busy");
	expect(readDrafts(storage, 2000).get(7)).toEqual({ ...record, at: 1000 });
});

it("rewrites only a draft that changed, and removes only keys this page wrote", () => {
	const written = new Map<number, DraftRecord>();
	writeDrafts(storage, new Map([[7, { text: "a" }]]), written, 1000);
	// Another tab's draft, which this page never held.
	storage.setItem(`${DRAFT_PREFIX}9`, JSON.stringify({ text: "theirs", at: 1500 }));
	writeDrafts(storage, new Map([[7, { text: "a" }]]), written, 2000);
	expect(kept(`${DRAFT_PREFIX}7`).at).toBe(1000);
	writeDrafts(storage, new Map([[7, { text: "ab" }]]), written, 3000);
	expect(kept(`${DRAFT_PREFIX}7`)).toEqual({ text: "ab", at: 3000 });
	// Sent: this page's key goes, the other tab's stays.
	writeDrafts(storage, new Map(), written, 4000);
	expect(storage.getItem(`${DRAFT_PREFIX}7`)).toBeNull();
	expect(kept(`${DRAFT_PREFIX}9`).text).toBe("theirs");
});

it("drops drafts that are malformed, too old, or past the number kept", () => {
	const now = DRAFT_MAX_AGE_MS * 2;
	for (let i = 0; i < MAX_DRAFTS + 3; i++) storage.setItem(`${DRAFT_PREFIX}${100 + i}`, JSON.stringify({ text: `d${i}`, at: now - 1000 + i }));
	storage.setItem(`${DRAFT_PREFIX}5`, JSON.stringify({ text: "old", at: now - DRAFT_MAX_AGE_MS - 1 }));
	storage.setItem(`${DRAFT_PREFIX}6`, "{not json");
	storage.setItem(`${DRAFT_PREFIX}x`, JSON.stringify({ text: "no id", at: now }));
	const drafts = readDrafts(storage, now);
	expect(drafts.size).toBe(MAX_DRAFTS);
	// The ones changed last stay; the three oldest go, from the device too.
	expect(drafts.has(100)).toBe(false);
	expect(drafts.has(100 + MAX_DRAFTS + 2)).toBe(true);
	expect(storage.getItem(`${DRAFT_PREFIX}100`)).toBeNull();
	for (const key of ["5", "6", "x"]) expect(storage.getItem(`${DRAFT_PREFIX}${key}`)).toBeNull();
});

it("knows a deleted thread or agent's chat by the summaries, and leaves a session's alone", () => {
	const kinds = new Map([
		[5, "thread"],
		[6, "agent"],
		[7, "session"],
		[8, "thread"],
	]);
	const list = [
		{ id: 1, kind: "main" as const },
		{ id: 8, kind: "thread" as const },
	];
	expect(goneDrafts([1, PENDING_CHAT, 5, 6, 7, 8, 9], kinds, list, 1)).toEqual([5, 6]);
	// The chat shown isn't dropped: its `opened` follows it if it went.
	expect(goneDrafts([5], kinds, list, 5)).toEqual([]);
	// A list cut at its limit may not name an older thread: only agents' chats are judged then.
	const full = Array.from({ length: LISTED_THREADS }, (_, i) => ({ id: 1000 + i, kind: "thread" as const }));
	expect(goneDrafts([5, 6], kinds, full, 1)).toEqual([6]);
});

it("brings the drafts back after a reload: the chat shown's in the composer, the rest put away", () => {
	patch("composer", { draft: draftOf({ text: "for Main", photos: [photo] }) });
	protocol.drafts.set(7, draftOf({ text: "for the thread", attachments: [file] }));
	keepUnsent();
	reload();
	restoreUnsent();
	const composer = app.getState().composer.draft;
	expect(composer).toMatchObject({ text: "for Main", photos: [], attachments: [] });
	expect(protocol.drafts.get(7)).toMatchObject({ text: "for the thread", attachments: [file], photos: [] });
	// Each with a key of its own (a file uploading lands by key).
	expect(protocol.drafts.get(7)?.key).not.toBe(composer.key);
	expect(app.getState().ui.toast?.text).toMatch(/Photos in an unsent draft aren't kept/);
});

it("drops a deleted thread's kept draft when the summaries no longer list it", () => {
	commit((s) => void (s.summaries = [{ id: 1, kind: "main", title: "", updatedAt: 1, pinned: false, busy: false }, { id: 7, kind: "thread", title: "T", updatedAt: 1, pinned: false, busy: false }]));
	protocol.drafts.set(7, draftOf({ text: "kept" }));
	keepUnsent();
	expect(storage.getItem(`${DRAFT_PREFIX}7`)).not.toBeNull();
	commit((s) => void (s.summaries = [{ id: 1, kind: "main", title: "", updatedAt: 1, pinned: false, busy: false }]));
	pruneDrafts();
	expect(protocol.drafts.has(7)).toBe(false);
	expect(storage.getItem(`${DRAFT_PREFIX}7`)).toBeNull();
});

it("never takes a chat for a deleted thread on openChat's guess alone (a coding session shows as a thread until its opened)", () => {
	commit((s) => {
		s.focusId = 9;
		s.focus = { kind: "thread", title: "" };
	});
	patch("composer", { draft: draftOf({ text: "in the session" }) });
	keepUnsent();
	// Left for Main; the summaries never list a session.
	protocol.drafts.set(9, app.getState().composer.draft);
	commit((s) => {
		s.focusId = 1;
		s.focus = { kind: "main", title: "" };
	});
	patch("composer", { draft: newDraft() });
	commit((s) => void (s.summaries = [{ id: 1, kind: "main", title: "", updatedAt: 1, pinned: false, busy: false }]));
	pruneDrafts();
	expect(protocol.drafts.get(9)?.text).toBe("in the session");
	keepUnsent();
	expect(kept(`${DRAFT_PREFIX}9`).text).toBe("in the session");
});

it("keeps nothing of the temporary chat: its draft or what is sent to it", () => {
	commit((s) => {
		s.focusId = 42;
		s.focus = { kind: "temp", title: "" };
	});
	protocol.temp = { request: "r", id: 42, from: 1 };
	patch("composer", { draft: draftOf({ text: "private" }) });
	send({ type: "submit", text: "private too", requestId: "t1" });
	expect(protocol.outbox.get("t1")?.conversationId).toBe(42);
	keepUnsent();
	expect([...storage.items.keys()]).toEqual([]);
});

it("keeps a message sent to a new chat not made yet as New chat's draft, never to send unasked", () => {
	commit((s) => {
		s.focusId = PENDING_CHAT;
		s.focus = { kind: "thread", title: "" };
	});
	protocol.lastOpen = "open-1";
	patch("composer", { draft: draftOf({ text: "hello new chat" }) });
	submit(false);
	expect(protocol.heldForChat.get("open-1")).toHaveLength(1);
	keepUnsent();
	expect(kept(`${DRAFT_PREFIX}${PENDING_CHAT}`).text).toBe("hello new chat");
	expect([...storage.items.keys()].some((k) => k.startsWith(OUTBOX_PREFIX))).toBe(false);
});

it("keeps a message until its ack, and replays it after a reload with the same requestId", () => {
	patch("composer", { draft: draftOf({ text: "while offline", mentions: [] }) });
	submit(false);
	const [requestId] = [...protocol.outbox.keys()];
	// Kept before the composer emptied, and the emptied draft isn't brought back beside it.
	expect(kept(`${OUTBOX_PREFIX}${requestId}`).message).toMatchObject({ type: "submit", text: "while offline", conversationId: 1, requestId });
	keepUnsent();
	expect(storage.getItem(`${DRAFT_PREFIX}1`)).toBeNull();

	reload();
	restoreUnsent();
	expect([...protocol.outbox.values()]).toEqual([expect.objectContaining({ type: "submit", text: "while offline", conversationId: 1, requestId, steer: false })]);
	expect(app.getState().session.unsent).toBe(1);
	expect(app.getState().composer.draft.text).toBe("");
	expect(app.getState().ui.toast).toBeUndefined();
	// Shown in the chat again until the server places it.
	expect(current().sending).toEqual([{ requestId, conversationId: 1, text: "while offline", images: [] }]);

	// The ack (store/connection.ts onFrame): out of the outbox, off the device.
	protocol.outbox.delete(requestId!);
	publishOutbox();
	expect(storage.getItem(`${OUTBOX_PREFIX}${requestId}`)).toBeNull();
});

it("writes each message once, oldest first, and removes what was acknowledged", () => {
	const written = new Map<string, SentRecord>();
	const outbox = new Map([
		["a", { type: "submit", text: "one", requestId: "a", conversationId: 1 }],
		["b", { type: "react", requestId: "b", conversationId: 1 }],
		["c", { type: "submit", text: "two", requestId: "c", conversationId: 7, images: [{ data: "AAAA", mimeType: "image/jpeg" }] }],
	]);
	writeOutbox(storage, outbox, written, undefined, 1000);
	// Only submits; photos counted, never written.
	expect(storage.getItem(`${OUTBOX_PREFIX}b`)).toBeNull();
	expect(kept(`${OUTBOX_PREFIX}c`)).toEqual({ message: { type: "submit", text: "two", requestId: "c", conversationId: 7 }, at: 1000, seq: 2, photos: 1 });
	writeOutbox(storage, outbox, written, undefined, 2000);
	expect(kept(`${OUTBOX_PREFIX}a`).at).toBe(1000);
	outbox.delete("a");
	writeOutbox(storage, outbox, written, undefined, 3000);
	expect(storage.getItem(`${OUTBOX_PREFIX}a`)).toBeNull();
	// The message with photos is never replayed without them.
	expect(readOutbox(storage, 3000)).toEqual({ replay: [], back: [expect.objectContaining({ photos: 1, why: "photos" })] });
});

it("doesn't send a message kept over a day: it goes back to its chat's draft, saying so", () => {
	const now = Date.now();
	const old = (requestId: string, conversationId: number, text: string, at: number, photos?: number) =>
		storage.setItem(`${OUTBOX_PREFIX}${requestId}`, JSON.stringify({ message: { type: "submit", text, requestId, conversationId, steer: false }, at, ...(photos && { photos }) }));
	old("fresh", 1, "recent", now - 60_000);
	old("stale", 7, "from yesterday", now - OUTBOX_MAX_AGE_MS - 1);
	old("pics", 1, "look at this", now - 60_000, 2);
	storage.setItem(`${DRAFT_PREFIX}7`, JSON.stringify({ text: "typed since", at: now - 1000 }));
	storage.setItem(`${OUTBOX_PREFIX}junk`, "{");
	restoreUnsent(now);
	expect([...protocol.outbox.keys()]).toEqual(["fresh"]);
	expect(protocol.drafts.get(7)?.text).toBe("typed since\n\nfrom yesterday");
	expect(app.getState().composer.draft.text).toBe("look at this");
	const toast = app.getState().ui.toast?.text ?? "";
	expect(toast).toMatch(/A message sent over a day ago/);
	expect(toast).toMatch(/A message with photos may not have gone/);
	// Taken in: a second reload doesn't count them again, and the drafts they went into are kept.
	expect([...storage.items.keys()].filter((k) => k.startsWith(OUTBOX_PREFIX))).toEqual([`${OUTBOX_PREFIX}fresh`]);
	expect(kept(`${DRAFT_PREFIX}7`).text).toBe("typed since\n\nfrom yesterday");
	expect(kept(`${DRAFT_PREFIX}1`).text).toBe("look at this");
});

it("works as before when localStorage throws, or can't even be reached", () => {
	const refusing = { get length(): number { throw new Error("blocked"); }, key() { throw new Error("blocked"); }, getItem() { throw new Error("blocked"); }, setItem() { throw new Error("blocked"); }, removeItem() { throw new Error("blocked"); }, clear() {} };
	vi.stubGlobal("localStorage", refusing);
	restoreUnsent();
	patch("composer", { draft: draftOf({ text: "still sends" }) });
	submit(false);
	expect(protocol.outbox.size).toBe(1);
	expect(app.getState().composer.draft.text).toBe("");
	expect(() => keepUnsent()).not.toThrow();

	// Full: setItem alone refuses. Nothing is counted as written, so it is tried again once there is room.
	vi.stubGlobal("localStorage", Object.assign(new MemoryStorage(), { setItem() { throw new Error("QuotaExceededError"); } }));
	expect(() => keepUnsent()).not.toThrow();
	vi.stubGlobal("localStorage", storage);
	keepUnsent();
	expect([...storage.items.keys()].filter((k) => k.startsWith(OUTBOX_PREFIX))).toHaveLength(1);

	vi.unstubAllGlobals();
	Object.defineProperty(globalThis, "localStorage", { configurable: true, get() { throw new Error("SecurityError"); } });
	try {
		reload();
		expect(() => restoreUnsent()).not.toThrow();
		patch("composer", { draft: draftOf({ text: "and again" }) });
		submit(false);
		expect(protocol.outbox.size).toBe(1);
	} finally {
		delete (globalThis as { localStorage?: unknown }).localStorage;
	}
});

it("never writes a message sent to a temporary chat on its `opened`, before trackTemp would have learnt its id", () => {
	commit((s) => {
		s.focusId = PENDING_CHAT;
		s.focus = { kind: "temp", title: "" };
	});
	protocol.temp = { request: "temp-open", from: 1 };
	protocol.lastOpen = "temp-open";
	patch("composer", { draft: draftOf({ text: "private, typed at once" }) });
	submit(false);
	expect(protocol.heldForChat.get("temp-open")).toHaveLength(1);
	// Nothing to show while the chat isn't made: no id to name it by.
	expect(current().sending).toEqual([]);
	keepUnsent();
	releaseHeld({ type: "opened", kind: "temp", conversationId: 42, requestId: "temp-open" });
	expect(protocol.outbox.size).toBe(1);
	expect([...protocol.outbox.values()][0]?.conversationId).toBe(42);
	// Shown in the new chat as it is sent there.
	expect(current().sending).toEqual([expect.objectContaining({ conversationId: 42, text: "private, typed at once" })]);
	// Not even for a moment: nothing of it was ever set.
	expect(storage.writes.filter((k) => k.startsWith(OUTBOX_PREFIX))).toEqual([]);
	expect(storage.writes.some((k) => storage.getItem(k)?.includes("private"))).toBe(false);
});

it("removes the version written before when the storage refuses a rewrite, so a sent draft can't come back", () => {
	const written = new Map<number, DraftRecord>();
	writeDrafts(storage, new Map([[7, { text: "abc" }]]), written, 1000);
	storage.refuse = true;
	writeDrafts(storage, new Map([[7, { text: "abcdef" }]]), written, 2000);
	expect(storage.getItem(`${DRAFT_PREFIX}7`)).toBeNull();
	storage.refuse = false;
	// Sent: nothing of it is left to restore.
	writeDrafts(storage, new Map(), written, 3000);
	expect(readDrafts(storage, 4000).size).toBe(0);
});

it("doesn't replay a bare approval after a reload: it would approve whatever proposal waits by then", () => {
	const now = Date.now();
	for (const [requestId, text] of [
		["ok", "approve."],
		["words", "approve the plan for the trip, but drop day two"],
	])
		storage.setItem(`${OUTBOX_PREFIX}${requestId}`, JSON.stringify({ message: { type: "submit", text, requestId, conversationId: 1, steer: false }, at: now - 1000 }));
	restoreUnsent(now);
	expect([...protocol.outbox.keys()]).toEqual(["words"]);
	expect(app.getState().composer.draft.text).toBe("approve.");
	expect(app.getState().ui.toast?.text).toMatch(/An approval that hadn't reached PiTerm wasn't sent again/);
});

it("replays a kept steer queued: a reload later, the run it was for is long over", () => {
	const now = Date.now();
	storage.setItem(`${OUTBOX_PREFIX}s1`, JSON.stringify({ message: { type: "submit", text: "also check the logs", requestId: "s1", conversationId: 1, steer: true }, at: now - 1000 }));
	restoreUnsent(now);
	expect(protocol.outbox.get("s1")).toMatchObject({ text: "also check the logs", steer: false });
});

it("drops records stamped far ahead of the clock or of the wrong shape, and keeps only the well-formed parts of a draft", () => {
	const now = Date.now();
	storage.setItem(`${DRAFT_PREFIX}5`, JSON.stringify({ text: "from the future", at: 1e15 }));
	storage.setItem(`${DRAFT_PREFIX}6`, JSON.stringify({ text: "odd parts", mentions: "x", attachments: 5, photos: "2", kind: 3, at: now }));
	storage.setItem(`${DRAFT_PREFIX}7`, JSON.stringify({ text: "bad items", mentions: [null, 4, { kind: "agent", id: "w", label: "Writer" }], attachments: [{ id: 1 }, file], at: now }));
	storage.setItem(`${DRAFT_PREFIX}8`, JSON.stringify("just a string"));
	storage.setItem(`${DRAFT_PREFIX}9`, JSON.stringify({ text: "an hour ahead is a clock's drift", at: now + 3_600_000 }));
	const drafts = readDrafts(storage, now);
	expect([...drafts.keys()].sort()).toEqual([6, 7, 9]);
	expect(drafts.get(6)).toEqual({ text: "odd parts", at: now });
	expect(drafts.get(7)).toEqual({ text: "bad items", mentions: [{ kind: "agent", id: "w", label: "Writer" }], attachments: [file], at: now });
	for (const id of [5, 8]) expect(storage.getItem(`${DRAFT_PREFIX}${id}`)).toBeNull();

	const message = (requestId: string, change: object = {}) => ({ type: "submit", text: "hi", requestId, conversationId: 1, ...change });
	storage.setItem(`${OUTBOX_PREFIX}a`, JSON.stringify({ message: message("a"), at: 1e15 }));
	storage.setItem(`${OUTBOX_PREFIX}b`, JSON.stringify({ message: "x", at: now }));
	storage.setItem(`${OUTBOX_PREFIX}c`, JSON.stringify({ message: message("c", { conversationId: "1" }), at: now }));
	storage.setItem(`${OUTBOX_PREFIX}d`, JSON.stringify({ message: message("other"), at: now }));
	storage.setItem(`${OUTBOX_PREFIX}e`, JSON.stringify({ message: message("e", { text: 5 }), at: now }));
	storage.setItem(`${OUTBOX_PREFIX}f`, JSON.stringify({ message: message("f"), at: "now" }));
	expect(readOutbox(storage, now)).toEqual({ replay: [], back: [] });
	expect([...storage.items.keys()].filter((k) => k.startsWith(OUTBOX_PREFIX))).toEqual([]);
});

it("replays messages kept in the same millisecond in the order they were sent, whatever the keys' order", () => {
	const now = Date.now();
	const at = now - 1000;
	storage.setItem(`${OUTBOX_PREFIX}second`, JSON.stringify({ message: { type: "submit", text: "2", requestId: "second", conversationId: 1 }, at, seq: 2 }));
	storage.setItem(`${OUTBOX_PREFIX}first`, JSON.stringify({ message: { type: "submit", text: "1", requestId: "first", conversationId: 1 }, at, seq: 1 }));
	expect(readOutbox(storage, now).replay.map((r) => r.message.requestId)).toEqual(["first", "second"]);
	// A page numbers what it keeps, on from what it has already written.
	const written = new Map<string, SentRecord>();
	const outbox = new Map([
		["x", { type: "submit", text: "x", requestId: "x", conversationId: 1 }],
		["y", { type: "submit", text: "y", requestId: "y", conversationId: 1 }],
	]);
	writeOutbox(storage, outbox, written, undefined, at);
	expect([kept(`${OUTBOX_PREFIX}x`).seq, kept(`${OUTBOX_PREFIX}y`).seq]).toEqual([1, 2]);
});

it("writes back a key another tab removed while this page still holds it", () => {
	protocol.drafts.set(7, draftOf({ text: "mine" }));
	send({ type: "submit", text: "queued", requestId: "q1", conversationId: 1 });
	keepUnsent();
	// Another tab that took both in at load sent that draft, and had that message's ack.
	storage.removeItem(`${DRAFT_PREFIX}7`);
	keptElsewhere(`${DRAFT_PREFIX}7`, null);
	storage.removeItem(`${OUTBOX_PREFIX}q1`);
	keptElsewhere(`${OUTBOX_PREFIX}q1`, null);
	expect(kept(`${DRAFT_PREFIX}7`).text).toBe("mine");
	expect(kept(`${OUTBOX_PREFIX}q1`).message.text).toBe("queued");
	// Acknowledged here as well: not written back once more.
	protocol.outbox.delete("q1");
	publishOutbox();
	keptElsewhere(`${OUTBOX_PREFIX}q1`, null);
	expect(storage.getItem(`${OUTBOX_PREFIX}q1`)).toBeNull();
	// A key this page never wrote is none of its business.
	keptElsewhere(`${DRAFT_PREFIX}9`, null);
	expect(storage.getItem(`${DRAFT_PREFIX}9`)).toBeNull();
});
