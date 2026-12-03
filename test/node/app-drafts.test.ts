import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/*
 * store/drafts.ts: each chat's draft handed between the user's devices. The socket is stubbed: what the page sends is
 * recorded, and frames are given to it by hand, as the server would send them.
 */

const wire = vi.hoisted(() => ({ connected: true, sent: [] as Record<string, unknown>[], focus: (): number => 1, outbox: undefined as Map<string, unknown> | undefined }));
vi.mock("../../public/app/store/connection.ts", () => ({
	isConnected: () => wire.connected,
	sendRaw: (message: Record<string, unknown>) => {
		if (!wire.connected) return false;
		wire.sent.push(message);
		return true;
	},
	publishOutbox: () => {},
	// As the page's: it names the chat shown, and is kept until acknowledged.
	send: (message: Record<string, unknown>) => {
		const sent: Record<string, unknown> = { ...message, conversationId: message.conversationId ?? wire.focus() };
		if (typeof sent.requestId === "string") wire.outbox?.set(sent.requestId, sent);
		wire.sent.push(sent);
		return sent;
	},
}));

// Stubbed before the modules load: installDrafts listens on the page.
const input = { tag: "the composer's textarea" };
const page = { activeElement: null as unknown, visibilityState: "visible", addEventListener() {}, hasFocus: () => true };
vi.stubGlobal("document", page);
vi.stubGlobal("addEventListener", () => {});
// This device's storage (store/unsent.ts keeps the drafts there, with how they stand with the server's).
const items = new Map<string, string>();
vi.stubGlobal("localStorage", { get length() { return items.size; }, key: (i: number) => [...items.keys()][i] ?? null, getItem: (k: string) => items.get(k) ?? null, setItem: (k: string, v: string) => void items.set(k, v), removeItem: (k: string) => void items.delete(k) });

const { app, newDraft, patch } = await import("../../public/app/store/app.ts");
const { carryDraft, setDraftText, swapDraft } = await import("../../public/app/store/chat.ts");
const { commit, current, resetBridge } = await import("../../public/app/store/conversation.ts");
const drafts = await import("../../public/app/store/drafts.ts");
const { PENDING_CHAT, protocol } = await import("../../public/app/store/protocol.ts");
const { composerInput } = await import("../../public/app/lib/focus.ts");
const { saveNote, submit } = await import("../../public/app/ui/composer/compose.ts");
const { DRAFT_PREFIX, draftRecord, keepUnsent, keptElsewhere, readOutbox, restoreUnsent } = await import("../../public/app/store/unsent.ts");
wire.focus = () => current().focusId;
wire.outbox = protocol.outbox;
const { ACTIVE_MS, decide, draftBody, draftFrame, draftsCutOff, dropOffer, installDrafts, MAX_DRAFT_FILES, offerLabel, offerPreview, resetDrafts, SYNC_DELAY_MS, syncDrafts, takeOffer } = drafts;

const photo = { url: "data:image/jpeg;base64,AA", mimeType: "image/jpeg", data: "AA" };
const file = { id: "f1", name: "notes.pdf", size: 2048 };

/** The drafts this page sent, without their type. */
const draftsSent = () => wire.sent.filter((m) => m.type === "draft").map(({ type: _type, ...rest }) => rest);
const frame = (fields: Record<string, unknown>) => draftFrame({ type: "draft", conversationId: 1, ...fields } as never);
const composer = () => app.getState().composer;
/** The user typing in the composer, its input focused. */
const type = (text: string) => {
	page.activeElement = input;
	setDraftText(text);
};
/** The user's attention elsewhere: the input not focused. */
const away = () => {
	page.activeElement = null;
};
/** Answer this page's last write, as the server does, with the time it kept it at. */
const answer = (at: number, conversationId = 1) => frame({ conversationId, at, draft: null, mine: true });

beforeAll(() => {
	composerInput.current = input as unknown as HTMLTextAreaElement;
	installDrafts();
});

beforeEach(() => {
	vi.useFakeTimers();
	vi.setSystemTime(1_000_000);
	resetBridge({ schedule: () => {} });
	resetDrafts();
	protocol.drafts.clear();
	protocol.outbox.clear();
	protocol.temp = undefined;
	wire.sent = [];
	wire.connected = true;
	away();
	patch("composer", { draft: newDraft(), offer: undefined });
	// What an earlier test kept on the device goes.
	items.clear();
	keptElsewhere(null, null);
});

/** Chat `id`'s draft as kept on this device. */
const keptDraft = (id = 1) => JSON.parse(items.get(`${DRAFT_PREFIX}${id}`) ?? "null") as Record<string, unknown> | null;
/** The page reloaded: nothing of the last but what it kept on the device. */
const reload = () => {
	resetDrafts();
	protocol.drafts.clear();
	protocol.outbox.clear();
	patch("composer", { draft: newDraft(), offer: undefined });
	restoreUnsent();
};

describe("the rules", () => {
	it("compares a draft by its words, tags and files, never its photos; blank is nothing", () => {
		expect(draftBody({ text: "  ", attachments: [] })).toBe("");
		expect(draftBody({ text: "hi", attachments: [] })).toBe(draftBody({ text: "hi", attachments: [], mentions: [] }));
		expect(draftBody({ text: "hi", attachments: [{ ...file, extra: 1 }] })).toBe(draftBody({ text: "hi", attachments: [file] }));
		expect(draftBody({ text: "hi @W", mentions: [{ kind: "agent", id: "a1", label: "W" }], attachments: [] })).not.toBe(draftBody({ text: "hi @W", attachments: [] }));
	});

	it("replaces a draft only while it is unchanged since it matched the server's, or empty, and isn't being typed in", () => {
		const base = { local: "A", known: "A", incoming: "B", active: false, dirty: false };
		expect(decide(base)).toBe("take");
		expect(decide({ ...base, active: true })).toBe("offer");
		expect(decide({ ...base, dirty: true })).toBe("offer");
		expect(decide({ ...base, known: "Z" })).toBe("offer");
		// Never heard from the server: only an empty box is filled.
		expect(decide({ ...base, known: undefined })).toBe("offer");
		expect(decide({ ...base, local: "", known: undefined })).toBe("take");
		expect(decide({ ...base, local: "", active: true })).toBe("offer");
		expect(decide({ ...base, incoming: "A" })).toBe("same");
	});

	it("empties a draft unchanged since when another device emptied it, even typed in when a message did", () => {
		const base = { local: "A", known: "A", incoming: "", active: false, dirty: false };
		expect(decide(base)).toBe("take");
		expect(decide({ ...base, active: true })).toBe("keep");
		expect(decide({ ...base, active: true, sent: true })).toBe("take");
		expect(decide({ ...base, dirty: true, sent: true })).toBe("keep");
		// The server never had one, and this page never heard otherwise: this page's goes up.
		expect(decide({ ...base, known: undefined, fresh: true })).toBe("push");
		expect(decide({ ...base, known: undefined, dirty: true, fresh: true })).toBe("keep");
		// It had one, emptied or sent, that this page never heard of: this page's stays here, and doesn't go back up.
		expect(decide({ ...base, known: undefined })).toBe("keep");
		expect(decide({ ...base, known: undefined, sent: true })).toBe("keep");
	});

	it("names the device a draft came from, this one's other tab, or none", () => {
		expect(offerLabel({ device: "phone-0001", from: "iPhone · Safari" }, "laptop-001")).toBe("Newer draft from iPhone · Safari");
		expect(offerLabel({ device: "laptop-001", from: "Mac · Chrome" }, "laptop-001")).toBe("Newer draft from another tab");
		expect(offerLabel({}, "laptop-001")).toBe("Newer draft from another device");
		expect(offerPreview({ text: "  two\n\nlines " })).toBe("two lines");
		expect(offerPreview({ text: "x".repeat(200) }, 10)).toBe(`${"x".repeat(9)}…`);
		expect(offerPreview({ text: "", attachments: [file] })).toBe("notes.pdf");
	});
});

describe("sending", () => {
	it("sends the draft on screen once typing pauses, its words, tags and files but no photos, and not again unchanged", async () => {
		patch("composer", { draft: { ...composer().draft, photos: [photo], attachments: [file] } });
		type("ask @Writer");
		patch("composer", { draft: { ...composer().draft, mentions: [{ kind: "agent", id: "a1", label: "Writer" }] } });
		await vi.advanceTimersByTimeAsync(SYNC_DELAY_MS - 1);
		expect(draftsSent()).toEqual([]);
		await vi.advanceTimersByTimeAsync(1);
		expect(draftsSent()).toEqual([{ conversationId: 1, text: "ask @Writer", mentions: [{ kind: "agent", id: "a1", label: "Writer" }], attachments: [file] }]);
		answer(5);
		// A photo added or removed changes nothing handed on.
		patch("composer", { draft: { ...composer().draft, photos: [] } });
		await vi.advanceTimersByTimeAsync(SYNC_DELAY_MS);
		expect(draftsSent()).toHaveLength(1);
	});

	it("sends one write per chat at a time: what is typed meanwhile goes once the last is answered", async () => {
		type("one");
		await vi.advanceTimersByTimeAsync(SYNC_DELAY_MS);
		type("one two");
		await vi.advanceTimersByTimeAsync(SYNC_DELAY_MS);
		expect(draftsSent().map((d) => d.text)).toEqual(["one"]);
		answer(5);
		await vi.advanceTimersByTimeAsync(SYNC_DELAY_MS);
		expect(draftsSent().map((d) => d.text)).toEqual(["one", "one two"]);
	});

	it("sends a chat's draft at once as the chat is left, and an emptied one as empty", async () => {
		type("for Main");
		swapDraft(7);
		commit((s) => {
			s.focusId = 7;
			s.focus = { kind: "thread", title: "" };
		});
		syncDrafts();
		expect(draftsSent()).toEqual([{ conversationId: 1, text: "for Main" }]);
		answer(5);
		type("x");
		type("");
		await vi.advanceTimersByTimeAsync(SYNC_DELAY_MS);
		expect(draftsSent().at(-1)).toEqual({ conversationId: 7, text: "" });
	});

	it("keeps what changed offline for the socket, and sends again a write the closed socket may have lost", async () => {
		wire.connected = false;
		type("offline words");
		await vi.advanceTimersByTimeAsync(SYNC_DELAY_MS);
		expect(draftsSent()).toEqual([]);
		wire.connected = true;
		syncDrafts();
		// Changed offline: only if the server's is still the one it was changed from (none here).
		expect(draftsSent()).toEqual([{ conversationId: 1, text: "offline words", base: 0 }]);
		draftsCutOff();
		syncDrafts();
		// Only if the server's is still the one it was changed from (none here): it may have got there.
		expect(draftsSent()).toEqual([
			{ conversationId: 1, text: "offline words", base: 0 },
			{ conversationId: 1, text: "offline words", base: 0 },
		]);
	});

	it("doesn't put a draft changed offline back up over a send from another device since", async () => {
		type("hello");
		await vi.advanceTimersByTimeAsync(SYNC_DELAY_MS);
		answer(5);
		// Offline, the draft is changed; meanwhile the laptop sends it, and the server empties it.
		wire.connected = false;
		type("hello there");
		await vi.advanceTimersByTimeAsync(SYNC_DELAY_MS);
		wire.connected = true;
		syncDrafts();
		expect(draftsSent().at(-1)).toEqual({ conversationId: 1, text: "hello there", base: 5 });
		// Typed online, the last write still wins.
		frame({ at: 7, draft: null, mine: true, refused: "that chat's draft changed since" });
		type("hello again");
		await vi.advanceTimersByTimeAsync(SYNC_DELAY_MS);
		expect(draftsSent().at(-1)).toEqual({ conversationId: 1, text: "hello again" });
	});

	it("doesn't put a write the closed socket may have lost back up over a send from another device since", async () => {
		type("hello");
		await vi.advanceTimersByTimeAsync(SYNC_DELAY_MS);
		answer(5);
		type("hello there");
		await vi.advanceTimersByTimeAsync(SYNC_DELAY_MS);
		// The socket closes before the answer (the app backgrounded); the write got there, and the laptop sent it.
		draftsCutOff();
		away();
		syncDrafts();
		expect(draftsSent().at(-1)).toEqual({ conversationId: 1, text: "hello there", base: 5 });
		frame({ at: 7, draft: null, mine: true, refused: "that chat's draft changed since" });
		frame({ at: 7, draft: null, sent: true });
		expect(composer().draft.text).toBe("hello there");
		await vi.advanceTimersByTimeAsync(SYNC_DELAY_MS);
		expect(draftsSent()).toHaveLength(3);
	});

	it("puts a refused message's draft back in the box only while the box is as the send left it", () => {
		type("send me");
		vi.advanceTimersByTime(SYNC_DELAY_MS);
		answer(5);
		submit(false);
		// Another device's draft came, was taken, and is being edited here when the slow refusal comes.
		away();
		frame({ at: 8, draft: { text: "theirs", device: "phone-0001", from: "iPhone · Safari" } });
		type("theirs, edited");
		drafts.draftUnsent(1);
		frame({ at: 8, draft: { text: "theirs", device: "phone-0001", from: "iPhone · Safari" } });
		expect(composer().draft.text).toBe("theirs, edited");
		expect(composer().offer).toBeUndefined();
	});

	it("hands on neither New chat's draft nor the temporary chat's", async () => {
		commit((s) => {
			s.focusId = PENDING_CHAT;
			s.focus = { kind: "thread", title: "" };
		});
		type("not a chat yet");
		await vi.advanceTimersByTimeAsync(SYNC_DELAY_MS);
		commit((s) => {
			s.focusId = 40;
			s.focus = { kind: "temp", title: "" };
		});
		protocol.temp = { id: 40, from: 1 };
		type("off the record");
		await vi.advanceTimersByTimeAsync(SYNC_DELAY_MS);
		expect(draftsSent()).toEqual([]);
	});

	it("sends a message as using the draft up, and sends no emptied draft after it", async () => {
		type("send me");
		await vi.advanceTimersByTimeAsync(SYNC_DELAY_MS);
		answer(5);
		type("send me now");
		submit(false);
		await vi.advanceTimersByTimeAsync(SYNC_DELAY_MS);
		// Saying which version of the draft it used up: the server empties none written on another device after it.
		expect([...protocol.outbox.values()][0]).toMatchObject({ type: "submit", text: "send me now", clearsDraft: 5 });
		expect(draftsSent().map((d) => d.text)).toEqual(["send me"]);
		// The server empties it everywhere and says so: this page's empty box is that.
		frame({ at: 6, draft: null, sent: true, mine: true });
		frame({ at: 6, draft: null, sent: true });
		expect(composer().draft.text).toBe("");
	});

	it("keeps a draft with more files than the server keeps on this device, rather than handing it on without some", async () => {
		type("with files");
		await vi.advanceTimersByTimeAsync(SYNC_DELAY_MS);
		answer(5);
		const files = Array.from({ length: MAX_DRAFT_FILES + 1 }, (_, i) => ({ id: `f${i}`, name: `${i}.txt`, size: i }));
		patch("composer", { draft: { ...composer().draft, attachments: files } });
		await vi.advanceTimersByTimeAsync(SYNC_DELAY_MS);
		expect(draftsSent()).toHaveLength(1);
		// Not the server's version, and not to go up by itself after a reload either.
		keepUnsent();
		expect(keptDraft()).toMatchObject({ synced: 5, differs: true });
		expect(keptDraft()).not.toHaveProperty("edited");
	});

	it("puts a draft kept here up when the server has none and never had one this page heard of", () => {
		patch("composer", { draft: { ...newDraft(), text: "typed in New chat" } });
		frame({ at: 0, draft: null });
		syncDrafts();
		expect(draftsSent()).toEqual([{ conversationId: 1, text: "typed in New chat" }]);
	});
});

describe("hearing another device's draft", () => {
	const phone = (text: string, at: number, more: Record<string, unknown> = {}) => frame({ at, draft: { text, device: "phone-0001", from: "iPhone · Safari", ...more } });

	it("fills a composer no one is typing in, keeping its photos", () => {
		patch("composer", { draft: { ...composer().draft, photos: [photo] } });
		phone("from the phone", 5, { attachments: [file] });
		expect(composer().draft).toMatchObject({ text: "from the phone", attachments: [file], photos: [photo] });
		expect(composer().offer).toBeUndefined();
		// Taken in, not a change of this page's to send back.
		vi.advanceTimersByTime(SYNC_DELAY_MS);
		expect(draftsSent()).toEqual([]);
		// Replaced again while unchanged here.
		phone("from the phone, more", 6);
		expect(composer().draft.text).toBe("from the phone, more");
	});

	it("offers it over a composer being typed in, and taking it replaces the text", async () => {
		type("mine");
		await vi.advanceTimersByTimeAsync(SYNC_DELAY_MS);
		answer(5);
		type("mine, more");
		phone("theirs", 6);
		expect(composer().draft.text).toBe("mine, more");
		expect(composer().offer).toEqual({ conversationId: 1, at: 6, label: "Newer draft from iPhone · Safari", preview: "theirs" });
		// Typing on writes this page's over theirs on the server: the chip stays, to take theirs back.
		await vi.advanceTimersByTimeAsync(SYNC_DELAY_MS);
		answer(7);
		expect(composer().offer?.at).toBe(6);
		takeOffer();
		expect(composer().draft.text).toBe("theirs");
		expect(composer().offer).toBeUndefined();
		// The server had this page's since, so theirs goes back up.
		await vi.advanceTimersByTimeAsync(SYNC_DELAY_MS);
		expect(draftsSent().at(-1)).toEqual({ conversationId: 1, text: "theirs" });
	});

	it("leaves what is typed when the chip is dismissed, and offers one changed here but not sent while away", () => {
		// Not yet sent (offline): changed here, so offered, never replaced.
		wire.connected = false;
		type("mine");
		vi.advanceTimersByTime(ACTIVE_MS);
		away();
		phone("theirs", 6);
		expect(composer().draft.text).toBe("mine");
		expect(composer().offer?.label).toBe("Newer draft from iPhone · Safari");
		dropOffer();
		expect(composer().offer).toBeUndefined();
		expect(composer().draft.text).toBe("mine");
	});

	it("takes no frame older than what this page knows, and judges one that crossed its write once that is answered", async () => {
		phone("first", 5);
		phone("stale", 4);
		expect(composer().draft.text).toBe("first");
		type("first, mine");
		await vi.advanceTimersByTimeAsync(SYNC_DELAY_MS);
		away();
		vi.advanceTimersByTime(ACTIVE_MS);
		// Read on attach before this page's write landed: older than the write, so nothing.
		phone("first", 5.5);
		answer(8);
		expect(composer().draft.text).toBe("first, mine");
		expect(composer().offer).toBeUndefined();
		// One written after it, while the next write is on its way: judged after its answer, and newer, so taken.
		type("first, mine!");
		await vi.advanceTimersByTimeAsync(SYNC_DELAY_MS);
		away();
		vi.advanceTimersByTime(ACTIVE_MS);
		phone("the phone's, newest", 10);
		expect(composer().draft.text).toBe("first, mine!");
		answer(9);
		expect(composer().draft.text).toBe("the phone's, newest");
	});

	it("keeps a draft this page never heard of when the server's was sent, and puts it up only where the server never had one", () => {
		patch("composer", { draft: { ...newDraft(), text: "already sent from the phone" } });
		frame({ at: 6, draft: null, sent: true });
		syncDrafts();
		expect(draftsSent()).toEqual([]);
		expect(composer().draft.text).toBe("already sent from the phone");
	});

	it("puts what is typed back on the server when the chip is dismissed, for every device", async () => {
		type("mine");
		await vi.advanceTimersByTimeAsync(SYNC_DELAY_MS);
		answer(5);
		phone("theirs", 6);
		expect(composer().offer?.at).toBe(6);
		dropOffer();
		await vi.advanceTimersByTimeAsync(SYNC_DELAY_MS);
		expect(draftsSent().map((d) => d.text)).toEqual(["mine", "mine"]);
	});

	it("puts a draft taken from the chip back on the server when this page's write is on its way", async () => {
		type("mine");
		await vi.advanceTimersByTimeAsync(SYNC_DELAY_MS);
		answer(5);
		phone("theirs", 6);
		type("mine, more");
		await vi.advanceTimersByTimeAsync(SYNC_DELAY_MS);
		expect(draftsSent().at(-1)).toEqual({ conversationId: 1, text: "mine, more" });
		takeOffer();
		answer(7);
		await vi.advanceTimersByTimeAsync(SYNC_DELAY_MS);
		expect(draftsSent().at(-1)).toEqual({ conversationId: 1, text: "theirs" });
	});

	it("shows the chat on screen's offer, though another chat's was written in the same millisecond", () => {
		type("mine");
		phone("theirs, for Main", 6);
		expect(composer().offer?.preview).toBe("theirs, for Main");
		swapDraft(7);
		commit((s) => {
			s.focusId = 7;
			s.focus = { kind: "thread", title: "" };
		});
		type("mine, in the thread");
		frame({ conversationId: 7, at: 6, draft: { text: "theirs, for the thread", device: "phone-0001", from: "iPhone · Safari" } });
		expect(composer().offer).toMatchObject({ conversationId: 7, preview: "theirs, for the thread" });
	});

	it("fills a box emptied by a send, its input still focused, rather than offering", async () => {
		type("send me");
		await vi.advanceTimersByTimeAsync(SYNC_DELAY_MS);
		answer(5);
		submit(false);
		frame({ at: 6, draft: null, sent: true, mine: true });
		expect(page.activeElement).toBe(input);
		phone("next, from the phone", 7);
		expect(composer().draft.text).toBe("next, from the phone");
		expect(composer().offer).toBeUndefined();
	});

	it("leaves a draft that came from another device while a note was saved from the one before it", async () => {
		let reply: (response: Response) => void = () => {};
		vi.stubGlobal("fetch", () => new Promise<Response>((resolve) => (reply = resolve)));
		const saved = () => reply(new Response(JSON.stringify({ written: true }), { status: 200 }));
		phone("note this", 5);
		const saving = saveNote();
		phone("the phone's next", 6);
		expect(composer().draft.text).toBe("the phone's next");
		saved();
		await saving;
		expect(composer().draft.text).toBe("the phone's next");
		await vi.advanceTimersByTimeAsync(SYNC_DELAY_MS);
		expect(draftsSent()).toEqual([]);
		// Saved with its words still there, they come out, on every device.
		const next = saveNote();
		saved();
		await next;
		expect(composer().draft.text).toBe("");
		await vi.advanceTimersByTimeAsync(SYNC_DELAY_MS);
		expect(draftsSent()).toEqual([{ conversationId: 1, text: "" }]);
	});

	it("hands on what a thread gone brought to the chat shown instead", () => {
		commit((s) => {
			s.focusId = 7;
			s.focus = { kind: "thread", title: "" };
		});
		type("for the thread gone");
		// The `opened` for Main: the draft is carried before the focus moves.
		carryDraft(1);
		commit((s) => {
			s.focusId = 1;
			s.focus = { kind: "main", title: "" };
		});
		syncDrafts();
		expect(draftsSent()).toContainEqual({ conversationId: 1, text: "for the thread gone" });
	});

	it("empties a draft unchanged here when a message was sent from another device, and keeps one changed since", () => {
		phone("shared", 5);
		// Focused, though not typed in lately.
		page.activeElement = input;
		frame({ at: 6, draft: null, sent: true });
		expect(composer().draft.text).toBe("");
		phone("shared again", 7);
		expect(composer().draft.text).toBe("shared again");
		type("my own");
		frame({ at: 8, draft: null, sent: true });
		expect(composer().draft.text).toBe("my own");
	});
});

describe("on this device", () => {
	it("keeps when the server's version a draft matched was written, and replays a message saying which draft it used up", () => {
		expect(draftRecord({ text: "hi", photos: [], attachments: [] }, "thread", { synced: 5 })).toEqual({ text: "hi", kind: "thread", synced: 5 });
		expect(draftRecord({ text: "hi", photos: [], attachments: [] }, "thread")).toEqual({ text: "hi", kind: "thread" });
		// Emptied here after the server's was heard: kept empty until the server has it.
		expect(draftRecord({ text: "", photos: [], attachments: [] }, "thread", { synced: 5, edited: true })).toEqual({ text: "", kind: "thread", synced: 5, edited: true });
		expect(draftRecord({ text: "", photos: [], attachments: [] }, "thread", { synced: 5 })).toBeUndefined();
		const items = new Map<string, string>([["pi-term.outbox.r1", JSON.stringify({ message: { type: "submit", requestId: "r1", conversationId: 1, text: "hello", clearsDraft: 5 }, at: 999_000 })]]);
		const storage = { get length() { return items.size; }, key: (i: number) => [...items.keys()][i] ?? null, getItem: (k: string) => items.get(k) ?? null, setItem: (k: string, v: string) => void items.set(k, v), removeItem: (k: string) => void items.delete(k) } as unknown as Storage;
		expect(readOutbox(storage, 1_000_000).replay[0]?.message).toEqual({ type: "submit", requestId: "r1", conversationId: 1, text: "hello", steer: false, clearsDraft: 5 });
	});

	it("keeps how a draft stands with the server's as its write is answered, so after a reload one sent elsewhere empties it", async () => {
		type("hello");
		await vi.advanceTimersByTimeAsync(SYNC_DELAY_MS);
		answer(5);
		expect(keptDraft()).toMatchObject({ text: "hello", synced: 5 });
		expect(keptDraft()).not.toHaveProperty("edited");
		// Reloaded (or a second tab opened); meanwhile the phone sent it.
		reload();
		away();
		expect(composer().draft.text).toBe("hello");
		frame({ at: 6, draft: null, sent: true });
		expect(composer().draft.text).toBe("");
		await vi.advanceTimersByTimeAsync(SYNC_DELAY_MS);
		expect(draftsSent()).toHaveLength(1);
	});

	it("doesn't bring back after a reload what was deleted here before the server heard", async () => {
		type("hello");
		await vi.advanceTimersByTimeAsync(SYNC_DELAY_MS);
		answer(5);
		wire.connected = false;
		type("");
		await vi.advanceTimersByTimeAsync(SYNC_DELAY_MS);
		// The page goes (pagehide), offline.
		keepUnsent();
		expect(keptDraft()).toMatchObject({ text: "", synced: 5, edited: true });
		reload();
		wire.connected = true;
		frame({ at: 5, draft: { text: "hello", device: "laptop-001" } });
		expect(composer().draft.text).toBe("");
		expect(composer().offer).toBeUndefined();
		// The emptied draft goes up as the socket opens, if the server's is still the one it was emptied from.
		syncDrafts();
		expect(draftsSent().at(-1)).toEqual({ conversationId: 1, text: "", base: 5 });
	});

	it("puts a draft changed here and not yet sent up after a reload, and offers nothing as old as what it was changed from", async () => {
		type("hello");
		await vi.advanceTimersByTimeAsync(SYNC_DELAY_MS);
		answer(5);
		wire.connected = false;
		type("hello, offline");
		keepUnsent();
		reload();
		wire.connected = true;
		frame({ at: 5, draft: { text: "hello", device: "laptop-001" } });
		expect(composer().draft.text).toBe("hello, offline");
		expect(composer().offer).toBeUndefined();
		syncDrafts();
		expect(draftsSent().at(-1)).toEqual({ conversationId: 1, text: "hello, offline", base: 5 });
	});

	it("doesn't put a draft back up after a reload when its write may have got there and it was sent from another device since", async () => {
		type("hello");
		await vi.advanceTimersByTimeAsync(SYNC_DELAY_MS);
		answer(5);
		type("hello there");
		await vi.advanceTimersByTimeAsync(SYNC_DELAY_MS);
		// The page goes as its write is on its way (pagehide), and never hears it was kept.
		keepUnsent();
		reload();
		away();
		// It went up only if the server's is still the version it was changed from.
		syncDrafts();
		expect(draftsSent().at(-1)).toEqual({ conversationId: 1, text: "hello there", base: 5 });
		// It got there before (at 6), and the laptop sent it since (at 7): refused, then the draft as it is.
		frame({ at: 7, draft: null, mine: true, refused: "that chat's draft changed since" });
		frame({ at: 7, draft: null, sent: true });
		// Kept here, the user's to send or clear; not put back on every device.
		expect(composer().draft.text).toBe("hello there");
		await vi.advanceTimersByTimeAsync(SYNC_DELAY_MS);
		expect(draftsSent()).toHaveLength(3);
		expect(keptDraft()).toMatchObject({ text: "hello there", synced: 7, differs: true });
		reload();
		syncDrafts();
		await vi.advanceTimersByTimeAsync(SYNC_DELAY_MS);
		expect(draftsSent()).toHaveLength(3);
		// Typed in again, it goes up as any change does.
		type("hello there, again");
		await vi.advanceTimersByTimeAsync(SYNC_DELAY_MS);
		expect(draftsSent().at(-1)).toEqual({ conversationId: 1, text: "hello there, again" });
	});

	it("offers the newer draft after a reload when one was written on another device over this page's unsent change", async () => {
		type("hello");
		await vi.advanceTimersByTimeAsync(SYNC_DELAY_MS);
		answer(5);
		wire.connected = false;
		type("hello, offline");
		keepUnsent();
		reload();
		away();
		wire.connected = true;
		syncDrafts();
		frame({ at: 8, draft: null, mine: true, refused: "that chat's draft changed since" });
		frame({ at: 8, draft: { text: "the laptop's", device: "laptop-001", from: "Mac · Chrome" } });
		expect(composer().draft.text).toBe("hello, offline");
		expect(composer().offer).toMatchObject({ at: 8, preview: "the laptop's" });
	});

	it("doesn't bring back after a reload the words of a message sent offline, which the server still has as the draft", async () => {
		type("hello");
		await vi.advanceTimersByTimeAsync(SYNC_DELAY_MS);
		answer(5);
		wire.connected = false;
		submit(false);
		keepUnsent();
		reload();
		expect([...protocol.outbox.values()][0]).toMatchObject({ text: "hello", clearsDraft: 5 });
		// Read on attach before the message replayed empties it.
		wire.connected = true;
		frame({ at: 5, draft: { text: "hello", device: "laptop-001" } });
		expect(composer().draft.text).toBe("");
	});
});
