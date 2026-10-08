/**
 * Erasing what the user asked pi-term to forget from pi-durable's own tables, beside OptChat's. pi-durable treats
 * transcript entries as immutable and has no delete, so this rewrites its rows in place. That is safe here: entries
 * are plain JSON rows (`JSON.stringify`) with no hash chain linking them, pi-durable caches documents but reads entries
 * from storage, and every table checks `json_valid`, so a bad rewrite fails the transaction instead of corrupting a row.
 *
 * Text already sent to a model provider cannot be recalled; this erases pi-term's own copies.
 */

/** What a forgotten message reads as, everywhere. */
export const FORGOTTEN = "(forgotten at the user's request)";

/**
 * Strings shorter than this are erased only inside the forgotten entries themselves: elsewhere they could be anything
 * ("ok", a common path), and replacing them everywhere would damage unrelated rows.
 */
export const MIN_SCRUB = 24;

/** Keys whose values are identifiers or metadata, never the user's content. */
const NOT_CONTENT = new Set(["id", "toolCallId", "type", "role", "name", "toolName", "model", "provider", "api", "signature", "thinkingSignature", "stopReason", "responseId"]);

type Message = { role?: string; content?: unknown; details?: unknown; [key: string]: unknown };

/** The message with its content replaced by FORGOTTEN, keeping what ties it to the rest (role, ids, timestamps). */
export function redactMessage(message: Message): Message {
	if (message.role === "user") return { ...message, content: FORGOTTEN };
	if (message.role === "assistant") {
		const blocks = Array.isArray(message.content) ? (message.content as { type?: string; [key: string]: unknown }[]) : [];
		const content = blocks.flatMap((block): Record<string, unknown>[] => {
			if (block.type === "thinking" || block.type === "redactedThinking") return []; // a kept signature over blank text would not verify
			if (block.type === "toolCall") return [{ type: "toolCall", id: block.id, name: block.name, arguments: {} }];
			if (block.type === "text") return [{ type: "text", text: FORGOTTEN }];
			return [];
		});
		return { ...message, content };
	}
	if (message.role === "toolResult") {
		const { details: _details, ...rest } = message;
		return { ...rest, content: [{ type: "text", text: FORGOTTEN }] };
	}
	return message;
}

/** The content strings of `value` long enough to erase everywhere they appear. */
export function contentStrings(value: unknown, out = new Set<string>()): Set<string> {
	if (typeof value === "string") {
		if (value.length >= MIN_SCRUB && value !== FORGOTTEN) out.add(value);
	} else if (Array.isArray(value)) {
		for (const item of value) contentStrings(item, out);
	} else if (value !== null && typeof value === "object") {
		for (const [key, item] of Object.entries(value)) if (!NOT_CONTENT.has(key)) contentStrings(item, out);
	}
	return out;
}

/** How `text` appears inside a JSON-encoded row. */
export function needle(text: string): string {
	return JSON.stringify(text).slice(1, -1);
}

/** Columns that hold JSON copies of conversation content, and their row keys. */
const COPIES = [
	{ table: "entries", column: "record" },
	{ table: "submissions", column: "record" },
	{ table: "tasks", column: "record" },
	{ table: "document_revisions", column: "content" },
] as const;

/** The long content strings transcript entries `entryIds` hold (what erasing them must also remove elsewhere). */
export function entryStrings(storage: DurableObjectStorage, entryIds: readonly number[]): string[] {
	const strings = new Set<string>();
	for (const id of entryIds) {
		const row = storage.sql.exec<{ record: string }>("SELECT record FROM entries WHERE id = ?", id).next();
		if (!row.done) contentStrings((JSON.parse(row.value.record) as { model?: unknown }).model, strings);
	}
	return [...strings];
}

/**
 * Rewrite transcript entries `entryIds` (their messages redacted), then replace each of `strings` wherever pi-durable
 * keeps another copy. One transaction. Returns how many rows changed.
 */
export function eraseEntries(storage: DurableObjectStorage, entryIds: readonly number[], strings: readonly string[]): number {
	let rows = 0;
	storage.transactionSync(() => {
		for (const id of entryIds) {
			const row = storage.sql.exec<{ record: string }>("SELECT record FROM entries WHERE id = ?", id).next();
			if (row.done) continue;
			const record = JSON.parse(row.value.record) as { model?: Message[] };
			if (!Array.isArray(record.model)) continue;
			storage.sql.exec("UPDATE entries SET record = ? WHERE id = ?", JSON.stringify({ ...record, model: record.model.map(redactMessage) }), id);
			rows++;
		}
		for (const text of strings) {
			const found = needle(text);
			for (const { table, column } of COPIES) {
				rows += storage.sql.exec(`UPDATE ${table} SET ${column} = replace(${column}, ?, ?) WHERE instr(${column}, ?) > 0`, found, FORGOTTEN, found).rowsWritten;
			}
		}
	});
	return rows;
}
