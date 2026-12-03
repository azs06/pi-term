/*
 * What was typed or sent and the server hasn't taken yet, kept on this device, so that a reload, a crash, or iOS
 * dropping the Home Screen app's page loses neither: each chat's draft (pi-term.draft.<chat id>) and each message sent
 * and not yet acknowledged (pi-term.outbox.<requestId>). One key each, as state.js keeps pending ends: two tabs each
 * writing one whole list would write over the other's, so a page writes and removes only the keys it wrote itself (or
 * took in at load), and only when what it holds changed. Every touch of localStorage survives its throwing (a private
 * window, blocked site data, storage full): the page then works as it did before any of this, for its own life only.
 *
 * Replaying a kept message after a reload is safe because the agent deduplicates a submit by its requestId within its
 * chat (pi-durable's submissionByRequest, kept for good; the tagged agents' copies derive their ids from it): one that
 * reached the server before the page went is answered with an ack for the submission it made, not delivered again. What
 * the server does beside the submission is run again on a replay: an approval is considered once per request ID
 * (src/jobs/jobs.ts confirm), and a bare one is never replayed after a reload anyway (BARE_APPROVAL).
 *
 * Never kept: photos (each is a data URL of up to a megabyte, and they'd be shown again as previews of nothing once
 * dropped: a draft comes back without them, and a message that had them is never replayed without them, its words go
 * back to its chat's draft instead), and anything of the temporary chat (a reload ends it; keeping its words on the
 * device would undo what it is for). Uploaded files are references the server keeps, so a draft keeps those.
 *
 * The server keeps each chat's draft too, for the user's other devices (store/drafts.ts). A draft kept here says when
 * the server's version it was last heard was written (`synced`), and whether it was changed here since (`edited`) or
 * left different (`differs`): after a reload a newer one from another device replaces one unchanged quietly rather
 * than being offered, one changed goes up unless the server's changed since that version, and nothing as old replaces
 * any. A draft emptied here and not yet on the server is kept too, empty, so a reload
 * doesn't bring back what was deleted. A message replayed after a reload empties its chat's draft as it did when sent:
 * the server empties none written on another device since (src/clients.ts draftSent).
 */
import { addSending, forgetSending, heldToDraft, MAIN_CONVERSATION } from "../state.js";
import { safeStorage } from "../lib/storage.ts";
import { toast } from "../lib/toast.ts";
import { app, newDraft, patch } from "./app.ts";
import { commit, current } from "./conversation.ts";
import { type DraftSync, draftSync, editedDrafts, restoreSent, restoreSynced } from "./drafts.ts";
import { PENDING_CHAT, protocol } from "./protocol.ts";
import type { Attachment, Draft, Mention, Outgoing, Summary } from "./types.ts";

export const DRAFT_PREFIX = "pi-term.draft.";
export const OUTBOX_PREFIX = "pi-term.outbox.";
/** At most this many chats' drafts are kept on the device, the ones changed last. */
export const MAX_DRAFTS = 20;
/** A draft longer than this (a pasted log) stays on this page only: twenty of them still fit in localStorage. */
export const MAX_DRAFT_CHARS = 50_000;
/** A draft left untouched this long is dropped at load. */
export const DRAFT_MAX_AGE_MS = 30 * 24 * 60 * 60_000;
/** At most this many unacknowledged messages are kept, the oldest first (the rest stay on this page only, as before). */
export const MAX_OUTBOX = 20;
/**
 * A message kept longer than this before a page could send it is not sent unasked: it goes back to its chat's draft,
 * with a word saying so. A day-old message landing in a chat whose talk has moved on would read as said just now.
 */
export const OUTBOX_MAX_AGE_MS = 24 * 60 * 60_000;
/** How many threads the `summaries` frame lists at most (src/agent-do.ts summaries): with fewer, it lists them all. */
export const LISTED_THREADS = 200;
/** Typing is written this long after it stops; leaving the page, sending, or emptying the box writes at once. */
const WRITE_DELAY_MS = 400;

/**
 * A draft as kept: its words, tags and uploaded files; `photos` counts those left behind; `kind`, the chat's; `synced`,
 * when the server's version this page last heard was written; `edited`, changed here since; `differs`, left different
 * from it (store/drafts.ts draftSync).
 */
export type DraftRecord = { text: string; mentions?: Mention[]; attachments?: Attachment[]; photos?: number; kind?: string; synced?: number; edited?: true; differs?: true; at: number };
/**
 * A message as kept: as `send()` stamped it (its chat's id in it) but its photos, which `photos` counts. `seq` orders
 * those one page kept in the same millisecond (key order in localStorage is no order).
 */
export type SentRecord = { message: Outgoing & { requestId: string; conversationId: number; text: string }; at: number; seq?: number; photos?: number };
/** Why a kept message goes back to its chat's draft rather than being sent again (restoreNotice says so). */
export type BackRecord = SentRecord & { why: "late" | "photos" | "approval" };
/** A record stamped further ahead than this was written under a clock since set back: never expiring, it is dropped. */
const MAX_CLOCK_AHEAD_MS = 24 * 60 * 60_000;
/**
 * A bare approval (src/jobs/jobs.ts confirm): it approves whichever proposal waits alone when it arrives, so one sent
 * before a reload isn't sent unasked after it, when another may be waiting by then.
 */
export const BARE_APPROVAL = /^(approve|approved|confirm)\.?$/i;

/* ---------- The rules, on a given storage (tested without a page) ---------- */

/** The keys under `prefix`, gathered before any is removed (removing while going through them would skip the next). */
function keysUnder(storage: Storage, prefix: string): string[] {
	const keys: string[] = [];
	for (let i = 0; i < storage.length; i++) {
		const key = storage.key(i);
		if (key?.startsWith(prefix)) keys.push(key);
	}
	return keys;
}

function parse(value: string | null): unknown {
	try {
		return JSON.parse(value ?? "null");
	} catch {
		return undefined;
	}
}

/** Set a key, or remove it for undefined: false where the storage refused (full, or blocked since). */
function put(storage: Storage, key: string, value: string | undefined): boolean {
	try {
		if (value === undefined) storage.removeItem(key);
		else storage.setItem(key, value);
		return true;
	} catch {
		return false;
	}
}

/**
 * What of a draft is kept, or undefined when nothing is: its photos only counted (they are left behind), nothing of
 * its upload in flight or of the new chat's `open` it names (neither outlives the page). Too long, it isn't kept.
 */
export function draftRecord(draft: Pick<Draft, "text" | "photos" | "attachments" | "mentions">, kind?: string, sync: DraftSync = {}): Omit<DraftRecord, "at"> | undefined {
	const { text, photos, attachments } = draft;
	const { synced, edited, differs } = sync;
	const standing = { ...(synced !== undefined && { synced }), ...(edited && { edited }), ...(differs && { differs }) };
	if (!text.trim() && attachments.length === 0 && photos.length === 0) {
		// Emptied here after the server's version was heard, and not on the server yet: kept empty, for after a reload.
		return edited && synced !== undefined ? { text: "", ...(kind && { kind }), ...standing } : undefined;
	}
	if (text.length > MAX_DRAFT_CHARS) return undefined;
	const mentions = text.trim() ? (draft.mentions ?? []) : [];
	return { text, ...(mentions.length > 0 && { mentions }), ...(attachments.length > 0 && { attachments }), ...(photos.length > 0 && { photos: photos.length }), ...(kind && { kind }), ...standing };
}

const isAttachment = (a: unknown): a is Attachment => {
	const f = a as Attachment | null;
	return typeof f?.id === "string" && typeof f.name === "string" && typeof f.size === "number";
};
const isMention = (m: unknown): m is Mention => typeof (m as Mention | null)?.kind === "string" && typeof (m as Mention).label === "string";

/** A record's time: a number, and not ahead of the clock by more than MAX_CLOCK_AHEAD_MS (it would never expire). */
const validAt = (at: unknown, now: number): at is number => typeof at === "number" && Number.isFinite(at) && at <= now + MAX_CLOCK_AHEAD_MS;

/** A kept draft read back, or undefined for anything malformed. */
function readDraft(value: string | null, now: number): DraftRecord | undefined {
	const kept = parse(value) as DraftRecord | undefined;
	if (!kept || typeof kept !== "object" || typeof kept.text !== "string" || !validAt(kept.at, now)) return undefined;
	return {
		text: kept.text,
		...(Array.isArray(kept.mentions) && { mentions: kept.mentions.filter(isMention) }),
		...(Array.isArray(kept.attachments) && { attachments: kept.attachments.filter(isAttachment) }),
		...(Number.isSafeInteger(kept.photos) && (kept.photos ?? 0) > 0 && { photos: kept.photos }),
		...(typeof kept.kind === "string" && { kind: kept.kind }),
		...(typeof kept.synced === "number" && Number.isFinite(kept.synced) && { synced: kept.synced }),
		...(kept.edited === true && { edited: true as const }),
		...(kept.differs === true && { differs: true as const }),
		at: kept.at,
	};
}

/**
 * The drafts kept on this device, by chat id (New chat's under PENDING_CHAT). Anything malformed, untouched for
 * DRAFT_MAX_AGE_MS, or past the MAX_DRAFTS changed last is removed from the storage too.
 */
export function readDrafts(storage: Storage, now = Date.now()): Map<number, DraftRecord> {
	const found: [number, DraftRecord][] = [];
	for (const key of keysUnder(storage, DRAFT_PREFIX)) {
		const id = Number(key.slice(DRAFT_PREFIX.length));
		const record = Number.isSafeInteger(id) && id >= 0 && String(id) === key.slice(DRAFT_PREFIX.length) ? readDraft(storage.getItem(key), now) : undefined;
		if (record === undefined || now - record.at > DRAFT_MAX_AGE_MS) put(storage, key, undefined);
		else found.push([id, record]);
	}
	found.sort((a, b) => b[1].at - a[1].at);
	for (const [id] of found.slice(MAX_DRAFTS)) put(storage, `${DRAFT_PREFIX}${id}`, undefined);
	return new Map(found.slice(0, MAX_DRAFTS));
}

/** A record's content apart from when it was written: what tells a draft changed. */
const body = ({ at: _at, ...rest }: DraftRecord): string => JSON.stringify(rest);

/**
 * Write the drafts this page holds (`drafts`, as draftRecord makes them) against what it wrote before (`written`, kept
 * up to date here): a draft whose content changed is written with the time now, one unchanged isn't touched, and one
 * this page wrote that it holds no more (sent, emptied, its chat gone) is removed. Only the MAX_DRAFTS changed last
 * are kept. A write the storage refuses is tried again next time.
 */
export function writeDrafts(storage: Storage, drafts: ReadonlyMap<number, Omit<DraftRecord, "at">>, written: Map<number, DraftRecord>, now = Date.now()): void {
	const next: [number, DraftRecord][] = [];
	for (const [id, draft] of drafts) {
		const before = written.get(id);
		const record = { ...draft, at: now };
		next.push([id, before !== undefined && body(before) === body(record) ? before : record]);
	}
	next.sort((a, b) => b[1].at - a[1].at);
	const kept = new Map(next.slice(0, MAX_DRAFTS));
	for (const [id, record] of kept) {
		if (written.get(id) === record) continue;
		if (put(storage, `${DRAFT_PREFIX}${id}`, JSON.stringify(record))) written.set(id, record);
		else {
			// Refused (storage full): the version written before must not outlive it, to come back after this one is sent.
			put(storage, `${DRAFT_PREFIX}${id}`, undefined);
			written.delete(id);
		}
	}
	for (const id of [...written.keys()]) {
		if (kept.has(id)) continue;
		put(storage, `${DRAFT_PREFIX}${id}`, undefined);
		written.delete(id);
	}
}

/** Whether a message is one this file keeps: a submit to a chat by id, whose words aren't too long. */
function keepable(message: Outgoing): message is SentRecord["message"] {
	return message.type === "submit" && typeof message.requestId === "string" && typeof message.text === "string" && message.text.length <= MAX_DRAFT_CHARS && Number.isSafeInteger(message.conversationId) && (message.conversationId ?? 0) > 0;
}

/**
 * Write the messages waiting for their ack (`outbox`, in the order sent) against what this page wrote before
 * (`written`): a new one is written once, with the time now (its photos left out, counted); one acknowledged, refused,
 * or dropped (its temporary chat ended), or one `skip` says not to keep, is removed. A message is never written twice:
 * it doesn't change while it waits.
 */
export function writeOutbox(storage: Storage, outbox: ReadonlyMap<string, Outgoing>, written: Map<string, SentRecord>, skip: (message: Outgoing) => boolean = () => false, now = Date.now()): void {
	let seq = Math.max(0, ...[...written.values()].map((r) => r.seq ?? 0));
	const kept = new Set<string>();
	for (const [requestId, message] of outbox) {
		if (kept.size >= MAX_OUTBOX) break;
		if (!keepable(message) || skip(message)) continue;
		kept.add(requestId);
		if (written.has(requestId)) continue;
		const { images, ...words } = message;
		const photos = Array.isArray(images) ? images.length : 0;
		const record: SentRecord = { message: words as SentRecord["message"], at: now, seq: ++seq, ...(photos > 0 && { photos }) };
		if (put(storage, `${OUTBOX_PREFIX}${requestId}`, JSON.stringify(record))) written.set(requestId, record);
		else kept.delete(requestId);
	}
	for (const requestId of [...written.keys()]) {
		if (kept.has(requestId)) continue;
		put(storage, `${OUTBOX_PREFIX}${requestId}`, undefined);
		written.delete(requestId);
	}
}

/**
 * The messages kept on this device, oldest first: `replay`, to send again, queued (a `steer` folded in a reload later
 * would land in whatever run is going then; the server takes each once, by its requestId); `back`, to return to their
 * chat's draft instead, as sending them unasked would be wrong: kept over OUTBOX_MAX_AGE_MS, sent with photos (which
 * weren't kept), or a bare approval. Anything malformed is removed; the rest stay until the caller has taken them in.
 */
export function readOutbox(storage: Storage, now = Date.now()): { replay: SentRecord[]; back: BackRecord[] } {
	const found: SentRecord[] = [];
	for (const key of keysUnder(storage, OUTBOX_PREFIX)) {
		const kept = parse(storage.getItem(key)) as SentRecord | undefined;
		const ok = kept && typeof kept === "object" && kept.message && typeof kept.message === "object" && keepable(kept.message) && `${OUTBOX_PREFIX}${kept.message.requestId}` === key && validAt(kept.at, now);
		if (!ok) put(storage, key, undefined);
		else
			found.push({
				message: kept.message,
				at: kept.at,
				...(Number.isSafeInteger(kept.seq) && { seq: kept.seq }),
				...(Number.isSafeInteger(kept.photos) && (kept.photos ?? 0) > 0 && { photos: kept.photos }),
			});
	}
	found.sort((a, b) => a.at - b.at || (a.seq ?? 0) - (b.seq ?? 0));
	const replay: SentRecord[] = [];
	const back: BackRecord[] = [];
	for (const record of found) {
		const why = record.photos !== undefined ? "photos" : now - record.at > OUTBOX_MAX_AGE_MS ? "late" : BARE_APPROVAL.test(record.message.text.trim()) ? "approval" : undefined;
		if (why !== undefined) back.push({ ...record, why });
		else {
			const { steer: _steer, ...queued } = record.message;
			replay.push({ ...record, message: { ...queued, steer: false } });
		}
	}
	return { replay, back };
}

/**
 * The chats whose drafts go, after a `summaries` frame: ones known (`kinds`) as a thread or an agent's chat that the
 * list doesn't name, so deleted. Threads only when the list is whole (it names at most LISTED_THREADS); never Main, New
 * chat, the chat shown (a deleted one is followed by its `opened`), or a chat of a kind the list never names (a coding
 * session), whose drafts go only for their age or number.
 */
export function goneDrafts(ids: Iterable<number>, kinds: ReadonlyMap<number, string>, list: readonly Pick<Summary, "id" | "kind">[], shown: number): number[] {
	const listed = new Set(list.map((row) => row.id));
	const whole = list.filter((row) => row.kind === "thread").length < LISTED_THREADS;
	return [...ids].filter((id) => {
		if (id === MAIN_CONVERSATION || id === PENDING_CHAT || id === shown || listed.has(id)) return false;
		const kind = kinds.get(id);
		return kind === "agent" || (kind === "thread" && whole);
	});
}

/** What the page says at load about what it brought back but could not keep whole, or undefined for nothing. */
export function restoreNotice(back: { late: number; withPhotos: number; photos: number; approvals?: number }): string | undefined {
	const lines: string[] = [];
	const one = (n: number, single: string, plural: string) => (n === 1 ? single : plural.replace("#", String(n)));
	if (back.late > 0)
		lines.push(
			`${one(back.late, "A message", "# messages")} sent over a day ago still hadn't reached PiTerm, so ${one(back.late, "it wasn't", "they weren't")} sent now: ${one(back.late, "it's", "they're")} back in ${one(back.late, "its chat's", "their chats'")} message box. If ${one(back.late, "it isn't", "they aren't")} in the chat, send ${one(back.late, "it", "them")} again.`,
		);
	if (back.withPhotos > 0)
		lines.push(
			`${one(back.withPhotos, "A message with photos", "# messages with photos")} may not have gone before the app closed: the words are back in the message box, but photos aren't kept. If ${one(back.withPhotos, "it isn't", "they aren't")} in the chat, add the photos and send again.`,
		);
	else if (back.photos > 0) lines.push("Photos in an unsent draft aren't kept when the app closes: add them again.");
	if ((back.approvals ?? 0) > 0) lines.push("An approval that hadn't reached PiTerm wasn't sent again on its own, as it would approve whatever waits now: it's back in the message box.");
	return lines.length > 0 ? lines.join(" ") : undefined;
}

/* ---------- This page's drafts and outbox, kept as they change ---------- */

/** What this page wrote (or took in at load), so it rewrites only what changed and removes only its own keys. */
const draftsWritten = new Map<number, DraftRecord>();
const sentWritten = new Map<string, SentRecord>();
/** Each chat's kind, as last seen (shown, or listed): what tells goneDrafts a deleted thread from a coding session. */
const kinds = new Map<number, string>();
let timer: ReturnType<typeof setTimeout> | undefined;

const isEmpty = (d: Draft): boolean => !d.text.trim() && d.photos.length === 0 && d.attachments.length === 0;

/**
 * Chat `id`'s kind, recorded as seen. A thread or an agent's chat only from a `summaries` row, so only a chat once
 * listed and now absent is taken for deleted: openChat shows any chat it doesn't know as a thread until its `opened`
 * (a coding session too), and such a guess must never prune a session's draft. The focus tells the other kinds.
 */
function kindOf(id: number): string | undefined {
	const state = current();
	const row = state.summaries.find((r) => r.id === id);
	if (id === MAIN_CONVERSATION) kinds.set(id, "main");
	else if (id === PENDING_CHAT) kinds.set(id, "new");
	else if (row) kinds.set(id, row.kind);
	else if (id === state.focusId && state.focus.kind !== "thread" && state.focus.kind !== "agent") kinds.set(id, state.focus.kind);
	return kinds.get(id);
}

/**
 * The drafts this page holds, as kept: the composer's under the chat shown, and each put away. The temporary chat's
 * isn't (on screen, or being made under PENDING_CHAT: its focus says so). What waited for a new chat not made yet
 * (sent before its `opened`, offline say) never went anywhere, so it is kept as New chat's draft: back in New chat's
 * box after a reload, not lost and not sent unasked into a chat that page never made.
 */
function heldDrafts(): Map<number, Omit<DraftRecord, "at">> {
	const state = current();
	const temp = protocol.temp;
	const drafts = new Map<number, Draft>(protocol.drafts);
	if (temp?.id !== undefined) drafts.delete(temp.id);
	// Not deleted by id when it is temporary: one being made is shown under PENDING_CHAT, where the drafts hold New
	// chat's own (store/chat.ts openChat puts it back there).
	if (state.focus.kind !== "temp") drafts.set(state.focusId, app.getState().composer.draft);
	// What was sent to a temporary chat before it was made (held under its `open`) isn't kept either.
	const held = [...protocol.heldForChat].flatMap(([request, messages]) => (request !== undefined && request === temp?.request ? [] : messages));
	if (held.length > 0) {
		const back = heldToDraft(held);
		const into = drafts.get(PENDING_CHAT) ?? newDraft();
		drafts.set(PENDING_CHAT, { ...into, text: [into.text.trim(), back.text].filter(Boolean).join("\n\n"), photos: [...into.photos, ...back.photos] });
	}
	// Emptied here and not on the server yet: none is held, but one is kept (draftRecord).
	for (const id of editedDrafts()) if (!drafts.has(id)) drafts.set(id, newDraft());
	const kept = new Map<number, Omit<DraftRecord, "at">>();
	for (const [id, draft] of drafts) {
		const record = draftRecord(draft, kindOf(id), draftSync(id, draft));
		if (record) kept.set(id, record);
	}
	return kept;
}

/** Messages to the temporary chat aren't kept: a reload ends it, so a replay would only land in what is being deleted. */
const toTemp = (message: Outgoing): boolean => protocol.temp?.id !== undefined && message.conversationId === protocol.temp.id;

/** Write what changed now: the drafts and the outbox (sent, acknowledged, the composer emptied, the page leaving). */
export function keepUnsent(): void {
	if (timer !== undefined) clearTimeout(timer);
	timer = undefined;
	const storage = safeStorage();
	if (!storage) return;
	try {
		writeOutbox(storage, protocol.outbox, sentWritten, toTemp);
		writeDrafts(storage, heldDrafts(), draftsWritten);
	} catch {
		// Storage that throws on reading its length: this page keeps what it holds, as before.
	}
}

/** Typing: written once it pauses. */
function keepSoon(): void {
	if (timer !== undefined) clearTimeout(timer);
	timer = setTimeout(keepUnsent, WRITE_DELAY_MS);
}

/** After a `summaries` frame (never the empty list a page starts with): drafts of chats deleted since go. */
export function pruneDrafts(): void {
	const state = current();
	// Chats with a message shown as sending (state.js addSending) and not yet placed: theirs go with them too.
	const copies = new Set((state.sending ?? []).map((copy) => copy.conversationId));
	for (const row of state.summaries) if (protocol.drafts.has(row.id) || copies.has(row.id)) kinds.set(row.id, row.kind);
	const goneCopies = goneDrafts(copies, kinds, state.summaries, state.focusId);
	if (goneCopies.length > 0) commit((s) => forgetSending(s, (id) => goneCopies.includes(id)));
	const gone = goneDrafts(protocol.drafts.keys(), kinds, state.summaries, state.focusId);
	if (gone.length === 0) return;
	for (const id of gone) {
		protocol.drafts.delete(id);
		kinds.delete(id);
	}
	keepUnsent();
}

/** Put `text` back into chat `id`'s draft (`drafts`, being built at load), after what is typed there. */
function addBack(drafts: Map<number, Draft>, id: number, text: string): void {
	const into = drafts.get(id) ?? newDraft();
	drafts.set(id, { ...into, text: [into.text.trim(), text].filter(Boolean).join("\n\n") });
}

/**
 * Take in what an earlier page kept (main.tsx, before the first route and the connection): the chat shown's draft into
 * the composer (Main's, at load: opening Main then does nothing, as it is shown), the rest put away for their chats, the
 * messages to replay into the outbox (sent on connecting, in their order, the sidebar counting them meanwhile), and the
 * ones not to send back in their chats' drafts, saying so.
 */
export function restoreUnsent(now = Date.now()): void {
	const storage = safeStorage();
	if (!storage) return;
	let kept: Map<number, DraftRecord>;
	let sent: ReturnType<typeof readOutbox>;
	try {
		kept = readDrafts(storage, now);
		sent = readOutbox(storage, now);
	} catch {
		return;
	}
	const drafts = new Map<number, Draft>();
	let photos = 0;
	for (const [id, record] of kept) {
		draftsWritten.set(id, record);
		if (record.kind !== undefined) kinds.set(id, record.kind);
		photos += record.photos ?? 0;
		restoreSynced(id, record, record);
		if (!record.text.trim() && !record.attachments?.length) continue;
		drafts.set(id, { ...newDraft(), text: record.text, attachments: record.attachments ?? [], mentions: record.mentions ?? [] });
	}
	for (const record of sent.replay) {
		if (protocol.outbox.has(record.message.requestId)) continue;
		const clears = (record.message as { clearsDraft?: unknown }).clearsDraft;
		if (typeof clears === "number") restoreSent(record.message.conversationId, clears);
		protocol.outbox.set(record.message.requestId, record.message);
		sentWritten.set(record.message.requestId, record);
		// Shown in its chat again until the server places it, as it was before the reload (its photos weren't kept).
		const { requestId, conversationId, text } = record.message;
		commit((s) => addSending(s, { requestId, conversationId, text }));
	}
	for (const record of sent.back) {
		addBack(drafts, record.message.conversationId, record.message.text);
		put(storage, `${OUTBOX_PREFIX}${record.message.requestId}`, undefined);
	}
	const shown = current().focusId;
	for (const [id, draft] of drafts) {
		if (id === shown) patch("composer", { draft });
		else if (!protocol.drafts.has(id)) protocol.drafts.set(id, draft);
	}
	if (app.getState().session.unsent !== protocol.outbox.size) patch("session", { unsent: protocol.outbox.size });
	// What went back into drafts is written now, so a second reload doesn't count it again.
	keepUnsent();
	const count = (why: BackRecord["why"]) => sent.back.filter((r) => r.why === why).length;
	const notice = restoreNotice({ late: count("late"), withPhotos: count("photos"), photos, approvals: count("approval") });
	if (notice) toast("error", notice);
}

/** Bring back what was kept, then keep the drafts as they change and everything as the page goes (main.tsx, once). */
export function installUnsent(): void {
	restoreUnsent();
	// Emptied (sent, cleared, another chat's empty draft shown): written before the page can go, so a reload right after
	// a send can't bring its words back as a draft beside the message it replays. In a microtask, not at once: swapping
	// chats sets the composer before the focus moves (store/chat.ts swapDraft, then openChat or the `opened`), and a
	// write between the two would file the next chat's empty box under the chat left, removing its draft.
	app.subscribe(
		(s) => s.composer.draft,
		(draft) => (isEmpty(draft) ? queueMicrotask(keepUnsent) : keepSoon()),
	);
	// iOS may drop a Home Screen app's page while it is in the background, with no other warning.
	addEventListener("pagehide", keepUnsent);
	document.addEventListener("visibilitychange", () => {
		if (document.visibilityState === "hidden") keepUnsent();
	});
	addEventListener("storage", (event) => keptElsewhere(event.key, event.newValue));
}

/**
 * Another tab changed this device's storage (the `storage` event). A key this page wrote that it removed (it took the
 * draft or the message in at load too, and sent that draft, or had that message's ack) is written back as this page
 * last wrote it while this page still holds it, so a reload of this page doesn't lose it; a message is acknowledged
 * here too in time, and the server takes it once. All storage cleared: everything this page holds is written again.
 */
export function keptElsewhere(key: string | null, newValue: string | null): void {
	const storage = safeStorage();
	if (!storage) return;
	if (key === null) {
		draftsWritten.clear();
		sentWritten.clear();
		return keepUnsent();
	}
	if (newValue !== null) return;
	if (key.startsWith(DRAFT_PREFIX)) {
		const id = Number(key.slice(DRAFT_PREFIX.length));
		const record = draftsWritten.get(id);
		if (record !== undefined && !put(storage, key, JSON.stringify(record))) draftsWritten.delete(id);
	} else if (key.startsWith(OUTBOX_PREFIX)) {
		const requestId = key.slice(OUTBOX_PREFIX.length);
		const record = sentWritten.get(requestId);
		if (record === undefined) return;
		if (!protocol.outbox.has(requestId) || !put(storage, key, JSON.stringify(record))) sentWritten.delete(requestId);
	}
}

/** Tests: forget what this page wrote. */
export function resetUnsent(): void {
	if (timer !== undefined) clearTimeout(timer);
	timer = undefined;
	draftsWritten.clear();
	sentWritten.clear();
	kinds.clear();
}
