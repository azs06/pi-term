import { PURGE_PENDING_KEY, PURGE_SINCE_KEY } from "./conversations.ts";

/**
 * Removing deleted and ended chats from storage (docs/threads.md §7). pi-durable can't delete a conversation, so this
 * runs where queued forgets do: in the AgentDO's constructor, before `Harness.open`, when nothing of pi-durable's is
 * loaded, cached, or in a transaction. Ids wait in KV `purge-pending` until then; a chat is hidden from the moment it
 * is queued (`deleted_at`).
 *
 * One transaction per chat removes the conversation and everything it owns, followed down through its tasks (inline
 * helpers' conversations) and conversations it owns: their entries, tasks, submissions, documents (conversation- and
 * task-scoped) and their revisions, the conversations' rows, and their ids in `record_ids`; then pi-term's own rows
 * (the index, the search corpus, a deleted agent's record) and KV keyed by them. A chat with work still in flight, or whose purge fails, stays
 * queued for the next start. Only the restarts asked for it are capped (`purgeTries`), never the queue.
 */

/** Restarts asked for the purge that found it still unable to go; past the cap no more are asked (ids stay queued). */
export const PURGE_TRIES_KEY = "purge-tries";
export const MAX_PURGE_TRIES = 3;
/** When the alarm last looked whether to restart for the purge (it looks again an hour later while clients are on). */
export const PURGE_CHECKED_KEY = "purge-checked";

export type PurgeKv = {
	/** KV keys to delete for each conversation removed (a chat or one it owned). */
	readonly keysFor: (conversationId: number) => readonly string[];
	/** KV key prefixes whose every key goes with each conversation removed. */
	readonly prefixesFor?: (conversationId: number) => readonly string[];
	/** KV key prefixes whose keys (and records) belong to a removed conversation: `(record) => conversationId`. */
	readonly records?: readonly { readonly prefix: string; readonly conversationOf: (record: unknown) => number | undefined }[];
	/** pi-term tables with rows keyed by a removed conversation in `column` (a deleted agent's record), deleted with it. */
	readonly rows?: readonly { readonly table: string; readonly column: string }[];
};

export type PurgeOutcome = { readonly purged: number[]; readonly kept: number[]; readonly rows: number };

/** The chat and every conversation under it: owned through one of its tasks, or by it directly. */
export function descendants(storage: DurableObjectStorage, id: number): number[] {
	return storage.sql
		.exec<{ id: number }>(
			`WITH RECURSIVE tree(id) AS (
				SELECT ?
				UNION SELECT c.id FROM conversations c JOIN tasks t ON c.owner_task_id = t.id JOIN tree ON t.conversation_id = tree.id
				UNION SELECT c.id FROM conversations c JOIN tree ON c.owner_conversation_id = tree.id
			) SELECT id FROM tree`,
			id,
		)
		.toArray()
		.map((row) => row.id);
}

/** Whether any of these conversations has a task not yet terminal or a submission still queued or placed. */
function busy(storage: DurableObjectStorage, ids: readonly number[]): boolean {
	const list = ids.join(",");
	const tasks = storage.sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM tasks WHERE status != 'terminal' AND conversation_id IN (${list})`).one().n;
	const submissions = storage.sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM submissions WHERE status IN ('queued', 'placed') AND conversation_id IN (${list})`).one().n;
	return tasks + submissions > 0;
}

/** Whether pi-durable's tables exist (a fresh object has none, nor anything to purge but the index rows). */
function hasDurableTables(storage: DurableObjectStorage): boolean {
	return storage.sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'conversations'").toArray().length > 0;
}

/** Remove one chat and all under it, in one transaction. Returns the rows deleted. */
export function purgeConversation(storage: DurableObjectStorage, id: number, kv: PurgeKv): number {
	let rows = 0;
	storage.transactionSync(() => {
		const durable = hasDurableTables(storage);
		const ids = durable ? descendants(storage, id) : [id];
		const list = ids.map(Number).filter(Number.isSafeInteger).join(",");
		const run = (query: string) => {
			rows += storage.sql.exec(query).rowsWritten;
		};
		if (durable) {
			const tasks = storage.sql.exec<{ id: number }>(`SELECT id FROM tasks WHERE conversation_id IN (${list})`).toArray().map((row) => row.id);
			const taskList = tasks.length > 0 ? tasks.join(",") : "NULL";
			const documents = storage.sql
				.exec<{ id: number }>(`SELECT id FROM documents WHERE (scope_kind = 'conversation' AND owner_id IN (${list})) OR (scope_kind = 'task' AND owner_id IN (${taskList}))`)
				.toArray()
				.map((row) => row.id);
			const documentList = documents.length > 0 ? documents.join(",") : "NULL";
			const entries = storage.sql.exec<{ id: number }>(`SELECT id FROM entries WHERE conversation_id IN (${list})`).toArray().map((row) => row.id);
			const submissions = storage.sql.exec<{ id: number }>(`SELECT id FROM submissions WHERE conversation_id IN (${list})`).toArray().map((row) => row.id);
			run(`DELETE FROM document_revisions WHERE document_id IN (${documentList})`);
			run(`DELETE FROM documents WHERE id IN (${documentList})`);
			run(`DELETE FROM entries WHERE conversation_id IN (${list})`);
			run(`DELETE FROM submissions WHERE conversation_id IN (${list})`);
			run(`DELETE FROM tasks WHERE conversation_id IN (${list})`);
			run(`DELETE FROM conversations WHERE id IN (${list})`);
			// Every id the conversations held, in chunks (SQLite's limit on an expression's size).
			const all = [...ids, ...tasks, ...documents, ...entries, ...submissions];
			for (let at = 0; at < all.length; at += 500) run(`DELETE FROM record_ids WHERE id IN (${all.slice(at, at + 500).join(",")})`);
		}
		run(`DELETE FROM pt_thread_text WHERE conversation_id IN (${list})`);
		run(`DELETE FROM pt_conversations WHERE id IN (${list})`);
		for (const { table, column } of kv.rows ?? []) {
			if (storage.sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", table).toArray().length > 0) run(`DELETE FROM ${table} WHERE ${column} IN (${list})`);
		}
		const owned = new Set(ids);
		for (const each of ids) {
			for (const key of kv.keysFor(each)) storage.kv.delete(key);
			for (const prefix of kv.prefixesFor?.(each) ?? []) for (const [key] of storage.kv.list({ prefix })) storage.kv.delete(key);
		}
		for (const { prefix, conversationOf } of kv.records ?? []) {
			for (const [key, record] of storage.kv.list({ prefix })) {
				const of = conversationOf(record);
				if (of !== undefined && owned.has(of)) storage.kv.delete(key);
			}
		}
	});
	return rows;
}

/**
 * Purge every queued chat that has no work in flight; the rest (and any whose purge failed) stay queued. Call before
 * the harness opens. Returns what was purged and what was kept.
 */
export function applyPendingPurges(storage: DurableObjectStorage, kv: PurgeKv): PurgeOutcome {
	const pending = storage.kv.get<number[]>(PURGE_PENDING_KEY) ?? [];
	if (pending.length === 0) return { purged: [], kept: [], rows: 0 };
	const purged: number[] = [];
	const kept: number[] = [];
	let rows = 0;
	const durable = hasDurableTables(storage);
	for (const id of pending) {
		try {
			if (durable && busy(storage, descendants(storage, id))) {
				kept.push(id);
				continue;
			}
			rows += purgeConversation(storage, id, kv);
			purged.push(id);
		} catch (error) {
			console.warn(`chat ${id} not purged: ${error instanceof Error ? error.message : String(error)}`);
			kept.push(id);
		}
	}
	if (kept.length === 0) {
		storage.kv.delete(PURGE_PENDING_KEY);
		storage.kv.delete(PURGE_SINCE_KEY);
		storage.kv.delete(PURGE_TRIES_KEY);
		storage.kv.delete(PURGE_CHECKED_KEY);
	} else {
		storage.kv.put(PURGE_PENDING_KEY, kept);
		// Restarts asked for these went by: one fewer to ask (the queue itself is never dropped).
		if (purged.length === 0) storage.kv.put(PURGE_TRIES_KEY, (storage.kv.get<number>(PURGE_TRIES_KEY) ?? 0) + 1);
		else storage.kv.delete(PURGE_TRIES_KEY);
	}
	return { purged, kept, rows };
}
