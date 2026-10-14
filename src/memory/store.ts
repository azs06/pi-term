import type { LogKind, LogMessage } from "./log.ts";
import { bytes, firstUnbuilt, type Part, type TreeReader } from "./view.ts";

/**
 * OptChat storage in the AgentDO's SQLite, beside (not inside) pi-durable's tables. The log and tree are append-only
 * (spec §2: never edit or delete), with one deliberate exception: what the user asks to forget is blanked in the log,
 * and the summaries over it are dropped to be rebuilt (memory.ts `forget`). Writes are synchronous DO SQL, so each
 * batch commits atomically with its bookkeeping.
 */

export type StoredMessage = { readonly i: number; readonly kind: LogKind; readonly text: string; readonly date: number; readonly entry: number };

const SCHEMA = `
CREATE TABLE IF NOT EXISTS optchat_messages (i INTEGER PRIMARY KEY, kind TEXT NOT NULL, text TEXT NOT NULL, size INTEGER NOT NULL, date INTEGER NOT NULL, entry INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS optchat_nodes (l INTEGER NOT NULL, i INTEGER NOT NULL, text TEXT NOT NULL, size INTEGER NOT NULL, PRIMARY KEY (l, i));
CREATE TABLE IF NOT EXISTS optchat_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS optchat_runs (run INTEGER PRIMARY KEY, view TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS optchat_forgotten (at INTEGER NOT NULL, action TEXT NOT NULL, by TEXT NOT NULL, detail TEXT NOT NULL CHECK (json_valid(detail)));
`;

/** Node texts kept in memory at most; the view and the nodes the compactor is merging are the hot set. */
const NODE_CACHE = 4096;

/** One bit per node of a level: which nodes are built. About 2 bits per message in all, so memory stays small. */
class Bits {
	private bits = new Uint8Array(64);

	has(i: number): boolean {
		return i >> 3 < this.bits.length && (this.bits[i >> 3] & (1 << (i & 7))) !== 0;
	}

	set(i: number): void {
		if (i >> 3 >= this.bits.length) {
			const grown = new Uint8Array(Math.max(this.bits.length * 2, (i >> 3) + 1));
			grown.set(this.bits);
			this.bits = grown;
		}
		this.bits[i >> 3] |= 1 << (i & 7);
	}

	clear(i: number): void {
		if (i >> 3 < this.bits.length) this.bits[i >> 3] &= ~(1 << (i & 7));
	}
}

export class MemoryStore implements TreeReader {
	/** Which nodes are built, per level. Texts stay in SQLite; only the recently used ones are cached. */
	private built: Bits[] = [];
	/** Per level, the lowest node index not built yet: everything before it is built. */
	private lowest: number[] = [];
	/** Recently read node texts by `l:i`, least recently used first. */
	private readonly cache = new Map<string, string>();
	private messageCount: number;

	constructor(private readonly storage: DurableObjectStorage) {
		storage.sql.exec(SCHEMA);
		for (const row of storage.sql.exec<{ l: number; i: number }>("SELECT l, i FROM optchat_nodes")) this.mark(row.l, row.i);
		this.messageCount = storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM optchat_messages").one().n;
	}

	get total(): number {
		return this.messageCount;
	}

	has(l: number, i: number): boolean {
		return this.built[l]?.has(i) ?? false;
	}

	/** The lowest unbuilt node index at level `l`; no node below it needs building. */
	firstUnbuiltAt(l: number): number {
		return this.lowest[l] ?? 0;
	}

	text(l: number, i: number): string | undefined {
		if (!this.has(l, i)) return undefined;
		const key = `${l}:${i}`;
		let text = this.cache.get(key);
		if (text !== undefined) {
			this.cache.delete(key);
		} else {
			const row = this.storage.sql.exec<{ text: string }>("SELECT text FROM optchat_nodes WHERE l = ? AND i = ?", l, i).next();
			if (row.done) return undefined;
			text = row.value.text;
			if (this.cache.size >= NODE_CACHE) this.cache.delete(this.cache.keys().next().value!);
		}
		this.cache.set(key, text);
		return text;
	}

	private mark(l: number, i: number): void {
		while (this.built.length <= l) {
			this.built.push(new Bits());
			this.lowest.push(0);
		}
		this.built[l].set(i);
		while (this.built[l].has(this.lowest[l])) this.lowest[l]++;
	}

	message(i: number): StoredMessage | undefined {
		const row = this.storage.sql.exec<StoredMessage>("SELECT i, kind, text, date, entry FROM optchat_messages WHERE i = ?", i).next();
		return row.done ? undefined : row.value;
	}

	/** First log index whose message came from entry `entry` or later; `total` if none. */
	firstIndexFromEntry(entry: number): number {
		const row = this.storage.sql.exec<{ i: number | null }>("SELECT MIN(i) AS i FROM optchat_messages WHERE entry >= ?", entry).one();
		return row.i ?? this.messageCount;
	}

	/** Append messages and record the last entry they came from, atomically. Returns the new messages' indexes. */
	appendMessages(batch: readonly { message: LogMessage; entry: number; date: number }[], lastEntry: number): number[] {
		const indexes: number[] = [];
		this.storage.transactionSync(() => {
			for (const { message, entry, date } of batch) {
				const i = this.messageCount + indexes.length;
				this.storage.sql.exec(
					"INSERT INTO optchat_messages (i, kind, text, size, date, entry) VALUES (?, ?, ?, ?, ?, ?)",
					i,
					message.kind,
					message.text,
					bytes(`${message.kind}: ${message.text}`),
					date,
					entry,
				);
				indexes.push(i);
			}
			this.setMeta("last_entry", String(lastEntry));
		});
		this.messageCount += indexes.length;
		return indexes;
	}

	/** Drop the log, tree, and views (the transcript, their source, is untouched) and restart the log after `fromEntry`. */
	reset(fromEntry: number): void {
		this.storage.transactionSync(() => {
			this.storage.sql.exec("DELETE FROM optchat_messages");
			this.storage.sql.exec("DELETE FROM optchat_nodes");
			this.storage.sql.exec("DELETE FROM optchat_runs");
			this.storage.sql.exec("DELETE FROM optchat_meta WHERE key IN ('view', 'settled', 'last_entry')");
			this.setMeta("last_entry", String(fromEntry));
		});
		this.built = [];
		this.lowest = [];
		this.cache.clear();
		this.messageCount = 0;
	}

	/** Drop node (l, i), so the compactor builds it again from its sources. */
	unbuild(l: number, i: number): void {
		if (!this.has(l, i)) return;
		this.storage.sql.exec("DELETE FROM optchat_nodes WHERE l = ? AND i = ?", l, i);
		this.built[l].clear(i);
		this.lowest[l] = Math.min(this.lowest[l], i);
		this.cache.delete(`${l}:${i}`);
	}

	/** Drop node (l, i) and every node above it. */
	unbuildUp(l: number, i: number): void {
		for (let level = l, index = i; 2 ** level <= Math.max(this.messageCount, 1); level++, index >>= 1) this.unbuild(level, index);
	}

	/** Log indexes of the messages that came from these transcript entries. */
	messagesOfEntries(entries: readonly number[]): number[] {
		if (entries.length === 0) return [];
		const marks = entries.map(() => "?").join(", ");
		return [...this.storage.sql.exec<{ i: number }>(`SELECT i FROM optchat_messages WHERE entry IN (${marks}) ORDER BY i`, ...entries)].map((row) => row.i);
	}

	/** Transcript entries of log messages from..to-1. */
	entriesInRange(from: number, to: number): number[] {
		return [...this.storage.sql.exec<{ entry: number }>("SELECT DISTINCT entry FROM optchat_messages WHERE i >= ? AND i < ? ORDER BY entry", from, to)].map(
			(row) => row.entry,
		);
	}

	/** Entries of log messages whose text contains `text` (later messages that quoted something forgotten). */
	entriesQuoting(text: string): number[] {
		return [...this.storage.sql.exec<{ entry: number }>("SELECT DISTINCT entry FROM optchat_messages WHERE instr(text, ?) > 0", text)].map((row) => row.entry);
	}

	/** Nodes whose text contains `text`. */
	nodesQuoting(text: string): { l: number; i: number }[] {
		return [...this.storage.sql.exec<{ l: number; i: number }>("SELECT l, i FROM optchat_nodes WHERE instr(text, ?) > 0", text)].map(({ l, i }) => ({ l, i }));
	}

	/**
	 * Log messages before index `below` whose text holds every word (ASCII case ignored), newest first: at most `limit`,
	 * and how many matched in all; earlier recall calls are left out. A plain scan: the log is a few thousand rows, and a forgotten message is already
	 * blanked here, so it can't be found.
	 */
	search(words: readonly string[], filter: { kind?: LogKind; after?: number; before?: number; below: number; limit: number }): { hits: StoredMessage[]; total: number } {
		// An earlier recall's call holds the words it looked for: it would match every search for them again.
		const where = ["i < ?", "NOT (kind = 'tool' AND text LIKE 'recall %')"];
		const params: (string | number)[] = [filter.below];
		for (const word of words) {
			// LIKE ignores ASCII case only, as SQLite's lower() would: other letters match as written.
			where.push("text LIKE ? ESCAPE '\\'");
			params.push(`%${word.replace(/[\\%_]/g, (c) => `\\${c}`)}%`);
		}
		if (filter.kind !== undefined) {
			where.push("kind = ?");
			params.push(filter.kind);
		}
		if (filter.after !== undefined) {
			where.push("date >= ?");
			params.push(filter.after);
		}
		if (filter.before !== undefined) {
			where.push("date < ?");
			params.push(filter.before);
		}
		const clause = where.join(" AND ");
		const total = this.storage.sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM optchat_messages WHERE ${clause}`, ...params).one().n;
		const hits = [...this.storage.sql.exec<StoredMessage>(`SELECT i, kind, text, date, entry FROM optchat_messages WHERE ${clause} ORDER BY i DESC LIMIT ?`, ...params, filter.limit)];
		return { hits, total };
	}

	/** Replace these log messages' text with `text` (their kind and date stay). */
	blankMessages(indexes: readonly number[], text: string): void {
		for (const i of indexes) {
			this.storage.sql.exec("UPDATE optchat_messages SET text = ?, size = ? WHERE i = ?", text, bytes(`${this.message(i)?.kind ?? "note"}: ${text}`), i);
		}
	}

	/** Forget every view a past run was shown: they hold rendered summaries. */
	clearRunViews(): void {
		this.storage.sql.exec("DELETE FROM optchat_runs");
	}

	/** Record a forget or a correction (what and when, never the content). */
	audit(action: "forget" | "forget-failed" | "correct", by: "user" | "agent", detail: Record<string, unknown>): void {
		this.storage.sql.exec("INSERT INTO optchat_forgotten (at, action, by, detail) VALUES (?, ?, ?, ?)", Date.now(), action, by, JSON.stringify(detail));
	}

	auditLog(): { at: number; action: string; by: string; detail: unknown }[] {
		return [...this.storage.sql.exec<{ at: number; action: string; by: string; detail: string }>("SELECT at, action, by, detail FROM optchat_forgotten ORDER BY at")].map(
			(row) => ({ ...row, detail: JSON.parse(row.detail) }),
		);
	}

	putNode(l: number, i: number, text: string): void {
		this.storage.sql.exec("INSERT OR REPLACE INTO optchat_nodes (l, i, text, size) VALUES (?, ?, ?, ?)", l, i, text, bytes(text));
		this.mark(l, i);
		this.cache.delete(`${l}:${i}`); // drop a stale copy if the text was replaced
	}

	meta(key: string): string | undefined {
		const row = this.storage.sql.exec<{ value: string }>("SELECT value FROM optchat_meta WHERE key = ?", key).next();
		return row.done ? undefined : row.value.value;
	}

	setMeta(key: string, value: string): void {
		this.storage.sql.exec("INSERT OR REPLACE INTO optchat_meta (key, value) VALUES (?, ?)", key, value);
	}

	view(): Part[] | undefined {
		const stored = this.meta("view");
		return stored === undefined ? undefined : (JSON.parse(stored) as [number, number][]).map(([l, i]) => ({ l, i }));
	}

	/**
	 * Save the view. Any change but messages appended at its end (a fold, or lines opened after a forget) moves the
	 * settled mark to where the summarized lines end then: the lines before it stay as they are until the next such change.
	 */
	setView(view: readonly Part[]): void {
		const before = this.view() ?? [];
		const appended = before.length <= view.length && before.every((part, k) => view[k].l === part.l && view[k].i === part.i);
		if (!appended) this.setMeta("settled", String(firstUnbuilt(view, this.total, this)));
		this.setMeta("view", JSON.stringify(view.map((part) => [part.l, part.i])));
	}

	/** Where the view's settled lines end (a message index; 0 before the first fold). */
	settled(): number {
		return Number(this.meta("settled") ?? 0);
	}

	/** The view a run was shown, as the text blocks it was sent in. */
	runView(run: number): string[] | undefined {
		const row = this.storage.sql.exec<{ view: string }>("SELECT view FROM optchat_runs WHERE run = ?", run).next();
		if (row.done) return undefined;
		// Stored as one rendered string before views were sent in blocks.
		return row.value.view.startsWith("[") ? (JSON.parse(row.value.view) as string[]) : [row.value.view];
	}

	/** Remember the view a run was shown (every step of the run reuses it, for caching); only recent runs are kept. */
	setRunView(run: number, view: readonly string[]): void {
		this.storage.sql.exec("INSERT OR IGNORE INTO optchat_runs (run, view) VALUES (?, ?)", run, JSON.stringify(view));
		this.storage.sql.exec("DELETE FROM optchat_runs WHERE run NOT IN (SELECT run FROM optchat_runs ORDER BY run DESC LIMIT 20)");
	}
}
