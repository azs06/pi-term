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
 * - `{ backup, at, app, zone }`: the format's number, when it was made, and the build that made it;
 * - `{ table, sql, indexes }` then `{ row }` for each of its rows (a BLOB as `{ $bytes: base64 }`);
 * - `{ key, value }` for each key kept;
 * - `{ file, kind, size, mtimeMs, mode, target? }` then `{ bytes }` (base64) for a file's content, in pieces;
 * - `{ skipped, why }` for a file that went away or couldn't be read while the backup was made;
 * - `{ end, tables, rows, keys, files, skipped }`: its last line. A backup without it was cut short, and one that
 *   failed part way ends in `{ error }` instead. A client must look for `end` (`backupEnd`, src/backup/end.ts): the connection
 *   closes the same way for a whole backup as for a broken one.
 *
 * The database and the kept keys are one moment of the install: the one the download began at. The object is the one
 * the agent runs in and the download may take minutes, so nothing can hold writes off that long, and the rows are too
 * many to hold in memory (128 MB). So the first read copies every table, and the kept keys, into tables of the same
 * database named `backup__<id>__<n>`, in one stretch with no `await` in it and so with no other work between two
 * tables. The lines are then read from the copies, only as fast as the download takes them, with other work let in
 * between; each copy is dropped once it is read, and all of them when the backup ends, fails or is given up. A copy
 * left by an object that stopped in the middle is dropped when the object next starts, and by the next backup.
 * The cost is the database's size again, for as long as the download takes, and a write per row.
 *
 * The workspace's files are another object's and are not part of that moment: each is read when the download reaches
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
/** The backups being read now, by id: their copies are left alone. In memory, so one whose object stopped isn't here. */
const reading = new Set<string>();

/** Tables that aren't in a backup: Cloudflare's own, screenshots (src/tool-images.ts), scripts' kept results (src/codemode/journal.ts), and a backup's own copies. */
const skippedTable = (name: string) => name.startsWith("_cf_") || name.startsWith("sqlite_") || name === "pt_tool_images" || name.startsWith("pt_script_") || name.startsWith(COPY);

/** Keys kept whole, by name. */
const KEPT_KEYS: ReadonlySet<string> = new Set([
	"advisor-model",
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
	readonly sql: { exec<T extends Record<string, SqlStorageValue>>(query: string, ...bindings: unknown[]): { toArray(): T[] } };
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

/** The backup's lines, one object each. One that fails part way ends in `{ error }`, never in `end`. */
export async function* backupLines(source: BackupSource): AsyncGenerator<unknown> {
	try {
		yield* lines(source);
	} catch (error) {
		yield { error: said(error) };
	}
}

type Sql = BackupStorage["sql"];
type Copied = { readonly name: string; readonly sql: string; readonly indexes: string[]; readonly copy: string };

const copies = (sql: Sql, prefix = COPY): string[] =>
	sql
		.exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'backup\\_\\_%' ESCAPE '\\' ORDER BY name")
		.toArray()
		.map((row) => row.name)
		.filter((name) => name.startsWith(prefix));

/**
 * Drops the copies of backups that are no longer read: all of them when the object starts (none can be), and at a
 * backup's start those of one whose download never ended.
 */
export function dropBackupCopies(storage: Pick<BackupStorage, "sql">, but: ReadonlySet<string> = new Set()): void {
	for (const name of copies(storage.sql)) if (!but.has(name.slice(COPY.length).split("__")[0]!)) storage.sql.exec(`DROP TABLE IF EXISTS ${quoted(name)}`);
}

/**
 * Every table and kept key as it is now, copied aside. No `await`: nothing else of the object runs between the first
 * copy and the last, so they are one moment. The rows never pass through memory; a kept value does, one at a time.
 */
function copyNow(storage: BackupStorage, id: string): { readonly tables: Copied[]; readonly keys: string | undefined } {
	const { sql, kv } = storage;
	const run = () => {
		dropBackupCopies(storage, reading);
		const tables = sql
			.exec<{ name: string; sql: string }>("SELECT name, sql FROM sqlite_master WHERE type = 'table' ORDER BY name")
			.toArray()
			.filter((table) => !skippedTable(table.name))
			.map((table, n): Copied => {
				const indexes = sql.exec<{ sql: string | null }>("SELECT sql FROM sqlite_master WHERE type = 'index' AND tbl_name = ? ORDER BY name", table.name).toArray().flatMap((index) => index.sql ?? []);
				const copy = `${COPY}${id}__${n}`;
				// In rowid order, as the rows were always written. A table without rowids in its key's order.
				sql.exec(`CREATE TABLE ${quoted(copy)} AS SELECT * FROM ${quoted(table.name)}${/WITHOUT\s+ROWID/i.test(table.sql) ? "" : " ORDER BY rowid"}`);
				return { name: table.name, sql: table.sql, indexes, copy };
			});
		// The names first, in one go: the store allows one listing at a time.
		const names: string[] = [];
		for (const [key, value] of kv.list<unknown>()) if (kept(key, value) !== undefined) names.push(key);
		if (names.length === 0) return { tables, keys: undefined };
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
		return { tables, keys };
	};
	return storage.transactionSync ? storage.transactionSync(run) : run();
}

/** A copy's rows in the order they were copied, a few at a time; the copy is dropped after the last. */
function* rowsOf(sql: Sql, copy: string): Generator<Record<string, SqlStorageValue>> {
	for (let after = -Number.MAX_SAFE_INTEGER, most = ROWS_AT_FIRST; ; ) {
		const rows = sql.exec<Record<string, SqlStorageValue>>(`SELECT rowid AS "$rowid", * FROM ${quoted(copy)} WHERE rowid > ? ORDER BY rowid LIMIT ?`, after, most).toArray();
		let chars = 0;
		for (const { $rowid, ...row } of rows) {
			chars += sizeOf(row);
			after = Number($rowid);
			yield row;
		}
		if (rows.length < most) break;
		most = chars > BATCH_CHARS ? Math.max(1, Math.floor(most / 2)) : Math.min(ROWS_AT_MOST, most * 2);
	}
	sql.exec(`DROP TABLE IF EXISTS ${quoted(copy)}`);
}

async function* lines(source: BackupSource): AsyncGenerator<unknown> {
	const id = crypto.randomUUID().slice(0, 8);
	reading.add(id);
	try {
		yield* linesOf(source, id);
	} finally {
		reading.delete(id);
		// Whatever ended it (the last line, a failure, a download given up), no copy stays. A failure here hides no other.
		try {
			for (const name of copies(source.storage.sql, `${COPY}${id}__`)) source.storage.sql.exec(`DROP TABLE IF EXISTS ${quoted(name)}`);
		} catch {}
	}
}

async function* linesOf(source: BackupSource, id: string): AsyncGenerator<unknown> {
	const { sql } = source.storage;
	// Before the first line, so before anything waits: the moment the backup is of.
	const copied = copyNow(source.storage, id);
	yield { backup: BACKUP_FORMAT, at: source.now, app: source.app, zone: source.zone };

	const counts = { tables: 0, rows: 0, keys: 0, files: 0, skipped: 0 };
	for (const table of copied.tables) {
		yield { table: table.name, sql: table.sql, indexes: table.indexes };
		counts.tables++;
		for (const row of rowsOf(sql, table.copy)) {
			yield rowOf(row);
			counts.rows++;
		}
	}

	if (copied.keys !== undefined) {
		let text = "";
		for (const piece of rowsOf(sql, copied.keys)) {
			text += String(piece.text);
			if (piece.last !== 1) continue;
			yield JSON.parse(text);
			text = "";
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
	const from = backupLines(source);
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
			async pull(controller) {
				for (;;) {
					if (ready !== undefined) {
						if (ready.done) return controller.close();
						controller.enqueue(ready.value);
						return arm();
					}
					if (writing !== undefined) await Promise.race([writing, waiting!]);
					else if (finished) await waiting!;
					else {
						const text = await piece();
						const written = text === undefined ? writer.close() : writer.write(encoder.encode(text));
						finished = text === undefined;
						writing = written.then(() => void (writing = undefined));
						await new Promise((turn) => setTimeout(turn, 0));
					}
				}
			},
			cancel: () => void from.return(undefined),
		},
		{ highWaterMark: 0 },
	);
}

/** The file's name: the day it was made, in the install's time zone. */
export function backupName(now: number, zone: string): string {
	const day = new Intl.DateTimeFormat("en-CA", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(now));
	return `piterm-backup-${day}.jsonl.gz`;
}
