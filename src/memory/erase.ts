import { REACTION_KIND } from "../reactions.ts";
import type { MemoryStore } from "./store.ts";
import { splitUnbuilt } from "./view.ts";

/**
 * Forgetting: erasing conversation content the user asked pi-term to forget from its storage, pi-durable's tables
 * beside OptChat's. pi-durable treats transcript entries as immutable and has no delete, so their rows are rewritten.
 *
 * This runs only while pi-durable is not loaded (the AgentDO applies a planned forget at startup, before opening the
 * harness, and restarts itself to get there): no cached conversation view, document tracker, run, or transaction of
 * pi-durable's can see the old content or interleave with the rewrite. Rows are parsed and rewritten value by value,
 * never edited as text, so identifiers, numbers, and structure are left alone, and every table checks `json_valid`.
 *
 * It covers the main chat, its helpers and its jobs (docs/threads.md §16): the user's threads, and the helpers they
 * started, are never searched or rewritten; deleting a thread is how its content goes. It covers their storage. Files are separate: notes (including the standing instructions), shared R2
 * files, and anything a tool wrote on a machine. Text already sent to a model provider cannot be recalled.
 */

/** What a forgotten message reads as, everywhere. */
export const FORGOTTEN = "(forgotten at the user's request)";

/**
 * Content strings shorter than this are erased only inside the forgotten entries themselves: elsewhere they could be
 * anything ("ok", a common path), and erasing them everywhere would damage unrelated content.
 */
export const MIN_SCRUB = 24;

/**
 * Text pi-term itself puts on tool results: the harness's rendered diagnostics block, and the structured list under
 * `diagnostics`. Labels like "Ran on the cloud machine." repeat on hundreds of results, so hunting them elsewhere would
 * sweep unrelated messages into a forget. The forgotten entries are still redacted whole.
 */
const HARNESS_BLOCK = /^<harness>\n[\s\S]*\n<\/harness>$/;
const LABELS = "diagnostics";

/** A forget that would also take more entries that repeat the text than this is refused, so a common text cannot sweep memory. */
export const MAX_CASCADE = 50;

/** Keys whose values are identifiers, enums, or bookkeeping, never the user's content: kept as they are. */
const METADATA = new Set([
	"id",
	"conversationId",
	"toolCallId",
	"byTaskId",
	"head",
	"type",
	"role",
	"name",
	"toolName",
	"kind",
	"model",
	"provider",
	"api",
	"signature",
	"thinkingSignature",
	"stopReason",
	"responseId",
	"severity",
	"code",
	"status",
	"level",
	"reason",
	"mimeType",
	"timestamp",
]);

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

const isMessage = (value: unknown): value is Message =>
	value !== null && typeof value === "object" && !Array.isArray(value) && ["user", "assistant", "toolResult"].includes((value as Message).role ?? "");

/** Every message in `value` redacted and every other content string replaced by FORGOTTEN, metadata kept. */
export function redactDeep(value: unknown, key?: string): unknown {
	if (typeof value === "string") return key !== undefined && METADATA.has(key) ? value : FORGOTTEN;
	if (Array.isArray(value)) return value.map((item) => redactDeep(item, key));
	if (isMessage(value)) return redactMessage(value);
	if (value !== null && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, item]) => [k, redactDeep(item, k)]));
	return value;
}

/** A transcript entry with all its content forgotten: messages, payload, and context edits; its identity kept. */
export function redactEntry(record: Record<string, unknown>): Record<string, unknown> {
	const out: Record<string, unknown> = { ...record };
	if (Array.isArray(record.model)) out.model = (record.model as Message[]).map(redactMessage);
	if (record.data !== undefined) out.data = redactDeep(record.data, "data");
	if (record.edits !== undefined) out.edits = redactDeep(record.edits, "edits");
	return out;
}

/** The content strings of `value` long enough to erase everywhere they appear. */
export function contentStrings(value: unknown, out = new Set<string>(), key?: string): Set<string> {
	if (key === LABELS) return out;
	if (typeof value === "string") {
		if (value.length >= MIN_SCRUB && value !== FORGOTTEN && !(key !== undefined && METADATA.has(key)) && !HARNESS_BLOCK.test(value)) out.add(value);
	} else if (Array.isArray(value)) {
		for (const item of value) contentStrings(item, out, key);
	} else if (value !== null && typeof value === "object") {
		for (const [k, item] of Object.entries(value)) contentStrings(item, out, k);
	}
	return out;
}

/** Whether a content string of `value` contains any of `strings`. */
export function quotes(value: unknown, strings: readonly string[], key?: string): boolean {
	if (typeof value === "string") return !(key !== undefined && METADATA.has(key)) && strings.some((text) => value.includes(text));
	if (Array.isArray(value)) return value.some((item) => quotes(item, strings, key));
	if (value !== null && typeof value === "object") return Object.entries(value).some(([k, item]) => quotes(item, strings, k));
	return false;
}

/** `value` with each of `strings` replaced by FORGOTTEN inside its content strings; identifiers and numbers untouched. */
export function scrub(value: unknown, strings: readonly string[], key?: string): unknown {
	if (typeof value === "string") {
		if (key !== undefined && METADATA.has(key)) return value;
		let out = value;
		for (const text of strings) out = out.split(text).join(FORGOTTEN);
		return out;
	}
	if (Array.isArray(value)) return value.map((item) => scrub(item, strings, key));
	if (value !== null && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, item]) => [k, scrub(item, strings, k)]));
	return value;
}

/** How `text` appears inside a JSON-encoded row: a cheap prefilter before a row is parsed and checked properly. */
export function needle(text: string): string {
	return JSON.stringify(text).slice(1, -1);
}

/** Rows beside the transcript that hold JSON copies of conversation content. */
const COPIES = [
	{ table: "submissions", column: "record" },
	{ table: "tasks", column: "record" },
	{ table: "document_revisions", column: "content" },
	{ table: "conversations", column: "record" },
] as const;

export type ForgetRequest = { readonly from: number; readonly n: number; readonly by: "user" | "agent"; readonly at: number };

export type ForgetPlan = {
	/** Transcript entries of the requested messages. */
	readonly entries: readonly number[];
	/** Other entries whose content repeats the forgotten text word for word, and reactions to forgotten replies: forgotten too, whole. */
	readonly repeating: readonly number[];
	/** Content strings erased wherever else they appear. */
	readonly strings: readonly string[];
	/** Log messages blanked. */
	readonly messages: readonly number[];
	/** Dates of the first and last message forgotten (ms). */
	readonly first: number;
	readonly last: number;
};

/**
 * The conversations a forget leaves alone: the user's threads (`pt_conversations`, deleted ones too, whose rows wait for
 * the purge) and every conversation under them (inline helpers, owned by one of their tasks, and so on down).
 */
export function threadConversations(storage: DurableObjectStorage): Set<number> {
	const indexed = storage.sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'pt_conversations'").toArray().length > 0;
	if (!indexed) return new Set();
	const rows = storage.sql.exec<{ id: number }>(
		`WITH RECURSIVE tree(id) AS (
			SELECT id FROM pt_conversations
			UNION SELECT c.id FROM conversations c JOIN tasks t ON c.owner_task_id = t.id JOIN tree ON t.conversation_id = tree.id
			UNION SELECT c.id FROM conversations c JOIN tree ON c.owner_conversation_id = tree.id
		) SELECT id FROM tree`,
	);
	return new Set(rows.toArray().map((row) => row.id));
}

/** The conversation each row of a JSON-copy table belongs to (none: not any one conversation's, so in scope). */
const COPY_OWNER: Record<(typeof COPIES)[number]["table"], string> = {
	submissions: "conversation_id",
	tasks: "conversation_id",
	conversations: "id",
	document_revisions: `(SELECT CASE d.scope_kind WHEN 'conversation' THEN d.owner_id WHEN 'task' THEN (SELECT t.conversation_id FROM tasks t WHERE t.id = d.owner_id) END
		FROM documents d WHERE d.id = document_revisions.document_id)`,
};

function entryRecord(storage: DurableObjectStorage, id: number): Record<string, unknown> | undefined {
	const row = storage.sql.exec<{ record: string }>("SELECT record FROM entries WHERE id = ?", id).next();
	return row.done ? undefined : (JSON.parse(row.value.record) as Record<string, unknown>);
}

/** What forgetting log messages from..from+n-1 would erase. Reads only; throws when the request can't be done. */
export function planForget(storage: DurableObjectStorage, store: MemoryStore, from: number, n: number): ForgetPlan {
	if (!Number.isInteger(from) || !Number.isInteger(n) || from < 0 || n < 1 || from + n > store.total) {
		throw new Error(`no messages ${from}..${from + n - 1}: memory holds messages 0..${store.total - 1}`);
	}
	const entries = store.entriesInRange(from, from + n);
	const strings = new Set<string>();
	for (const id of entries) contentStrings(entryRecord(storage, id), strings);
	const selected = new Set(entries);
	const repeating = new Set<number>();
	const threads = threadConversations(storage);
	for (const text of strings) {
		for (const row of storage.sql.exec<{ id: number; conversation_id: number; record: string }>("SELECT id, conversation_id, record FROM entries WHERE instr(record, ?) > 0", needle(text))) {
			if (selected.has(row.id) || repeating.has(row.id) || threads.has(row.conversation_id)) continue;
			if (quotes(JSON.parse(row.record), [text])) repeating.add(row.id);
			if (repeating.size > MAX_CASCADE) throw new Error(`that text is repeated in more than ${MAX_CASCADE} other messages; forget a narrower stretch, or those first`);
		}
	}
	// A reaction to a forgotten message goes with it: it quotes the message's start, cut and respaced, so the search for
	// its text would miss it.
	const gone = new Set([...selected, ...repeating]);
	for (const row of storage.sql.exec<{ id: number; conversation_id: number; record: string }>("SELECT id, conversation_id, record FROM entries WHERE instr(record, ?) > 0", `"${REACTION_KIND}"`)) {
		if (threads.has(row.conversation_id)) continue;
		const record = JSON.parse(row.record) as { kind?: string; data?: { entry?: unknown } };
		if (record.kind === REACTION_KIND && gone.has(record.data?.entry as number) && !gone.has(row.id)) repeating.add(row.id);
	}
	// So does a recall result that lists a forgotten message: it shows the text respaced and cut around a word, which the
	// search for the whole text would miss. Each of its lines starts with the message's id. The call that found it goes
	// too: its words were looking for what is forgotten. (Entries one at a time: a query takes at most 100 bound values.)
	const forgottenIds = new Set([...selected, ...repeating].flatMap((id) => store.messagesOfEntries([id])));
	for (const row of storage.sql.exec<{ id: number; conversation_id: number; record: string }>("SELECT id, conversation_id, record FROM entries WHERE instr(record, ?) > 0", '"toolName":"recall"')) {
		if (selected.has(row.id) || repeating.has(row.id) || threads.has(row.conversation_id)) continue;
		const message = (JSON.parse(row.record) as { model?: { toolName?: string; toolCallId?: string; content?: { type?: string; text?: string }[] }[] }).model?.[0];
		if (message?.toolName !== "recall") continue;
		const text = (message.content ?? []).map((block) => (block.type === "text" ? (block.text ?? "") : "")).join("\n");
		if (![...text.matchAll(/^(\d+)\+1\|/gm)].some((match) => forgottenIds.has(Number(match[1])))) continue;
		repeating.add(row.id);
		if (message.toolCallId === undefined) continue;
		for (const call of storage.sql.exec<{ id: number; record: string }>("SELECT id, record FROM entries WHERE id < ? AND conversation_id = ? AND instr(record, ?) > 0", row.id, row.conversation_id, JSON.stringify(message.toolCallId))) {
			const content = (JSON.parse(call.record) as { model?: { content?: { type?: string; id?: string }[] }[] }).model?.[0]?.content;
			if (Array.isArray(content) && content.some((block) => block.type === "toolCall" && block.id === message.toolCallId) && !selected.has(call.id)) repeating.add(call.id);
		}
	}
	const all = [...selected, ...repeating];
	const messages = all.flatMap((id) => store.messagesOfEntries([id])).sort((a, b) => a - b);
	const dates = messages.map((i) => store.message(i)?.date ?? 0);
	return {
		entries,
		repeating: [...repeating].sort((a, b) => a - b),
		strings: [...strings],
		messages,
		first: dates.length > 0 ? Math.min(...dates) : 0,
		last: dates.length > 0 ? Math.max(...dates) : 0,
	};
}

/**
 * Carry out a plan, in one transaction: rewrite the entries (all their content forgotten), erase the strings from every
 * other JSON copy outside the user's threads, blank the log messages, drop the summaries over them (and any that quote the strings) so the
 * compactor rebuilds them, open the view over what was dropped, and forget the views shown to past runs. Returns how
 * many rows of pi-durable's tables changed.
 */
export function applyForget(storage: DurableObjectStorage, store: MemoryStore, plan: ForgetPlan): number {
	let rows = 0;
	storage.transactionSync(() => {
		const threads = threadConversations(storage);
		for (const id of [...plan.entries, ...plan.repeating]) {
			const record = entryRecord(storage, id);
			if (record === undefined) continue;
			storage.sql.exec("UPDATE entries SET record = ? WHERE id = ?", JSON.stringify(redactEntry(record)), id);
			rows++;
		}
		for (const { table, column } of COPIES) {
			const changed = new Map<number, string>();
			for (const text of plan.strings) {
				for (const row of storage.sql.exec<{ rowid: number; value: string; owner: number | null }>(`SELECT rowid, ${column} AS value, ${COPY_OWNER[table]} AS owner FROM ${table} WHERE instr(${column}, ?) > 0`, needle(text))) {
					if (row.owner !== null && threads.has(row.owner)) continue;
					const current = changed.get(row.rowid) ?? row.value;
					const scrubbed = JSON.stringify(scrub(JSON.parse(current), plan.strings));
					if (scrubbed !== current) changed.set(row.rowid, scrubbed);
				}
			}
			for (const [rowid, value] of changed) storage.sql.exec(`UPDATE ${table} SET ${column} = ? WHERE rowid = ?`, value, rowid);
			rows += changed.size;
		}
		store.blankMessages(plan.messages, FORGOTTEN);
		for (const i of plan.messages) store.unbuildUp(0, i);
		for (const text of plan.strings) for (const { l, i } of store.nodesQuoting(text)) store.unbuildUp(l, i);
		store.clearRunViews();
		store.setView(splitUnbuilt(store.view() ?? [], store));
	});
	return rows;
}
