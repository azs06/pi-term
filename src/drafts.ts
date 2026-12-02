/**
 * Draft handoff (docs/multi-device.md, PR 9): each chat's unsent draft is kept here too, so a message half typed on one
 * device is in the composer on the next. A draft is its words, its "@" tags and the files already uploaded for it (by
 * reference: the files themselves are in the user's storage). Never photos: each is a data URL of up to a megabyte, and
 * they stay on the device that took them.
 *
 * One record per chat (`draft:<id>`), written as the user pauses typing. The last write wins; each write gets a time
 * later than the one before (`at`), which is how a client tells a newer draft from an older frame still in flight. An
 * emptied or sent draft is kept as a record without words (`sent` when a message emptied it), so a device that comes
 * back later learns it went rather than keeping its own copy as the newest. A temporary chat's draft is never kept:
 * no other device can show that chat, and nothing of it is meant to outlast it.
 *
 * Bounded: at most MAX_DRAFT_CHARS of text, MAX_DRAFT_FILES files and MAX_DRAFT_TAGS tags each (a bigger draft isn't
 * kept at all), MAX_DRAFTS records (the oldest go first), none kept past DRAFT_MAX_AGE_MS (the daily upkeep removes
 * those no one reads), and a chat's record goes when the chat is deleted.
 */

export const DRAFT_PREFIX = "draft:";
export const draftKey = (conversationId: number) => `${DRAFT_PREFIX}${conversationId}`;

/** A longer draft (a pasted log) stays on its device, as the app keeps one that long only for the page's life. */
export const MAX_DRAFT_CHARS = 50_000;
export const MAX_DRAFT_FILES = 20;
export const MAX_DRAFT_TAGS = 20;
/** Records kept at most, emptied ones included; the least recently written goes first. */
export const MAX_DRAFTS = 100;
/** A record untouched this long is gone, as the app drops a draft kept on the device. */
export const DRAFT_MAX_AGE_MS = 30 * 24 * 60 * 60_000;

/** A file uploaded for the draft (POST /files/upload's answer). */
export type DraftFile = { readonly id: string; readonly name: string; readonly size: number };

/** Something tagged with "@" (public/app/store/types.ts Mention): its kind's fields, nothing else. */
export type DraftTag =
	| { readonly kind: "agent"; readonly id: string; readonly label: string }
	| { readonly kind: "chat"; readonly id: number; readonly label: string }
	| { readonly kind: "project"; readonly id: string; readonly label: string; readonly repo?: string }
	| { readonly kind: "artifact"; readonly label: string; readonly url: string; readonly what: string }
	| { readonly kind: "file"; readonly label: string; readonly path: string; readonly machine?: string };

/** What a draft holds, as a client sends it and gets it. */
export type DraftContent = { readonly text: string; readonly mentions?: readonly DraftTag[]; readonly attachments?: readonly DraftFile[] };

/** A chat's record: its draft (no words once emptied), when it was written, and from which device. */
export type DraftRecord = DraftContent & { readonly at: number; readonly device?: string; readonly sent?: true };

/** A string field of at most `max` characters, or undefined. */
const str = (value: unknown, max: number): string | undefined => (typeof value === "string" && value.length <= max ? value : undefined);

function cleanFile(value: unknown): DraftFile | undefined {
	const f = value as Record<string, unknown> | null;
	const id = str(f?.id, 200);
	const name = str(f?.name, 500);
	const size = f?.size;
	if (!id || name === undefined || typeof size !== "number" || !Number.isSafeInteger(size) || size < 0) return undefined;
	return { id, name, size };
}

function cleanTag(value: unknown): DraftTag | undefined {
	const t = value as Record<string, unknown> | null;
	const label = str(t?.label, 500);
	if (label === undefined) return undefined;
	const opt = (key: string) => {
		const v = str(t?.[key], 2000);
		return v === undefined ? {} : { [key]: v };
	};
	switch (t?.kind) {
		case "agent": {
			const id = str(t.id, 100);
			return id ? { kind: "agent", id, label } : undefined;
		}
		case "chat":
			return typeof t.id === "number" && Number.isSafeInteger(t.id) && t.id > 0 ? { kind: "chat", id: t.id, label } : undefined;
		case "project": {
			const id = str(t.id, 200);
			return id ? { kind: "project", id, label, ...opt("repo") } : undefined;
		}
		case "artifact": {
			const url = str(t.url, 2000);
			const what = str(t.what, 100);
			return url !== undefined && what !== undefined ? { kind: "artifact", label, url, what } : undefined;
		}
		case "file": {
			const path = str(t.path, 2000);
			return path !== undefined ? { kind: "file", label, path, ...opt("machine") } : undefined;
		}
		default:
			return undefined;
	}
}

/**
 * A draft a client sent, as kept: its text, and the well-formed files and tags (tags only with words, as the app keeps
 * them). Undefined for one that can't be kept whole (no text field, text over MAX_DRAFT_CHARS, more than
 * MAX_DRAFT_FILES files or MAX_DRAFT_TAGS tags): it stays on its device, as cutting it would hand on a draft that sends
 * without some of its files. Blank text and no files is an emptied draft.
 */
export function cleanDraft(input: unknown): DraftContent | undefined {
	const d = input as Record<string, unknown> | null;
	if (typeof d?.text !== "string" || d.text.length > MAX_DRAFT_CHARS) return undefined;
	const files = Array.isArray(d.attachments) ? d.attachments : [];
	const words = d.text.trim() !== "";
	const tags = words && Array.isArray(d.mentions) ? d.mentions : [];
	if (files.length > MAX_DRAFT_FILES || tags.length > MAX_DRAFT_TAGS) return undefined;
	const attachments = files.flatMap((f) => cleanFile(f) ?? []);
	const mentions = tags.flatMap((t) => cleanTag(t) ?? []);
	if (!words && attachments.length === 0) return { text: "" };
	return { text: d.text, ...(mentions.length > 0 && { mentions }), ...(attachments.length > 0 && { attachments }) };
}

/** Whether a record holds nothing to send: emptied, or sent. */
export const isEmptyDraft = (d: DraftContent): boolean => d.text.trim() === "" && (d.attachments?.length ?? 0) === 0;

export class Drafts {
	constructor(
		private readonly kv: SyncKvStorage,
		private readonly now: () => number = Date.now,
	) {}

	/** Chat `id`'s record, or undefined for none (or one past DRAFT_MAX_AGE_MS, which goes now). */
	get(id: number): DraftRecord | undefined {
		const record = this.kv.get<DraftRecord>(draftKey(id));
		if (record === undefined) return undefined;
		if (this.now() - record.at > DRAFT_MAX_AGE_MS) {
			this.kv.delete(draftKey(id));
			return undefined;
		}
		return record;
	}

	/**
	 * Keep chat `id`'s draft (emptied: a record without words; `sent` when a message emptied it), written at a time later
	 * than its last record's. A chat's first record makes room: those past their age go, then the oldest beyond MAX_DRAFTS.
	 */
	put(id: number, content: DraftContent, options: { device?: string; sent?: boolean } = {}): DraftRecord {
		const before = this.get(id);
		const at = Math.max(this.now(), (before?.at ?? 0) + 1);
		const record: DraftRecord = isEmptyDraft(content)
			? { text: "", at, ...(options.device !== undefined && { device: options.device }), ...(options.sent && { sent: true as const }) }
			: { ...content, at, ...(options.device !== undefined && { device: options.device }) };
		if (before === undefined) this.makeRoom();
		this.kv.put(draftKey(id), record);
		return record;
	}

	/** Chat `id`'s record goes (the chat was deleted). */
	delete(id: number): void {
		this.kv.delete(draftKey(id));
	}

	/** Room for one more record: those past their age go, then the least recently written beyond MAX_DRAFTS - 1. */
	private makeRoom(): void {
		const kept = this.prune();
		kept.sort((a, b) => b[1] - a[1]);
		for (const [key] of kept.slice(MAX_DRAFTS - 1)) this.kv.delete(key);
	}

	/**
	 * The records past DRAFT_MAX_AGE_MS go (the AgentDO's daily upkeep, and as a chat's first record makes room): a chat
	 * no device opens again is never read, so its draft would stay. Returns the rest, by key, with when each was written.
	 */
	prune(): [string, number][] {
		const now = this.now();
		const kept: [string, number][] = [];
		for (const [key, record] of [...this.kv.list<DraftRecord>({ prefix: DRAFT_PREFIX })]) {
			if (now - (record?.at ?? 0) > DRAFT_MAX_AGE_MS) this.kv.delete(key);
			else kept.push([key, record.at]);
		}
		return kept;
	}
}
