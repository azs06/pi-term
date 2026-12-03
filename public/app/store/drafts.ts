/*
 * Draft handoff (src/drafts.ts): each chat's draft is kept on the server too, so what is half typed on one device is in
 * the composer on the next. This page sends a chat's draft as the user pauses typing (SYNC_DELAY_MS), and at once as it
 * leaves the chat or the page goes; it hears the draft of the chat it shows on each attach and whenever another device
 * writes it (the `draft` frame).
 *
 * The last write wins, but a composer the user is typing in is never overwritten: a newer draft from another device is
 * offered instead (composer.offer, the "Newer draft from <device>" chip over the input), and taking it replaces what is
 * there; either choice, the draft taken or the one kept, is the server's after it. A draft this page holds as the server
 * last had it, or an empty one, is replaced quietly. A message sent from another device empties the draft here too,
 * unless it was changed here since.
 *
 * What goes is a draft's words, its tags and its uploaded files (by reference); photos stay on this device, and taking
 * a draft keeps them. New chat's draft (no chat yet) and the temporary chat's (no other device can show it) stay here.
 *
 * Frames can cross: one this page sends and one another device sent, or a chat's draft read as it attached before this
 * page's write got there. Every record has a time (`at`) later than the last, and a frame no newer than what this page
 * knows is old news. While a write of this page's is on its way, a frame for that chat waits for its answer (`mine`).
 */
import { composerInput } from "../lib/focus.ts";
import { app, newDraft, patch } from "./app.ts";
import { isConnected, sendRaw } from "./connection.ts";
import { current } from "./conversation.ts";
import { deviceId } from "./device.ts";
import { protocol } from "./protocol.ts";
import type { Attachment, Draft, Frame, Mention } from "./types.ts";
import { keepUnsent, MAX_DRAFT_CHARS } from "./unsent.ts";

/** Typing is sent this long after it stops; leaving the chat or the page sends at once. */
export const SYNC_DELAY_MS = 1_000;
/** Typed in this recently, with the input focused, the composer is being typed in: nothing replaces it, it is offered. */
export const ACTIVE_MS = 20_000;
/**
 * A draft with more files or tags than the server keeps (src/drafts.ts) stays on this device, as one too long does:
 * handed on cut, it would send from another device without some of them.
 */
export const MAX_DRAFT_FILES = 20;
export const MAX_DRAFT_TAGS = 20;

/** What a draft frame carries (src/clients.ts SentDraft). */
export type SentDraft = { text: string; mentions?: Mention[]; attachments?: Attachment[]; device?: string; from?: string };
export type DraftFrame = { type: "draft"; conversationId: number; at: number; draft: SentDraft | null; sent?: boolean; mine?: boolean; refused?: string };
/** A newer draft from another device, offered for a chat (the chip). */
export type Offer = SentDraft & { at: number };
/** What the chip shows for the chat on screen. */
export type ShownOffer = { conversationId: number; at: number; label: string; preview: string };

/**
 * The server's version of a chat's draft, as far as this page knows: when it was written, and its content (none: a
 * draft changed here since that version came back with a reload, and what that version held wasn't kept).
 */
type Known = { at: number; body?: string };

const known = new Map<number, Known>();
/** Chats whose draft was changed here and not yet sent. */
const dirty = new Set<number>();
/** Each chat's write on its way, by the content sent, until its `mine` comes. */
const inflight = new Map<number, string>();
/** A frame that came while this page's write for its chat was on its way: judged once that write is answered. */
const deferred = new Map<number, DraftFrame>();
/**
 * Drafts changed before a reload and not known to be on the server, by when the server's version they were changed
 * from was written: each goes up as kept only if the server's is no newer (src/clients.ts takeDraft `base`). Its write
 * may have got there before the page went, and been sent from another device since.
 */
const based = new Map<number, number>();
const offers = new Map<number, Offer>();
/** When the user last changed the draft on screen. */
let lastEdit = 0;
/** Set while this file writes a draft, so the change isn't taken for the user's. */
let applying = false;
let timer: ReturnType<typeof setTimeout> | undefined;

/* ---------- The rules (tested without a page) ---------- */

type Content = Pick<Draft, "text" | "attachments" | "mentions">;

/** What a draft hands on, as text to compare: "" for one with nothing to send (photos aside). Tags count only with words. */
export function draftBody(draft: Partial<Content> | undefined | null): string {
	const text = draft?.text ?? "";
	const attachments = (draft?.attachments ?? []).map(({ id, name, size }) => ({ id, name, size }));
	if (!text.trim() && attachments.length === 0) return "";
	return JSON.stringify({ text, mentions: text.trim() ? (draft?.mentions ?? []) : [], attachments });
}

/**
 * What to do with a chat's draft from the server (`incoming`, as draftBody gives it) given this page's (`local`) and
 * the server's version this page knew before (`known`, undefined for none heard): "same", nothing to do; "take",
 * replace this page's (it is empty, or unchanged since it matched the server); "offer", show the chip (this page's
 * changed since, or is being typed in); "keep", leave it; "push", send this page's (the server never had one, `fresh`,
 * and this page never heard otherwise). `sent`: a message emptied it, which empties a draft unchanged since even while
 * it is typed in. One emptied or sent that this page never heard of keeps this page's here and doesn't put it back: it
 * may be what was sent.
 */
export function decide({ local, known: before, incoming, active, dirty, sent = false, fresh = false }: { local: string; known: string | undefined; incoming: string; active: boolean; dirty: boolean; sent?: boolean; fresh?: boolean }): "same" | "take" | "offer" | "keep" | "push" {
	if (incoming === local) return "same";
	const clean = before !== undefined && local === before && !dirty;
	if (incoming === "") {
		if (clean && (sent || !active)) return "take";
		return before === undefined && !dirty && fresh ? "push" : "keep";
	}
	if (!dirty && !active && (local === "" || clean)) return "take";
	return "offer";
}

/** "Newer draft from iPhone · Safari": the device by its name; this one's other tab; or a device not named. */
export function offerLabel(offer: Pick<Offer, "device" | "from">, self: string = deviceId): string {
	const from = offer.device !== undefined && offer.device === self ? "another tab" : (offer.from ?? "another device");
	return `Newer draft from ${from}`;
}

/** The start of an offered draft's words on one line, or its files when it has none. */
export function offerPreview(offer: Pick<Offer, "text" | "attachments">, max = 120): string {
	const words = offer.text.replace(/\s+/g, " ").trim();
	if (words) return words.length > max ? `${words.slice(0, max - 1)}…` : words;
	const files = offer.attachments ?? [];
	return files.length === 1 ? (files[0]?.name ?? "") : `${files.length} files`;
}

/* ---------- This page's drafts ---------- */

/** Whether chat `id`'s draft is handed on: a chat made (not New chat), and not the temporary chat. */
function handsOn(id: number): boolean {
	if (!(id > 0)) return false;
	if (protocol.temp?.id === id) return false;
	const state = current();
	return !(id === state.focusId && state.focus.kind === "temp");
}

/** Chat `id`'s draft here: the composer's when it is shown, else the one put away (none: nothing typed). */
function localDraft(id: number): Draft | undefined {
	return id === current().focusId ? app.getState().composer.draft : protocol.drafts.get(id);
}

/** Whether the user is typing in chat `id`'s composer now. */
function active(id: number, now = Date.now()): boolean {
	const input = composerInput.current;
	return id === current().focusId && input !== null && typeof document !== "undefined" && document.activeElement === input && now - lastEdit < ACTIVE_MS;
}

/** Put a draft from the server in chat `id`'s place, keeping what isn't handed on (photos, files on their way). */
function setLocal(id: number, draft: SentDraft | null): void {
	const change = { text: draft?.text ?? "", mentions: draft?.mentions ?? [], attachments: draft?.attachments ?? [] };
	applying = true;
	try {
		if (id === current().focusId) patch("composer", { draft: { ...app.getState().composer.draft, ...change } });
		else {
			const next = { ...(protocol.drafts.get(id) ?? newDraft()), ...change };
			if (draftBody(next) === "" && next.photos.length === 0 && !next.busy) protocol.drafts.delete(id);
			else protocol.drafts.set(id, next);
		}
	} finally {
		applying = false;
	}
}

/** Chat `id`'s draft was changed here (typed, a file landed, a note took it): sent once the typing pauses. */
export function draftEdited(id: number): void {
	if (!handsOn(id)) return;
	// Changed now: the last write wins, whatever the server has. Offline, this page can't know what the server will have
	// by the time it is back (the draft may have been sent from another device): the change then goes up only if the
	// server's is still the version it was made from, as a write cut off on its way does (draftsCutOff).
	if (isConnected()) based.delete(id);
	else if (!based.has(id)) based.set(id, heardAt(id));
	dirty.add(id);
	syncSoon();
}

function syncSoon(): void {
	if (timer !== undefined) clearTimeout(timer);
	timer = setTimeout(syncDrafts, SYNC_DELAY_MS);
}

/**
 * Send each draft changed here and not yet sent, unless the server has it already, its chat's last write is still on
 * its way (it goes once that is answered), or it is too big to hand on (too long, or too many files or tags: it stays
 * on this device). Offline, they wait
 * for the socket (connection.ts sends them as it opens).
 */
export function syncDrafts(): void {
	if (timer !== undefined) clearTimeout(timer);
	timer = undefined;
	if (!isConnected()) return;
	for (const id of [...dirty]) {
		if (inflight.has(id)) continue;
		dirty.delete(id);
		if (!handsOn(id)) continue;
		const draft = localDraft(id);
		const body = draftBody(draft);
		const text = body === "" ? "" : (draft?.text ?? "");
		const mentions = text.trim() ? (draft?.mentions ?? []) : [];
		const attachments = (draft?.attachments ?? []).map(({ id: file, name, size }) => ({ id: file, name, size }));
		if (body === known.get(id)?.body || text.length > MAX_DRAFT_CHARS || attachments.length > MAX_DRAFT_FILES || mentions.length > MAX_DRAFT_TAGS) continue;
		const base = based.get(id);
		if (!sendRaw({ type: "draft", conversationId: id, text, ...(mentions.length > 0 && { mentions }), ...(attachments.length > 0 && { attachments }), ...(base !== undefined && { base }) })) {
			dirty.add(id);
			return;
		}
		inflight.set(id, body);
	}
}

/**
 * When chat `id`'s draft was written as this page last heard it (0: never). A message sent from it says so: the server
 * empties no draft written after that on another device (src/clients.ts draftSent).
 */
export function heardAt(id: number): number {
	return known.get(id)?.at ?? 0;
}

/** A message was sent from chat `id`'s composer: the server empties its draft (src/clients.ts draftSent), nothing to send. */
export function draftSent(id: number): void {
	dirty.delete(id);
	offers.delete(id);
	known.set(id, { at: heardAt(id), body: "" });
	// The box the send emptied isn't being typed in.
	lastEdit = 0;
	publishOffer();
}

/**
 * A message from chat `id`'s composer was refused (an `error` naming it): the server left its draft as it was, and
 * sends it next. While the box is as the send left it (empty, nothing typed since), or this page still holds what
 * draftSent assumed, that draft is judged afresh: back in the box. Anything heard and typed since stands.
 */
export function draftUnsent(id: number): void {
	const was = known.get(id);
	if (was === undefined) return;
	if (was.body === "" || (!dirty.has(id) && draftBody(localDraft(id)) === "")) known.set(id, { at: was.at - 1 });
}

/** A `draft` frame: this page's write answered, or a chat's draft as the server has it now. */
export function draftFrame(frame: Frame): void {
	const message = frame as unknown as DraftFrame;
	const id = message.conversationId;
	if (typeof id !== "number") return;
	if (message.mine) {
		const body = message.sent ? "" : inflight.get(id);
		if (!message.sent) {
			inflight.delete(id);
			// Answered: kept, or refused for a newer draft, which comes next and is judged as any other.
			based.delete(id);
		}
		if (message.refused === undefined && body !== undefined && message.at > (known.get(id)?.at ?? -1)) known.set(id, { at: message.at, body });
		const held = deferred.get(id);
		deferred.delete(id);
		if (held !== undefined && !inflight.has(id)) judge(held);
		if (dirty.has(id)) syncSoon();
		// What the server has now is kept on the device with the draft (store/unsent.ts), for after a reload.
		return keepUnsent();
	}
	if (inflight.has(id)) return void deferred.set(id, message);
	judge(message);
	keepUnsent();
}

/** A chat's draft as the server has it: taken, offered, or left (decide), and known from now on. */
function judge(message: DraftFrame): void {
	const id = message.conversationId;
	const before = known.get(id);
	if (before !== undefined && message.at <= before.at) return;
	const incoming = draftBody(message.draft);
	const local = draftBody(localDraft(id));
	const verdict = decide({ local, known: before?.body, incoming, active: active(id), dirty: dirty.has(id), sent: message.sent === true, fresh: message.at === 0 });
	known.set(id, { at: message.at, body: incoming });
	if (verdict === "offer" && message.draft) offers.set(id, { ...message.draft, at: message.at });
	else offers.delete(id);
	if (verdict === "take") {
		setLocal(id, message.draft);
		dirty.delete(id);
	}
	if (verdict === "push") draftEdited(id);
	publishOffer();
}

/** The chip: the draft offered for chat `id` replaces what is there (photos stay), and is the server's again if it wasn't. */
export function takeOffer(id: number = current().focusId): void {
	const offer = offers.get(id);
	if (offer === undefined) return;
	offers.delete(id);
	setLocal(id, offer);
	// Written over by this page since it came (or being written: its answer is on its way): the server has this page's,
	// so it goes back.
	if (inflight.has(id) || draftBody(offer) !== known.get(id)?.body) draftEdited(id);
	else dirty.delete(id);
	publishOffer();
}

/** The chip's ×: what is typed stays, and the offer goes. What is typed is the server's again if it isn't, for every device. */
export function dropOffer(id: number = current().focusId): void {
	if (!offers.delete(id)) return;
	if (draftBody(localDraft(id)) !== known.get(id)?.body) draftEdited(id);
	publishOffer();
}

/** Show the offer for the chat on screen, or none. */
export function publishOffer(): void {
	const id = current().focusId;
	const offer = offers.get(id);
	const shown = app.getState().composer.offer;
	if (offer === undefined) return void (shown !== undefined && patch("composer", { offer: undefined }));
	// Two chats' drafts may be written in the same millisecond: the chat tells them apart.
	if (shown?.conversationId === id && shown.at === offer.at) return;
	patch("composer", { offer: { conversationId: id, at: offer.at, label: offerLabel(offer), preview: offerPreview(offer) } });
}

/**
 * The socket closed: writes on their way may not have got there, so they go again on the next, each only if the
 * server's draft is no newer than the version it was changed from (it may have got there, and been sent from another
 * device since: as after a reload). What waited goes.
 */
export function draftsCutOff(): void {
	for (const id of inflight.keys()) {
		if (!based.has(id)) based.set(id, heardAt(id));
		dirty.add(id);
	}
	inflight.clear();
	deferred.clear();
}

/** How a draft kept on this device stands with the server's: see draftSync. */
export type DraftSync = { synced?: number; edited?: true; differs?: true };

/**
 * How chat `id`'s draft here stands with the server's version (store/unsent.ts keeps it with the draft): `synced`, when
 * the version this page last heard was written; `edited`, changed here and not known to be on the server (or this page
 * never heard of the server's), so it goes up again after a reload if the server's is still that version; `differs`,
 * not the same as that version but left so (an offer not taken, a draft kept after a send elsewhere, one too big to
 * hand on), so it doesn't go up by itself. None for a draft not handed on.
 */
export function draftSync(id: number, draft: Partial<Content>): DraftSync {
	if (!handsOn(id)) return {};
	const was = known.get(id);
	const edited = dirty.has(id) || inflight.has(id) || was === undefined;
	const differs = !edited && was.body !== draftBody(draft);
	return { ...(was !== undefined && { synced: was.at }), ...(edited && { edited: true as const }), ...(differs && { differs: true as const }) };
}

/**
 * The chats whose draft was changed here and isn't on the server yet: one emptied is kept on the device too (as
 * empty), so a reload doesn't bring back from the server what was deleted.
 */
export function editedDrafts(): number[] {
	return [...new Set([...dirty, ...inflight.keys()])];
}

/**
 * A draft kept on this device, brought back at load (`draft`, empty for one emptied): unchanged since the server's
 * version written at `synced`; changed since (`edited`), when it goes up as the socket opens unless the server's is
 * newer than that version (its write may have got there, and been sent elsewhere since: then it is offered or kept
 * here, the user's to choose); or left different (`differs`). Nothing as old as that version replaces it or is offered.
 */
export function restoreSynced(id: number, { synced, edited, differs }: DraftSync, draft: Partial<Content>): void {
	if (known.has(id) || !(id > 0)) return;
	if (synced !== undefined) known.set(id, edited || differs ? { at: synced } : { at: synced, body: draftBody(draft) });
	if (edited) {
		dirty.add(id);
		based.set(id, synced ?? 0);
	}
}

/**
 * A message kept on this device, sent again after a reload, empties chat `id`'s draft as the server had it at `at`
 * (src/clients.ts draftSent): the server's copy of what it sent isn't put back in the box meanwhile.
 */
export function restoreSent(id: number, at: number): void {
	if (!known.has(id) && id > 0) known.set(id, { at, body: "" });
}

/**
 * Follow the composer (main.tsx, once): the user's changes to the draft on screen are sent as typing pauses; leaving a
 * chat sends its draft at once and shows the next one's offer; the page going sends what is left.
 */
export function installDrafts(): void {
	app.subscribe(
		(s) => s.composer.draft,
		(draft, before) => {
			// Another chat's draft brought out (a different key), or this file's own write: not the user's change.
			if (applying || draft.key !== before.key || draftBody(draft) === draftBody(before)) return;
			lastEdit = Date.now();
			draftEdited(current().focusId);
		},
	);
	app.subscribe(
		(s) => s.conv.focusId,
		() => {
			// The next chat's box isn't being typed in yet.
			lastEdit = 0;
			syncDrafts();
			publishOffer();
		},
	);
	addEventListener("pagehide", syncDrafts);
	document.addEventListener("visibilitychange", () => {
		if (document.visibilityState === "hidden") syncDrafts();
	});
}

/** Tests: forget everything. */
export function resetDrafts(): void {
	if (timer !== undefined) clearTimeout(timer);
	timer = undefined;
	known.clear();
	dirty.clear();
	inflight.clear();
	deferred.clear();
	based.clear();
	offers.clear();
	lastEdit = 0;
	applying = false;
}
