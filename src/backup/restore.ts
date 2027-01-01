/**
 * Putting a backup (src/backup/export.ts) into a new install.
 *
 * `pt restore <file>` unpacks the file itself and sends its lines in numbered batches (`POST /restore`), so a backup of
 * any size goes through and no request is long. Nothing of the running install changes while they come: rows go into
 * tables named `restore__<table>`, made as the backup says its tables were made, and keys into `restore__kv`. Only the
 * workspace's files are written as they arrive (one that spans batches is held by the workspace, once, until it is whole). When the last batch brought the backup's `end` line and the counts
 * agree, the install restarts, and the swap is the first thing the new start does (`applyPendingRestore`), before any
 * store or the harness has read a row: each table of the backup takes the place of the install's own, in one
 * transaction. The stores then find tables as an older version may have made them and bring them up to date as they
 * do for any database.
 *
 * Only into an install nobody has used: one with a chat or an agent is refused. Keys are let in by the same list that
 * let them out (`kept`), so a file made or changed by hand can't plant a machine's credential.
 *
 * What a restored install doesn't have is what a backup doesn't hold: see docs/backup.md.
 */

import { SCHEMA_VERSION } from "../storage/schema.ts";
import { knownTimeZone, TIME_ZONE_KEY } from "../time-zone.ts";
import { BACKUP_FORMAT, kept } from "./export.ts";

const STATE_KEY = "restore-state";
const PENDING_KEY = "restore-pending";
const DONE_KEY = "restore-done";
const FAILED_KEY = "restore-failed";
const STAGED = "restore__";
const KV_TABLE = `${STAGED}kv`;

/** The newest schema of pi-durable's that this code's library opens (its `durable_schema.version`). */
const DURABLE_VERSION = 2;

/** A file's bytes are handed to the workspace once this many have come, or the file ends. */
const WRITE_BYTES = 4 * 1024 * 1024;
/** What the workspace calls a restore's files while they come (`RestoreFiles.extend`): `abandonRestoredFiles` gives them up by it. */
export const ARRIVING = "restore:";

export type RestoreCounts = { tables: number; rows: number; keys: number; files: number };

type State = {
	/** The batch expected next. */
	next: number;
	/** The table rows now go to, and its columns. */
	table?: string;
	columns?: string[];
	/** Names this try's long files in the workspace, so a later try's are never taken for them. */
	id?: string;
	/** The file bytes now go to, and how many pieces of it the workspace has (one that came whole is written at once, with none). */
	file?: string;
	pieces?: number;
	/** How long the backup says that file is, and how many of its bytes came. */
	size?: number;
	got?: number;
	counts: RestoreCounts;
	/** The backup's `end` line, once it came. */
	end?: RestoreCounts & { skipped?: number };
	tables: { name: string; indexes: string[] }[];
	/** The time zone the backup's install worked in, from its first line. */
	zone?: string;
};

export type RestoreStorage = {
	readonly sql: { exec<T extends Record<string, SqlStorageValue>>(query: string, ...bindings: unknown[]): { toArray(): T[]; readonly columnNames: string[] } };
	readonly kv: { get<T>(key: string): T | undefined; put(key: string, value: unknown): void; delete(key: string): void };
	transactionSync<T>(run: () => T): T;
};

/** The cloud workspace, as far as a restore writes it. */
export type RestoreFiles = {
	mkdir(path: string): Promise<void>;
	symlink(target: string, path: string): Promise<void>;
	/** A file, replacing what is there. */
	write(path: string, bytes: Uint8Array): Promise<void>;
	/**
	 * Piece `n` (from 0) of the long file named `id`, which is at no path yet: the workspace keeps it where its size
	 * belongs, and takes a piece sent twice once.
	 */
	extend(id: string, n: number, bytes: Uint8Array): Promise<void>;
	/** The long file `id`, all of whose pieces came, put at `path`, replacing what is there. */
	conclude(id: string, path: string): Promise<void>;
};

export class RestoreError extends Error {}

const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const quoted = (name: string) => `"${name}"`;
const own = (name: string) => NAME.test(name) && !name.startsWith("_cf_") && !name.startsWith("sqlite_") && !name.startsWith(STAGED);

/** Whether a restore is waiting for the next start. */
export const restorePending = (storage: RestoreStorage) => storage.kv.get<boolean>(PENDING_KEY) === true;

/** What the last restore brought, and when. */
export const restoreDone = (storage: RestoreStorage) => storage.kv.get<{ at: number; counts: RestoreCounts }>(DONE_KEY);

/** Why the last restore's swap didn't happen, if it didn't: the install is as it was before it. */
export const restoreFailed = (storage: RestoreStorage) => storage.kv.get<{ at: number; error: string }>(FAILED_KEY);

function stagedTables(storage: RestoreStorage): string[] {
	return storage.sql.exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'restore\\_\\_%' ESCAPE '\\'").toArray().map((row) => row.name);
}

function clear(storage: RestoreStorage): void {
	for (const name of stagedTables(storage)) storage.sql.exec(`DROP TABLE ${quoted(name)}`);
	storage.kv.delete(STATE_KEY);
	storage.kv.delete(PENDING_KEY);
}

/** Whether anybody has used this install: a restore replaces everything, so it goes only into one nobody has. */
export function used(storage: RestoreStorage): string | undefined {
	const count = (table: string) => {
		try {
			return Number(storage.sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM ${quoted(table)}`).toArray()[0]?.n ?? 0);
		} catch {
			return 0;
		}
	};
	if (count("pt_thread_text") > 0) return "it has chats";
	if (count("pt_agents") > 0) return "it has agents";
	if (count("usage_calls") > 0) return "it has made model calls";
	return undefined;
}

/** Starts a restore over: what an earlier try staged is dropped. */
export function beginRestore(storage: RestoreStorage): void {
	const why = used(storage);
	if (why !== undefined) throw new RestoreError(`A backup is restored only into a new install, and this one is in use: ${why}.`);
	clear(storage);
	storage.kv.delete(FAILED_KEY);
	storage.kv.put(STATE_KEY, { next: 0, id: crypto.randomUUID(), counts: { tables: 0, rows: 0, keys: 0, files: 0 }, tables: [] } satisfies State);
}

/** Ends a restore that isn't waiting for its start yet. */
export function cancelRestore(storage: RestoreStorage): void {
	clear(storage);
}

const bytesOf = (base64: string): Uint8Array => Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
const cell = (value: unknown): unknown => (value !== null && typeof value === "object" && typeof (value as { $bytes?: unknown }).$bytes === "string" ? bytesOf((value as { $bytes: string }).$bytes).buffer : value);

/** The version a backup's table of versions says it reached; rows of it come as any table's. */
function checkVersion(table: string | undefined, row: Record<string, unknown>): void {
	const version = Number(row.version);
	if (table === "pt_schema" && version > SCHEMA_VERSION) throw new RestoreError(`This backup is of a newer PiTerm (schema ${version}) than this install (schema ${SCHEMA_VERSION}). Update this install first.`);
	if (table === "durable_schema" && version > DURABLE_VERSION) throw new RestoreError(`This backup is of a newer PiTerm than this install (its transcript's schema is ${version}, this one opens ${DURABLE_VERSION}). Update this install first.`);
}

/**
 * Takes batch `n` of a backup's lines. A batch sent twice (its answer was lost) is taken once; one out of turn is
 * refused. Returns the batch wanted next.
 */
export async function stageLines(storage: RestoreStorage, files: RestoreFiles | undefined, n: number, lines: readonly unknown[]): Promise<number> {
	const state = storage.kv.get<State>(STATE_KEY);
	if (state === undefined) throw new RestoreError("No restore was begun.");
	if (restorePending(storage)) throw new RestoreError("This restore is finished and waits for the install to start again.");
	if (n === state.next - 1) return state.next;
	if (n !== state.next) throw new RestoreError(`Batch ${state.next} is wanted next, not ${n}.`);
	// A restore an older version began kept a long file another way: what came of the file then can't be gone on from.
	if (state.file !== undefined && state.id === undefined) throw new RestoreError("This restore was begun by an older version of PiTerm, in the middle of a file. Begin it again.");

	// A file's bytes are gathered across lines. One that came whole is written at once. A longer one, or one a batch
	// ends in the middle of, is handed to the workspace a piece at a time (each by its number, so a batch taken again
	// after it failed half way hands over the same pieces), and put at its path when the line after it comes. Until
	// then the workspace holds it once, its long part in R2 already: it needs no room for a second copy.
	let held: Uint8Array[] = [];
	let heldBytes = 0;
	const flush = async (whole: boolean) => {
		if (state.file === undefined || files === undefined) return;
		const bytes = new Uint8Array(heldBytes);
		let at = 0;
		for (const piece of held) {
			bytes.set(piece, at);
			at += piece.length;
		}
		held = [];
		heldBytes = 0;
		const pieces = state.pieces ?? 0;
		if (whole && pieces === 0) return files.write(state.file, bytes);
		const id = `${ARRIVING}${state.id}:${state.counts.files}`;
		if (bytes.length > 0) {
			await files.extend(id, pieces, bytes);
			state.pieces = pieces + 1;
		}
		if (whole) await files.conclude(id, state.file);
	};

	for (const each of lines) {
		const line = each as Record<string, unknown>;
		if (typeof line.bytes === "string") {
			if (state.file === undefined) throw new RestoreError("The backup has a file's bytes with no file before them.");
			const piece = bytesOf(line.bytes);
			held.push(piece);
			heldBytes += piece.length;
			state.got = (state.got ?? 0) + piece.length;
			if (heldBytes >= WRITE_BYTES) await flush(false);
			continue;
		}
		// Before it is put at its path: a file with bytes lost on the way is no file.
		if (state.file !== undefined && state.size !== undefined && state.got !== state.size) throw new RestoreError(`The backup says ${state.file} has ${state.size} bytes and ${state.got ?? 0} came.`);
		await flush(true);
		state.file = undefined;
		state.pieces = undefined;
		state.size = undefined;
		state.got = undefined;
		if (state.end !== undefined) throw new RestoreError("The backup goes on after its end.");
		if (typeof line.error === "string") throw new RestoreError(`This backup failed part way when it was made: ${line.error}`);
		if (line.backup !== undefined) {
			if (line.backup !== BACKUP_FORMAT) throw new RestoreError(`This backup's format (${String(line.backup)}) isn't one this install reads (${BACKUP_FORMAT}).`);
			if (typeof line.zone === "string") state.zone = line.zone;
		} else if (typeof line.table === "string") {
			const name = line.table;
			const sql = String(line.sql ?? "");
			if (!own(name) || !new RegExp(`^CREATE TABLE "?${name}"?[\\s(]`).test(sql)) throw new RestoreError(`The backup's table "${name}" can't be restored.`);
			const indexes = (Array.isArray(line.indexes) ? line.indexes : []).map(String);
			if (indexes.some((index) => !/^CREATE (UNIQUE )?INDEX /i.test(index))) throw new RestoreError(`The backup's table "${name}" has an index that can't be restored.`);
			storage.sql.exec(sql.replace(new RegExp(`^CREATE TABLE "?${name}"?`), `CREATE TABLE ${quoted(STAGED + name)}`));
			state.table = name;
			state.columns = storage.sql.exec(`SELECT * FROM ${quoted(STAGED + name)} LIMIT 0`).columnNames;
			state.tables.push({ name, indexes });
			state.counts.tables++;
		} else if (line.row !== null && typeof line.row === "object") {
			if (state.table === undefined || state.columns === undefined) throw new RestoreError("The backup has a row with no table before it.");
			const row = line.row as Record<string, unknown>;
			checkVersion(state.table, row);
			const columns = state.columns.filter((column) => column in row);
			// OR REPLACE: in a backup that is not one moment (`snapshot: false`), a row replaced while its table was read can be in it twice, the later the one that stands.
			storage.sql.exec(`INSERT OR REPLACE INTO ${quoted(STAGED + state.table)} (${columns.map(quoted).join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`, ...columns.map((column) => cell(row[column])));
			state.counts.rows++;
		} else if (typeof line.key === "string") {
			state.table = undefined;
			storage.sql.exec(`CREATE TABLE IF NOT EXISTS ${quoted(KV_TABLE)} (key TEXT PRIMARY KEY, value TEXT NOT NULL)`);
			storage.sql.exec(`INSERT OR REPLACE INTO ${quoted(KV_TABLE)} (key, value) VALUES (?, ?)`, line.key, JSON.stringify(line.value ?? null));
			state.counts.keys++;
		} else if (typeof line.file === "string") {
			state.table = undefined;
			state.counts.files++;
			if (files === undefined) continue;
			if (line.kind === "directory") await files.mkdir(line.file);
			else if (line.kind === "symlink") await files.symlink(String(line.target ?? ""), line.file).catch(() => undefined);
			else {
				state.file = line.file;
				state.pieces = 0;
				state.size = typeof line.size === "number" ? line.size : undefined;
				state.got = 0;
			}
		} else if (typeof line.skipped === "string") {
			// A file the backup couldn't read: nothing to put back.
		} else if (line.end === true) {
			state.end = { tables: Number(line.tables), rows: Number(line.rows), keys: Number(line.keys), files: Number(line.files), skipped: Number(line.skipped ?? 0) };
		} else throw new RestoreError("The backup has a line this install doesn't know.");
	}
	await flush(false);
	state.next = n + 1;
	storage.kv.put(STATE_KEY, state);
	return state.next;
}

/** Whether the whole backup came: its `end` line, and as many of each thing as it says. Then it waits for the next start. */
export function finishRestore(storage: RestoreStorage): RestoreCounts {
	const state = storage.kv.get<State>(STATE_KEY);
	if (state === undefined) throw new RestoreError("No restore was begun.");
	if (state.end === undefined) throw new RestoreError("The backup's end didn't come: it was cut short, or batches are missing.");
	for (const what of ["tables", "rows", "keys", "files"] as const) {
		if (state.end[what] !== state.counts[what]) throw new RestoreError(`The backup says it has ${state.end[what]} ${what} and ${state.counts[what]} came.`);
	}
	if (!state.tables.some((table) => table.name === "entries")) throw new RestoreError("The backup has no transcript.");
	// Asked again: the upload took a while, and what was begun here meanwhile would be gone.
	const why = used(storage);
	if (why !== undefined) throw new RestoreError(`This install came into use while the backup was sent (${why}), and a restore would replace that. Nothing was changed.`);
	storage.kv.put(PENDING_KEY, true);
	return state.counts;
}

/**
 * A backup too large to be one moment (its first line says `snapshot: false`), and any made before backups were one,
 * was read a table at a time while the install may have been working, so the transcript's counters (read early, by
 * their table's name) can be behind its rows (read later). An id or a commit number given out twice is refused by
 * pi-durable, and the chat would take nothing: both counters are put past every row there is. For a backup that is one
 * moment this changes nothing.
 */
function raiseCounters(storage: RestoreStorage): void {
	const most = (table: string, column: string) => {
		try {
			return Number(storage.sql.exec<{ n: number | null }>(`SELECT MAX(${column}) AS n FROM ${quoted(table)}`).toArray()[0]?.n ?? 0);
		} catch {
			return 0;
		}
	};
	const [counters] = (() => {
		try {
			return storage.sql.exec<{ next_id: string; next_seq: number }>("SELECT next_id, next_seq FROM durable_metadata WHERE singleton = 1").toArray();
		} catch {
			return [];
		}
	})();
	if (counters === undefined) return;
	const id = Math.max(...["record_ids", "conversations", "entries", "tasks", "submissions", "documents"].map((table) => most(table, "id")));
	const seq = Math.max(most("entries", "commit_seq"), most("document_revisions", "seq"), most("documents", "created_at"), most("documents", "retired_at"));
	storage.sql.exec("UPDATE durable_metadata SET next_id = ?, next_seq = ? WHERE singleton = 1", String(Math.max(Number(counters.next_id), id + 1)), Math.max(counters.next_seq, seq + 1));
}

/**
 * The swap, at the very start of the object, before any store is built: each staged table takes its own's place, and
 * the keys are put. All in one transaction: one cut short leaves the install as it was, and the next start does it
 * again; one that can't be done (the backup's tables don't go in) is given up, the install left as it was and the
 * reason kept, since a swap tried at every start would let the install never start. `now` and `secret` are given so a
 * test can.
 */
export function applyPendingRestore(storage: RestoreStorage, now = Date.now(), secret = () => [...crypto.getRandomValues(new Uint8Array(32))].map((byte) => byte.toString(16).padStart(2, "0")).join("")): boolean | { failed: string } {
	if (!restorePending(storage)) return false;
	const state = storage.kv.get<State>(STATE_KEY);
	if (state === undefined) {
		storage.kv.delete(PENDING_KEY);
		return false;
	}
	try {
		swap(storage, state, now, secret);
	} catch (error) {
		const failed = error instanceof Error ? error.message : String(error);
		clear(storage);
		storage.kv.put(FAILED_KEY, { at: now, error: failed });
		return { failed };
	}
	return true;
}

function swap(storage: RestoreStorage, state: State, now: number, secret: () => string): void {
	storage.transactionSync(() => {
		for (const { name, indexes } of state.tables) {
			storage.sql.exec(`DROP TABLE IF EXISTS ${quoted(name)}`);
			storage.sql.exec(`ALTER TABLE ${quoted(STAGED + name)} RENAME TO ${quoted(name)}`);
			for (const index of indexes) storage.sql.exec(index.replace(/^CREATE (UNIQUE )?INDEX (IF NOT EXISTS )?/i, (_all, unique: string | undefined) => `CREATE ${unique ?? ""}INDEX IF NOT EXISTS `));
		}
		const staged = stagedTables(storage).includes(KV_TABLE) ? storage.sql.exec<{ key: string; value: string }>(`SELECT key, value FROM ${quoted(KV_TABLE)}`).toArray() : [];
		// A backup of an install that never set its time zone has no key for it, only the zone it worked in: that one is
		// kept here, or every "09:00" in it would move to this install's own (the Worker's TIMEZONE, or one set before).
		const zone = knownTimeZone(state.zone);
		if (zone !== undefined && !staged.some(({ key }) => key === TIME_ZONE_KEY)) storage.kv.put(TIME_ZONE_KEY, zone);
		for (const { key, value } of staged) {
			// Let in by the list that let them out: a file changed by hand plants no credential.
			const keep = kept(key, JSON.parse(value));
			if (keep === undefined) continue;
			// A webhook source is kept without its secret, and one with none would take anybody's delivery: it gets a new
			// one, and no URL until the user renews it.
			storage.kv.put(key, key.startsWith("event-source:") ? { ...(keep.value as object), secret: secret() } : keep.value);
		}
		raiseCounters(storage);
		for (const name of stagedTables(storage)) storage.sql.exec(`DROP TABLE ${quoted(name)}`);
		storage.kv.delete(STATE_KEY);
		storage.kv.delete(PENDING_KEY);
		storage.kv.put(DONE_KEY, { at: now, counts: state.counts });
	});
}
