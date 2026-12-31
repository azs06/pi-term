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
 * - `{ end, tables, rows, keys, files }`: its last line. A backup without it was cut short.
 *
 * It is read as the install runs, table by table: what is written meanwhile may be in or out.
 */

export const BACKUP_FORMAT = 1;

/** Rows read at once: an entry may be 2 MB, and the object has 128 MB for everything. */
const ROWS_AT_ONCE = 16;
/** A file's bytes per line, before base64. */
const FILE_PIECE = 256 * 1024;
/** Folder entries asked of the workspace at once. */
const ENTRIES_AT_ONCE = 500;

/** Tables that aren't in a backup: Cloudflare's own, screenshots (src/tool-images.ts), and scripts' kept results (src/codemode/journal.ts). */
const skippedTable = (name: string) => name.startsWith("_cf_") || name.startsWith("sqlite_") || name === "pt_tool_images" || name.startsWith("pt_script_");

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
]);

/** Keys kept whole, by what they start with. Each ends in ":", so `job:` takes no `job-run:`. */
const KEPT_PREFIXES: readonly string[] = [
	"branch-rules:",
	"agent-branch:",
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

/** An integration's own settings; its sign-in, secrets, spend, audit and caches share the prefix and stay out. */
const PLUGIN_SETTING = /^plugin:[^:]+:(added|settings|tools|asked)$/;

const without = (value: unknown, ...fields: string[]): unknown => {
	if (value === null || typeof value !== "object" || Array.isArray(value)) return value;
	return Object.fromEntries(Object.entries(value).filter(([field]) => !fields.includes(field)));
};

/**
 * What a key's value is in a backup, or nothing when the key stays out. Three values hold a setting beside a secret:
 * the setting is kept and the secret dropped (a connector's sealed credential, the sandbox providers' sealed keys, a
 * webhook source's secret and the private part of its URL).
 */
export function kept(key: string, value: unknown): { readonly value: unknown } | undefined {
	if (key === "connectors") return { value: Array.isArray(value) ? value.map((each) => without(each, "secret")) : [] };
	if (key === "sandbox") return { value: without(value, "providers") };
	if (key.startsWith("event-source:")) return { value: without(value, "secret", "urlKey") };
	if (KEPT_KEYS.has(key) || KEPT_PREFIXES.some((prefix) => key.startsWith(prefix)) || PLUGIN_SETTING.test(key)) return { value };
	return undefined;
}

/** The storage a backup reads: the object's SQL and its key-value store. */
export type BackupStorage = {
	readonly sql: { exec<T extends Record<string, SqlStorageValue>>(query: string, ...bindings: unknown[]): { toArray(): T[] } };
	readonly kv: { list<T>(): Iterable<[string, T]> };
};

/** A file or folder of the cloud workspace, as `WorkspaceDO.tree` gives it. */
export type BackupEntry = { readonly path: string; readonly kind: string; readonly size: number; readonly mtimeMs: number; readonly mode: number; readonly target?: string };

/** The cloud workspace, as far as a backup reads it. */
export type BackupFiles = {
	/** Everything below the home folder after `after`, in path order, `most` at a time. */
	entries(after: string | undefined, most: number): Promise<readonly BackupEntry[]>;
	read(path: string): Promise<ReadableStream<Uint8Array>>;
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

/** The backup's lines, one object each. */
export async function* backupLines(source: BackupSource): AsyncGenerator<unknown> {
	const { sql, kv } = source.storage;
	yield { backup: BACKUP_FORMAT, at: source.now, app: source.app, zone: source.zone };

	const counts = { tables: 0, rows: 0, keys: 0, files: 0 };
	const tables = sql.exec<{ name: string; sql: string }>("SELECT name, sql FROM sqlite_master WHERE type = 'table' ORDER BY name").toArray().filter((table) => !skippedTable(table.name));
	for (const table of tables) {
		const indexes = sql.exec<{ sql: string | null }>("SELECT sql FROM sqlite_master WHERE type = 'index' AND tbl_name = ? ORDER BY name", table.name).toArray().flatMap((index) => index.sql ?? []);
		yield { table: table.name, sql: table.sql, indexes };
		counts.tables++;
		// A table without rowids is small here (per-day counters): read whole. The others by rowid, a few at a time.
		if (/WITHOUT\s+ROWID/i.test(table.sql)) {
			for (const row of sql.exec(`SELECT * FROM ${quoted(table.name)}`).toArray()) {
				yield { row: Object.fromEntries(Object.entries(row).map(([column, value]) => [column, cell(value)])) };
				counts.rows++;
			}
			continue;
		}
		for (let after = -Number.MAX_SAFE_INTEGER; ; ) {
			const rows = sql.exec<Record<string, SqlStorageValue>>(`SELECT rowid AS "$rowid", * FROM ${quoted(table.name)} WHERE rowid > ? ORDER BY rowid LIMIT ?`, after, ROWS_AT_ONCE).toArray();
			for (const { $rowid, ...row } of rows) {
				yield { row: Object.fromEntries(Object.entries(row).map(([column, value]) => [column, cell(value)])) };
				counts.rows++;
				after = Number($rowid);
			}
			if (rows.length < ROWS_AT_ONCE) break;
		}
	}

	for (const [key, value] of kv.list<unknown>()) {
		const keep = kept(key, value);
		if (keep === undefined) continue;
		yield { key, value: keep.value };
		counts.keys++;
	}

	if (source.files !== undefined) {
		for (let after: string | undefined; ; ) {
			const entries = await source.files.entries(after, ENTRIES_AT_ONCE);
			for (const entry of entries) {
				after = entry.path;
				yield { file: entry.path, kind: entry.kind, size: entry.size, mtimeMs: entry.mtimeMs, mode: entry.mode, ...(entry.target !== undefined && { target: entry.target }) };
				counts.files++;
				if (entry.kind !== "file" || entry.size === 0) continue;
				// Pieces of one size whatever the stream's own chunks are, so a line stays small.
				let held = new Uint8Array(0);
				for await (const chunk of (await source.files.read(entry.path)) as unknown as AsyncIterable<Uint8Array>) {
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

/** The backup as the bytes of its file: gzipped JSON lines, made as they are read. */
export function backupStream(source: BackupSource): ReadableStream<Uint8Array> {
	const lines = backupLines(source);
	const encoder = new TextEncoder();
	const text = new ReadableStream<Uint8Array>({
		async pull(controller) {
			const next = await lines.next();
			if (next.done) controller.close();
			else controller.enqueue(encoder.encode(`${JSON.stringify(next.value)}\n`));
		},
		cancel: () => void lines.return(undefined),
	});
	return text.pipeThrough(new CompressionStream("gzip")) as ReadableStream<Uint8Array>;
}

/** The file's name: the day it was made, in the install's time zone. */
export function backupName(now: number, zone: string): string {
	const day = new Intl.DateTimeFormat("en-CA", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(now));
	return `piterm-backup-${day}.jsonl.gz`;
}
