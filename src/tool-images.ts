import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import type { Message, ToolResultMessage } from "@earendil-works/pi-ai";
import { type Conversation, LiveDoc, type ToolExecutionResult } from "@earendil-works/pi-durable";

/**
 * Out-of-band storage for tool-result images (screenshots, view_image, browser, etc.) in the Durable Object's SQLite.
 *
 * Storing base64 images inline inside `pi.tool-result` entries bloats transcript rows (capped at 2 MB by DO SQLite) and
 * loads every image of a long run into the 128 MB Durable Object heap on every generation step. Instead, `afterTool`
 * stores each image one-per-row in `pt_tool_images`, replaces it in `result.output` with a short placeholder text block,
 * and records the image's ref `{ block, id, mimeType, chars }` in `result.details` (never in text, so untrusted tool
 * output cannot forge a ref).
 *
 * `beforeRequest` then hydrates a deterministic subset of tool results from `request.messages` alone (no in-memory
 * state, so retries and restarts send the exact same bytes and the provider prompt cache holds):
 * - The newest image-bearing tool round is always hydrated whole (e.g. an 8-part `full_page` capture is never cut).
 * - Older tool results are hydrated newest-to-oldest within `MAX_REQUEST_IMAGE_CHARS`, dropping whole results rather
 *   than some of their parts.
 * - Lookups are always scoped by `(id, conversation_id)`, and a missing blob falls back to the placeholder text without
 *   failing the request.
 * - Rows are only pruned while the conversation is idle (`live.run === undefined`), or when forgotten / purged.
 */

export const TOOL_IMAGES_TABLE = "pt_tool_images";
export const TOOL_IMAGES_DETAILS_KEY = "ptToolImages";

/** Most base64 characters one stored image row may hold (~1.4 MB raw), comfortably under DO SQLite's 2 MB row limit. */
export const MAX_STORED_IMAGE_CHARS = 1_900_000;

/** Total base64 characters of hydrated tool-result images per model request (~4.3 MB raw), beyond the newest round. */
export const MAX_REQUEST_IMAGE_CHARS = 6_000_000;

export type ToolImageRef = {
	readonly block: number;
	readonly id: string;
	readonly mimeType: string;
	readonly chars: number;
};

const sizeOf = (chars: number) => `${((chars * 0.75) / (1024 * 1024)).toFixed(1)} MB`;

export const isPlainObject = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

/** Deterministic placeholder text kept in `output[block]` when an image is omitted or its blob is gone. */
export function omittedImageNote(mimeType: string, chars: number): string {
	return `(An earlier image (${mimeType}, ${sizeOf(chars)}) was omitted here to stay within the request budget.)`;
}

/** Validated `ptToolImages` refs from a tool result's `details` (never from message text). */
export function toolImageRefs(details: unknown): ToolImageRef[] {
	if (!isPlainObject(details)) return [];
	const raw = details[TOOL_IMAGES_DETAILS_KEY];
	if (!Array.isArray(raw)) return [];
	const refs: ToolImageRef[] = [];
	for (const item of raw) {
		if (!isPlainObject(item)) continue;
		const { block, id, mimeType, chars } = item;
		if (
			typeof block === "number" &&
			Number.isInteger(block) &&
			block >= 0 &&
			typeof id === "string" &&
			id.length > 0 &&
			typeof mimeType === "string" &&
			mimeType.length > 0 &&
			typeof chars === "number" &&
			Number.isFinite(chars) &&
			chars >= 0
		) {
			refs.push({ block, id, mimeType, chars });
		}
	}
	return refs;
}

/** Return `details` without `ptToolImages` (or `undefined` when no other keys remain). */
export function stripToolImageRefs(details: unknown): JsonValue | undefined {
	if (!isPlainObject(details) || !(TOOL_IMAGES_DETAILS_KEY in details)) return details as JsonValue | undefined;
	const { [TOOL_IMAGES_DETAILS_KEY]: _removed, ...rest } = details;
	return Object.keys(rest).length === 0 ? undefined : (rest as JsonValue);
}

/** All `pt_tool_images` ids referenced in a transcript entry's `model` messages (read before `redactEntry` blanks details). */
export function toolImageIdsInEntry(record: Record<string, unknown>): string[] {
	if (!Array.isArray(record.model)) return [];
	const ids: string[] = [];
	for (const message of record.model) {
		if (!isPlainObject(message)) continue;
		for (const ref of toolImageRefs(message.details)) ids.push(ref.id);
	}
	return ids;
}

const hasTable = (storage: DurableObjectStorage, name: string) =>
	storage.sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", name).toArray().length > 0;

/** Delete specific blob ids directly on `storage` (safe before `Harness.open`, e.g. during `applyForget`). */
export function deleteToolImagesByIds(storage: DurableObjectStorage, ids: readonly string[]): number {
	if (ids.length === 0 || !hasTable(storage, TOOL_IMAGES_TABLE)) return 0;
	let deleted = 0;
	// SQLite allows at most 100 bound parameters per query in DO storage.
	for (let i = 0; i < ids.length; i += 90) {
		const chunk = ids.slice(i, i + 90);
		const placeholders = chunk.map(() => "?").join(",");
		deleted += storage.sql.exec(`DELETE FROM ${TOOL_IMAGES_TABLE} WHERE id IN (${placeholders})`, ...chunk).rowsWritten;
	}
	return deleted;
}

/** Delete all blobs belonging to a conversation directly on `storage` (safe during `applyForget`). */
export function deleteToolImagesForConversation(storage: DurableObjectStorage, conversationId: number): number {
	if (!hasTable(storage, TOOL_IMAGES_TABLE)) return 0;
	return storage.sql.exec(`DELETE FROM ${TOOL_IMAGES_TABLE} WHERE conversation_id = ?`, conversationId).rowsWritten;
}

/** SQLite-backed store for tool-result image blobs inside a Durable Object. */
export class ToolImageStore {
	private ready = false;

	constructor(private readonly storage: DurableObjectStorage) {}

	private ensure(): void {
		if (this.ready) return;
		this.storage.sql.exec(`
			CREATE TABLE IF NOT EXISTS ${TOOL_IMAGES_TABLE} (
				id TEXT PRIMARY KEY,
				conversation_id INTEGER NOT NULL,
				mime_type TEXT NOT NULL,
				data TEXT NOT NULL,
				chars INTEGER NOT NULL,
				created_at INTEGER NOT NULL
			)
		`);
		this.storage.sql.exec(`CREATE INDEX IF NOT EXISTS ${TOOL_IMAGES_TABLE}_conv ON ${TOOL_IMAGES_TABLE} (conversation_id, created_at)`);
		this.ready = true;
	}

	put(conversationId: number, mimeType: string, data: string, now = Date.now()): string {
		this.ensure();
		const id = crypto.randomUUID();
		this.storage.sql.exec(
			`INSERT INTO ${TOOL_IMAGES_TABLE} (id, conversation_id, mime_type, data, chars, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
			id,
			conversationId,
			mimeType,
			data,
			data.length,
			now,
		);
		return id;
	}

	putBatch(conversationId: number, items: readonly { readonly mimeType: string; readonly data: string }[], now = Date.now()): string[] {
		this.ensure();
		const ids: string[] = [];
		this.storage.transactionSync(() => {
			for (const item of items) {
				const id = crypto.randomUUID();
				this.storage.sql.exec(
					`INSERT INTO ${TOOL_IMAGES_TABLE} (id, conversation_id, mime_type, data, chars, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
					id,
					conversationId,
					item.mimeType,
					item.data,
					item.data.length,
					now,
				);
				ids.push(id);
			}
		});
		return ids;
	}

	get(conversationId: number, id: string): { readonly mimeType: string; readonly data: string } | undefined {
		this.ensure();
		const row = this.storage.sql
			.exec<{ mime_type: string; data: string }>(`SELECT mime_type, data FROM ${TOOL_IMAGES_TABLE} WHERE id = ? AND conversation_id = ?`, id, conversationId)
			.next();
		return row.done ? undefined : { mimeType: row.value.mime_type, data: row.value.data };
	}

	deleteConversation(conversationId: number): number {
		if (!this.ready && !hasTable(this.storage, TOOL_IMAGES_TABLE)) return 0;
		this.ready = true;
		return this.storage.sql.exec(`DELETE FROM ${TOOL_IMAGES_TABLE} WHERE conversation_id = ?`, conversationId).rowsWritten;
	}

	deleteExcept(conversationId: number, keepIds: ReadonlySet<string>): number {
		if (!this.ready && !hasTable(this.storage, TOOL_IMAGES_TABLE)) return 0;
		this.ready = true;
		if (keepIds.size === 0) return this.deleteConversation(conversationId);
		const existing = this.storage.sql.exec<{ id: string }>(`SELECT id FROM ${TOOL_IMAGES_TABLE} WHERE conversation_id = ?`, conversationId).toArray();
		const drop = existing.map((row) => row.id).filter((id) => !keepIds.has(id));
		return deleteToolImagesByIds(this.storage, drop);
	}

	conversationsWithImages(): number[] {
		if (!this.ready && !hasTable(this.storage, TOOL_IMAGES_TABLE)) return [];
		this.ready = true;
		return this.storage.sql.exec<{ conversation_id: number }>(`SELECT DISTINCT conversation_id FROM ${TOOL_IMAGES_TABLE}`).toArray().map((row) => row.conversation_id);
	}

	count(conversationId?: number): number {
		if (!this.ready && !hasTable(this.storage, TOOL_IMAGES_TABLE)) return 0;
		this.ready = true;
		if (conversationId === undefined) return this.storage.sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM ${TOOL_IMAGES_TABLE}`).one().n;
		return this.storage.sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM ${TOOL_IMAGES_TABLE} WHERE conversation_id = ?`, conversationId).one().n;
	}
}

/**
 * Offload eligible image blocks (each `<= MAX_STORED_IMAGE_CHARS`) from a top-level tool result into `pt_tool_images`.
 * Returns `undefined` when the result has no eligible images (or carries non-object custom `details`).
 * Any single image exceeding `MAX_STORED_IMAGE_CHARS` is left in place for `withoutOversizedImages()` to guard.
 */
export function offloadToolImages(store: ToolImageStore, conversationId: number, result: ToolExecutionResult, now = Date.now()): ToolExecutionResult | undefined {
	const output = result.output ?? [];
	const eligible: { readonly block: number; readonly mimeType: string; readonly data: string }[] = [];
	for (let i = 0; i < output.length; i++) {
		const block = output[i]!;
		if (block.type === "image" && block.data.length <= MAX_STORED_IMAGE_CHARS) {
			eligible.push({ block: i, mimeType: block.mimeType, data: block.data });
		}
	}
	if (eligible.length === 0) return undefined;
	if (result.details !== undefined && !isPlainObject(result.details)) return undefined;

	const ids = store.putBatch(conversationId, eligible, now);
	const byBlock = new Map<number, ToolImageRef>();
	const refs: ToolImageRef[] = [];
	for (let i = 0; i < eligible.length; i++) {
		const item = eligible[i]!;
		const ref: ToolImageRef = { block: item.block, id: ids[i]!, mimeType: item.mimeType, chars: item.data.length };
		refs.push(ref);
		byBlock.set(item.block, ref);
	}
	const nextOutput = output.map((block, index) => {
		const ref = byBlock.get(index);
		return ref === undefined ? block : { type: "text" as const, text: omittedImageNote(ref.mimeType, ref.chars) };
	});
	const details = {
		...(isPlainObject(result.details) ? result.details : {}),
		[TOOL_IMAGES_DETAILS_KEY]: refs,
	};
	// `read` mirrors its image in `structuredOutput`: replace it so storing the transcript row stays tiny.
	const structured = result.structuredOutput as { type?: unknown; data?: unknown; mimeType?: unknown } | undefined;
	const structuredImage = isPlainObject(structured) && structured.type === "image" && typeof structured.data === "string" && structured.data.length <= MAX_STORED_IMAGE_CHARS;
	return {
		...result,
		output: nextOutput,
		details,
		...(structuredImage ? { structuredOutput: omittedImageNote(String(structured.mimeType), (structured.data as string).length) } : {}),
	};
}

/**
 * Pure, stateless planner deciding which `toolResult` message indices to hydrate from `messages` alone.
 *
 * - Always includes every image-bearing `toolResult` in the newest image-bearing tool round whole (never cuts an
 *   8-part `full_page` capture or splits a parallel tool round).
 * - Walks older image-bearing `toolResult` messages newest-to-oldest, including whole results while total base64 chars
 *   stay within `maxChars`, and stops at the first result that doesn't fit (keeps a clean contiguous suffix and drops
 *   whole results, never individual parts).
 */
export function planToolImageHydration(messages: readonly Message[], maxChars = MAX_REQUEST_IMAGE_CHARS): Set<number> {
	const candidates: { readonly index: number; readonly chars: number }[] = [];
	let inlineToolChars = 0;
	for (let i = 0; i < messages.length; i++) {
		const message = messages[i]!;
		if (message.role !== "toolResult") continue;
		for (const block of message.content) {
			if (block.type === "image") inlineToolChars += block.data.length;
		}
		const refs = toolImageRefs(message.details);
		if (refs.length > 0) {
			candidates.push({ index: i, chars: refs.reduce((sum, ref) => sum + ref.chars, 0) });
		}
	}
	if (candidates.length === 0) return new Set();

	const lastIdx = candidates[candidates.length - 1]!.index;
	let roundStart = lastIdx;
	while (roundStart > 0 && messages[roundStart - 1]!.role === "toolResult") roundStart--;
	let roundEnd = lastIdx;
	while (roundEnd + 1 < messages.length && messages[roundEnd + 1]!.role === "toolResult") roundEnd++;

	const chosen = new Set<number>();
	let usedChars = inlineToolChars;
	for (const candidate of candidates) {
		if (candidate.index >= roundStart && candidate.index <= roundEnd) {
			chosen.add(candidate.index);
			usedChars += candidate.chars;
		}
	}
	for (let c = candidates.length - 1; c >= 0; c--) {
		const candidate = candidates[c]!;
		if (candidate.index >= roundStart) continue;
		if (usedChars + candidate.chars > maxChars) break;
		chosen.add(candidate.index);
		usedChars += candidate.chars;
	}
	return chosen;
}

/**
 * Hydrate selected `toolResult` messages in `messages` from `store` (scoped to `conversationId`).
 * Missing blobs remain as their placeholder text blocks and never fail the request.
 */
export function hydrateToolImages(
	store: ToolImageStore,
	conversationId: number,
	messages: readonly Message[],
	maxChars = MAX_REQUEST_IMAGE_CHARS,
): Message[] | undefined {
	const chosen = planToolImageHydration(messages, maxChars);
	if (chosen.size === 0) return undefined;
	let changed = false;
	const next = messages.map((message, index) => {
		if (!chosen.has(index) || message.role !== "toolResult") return message;
		const refs = toolImageRefs(message.details);
		if (refs.length === 0) return message;
		const content = [...message.content];
		let messageChanged = false;
		for (const ref of refs) {
			if (ref.block < 0 || ref.block >= content.length || content[ref.block]!.type !== "text") continue;
			const blob = store.get(conversationId, ref.id);
			if (blob === undefined) continue;
			content[ref.block] = { type: "image", data: blob.data, mimeType: blob.mimeType };
			messageChanged = true;
		}
		if (!messageChanged) return message;
		changed = true;
		return { ...message, content } as ToolResultMessage;
	});
	return changed ? next : undefined;
}

/**
 * Prune `pt_tool_images` rows for `conversation` ONLY when it is idle (`live.run === undefined`).
 *
 * - `mode: "all"` (Main chat, dedicated agents, helpers, jobs): no future run reuses previous runs' tool images, so
 *   every blob for the conversation can be deleted once idle.
 * - `mode: "active"` (threads, temp chats, coding sessions, project chats): follow-up turns still see previous turns
 *   after the latest head marker, so keep only refs reachable in active entries (newest image-bearing round + up to
 *   `maxChars`) and delete everything older or behind a compaction/reset head marker.
 */
export async function pruneConversationToolImages(
	conversation: Conversation,
	store: ToolImageStore,
	mode: "all" | "active",
	context: Context,
	maxChars = MAX_REQUEST_IMAGE_CHARS,
): Promise<number> {
	const convId = Number(conversation.id);
	if (store.count(convId) === 0) return 0;
	return await conversation.commit(async (tx) => {
		const live = await tx.doc(LiveDoc, conversation.id);
		if (live.run !== undefined) return 0;
		if (mode === "all") return store.deleteConversation(convId);

		const head = await tx.latestHeadMarker(conversation.id);
		const keepIds = new Set<string>();
		let usedChars = 0;
		let foundNewestRound = false;
		let inNewestRound = false;
		let cursor: Parameters<typeof tx.scanEntries>[2];
		let done = false;
		do {
			const page = await tx.scanEntries(
				{ conversationId: conversation.id, ...(head?.head === undefined ? {} : { minEntryId: head.head }), order: "descending" },
				32,
				cursor,
			);
			for (const entry of page.items) {
				if (entry.model === undefined) continue;
				for (const message of [...entry.model].toReversed()) {
					if (message.role !== "toolResult") {
						if (inNewestRound) inNewestRound = false;
						continue;
					}
					const refs = toolImageRefs(message.details);
					if (refs.length === 0) continue;
					const chars = refs.reduce((sum, ref) => sum + ref.chars, 0);
					if (!foundNewestRound) {
						foundNewestRound = true;
						inNewestRound = true;
					}
					if (inNewestRound) {
						for (const ref of refs) keepIds.add(ref.id);
						usedChars += chars;
						continue;
					}
					if (usedChars + chars > maxChars) {
						done = true;
						break;
					}
					for (const ref of refs) keepIds.add(ref.id);
					usedChars += chars;
				}
				if (done) break;
			}
			cursor = page.next;
		} while (!done && cursor !== undefined);
		return store.deleteExcept(convId, keepIds);
	}, context);
}
