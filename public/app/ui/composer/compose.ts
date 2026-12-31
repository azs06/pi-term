/*
 * What the composer does, outside any component: sending, attaching photos and files, saving a note. Each reads the
 * draft from the store when it runs (a file uploading lands in the draft it was added to, by key), and the + button
 * and the file pickers through refs the components set.
 */
import { MAX_ATTACHMENT_BYTES } from "../../lib/files.ts";
import { focusComposer } from "../../lib/focus.ts";
import { toast } from "../../lib/toast.ts";
import { app, pinToBottom } from "../../store/app.ts";
import { addSending, mainLabel, severalMachines, sizeLabel, tagLine } from "../../state.js";
import { addToDraft, draftByKey, dropNoteFrom, replaceDraft, setDraftText } from "../../store/chat.ts";
import { send } from "../../store/connection.ts";
import { draftSent, heardAt } from "../../store/drafts.ts";
import { commit, current, notify } from "../../store/conversation.ts";
import { authHeaders } from "../../store/queries.ts";
import type { Attachment, Draft, Mention, Photo } from "../../store/types.ts";
import { holdsNow } from "./LimitHold.tsx";
import { keptMentions, sandboxTag } from "./mentions.ts";

/**
 * The composer's placeholder, short enough for a phone's one line. While a task runs, a message steers it (after its
 * next step) or queues as a follow-up. While that task waits on the user's answer to an approval card for this chat,
 * the step can't end until the card is answered: a message answers nothing, it is read after the answer, so it says so.
 */
export function composerPlaceholder({ busy, waiting, temporary, agentTitle, main }: { busy: boolean; waiting: boolean; temporary: boolean; agentTitle?: string; main: boolean }): string {
	if (busy && waiting) return "Steer or queue for after your answer";
	if (busy) return "Steer this task or queue a follow-up";
	if (temporary) return `Message ${mainLabel()} (temporary)`;
	if (agentTitle) return `Message ${agentTitle}`;
	return main ? `Message ${mainLabel()}` : "Ask anything";
}

/* Photos to send with the next message, shrunk in the browser so a phone photo is a few hundred KB, not several MB. */
export const MAX_PHOTOS = 4;
const MAX_EDGE = 1280;
/** Base64 characters for all photos of one message (the server's limit: they are stored in one transcript row). */
export const MAX_PHOTO_CHARS = 1_400_000;

/**
 * The + button (#add): what is attaching or saving a note disables it, and so does compacting memory, which gets the
 * element itself. Set imperatively, never as a prop, so the two don't undo each other.
 */
export const addButton: { current: HTMLButtonElement | null } = { current: null };
export const pickers: Record<"photos" | "camera" | "files", { current: HTMLInputElement | null }> = { photos: { current: null }, camera: { current: null }, files: { current: null } };

export function why(error: unknown): string {
	return String((error as { message?: unknown } | null | undefined)?.message ?? error);
}

const isEmpty = (draft: Pick<Draft, "text" | "photos" | "attachments">): boolean => !draft.text.trim() && draft.photos.length === 0 && draft.attachments.length === 0;

export function hasSomething(draft: Pick<Draft, "text" | "photos" | "attachments">): boolean {
	return !isEmpty(draft);
}

/**
 * The message's text: what was typed, then a line naming each attached file for the agent's attachment tool, then one
 * for each thing tagged with "@" (last, so the app shows them as chips: state.js `splitTags`).
 */
export function submitText(typed: string, attachments: readonly Attachment[], mentions: readonly Mention[] = []): string {
	const named = attachments.map((f) => `[Attached file "${f.name}" (${sizeLabel(f.size)}), id ${f.id}: save it to the machine with the attachment tool to use it]`);
	return [typed, ...named, ...mentions.map(tagLine)].filter(Boolean).join("\n");
}

/** Send the draft: `steer` adds it to the current task after its next step; otherwise it is queued or starts one. */
export function submit(steer: boolean): void {
	const draft = app.getState().composer.draft;
	const typed = draft.text.trim();
	// A file still being added (Enter right after a paste) would miss this message and turn up in the next one.
	if (draft.busy) return toast("info", "Still adding your file; send once it's in.");
	if (isEmpty(draft)) return;
	// Held at its agent's spend limit (the strip above the input has the ways on): kept here, as the server would refuse it.
	const shown = current();
	if (!steer && holdsNow(shown.summaries.find((row) => row.id === shown.focusId)?.agent as Parameters<typeof holdsNow>[0])) return toast("info", "Daily limit reached.");
	const images = draft.photos.map(({ data, mimeType }) => ({ data, mimeType }));
	// Tags whose "@name" is still in the text; the agents among them get it in their own chats too.
	const mentions = keptMentions(typed, draft.mentions);
	const agents = mentions.flatMap((m) => (m.kind === "agent" ? [m.id] : []));
	const sandbox = sandboxTag(typed);
	const text = submitText(typed, draft.attachments, sandbox ? [...mentions, sandbox] : mentions);
	const requestId = crypto.randomUUID();
	// `clearsDraft`: the chat's draft is used up on every device, unless written on another since this page heard it
	// (src/clients.ts draftSent), so sending it again (the socket closed before its ack, a reload) empties nothing newer.
	const sent = send({ type: "submit", text, steer, requestId, clearsDraft: heardAt(current().focusId), ...(images.length > 0 && { images }), ...((agents.length > 0 || sandbox) && { mentions: { ...(agents.length > 0 && { agents }), ...(sandbox && { sandbox: sandbox.size }) } }) });
	// In the chat at once, not after the round trip to the agent. One held for a new chat not made yet isn't shown.
	const conversationId = sent?.conversationId;
	const photos = draft.photos.map((p) => p.url);
	if (conversationId !== undefined) commit((s) => addSending(s, { requestId, conversationId, text }, photos));
	replaceDraft({ text: "", photos: [], attachments: [], mentions: [] });
	// Emptied by the send, which the server does on every device: not a change to send as well.
	if (conversationId !== undefined) draftSent(conversationId);
	pinToBottom();
}

export async function uploadAttachment(file: File, signal?: AbortSignal): Promise<Attachment> {
	if (file.size > MAX_ATTACHMENT_BYTES) throw new Error(`${file.name} is over 95 MB`);
	const response = await fetch(`/files/upload?name=${encodeURIComponent(file.name)}`, { method: "POST", headers: authHeaders({ "content-type": "application/octet-stream" }), body: file, signal });
	const result = (await response.json().catch(() => ({}))) as Attachment & { error?: string };
	if (!response.ok) throw new Error(result.error ?? `upload failed (${response.status})`);
	return result;
}

export async function shrink(file: File): Promise<Photo> {
	const bitmap = await createImageBitmap(file);
	const scale = Math.min(1, MAX_EDGE / Math.max(bitmap.width, bitmap.height));
	const canvas = document.createElement("canvas");
	canvas.width = Math.round(bitmap.width * scale);
	canvas.height = Math.round(bitmap.height * scale);
	canvas.getContext("2d")?.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
	bitmap.close?.();
	const url = canvas.toDataURL("image/jpeg", 0.8);
	return { url, mimeType: "image/jpeg", data: url.slice(url.indexOf(",") + 1) };
}

/** The batches still being added to each draft (by key), so a stalled upload, which holds Send back, can be given up. */
const adding = new Map<number, Set<AbortController>>();

export function cancelAdding(key: number): void {
	for (const batch of adding.get(key) ?? []) batch.abort();
}

/** Whatever was picked: pictures shrink to photos sent with the message, anything else uploads at once. */
export async function addFiles(chosen: File[]): Promise<void> {
	const draft = app.getState().composer.draft;
	const images = chosen.filter((f) => f.type.startsWith("image/"));
	// The chat's draft these are for: another chat may be shown by the time each is ready (store/chat.ts swapDraft).
	const key = draft.key;
	const files = [...chosen.filter((file) => !file.type.startsWith("image/")), ...images];
	let remaining = files.length;
	if (!remaining) return;
	addToDraft(key, { busy: remaining });
	const stop = new AbortController();
	const batches = adding.get(key) ?? new Set();
	adding.set(key, batches.add(stop));
	try {
		for (const file of files) {
			const image = file.type.startsWith("image/");
			try {
				if (image) {
					const photo = await shrink(file);
					if (stop.signal.aborted) break;
					const photos = draftByKey(key)?.photos ?? [];
					// Asked as each is ready: another pick or paste may have landed since.
					if (photos.length >= MAX_PHOTOS) {
						notify("error", `A message can carry ${MAX_PHOTOS} photos; send these first.`);
						break;
					}
					if (photos.reduce((sum, p) => sum + p.data.length, photo.data.length) > MAX_PHOTO_CHARS) {
						notify("error", "That's as many photos as one message can carry; send these first.");
						break;
					}
					addToDraft(key, { photos: [photo], busy: -1 });
				} else {
					const uploaded = await uploadAttachment(file, stop.signal);
					if (stop.signal.aborted) break;
					addToDraft(key, { attachments: [uploaded], busy: -1 });
				}
			} catch (error) {
				// Given up by the user, not a failure: `finally` takes off what is left.
				if (stop.signal.aborted) break;
				addToDraft(key, { busy: -1 });
				notify("error", image ? `Could not read ${file.name} as a photo.` : `Could not attach ${file.name}: ${why(error)}`);
			}
			remaining--;
		}
	} finally {
		batches.delete(stop);
		if (!batches.size) adding.delete(key);
		// The photo budget or a cancel can end this batch early. Leave other batches on the same draft alone.
		if (remaining) addToDraft(key, { busy: -remaining });
	}
}

/* Save as note: the typed text straight into workspace/inbox.md (and the chat), no model call. */
export async function saveNote(): Promise<void> {
	const text = app.getState().composer.draft.text.trim();
	if (!text) return focusComposer();
	// The chat it was typed in: another may be shown by the time it is saved.
	const from = current().focusId;
	const add = addButton.current;
	if (add) add.disabled = true;
	try {
		const response = await fetch("/capture", { method: "POST", headers: authHeaders({ "content-type": "application/json" }), body: JSON.stringify({ text, requestId: crypto.randomUUID() }) });
		const result = (await response.json()) as { written?: boolean; error?: string };
		if (!response.ok) throw new Error(result.error ?? String(response.status));
		// Out of the draft it came from: the composer if that chat is shown, else its kept draft (not another chat's). Only
		// while it still holds the note's words: a draft that came from another device meanwhile isn't the note, and stays.
		if (current().focusId === from) {
			if (app.getState().composer.draft.text.trim() === text) setDraftText("");
		} else dropNoteFrom(from, text);
		pinToBottom();
		toast(result.written ? "success" : "info", result.written ? "Saved to workspace/inbox.md." : `Noted; it goes into workspace/inbox.md when ${wakes()}.`);
	} catch (error) {
		toast("error", `Could not save the note: ${why(error)}`);
	} finally {
		if (add) add.disabled = false;
	}
}

export const voiceSupported = typeof MediaRecorder !== "undefined" && typeof navigator.mediaDevices?.getUserMedia === "function";
export const MAX_VOICE_MS = 2 * 60_000;

export function voiceType(): string {
	return ["audio/mp4", "audio/webm;codecs=opus", "audio/webm"].find((type) => MediaRecorder.isTypeSupported?.(type)) ?? "";
}

export function clock(elapsed: number): string {
	return `${Math.floor(elapsed / 60_000)}:${String(Math.floor((elapsed % 60_000) / 1000)).padStart(2, "0")}`;
}

/** What a capture waits for while no machine can write it: the Mac, or with several, any of them (src/capture.ts). */
const wakes = (): string => (severalMachines(current().runners) ? "one of your machines wakes" : "your Mac wakes");

export async function saveVoice(blob: Blob): Promise<void> {
	try {
		const response = await fetch(`/capture/voice?requestId=${crypto.randomUUID()}`, { method: "POST", headers: authHeaders({ "content-type": blob.type.split(";")[0] || "audio/webm" }), body: blob });
		const result = (await response.json()) as { written?: boolean; error?: string };
		if (!response.ok) throw new Error(result.error ?? String(response.status));
		pinToBottom();
		toast(result.written ? "success" : "info", result.written ? "Voice note saved to workspace/inbox.md." : `Voice note noted; it goes into workspace/inbox.md when ${wakes()}.`);
	} catch (error) {
		toast("error", `Could not save the voice note: ${why(error)}`);
	}
}
