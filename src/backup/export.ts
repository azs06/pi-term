/**
 * A backup of everything an install knows: its chats, memory, agents, jobs, reminders, usage and settings, and the cloud
 * workspace's files, as one gzip of JSON lines (`GET /backup`). Left out (the owner's decision, 2026-12-31): shared
 * files and hosted apps (R2, which can be large), screenshots a tool took (large, and dropped once a chat is idle
 * anyway), and every secret and sign-in: a restored install pairs its machines and signs in again.
 *
 * Tables are walked from `sqlite_master`, so one added later is in the next backup without a change here. The
 * key-value store is the other way round: only what `kept` names is written, so a secret added later stays out until
 * someone decides it belongs.
 *
 * The lines, in order:
 * - `{ backup, at, app, zone, snapshot }`: the format's number, when it was made, the build that made it, and whether
 *   the database in it is one moment (below);
 * - `{ table, sql, indexes }` then `{ row }` for each of its rows (a BLOB as `{ $bytes: base64 }`);
 * - `{ key, value }` for each key kept;
 * - `{ file, kind, size, mtimeMs, mode, target? }` then `{ bytes }` (base64) for a file's content, in pieces;
 * - `{ skipped, why }` for a file that went away or couldn't be read while the backup was made;
 * - `{ end, tables, rows, keys, files, skipped }`: its last line. A backup without it was cut short, and one that
 *   failed part way ends in `{ error }` instead. A client must look for `end` (`backupEnd`, src/backup/end.ts): the connection
 *   closes the same way for a whole backup as for a broken one.
 *
 * The first line also says `snapshot`: whether the database and the kept keys in the file are one moment of the
 * install (the one the download began at) or were read as the install went on working.
 *
 * One moment, and how. The object is the one the agent runs in and a download may take minutes, so writes can't be
 * held off that long, and the rows are too many to hold in memory (128 MB). So at its first read the backup does
 * everything that fixes the moment in one stretch with no `await` in it (`take`), and nothing else of the object runs
 * inside that stretch:
 * - A table that only grows while the object runs is read where it is, as the download goes, up to a mark taken in
 *   that stretch (`growing`). These are the large ones, and reading them costs no write.
 * - Every other table, and the kept keys, is copied into a table of the same database named `backup__<id>__<n>` and
 *   read from the copy. A table nobody classed is copied: that is always right.
 * A copy stalls the object while it is made, takes its size again in storage and is billed a written row per row, so
 * it is only made when what is to be copied is small (`COPY_ROWS_AT_MOST`, `COPY_BYTES_AT_MOST`). Past that the
 * backup is read as the install runs, table by table, what is written meanwhile in or out, and says `snapshot: false`;
 * restore puts the transcript's counters right for such a file (`raiseCounters`).
 *
 * The copies go as each is read, and all of them when the backup ends, fails, is given up, or isn't read from for ten
 * minutes (`IDLE_MS`). One backup is downloaded at a time (`backupRunning`). Copies left by an object that stopped in
 * the middle are dropped when it next starts (`dropBackupCopies`), and by the next backup.
 *
 * The workspace's files are another object's and are never part of that moment: each is read when the download reaches
 * it, whole and as it is then, so a file may be newer than the chat that wrote it.
 */

export const BACKUP_FORMAT = 1;

/** Rows read at once, to begin with and at most; fewer while they are large (an entry may be 2 MB, of the object's 128). */
const ROWS_AT_FIRST = 8;
const ROWS_AT_MOST = 64;
const BATCH_CHARS = 2_000_000;
/** Text handed to the compressor at once. */
const WRITE_CHARS = 256 * 1024;
/** A file's bytes per line, before base64. */
const FILE_PIECE = 256 * 1024;
/** Folder entries asked of the workspace at once. */
const ENTRIES_AT_ONCE = 500;

/** What a backup's copies of the tables are named: `backup__<id>__<n>`, and `backup__<id>__keys` for the kept keys. */
const COPY = "backup__";
/** A kept value's text per row of its copy: under a row's 2 MB whatever its characters are. */
const KEY_PIECE = 500_000;
/**
 * The most a backup copies to be one moment: rows (each is a written row, of 100,000 a day on Cloudflare's free plan,
 * which a few backups a day must not use up) and bytes of their values (the copy stalls the object for as long as it
 * takes). A judgment, not a measured edge.
 */
export const COPY_ROWS_AT_MOST = 20_000;
export const COPY_BYTES_AT_MOST = 100 * 1024 * 1024;
/** A download nobody has read from for this long is given up, and its copies with it. */
export const IDLE_MS = 10 * 60_000;

/**
 * Tables that aren't in a backup: Cloudflare's own, screenshots (src/tool-images.ts), scripts' kept results
 * (src/codemode/journal.ts), a backup's own copies, and what a restore that was never finished left staged
 * (src/backup/restore.ts), which a restore would refuse.
 */
const skippedTable = (name: string) => name.startsWith("_cf_") || name.startsWith("sqlite_") || name === "pt_tool_images" || name.startsWith("pt_script_") || name.startsWith(COPY) || name.startsWith("restore__");

/** Keys kept whole, by name. */
const KEPT_KEYS: ReadonlySet<string> = new Set([
	"advisor-model",
	"time-zone",
	"models-off",
	"main-face",
	"main-name",
	"main-avatar",
	"main-place",
	"main-place-decided",
	"seen-checked",
	"git-identity",
	"git-policy",
	"branch-rules-defaults",
	"instructions",
	"reminders",
	"tickers",
	"ticker-lines",
	"project-open",
	"project-declined",
	"capture-queue",
	"capture-written",
	"connectors-removed",
	"integration-scout",
	"usage-cursor",
	"purge-pending",
	"purge-pending-since",
	// What the user asked to be forgotten and isn't yet: a restore must still forget it.
	"forget-pending",
]);

/** Keys kept whole, by what they start with. Each ends in ":", so `job:` takes no `job-run:`. */
const KEPT_PREFIXES: readonly string[] = [
	"branch-rules:",
	"agent-branch:",
	"agent-holds-user:",
	"job:",
	"job-report:",
	"job-excerpt:",
	"job-conversation:",
	"project:",
	"project-removed:",
	"project-chat-where:",
	"draft:",
	"published:",
	"seen:",
	"unread-mark:",
	"agent-scout:",
	"agent-notes-history:",
	"agent-triggers:",
	"conversation-agent:",
	"handoff:",
	"approval-grant:",
	"github-ci-approved:",
	"mcp-ask:",
	"integration-scout:",
	"integration-use:",
];

/**
 * An integration's own settings; its sign-in, secrets, spend, audit and caches share the prefix and stay out. So does
 * `asked`, which holds a hash of its sign-in's client id: left out, the question is asked again.
 */
const PLUGIN_SETTING = /^plugin:[^:]+:(added|settings|tools)$/;

/** A web address without what may be a key in it: its query, fragment and any user name. The path can't be told apart. */
export function bareUrl(url: unknown): unknown {
	if (typeof url !== "string") return url;
	try {
		const parsed = new URL(url);
		parsed.search = "";
		parsed.hash = "";
		parsed.username = "";
		parsed.password = "";
		return parsed.toString();
	} catch {
		return url;
	}
}

const connector = (value: unknown): unknown => {
	const plain = without(value, "secret") as Record<string, unknown>;
	if (plain === null || typeof plain !== "object") return plain;
	const api = plain.api !== null && typeof plain.api === "object" ? { ...(plain.api as Record<string, unknown>), ...("docs" in plain.api && { docs: bareUrl((plain.api as Record<string, unknown>).docs) }) } : plain.api;
	return { ...plain, ...("url" in plain && { url: bareUrl(plain.url) }), ...(api !== undefined && { api }) };
};

const without = (value: unknown, ...fields: string[]): unknown => {
	if (value === null || typeof value !== "object" || Array.isArray(value)) return value;
	return Object.fromEntries(Object.entries(value).filter(([field]) => !fields.includes(field)));
};

/**
 * What a key's value is in a backup, or nothing when the key stays out. Three values hold a setting beside a secret:
 * the setting is kept and the secret dropped (a connector's sealed credential and its address's query, where a key
 * may be; the sandbox providers' sealed keys; a webhook source's secret and the private part of its URL).
 */
export function kept(key: string, value: unknown): { readonly value: unknown } | undefined {
	if (key === "connectors") return { value: Array.isArray(value) ? value.map(connector) : [] };
	if (key === "sandbox") return { value: without(value, "providers") };
	if (key.startsWith("event-source:")) return { value: without(value, "secret", "urlKey") };
	if (KEPT_KEYS.has(key) || KEPT_PREFIXES.some((prefix) => key.startsWith(prefix)) || PLUGIN_SETTING.test(key)) return { value };
	return undefined;
}

/** The storage a backup reads: the object's SQL and its key-value store. */
export type BackupStorage = {
	readonly sql: { exec<T extends Record<string, SqlStorageValue>>(query: string, ...bindings: unknown[]): { toArray(): T[]; readonly columnNames?: string[] } };
	readonly kv: { list<T>(): Iterable<[string, T]>; get<T>(key: string): T | undefined };
	/** So copies half made are undone if making them fails. */
	transactionSync?<T>(run: () => T): T;
};

/** A file or folder of the cloud workspace, as `WorkspaceDO.tree` gives it. */
export type BackupEntry = { readonly path: string; readonly kind: string; readonly size: number; readonly mtimeMs: number; readonly mode: number; readonly target?: string };

/** The cloud workspace, as far as a backup reads it. */
export type BackupFiles = {
	/** Everything below the home folder after `after`, in path order, `most` at a time. */
	entries(after: string | undefined, most: number): Promise<readonly BackupEntry[]>;
	/** A file as it is now, or why it can't be read (it may have gone since it was listed). */
	read(path: string): Promise<{ readonly entry: BackupEntry; readonly body: ReadableStream<Uint8Array> } | { readonly gone: string }>;
};

export type BackupSource = {
	readonly storage: BackupStorage;
	readonly files?: BackupFiles;
	readonly app: string;
	readonly zone: string;
	readonly now: number;
	/** In place of `COPY_ROWS_AT_MOST`, `COPY_BYTES_AT_MOST` and `IDLE_MS`. */
	readonly limits?: { readonly rows?: number; readonly bytes?: number; readonly idleMs?: number };
};

const base64 = (bytes: Uint8Array): string => {
	let binary = "";
	for (let at = 0; at < bytes.length; at += 0x8000) binary += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
	return btoa(binary);
};

const cell = (value: SqlStorageValue): unknown => (value instanceof ArrayBuffer ? { $bytes: base64(new Uint8Array(value)) } : value);
const quoted = (name: string) => `"${name.replaceAll('"', '""')}"`;

const rowOf = (row: Record<string, SqlStorageValue>) => ({ row: Object.fromEntries(Object.entries(row).map(([column, value]) => [column, cell(value)])) });
const sizeOf = (row: Record<string, SqlStorageValue>) => Object.values(row).reduce<number>((sum, value) => sum + (typeof value === "string" ? value.length : value instanceof ArrayBuffer ? value.byteLength : 8), 0);
const said = (error: unknown) => (error instanceof Error ? error.message : String(error));

type Sql = BackupStorage["sql"];
/** Rows to read: all of `from`, or those `where` holds for. `drop`: `from` is a copy, dropped after its last row. */
type Part = { readonly from: string; readonly where?: string; readonly bindings?: readonly unknown[]; readonly drop?: boolean; readonly whole?: boolean };
type Table = { readonly name: string; readonly sql: string; readonly indexes: string[]; readonly parts: Part[] };
type Taken = { readonly snapshot: boolean; readonly tables: Table[]; readonly keys: Part | readonly string[] };

/** The backup each storage is giving now, by its id: one at a time. In memory, so an object that stopped holds none. */
const downloading = new WeakMap<object, string>();

/** Whether a backup of this storage is being downloaded: another isn't started meanwhile. */
export const backupRunning = (storage: object): boolean => downloading.has(storage);

function claim(storage: object): string {
	if (downloading.has(storage)) throw new Error("Another backup is being downloaded.");
	const id = crypto.randomUUID().slice(0, 8);
	downloading.set(storage, id);
	return id;
}

/** The end of a backup, however it came: its copies go. Again does nothing, and a failure here hides no other. */
function release(storage: BackupStorage, id: string): void {
	if (downloading.get(storage) === id) downloading.delete(storage);
	try {
		for (const name of copies(storage.sql, `${COPY}${id}__`)) storage.sql.exec(`DROP TABLE IF EXISTS ${quoted(name)}`);
	} catch {}
}

const copies = (sql: Sql, prefix = COPY): string[] =>
	sql
		.exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'backup\\_\\_%' ESCAPE '\\' ORDER BY name")
		.toArray()
		.map((row) => row.name)
		.filter((name) => name.startsWith(prefix));

/** Drops every copy a backup left: when the object starts none is being read, and a backup starts with none but its own. */
export function dropBackupCopies(storage: Pick<BackupStorage, "sql">): void {
	for (const name of copies(storage.sql)) storage.sql.exec(`DROP TABLE IF EXISTS ${quoted(name)}`);
}

const withoutRowid = (sql: string) => /WITHOUT\s+ROWID/i.test(sql);

/**
 * The tables that only grow while the object runs, and how far each had grown now: they are read where they are. What
 * is said of each was checked against the code that writes it. A new writer that changes or deletes rows of one while
 * the object runs must take it out of here.
 *
 * - `entries` (pi-durable): only inserted by a commit, with the commit's number, and the counter `next_seq` moves in
 *   the same transaction. Not bounded by id: ids are given out before the commit, so a lower one can be stored later.
 *   Forgets and purges change and delete rows, but only in the AgentDO's constructor, which ends any download.
 * - `record_ids` (pi-durable): only inserted, with the record it names, in the same commit. It has no commit number,
 *   so an entry's id is in when its entry is, and the few ids of other records are copied.
 * - `pt_thread_text` (the search text, src/conversations/conversations.ts): only inserted, at a new highest rowid;
 *   changed and deleted by the same forgets and purges.
 *
 * Not here though they mostly grow: `usage_calls` and `tool_calls` (the daily upkeep deletes old rows), `optchat_messages`
 * (a rebuild empties it), `conversations` (small).
 */
function growing(sql: Sql, tables: readonly { name: string; sql: string }[]): Map<string, { readonly live: Part; readonly copied?: string }> {
	const found = new Map<string, { readonly live: Part; readonly copied?: string }>();
	const made = (name: string, ...columns: string[]) => {
		const table = tables.find((each) => each.name === name);
		return table !== undefined && !withoutRowid(table.sql) && columns.every((column) => new RegExp(`\\b${column}\\b`).test(table.sql));
	};
	if (made("entries", "commit_seq") && made("durable_metadata", "next_seq")) {
		const next = sql.exec<{ next_seq: number }>("SELECT next_seq FROM durable_metadata WHERE singleton = 1").toArray()[0]?.next_seq;
		if (typeof next === "number") {
			found.set("entries", { live: { from: "entries", where: "commit_seq < ?", bindings: [next] } });
			// An id whose entry a purge removed has none: it was there before now, so it is in.
			if (made("record_ids", "record_type")) {
				found.set("record_ids", { copied: "record_type <> 'entry'", live: { from: "record_ids", where: "record_type = 'entry' AND COALESCE((SELECT commit_seq FROM entries WHERE entries.id = record_ids.id), -1) < ?", bindings: [next] } });
			}
		}
	}
	if (made("pt_thread_text")) {
		const last = sql.exec<{ last: number | null }>("SELECT MAX(rowid) AS last FROM pt_thread_text").toArray()[0]?.last ?? 0;
		found.set("pt_thread_text", { live: { from: "pt_thread_text", where: "rowid <= ?", bindings: [last] } });
	}
	return found;
}

/**
 * How much a copy of these rows would be: their number, and the bytes of their values (`octet_length`, which reads no
 * long value to tell its length). Not the pages they take on disk: the object's SQLite has no `dbstat`. It stops
 * counting a row past `most`, so a large table costs no more to measure than a small one.
 */
function measure(sql: Sql, from: string, where: string | undefined, most: number): { rows: number; bytes: number } {
	const columns = sql.exec(`SELECT * FROM ${quoted(from)} LIMIT 0`).columnNames ?? [];
	const bytes = columns.map((column) => `COALESCE(octet_length(${quoted(column)}), 0)`).join(" + ") || "0";
	const [sum] = sql.exec<{ rows: number; bytes: number | null }>(`SELECT COUNT(*) AS rows, SUM(bytes) AS bytes FROM (SELECT ${bytes} AS bytes FROM ${quoted(from)}${where === undefined ? "" : ` WHERE ${where}`} LIMIT ?)`, most + 1).toArray();
	return { rows: Number(sum?.rows ?? 0), bytes: Number(sum?.bytes ?? 0) };
}

/**
 * What the backup will read, fixed now. No `await`: nothing else of the object runs between the first mark or copy and
 * the last, so they are one moment. The rows never pass through memory; a kept value does, one at a time. When the
 * copies would be too large none is made, and the tables are read as they are.
 */
function take(storage: BackupStorage, id: string, limits: BackupSource["limits"]): Taken {
	const { sql, kv } = storage;
	dropBackupCopies(storage);
	const tables = sql
		.exec<{ name: string; sql: string }>("SELECT name, sql FROM sqlite_master WHERE type = 'table' ORDER BY name")
		.toArray()
		.filter((table) => !skippedTable(table.name))
		.map((table) => ({ ...table, indexes: sql.exec<{ sql: string | null }>("SELECT sql FROM sqlite_master WHERE type = 'index' AND tbl_name = ? ORDER BY name", table.name).toArray().flatMap((index) => index.sql ?? []) }));
	// The names first, in one go: the store allows one listing at a time.
	const names: string[] = [];
	let rows = limits?.rows ?? COPY_ROWS_AT_MOST;
	let bytes = limits?.bytes ?? COPY_BYTES_AT_MOST;
	for (const [key, value] of kv.list<unknown>()) {
		const keep = kept(key, value);
		if (keep === undefined) continue;
		names.push(key);
		// A row each, or more for a long one, and the length of its line. One that can't be a line fails later, where it is written.
		let chars = 0;
		try {
			chars = key.length + (JSON.stringify(keep.value)?.length ?? 0);
		} catch {}
		rows -= Math.ceil((chars + 1) / KEY_PIECE);
		bytes -= chars;
	}

	const live = growing(sql, tables);
	for (const table of tables) {
		const rule = live.get(table.name);
		if (rows < 0 || bytes < 0) break;
		if (rule !== undefined && rule.copied === undefined) continue;
		const size = measure(sql, table.name, rule?.copied, rows);
		rows -= size.rows;
		bytes -= size.bytes;
	}
	// As the install runs: each table where it is, whole if it has no rowids to go by (those are small: per-day counters).
	const asItRuns = (): Taken => ({ snapshot: false, tables: tables.map((table) => ({ ...table, parts: [{ from: table.name, whole: withoutRowid(table.sql) }] })), keys: names });
	if (rows < 0 || bytes < 0) return asItRuns();

	const copy = (): Taken => {
		const copied = tables.map((table, n): Table => {
			const rule = live.get(table.name);
			if (rule !== undefined && rule.copied === undefined) return { ...table, parts: [rule.live] };
			const to = `${COPY}${id}__${n}`;
			// In rowid order, as the rows were always written. A table without rowids in its key's order.
			sql.exec(`CREATE TABLE ${quoted(to)} AS SELECT * FROM ${quoted(table.name)}${rule === undefined ? "" : ` WHERE ${rule.copied}`}${withoutRowid(table.sql) ? "" : " ORDER BY rowid"}`);
			return { ...table, parts: [{ from: to, drop: true }, ...(rule === undefined ? [] : [rule.live])] };
		});
		const keys = `${COPY}${id}__keys`;
		sql.exec(`CREATE TABLE ${quoted(keys)} (n INTEGER PRIMARY KEY, last INTEGER NOT NULL, text TEXT NOT NULL)`);
		for (const key of names) {
			const value = kv.get<unknown>(key);
			const keep = value === undefined ? undefined : kept(key, value);
			if (keep === undefined) continue;
			// The line as it will be written, in pieces that never end between the two halves of one character.
			const text = JSON.stringify({ key, value: keep.value });
			for (let at = 0; at < text.length; ) {
				let to = Math.min(text.length, at + KEY_PIECE);
				if (to < text.length && (text.charCodeAt(to - 1) & 0xfc00) === 0xd800) to--;
				sql.exec(`INSERT INTO ${quoted(keys)} (last, text) VALUES (?, ?)`, to === text.length ? 1 : 0, text.slice(at, to));
				at = to;
			}
		}
		return { snapshot: true, tables: copied, keys: { from: keys, drop: true } };
	};
	// In a transaction, so a copy that fails leaves none of the ones made before it. An install that can't be written
	// to (out of the day's writes, or of storage) is the one that most needs a backup: it gets one as it runs.
	try {
		return storage.transactionSync ? storage.transactionSync(copy) : copy();
	} catch (error) {
		console.warn(`backup: not one moment, the copies couldn't be made (${said(error)})`);
		try {
			dropBackupCopies(storage);
		} catch {}
		return asItRuns();
	}
}

/** A part's rows in rowid order, a few at a time. */
function* rowsOf(sql: Sql, part: Part): Generator<Record<string, SqlStorageValue>> {
	if (part.whole) {
		yield* sql.exec<Record<string, SqlStorageValue>>(`SELECT * FROM ${quoted(part.from)}`).toArray();
		return;
	}
	const where = part.where === undefined ? "" : ` AND (${part.where})`;
	for (let after = -Number.MAX_SAFE_INTEGER, most = ROWS_AT_FIRST; ; ) {
		const rows = sql.exec<Record<string, SqlStorageValue>>(`SELECT rowid AS "$rowid", * FROM ${quoted(part.from)} WHERE rowid > ?${where} ORDER BY rowid LIMIT ?`, after, ...(part.bindings ?? []), most).toArray();
		let chars = 0;
		for (const { $rowid, ...row } of rows) {
			chars += sizeOf(row);
			after = Number($rowid);
			yield row;
		}
		if (rows.length < most) break;
		most = chars > BATCH_CHARS ? Math.max(1, Math.floor(most / 2)) : Math.min(ROWS_AT_MOST, most * 2);
	}
	if (part.drop) sql.exec(`DROP TABLE IF EXISTS ${quoted(part.from)}`);
}

/**
 * The backup's lines, one object each. One that fails part way ends in `{ error }`, never in `end`. `claimed`: the id
 * `backupStream` took for it; without one it takes its own, and is refused while another backup is downloaded.
 */
export async function* backupLines(source: BackupSource, claimed?: string): AsyncGenerator<unknown> {
	let id = claimed;
	try {
		id ??= claim(source.storage);
		yield* lines(source, id);
	} catch (error) {
		yield { error: said(error) };
	} finally {
		if (id !== undefined) release(source.storage, id);
	}
}

async function* lines(source: BackupSource, id: string): AsyncGenerator<unknown> {
	const { sql, kv } = source.storage;
	// A turn of its own first: whatever was in the middle of a chain of steps that only looks asynchronous (pi-durable's
	// commit is a transaction of such steps) has finished it, and `take` sees no half of one.
	await new Promise((turn) => setTimeout(turn, 0));
	if (downloading.get(source.storage) !== id) throw new Error("The backup was given up.");
	const taken = take(source.storage, id, source.limits);
	yield { backup: BACKUP_FORMAT, at: source.now, app: source.app, zone: source.zone, snapshot: taken.snapshot };

	const counts = { tables: 0, rows: 0, keys: 0, files: 0, skipped: 0 };
	for (const table of taken.tables) {
		yield { table: table.name, sql: table.sql, indexes: table.indexes };
		counts.tables++;
		for (const part of table.parts) {
			for (const row of rowsOf(sql, part)) {
				yield rowOf(row);
				counts.rows++;
			}
		}
	}

	if ("from" in taken.keys) {
		let text = "";
		for (const piece of rowsOf(sql, taken.keys)) {
			text += String(piece.text);
			if (piece.last !== 1) continue;
			yield JSON.parse(text);
			text = "";
			counts.keys++;
		}
	} else {
		// As the install runs: each as it is when the download reaches it, and one gone since isn't written.
		for (const key of taken.keys) {
			const value = kv.get<unknown>(key);
			const keep = value === undefined ? undefined : kept(key, value);
			if (keep === undefined) continue;
			yield { key, value: keep.value };
			counts.keys++;
		}
	}

	if (source.files !== undefined) {
		for (let after: string | undefined; ; ) {
			const entries = await source.files.entries(after, ENTRIES_AT_ONCE);
			for (const listed of entries) {
				after = listed.path;
				const header = (entry: BackupEntry) => ({ file: entry.path, kind: entry.kind, size: entry.size, mtimeMs: entry.mtimeMs, mode: entry.mode, ...(entry.target !== undefined && { target: entry.target }) });
				if (listed.kind !== "file") {
					yield header(listed);
					counts.files++;
					continue;
				}
				// Opened before it is named: the agent may have deleted or replaced it since it was listed, and the size
				// said is that of the bytes that follow. One file that can't be read doesn't end the backup.
				const opened = await source.files.read(listed.path).catch((error: unknown) => ({ gone: said(error) }));
				if ("gone" in opened) {
					yield { skipped: listed.path, why: opened.gone };
					counts.skipped++;
					continue;
				}
				yield header({ ...opened.entry, path: listed.path });
				counts.files++;
				// Pieces of one size whatever the stream's own chunks are, so a line stays small.
				let held = new Uint8Array(0);
				for await (const chunk of opened.body as unknown as AsyncIterable<Uint8Array>) {
					const joined = new Uint8Array(held.length + chunk.length);
					joined.set(held);
					joined.set(chunk, held.length);
					let at = 0;
					for (; joined.length - at >= FILE_PIECE; at += FILE_PIECE) yield { bytes: base64(joined.subarray(at, at + FILE_PIECE)) };
					held = joined.subarray(at);
				}
				if (held.length > 0) yield { bytes: base64(held) };
			}
			if (entries.length < ENTRIES_AT_ONCE) break;
		}
	}

	yield { end: true, ...counts };
}

/**
 * The backup as the bytes of its file: gzipped JSON lines, made as they are read. Nothing is read ahead of the
 * download: text goes to the compressor only when it has no bytes ready, one piece at a time, and other work of the
 * object gets a turn between pieces.
 */
export function backupStream(source: BackupSource): ReadableStream<Uint8Array> {
	// Taken now, not at the first read: a second download is refused from here on, whether or not this one is ever read.
	const id = claim(source.storage);
	const from = backupLines(source, id);
	const encoder = new TextEncoder();
	const gzip = new CompressionStream("gzip");
	const writer = gzip.writable.getWriter();
	const reader = (gzip.readable as ReadableStream<Uint8Array>).getReader();
	let ready: ReadableStreamReadResult<Uint8Array> | undefined;
	let waiting: Promise<void>;
	const arm = () => {
		ready = undefined;
		waiting = reader.read().then((result) => void (ready = result));
	};
	arm();
	let writing: Promise<void> | undefined;
	let finished = false;
	/** Set once the backup is over for any reason but its last byte: given up, or nobody read it for too long. */
	let over = false;
	let idle: ReturnType<typeof setTimeout> | undefined;
	const end = () => {
		over = true;
		clearTimeout(idle);
		// The copies go now, not when the lines next move: they may be waiting on a file that never comes.
		release(source.storage, id);
		void from.return(undefined).catch(() => {});
	};
	/** Something moved: the download has `IDLE_MS` from now to move again. */
	const moved = (controller: ReadableStreamDefaultController<Uint8Array>) => {
		clearTimeout(idle);
		idle = setTimeout(() => {
			end();
			controller.error(new Error("The backup wasn't read for too long and was given up."));
		}, source.limits?.idleMs ?? IDLE_MS);
	};
	/** The next piece of text, or nothing once the lines are over. */
	const piece = async (): Promise<string | undefined> => {
		let text = "";
		while (text.length < WRITE_CHARS) {
			const next = await from.next();
			if (next.done) break;
			text += `${JSON.stringify(next.value)}\n`;
		}
		return text === "" ? undefined : text;
	};
	return new ReadableStream<Uint8Array>(
		{
			start: moved,
			async pull(controller) {
				moved(controller);
				try {
					await pulled(controller);
				} catch (error) {
					// The stream ends with it: so does the backup's hold on the place, now and not when it is found idle.
					end();
					throw error;
				}
			},
			cancel: end,
		},
		{ highWaterMark: 0 },
	);
	async function pulled(controller: ReadableStreamDefaultController<Uint8Array>): Promise<void> {
		for (;;) {
			if (over) return;
			if (ready !== undefined) {
				if (ready.done) {
					clearTimeout(idle);
					release(source.storage, id);
					return controller.close();
				}
				controller.enqueue(ready.value);
				moved(controller);
				return arm();
			}
			if (writing !== undefined) await Promise.race([writing, waiting!]);
			else if (finished) await waiting!;
			else {
				const text = await piece();
				if (over) return;
				const written = text === undefined ? writer.close() : writer.write(encoder.encode(text));
				finished = text === undefined;
				writing = written.then(() => void (writing = undefined));
				await new Promise((turn) => setTimeout(turn, 0));
			}
		}
	}
}

/** The file's name: the day it was made, in the install's time zone. */
export function backupName(now: number, zone: string): string {
	const day = new Intl.DateTimeFormat("en-CA", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(now));
	return `piterm-backup-${day}.jsonl.gz`;
}
