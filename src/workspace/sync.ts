import type { WorkspaceFileFrame, WorkspaceGetFrame, WorkspacePutFrame, WorkspacePutReply, WorkspaceSyncFrame, WorkspaceSyncReply } from "../runner/protocol.ts";
import { parentOf, ROOT } from "./paths.ts";
import { type FileStore, StoreError } from "./store.ts";
import { byBytes, conflictCopy, contentHash, fromBase64, isHash, SYNC_CHUNK, SYNC_COPIES, SYNC_FILE_BYTES, syncable, toBase64, under } from "./sync-rules.ts";

/**
 * The server's side of the workspace sync (docs/workspace-sync.md). The cloud workspace's copy is the one of record;
 * each machine keeps a copy of the folder, which the owner and the agent there also edit. For every file:
 *
 * - alike on both sides: nothing, but the version is noted as that machine's;
 * - changed on the machine only (the server's is still the version the machine last had): the machine's is taken;
 * - changed here only: the machine is told, and fetches it;
 * - changed on both: this copy stays under its name and the machine's is kept beside it as a conflict copy, which the
 *   machine then takes too. Neither is lost.
 *
 * Nothing is ever deleted: a file missing on one side is either new to it or was deleted there, and a delete does not
 * travel yet. A file deleted here that the machine still has unchanged is left alone on the machine, not taken again.
 * A folder that is a git repository of its own never syncs, either way (the owner's decision for the notes sync too).
 */

/** The cloud workspace's files as the sync needs them; paths are relative to the workspace folder. */
export interface SyncFiles {
	/** Plain files past `after`, up to `upto` (none: to the end), in byte order. `version` changes whenever the bytes may have. */
	files(after: string, upto: string | undefined): { path: string; size: number; version: string }[];
	/** Folders that hold a `.git` entry. */
	nested(): string[];
	/** What is at a path: a plain file, nothing (and a file can be made there), or something a sync must not write over. */
	at(path: string): { size: number; version: string } | "free" | "blocked";
	read(path: string, version: string): Promise<Uint8Array>;
	/** Writes the file if it is still that version ("new": if still nothing is there). False: it changed meanwhile. */
	write(path: string, bytes: Uint8Array, by: string, expected: string): Promise<boolean>;
}

/** What the sync keeps: each machine's last synced version of each path, and the hashes of the files read so far. */
export interface SyncRecords {
	seen(machine: string, path: string): string | undefined;
	setSeen(machine: string, path: string, hash: string): void;
	hash(version: string): string | undefined;
	setHash(version: string, hash: string): void;
}

export class WorkspaceSync {
	constructor(
		private readonly files: SyncFiles,
		private readonly records: SyncRecords,
	) {}

	private async hashOf(path: string, file: { version: string }): Promise<string> {
		const known = this.records.hash(file.version);
		if (known !== undefined) return known;
		const hash = await contentHash(await this.files.read(path, file.version));
		this.records.setHash(file.version, hash);
		return hash;
	}

	private kept(path: string, nested: readonly string[]): boolean {
		return syncable(path) && !nested.some((folder) => under(path, folder));
	}

	/** Changes whenever a file of the workspace is written, moved or deleted: a machine with nothing new asks only this. */
	async stamp(): Promise<string> {
		return contentHash(new TextEncoder().encode(this.files.files("", undefined).map((file) => `${file.path}\n${file.version}\n`).join("")));
	}

	/** A part of a machine's list against the files here in the same range of paths. */
	async compare(machine: string, frame: WorkspaceSyncFrame): Promise<WorkspaceSyncReply> {
		const answer = { type: "workspace-sync-reply", pass: String(frame.pass), seq: Number(frame.seq) } as const;
		const stamp = frame.seq === 0 ? await this.stamp() : undefined;
		if (frame.probe === true) return { ...answer, stamp };
		const { after, upto } = frame;
		const listed = Array.isArray(frame.files) ? frame.files : undefined;
		// A list out of order or outside its range would make files here look new to the machine, or be passed over.
		const ordered = listed?.every((file, at) => file !== null && typeof file === "object" && syncable(file.path) && isHash(file.hash) && byBytes(at === 0 ? after : listed[at - 1]!.path, file.path) < 0 && (upto === undefined || byBytes(file.path, upto) <= 0));
		if (typeof after !== "string" || (upto !== undefined && typeof upto !== "string") || listed === undefined || listed.length > SYNC_CHUNK || ordered !== true) return { ...answer, off: "its list could not be read" };

		const nested = this.files.nested();
		const here = new Map(this.files.files(after, upto).map((file) => [file.path, file]));
		const [same, want, have]: [string[], string[], { path: string; hash: string; over?: string }[]] = [[], [], []];
		for (const theirs of listed) {
			if (!this.kept(theirs.path, nested)) continue;
			const seen = this.records.seen(machine, theirs.path);
			const file = here.get(theirs.path);
			here.delete(theirs.path);
			if (file === undefined) {
				// Nothing here. Deleted here since that machine's version was synced: its file stays, and is not taken again.
				if (this.files.at(theirs.path) === "free" && seen !== theirs.hash) want.push(theirs.path);
				continue;
			}
			if (file.size > SYNC_FILE_BYTES) continue;
			const ours = await this.hashOf(theirs.path, file);
			if (ours === theirs.hash) {
				if (seen !== ours) this.records.setSeen(machine, theirs.path, ours);
				if (theirs.base !== ours) same.push(theirs.path);
			}
			// Edited from this version: the one it names, or the one it is known to have had.
			else if (theirs.base === ours || seen === ours) want.push(theirs.path);
			// Not edited since a version it had: only behind.
			else if (theirs.hash === theirs.base || theirs.hash === seen) have.push({ path: theirs.path, hash: ours, over: theirs.hash });
			// Both changed: settled when the file arrives (`put`), by what is here then.
			else want.push(theirs.path);
		}
		// What the machine didn't list: new to it, deleted there, or left out there. It knows which; nothing is written over.
		for (const [path, file] of here) if (file.size <= SYNC_FILE_BYTES && this.kept(path, nested)) have.push({ path, hash: await this.hashOf(path, file) });
		return { ...answer, ...(stamp !== undefined && { stamp }), same, want, have };
	}

	/** A machine's file arrived. Decided by what is here now, not by what the list said. */
	async put(machine: string, frame: WorkspacePutFrame): Promise<WorkspacePutReply> {
		try {
			return await this.take(machine, frame);
		} catch (error) {
			// A full workspace, say: the machine is told, and keeps its file.
			return { type: "workspace-put-reply", pass: String(frame.pass), path: String(frame.path), result: "refused", why: error instanceof Error ? error.message : String(error) };
		}
	}

	private async take(machine: string, frame: WorkspacePutFrame): Promise<WorkspacePutReply> {
		const answer = { type: "workspace-put-reply", pass: String(frame.pass), path: String(frame.path) } as const;
		const refused = (why: string): WorkspacePutReply => ({ ...answer, result: "refused", why });
		const { path, hash } = frame;
		if (!isHash(hash) || !this.kept(path, this.files.nested())) return refused("not a file that syncs");
		const bytes = typeof frame.data === "string" ? fromBase64(frame.data) : undefined;
		if (bytes === undefined || bytes.byteLength > SYNC_FILE_BYTES) return refused("too long, or unreadable as sent");
		// A file cut short on the way must never take a whole one's place.
		if ((await contentHash(bytes)) !== hash) return refused("it did not arrive whole");
		const by = `sync from ${machine}`;
		const seen = this.records.seen(machine, path);
		const file = this.files.at(path);
		if (file === "blocked") return refused("something else is at that path in the cloud workspace");
		if (file === "free") {
			if (seen === hash) return refused("deleted in the cloud workspace; the machine's file is kept as it is");
			if (!(await this.files.write(path, bytes, by, "new"))) return refused("the cloud workspace's file changed meanwhile");
			this.records.setSeen(machine, path, hash);
			return { ...answer, result: "taken", hash };
		}
		if (file.size > SYNC_FILE_BYTES) return refused("the cloud workspace's file is too long to sync");
		const ours = await this.hashOf(path, file);
		if (ours === hash) {
			this.records.setSeen(machine, path, hash);
			return { ...answer, result: "same", hash };
		}
		if (frame.base === ours || seen === ours) {
			// What it replaces is a version of the file (store.ts), for 30 days.
			if (!(await this.files.write(path, bytes, by, file.version))) return refused("the cloud workspace's file changed meanwhile");
			this.records.setSeen(machine, path, hash);
			return { ...answer, result: "taken", hash };
		}
		// Both changed. This one stays; the machine's goes beside it, under the first name free or already holding it.
		for (let n = 1; n <= SYNC_COPIES; n++) {
			const copy = conflictCopy(path, machine, n);
			if (!syncable(copy)) break;
			const there = this.files.at(copy);
			if (there === "blocked") continue;
			if (there === "free") {
				if (!(await this.files.write(copy, bytes, by, "new"))) continue;
			} else if (there.size > SYNC_FILE_BYTES || (await this.hashOf(copy, there)) !== hash) continue;
			this.records.setSeen(machine, copy, hash);
			return { ...answer, result: "conflict", hash: ours, copy };
		}
		return refused("both sides changed it, and no name is left for another conflict copy; delete the old copies");
	}

	/** One file, for a machine that is behind or doesn't have it. */
	async get(frame: WorkspaceGetFrame): Promise<WorkspaceFileFrame> {
		const answer = { type: "workspace-file", pass: String(frame.pass), path: String(frame.path) } as const;
		if (!this.kept(frame.path, this.files.nested())) return { ...answer, why: "not a file that syncs" };
		const file = this.files.at(frame.path);
		if (file === "free" || file === "blocked" || file.size > SYNC_FILE_BYTES) return { ...answer, why: "no such file, or one too long to sync" };
		const bytes = await this.files.read(frame.path, file.version);
		// Hashed as sent, not from the record: the machine checks the bytes against it.
		return { ...answer, hash: await contentHash(bytes), data: toBase64(bytes) };
	}
}

// ---- Over the workspace's store

const full = (path: string) => `${ROOT}/${path}`;
const versionOf = (row: { blob: number | null; size: number; mtime: number }) => `${row.blob}:${row.size}:${row.mtime}`;
type FileRow = { path: string; size: number; mtime: number; blob: number | null };

/** The store's files under `~/workspace`. A version is the blob with the size and time: an append grows a blob in place. */
export function storeFiles(store: FileStore, sql: SqlStorage): SyncFiles {
	const at = (path: string): ReturnType<SyncFiles["at"]> => {
		// A link or a file where a folder should be: written through, the bytes would land somewhere else.
		for (let folder = parentOf(full(path)); folder !== ROOT; folder = parentOf(folder)) {
			const above = store.at(folder);
			if (above !== undefined && above.entry.kind !== "directory") return "blocked";
		}
		const found = store.at(full(path));
		if (found === undefined) return "free";
		if (found.entry.kind !== "file" || found.blob === null) return "blocked";
		return { size: found.entry.size, version: versionOf({ blob: found.blob, size: found.entry.size, mtime: found.entry.mtimeMs }) };
	};
	return {
		files(after, upto) {
			const rows = (
				upto === undefined
					? sql.exec<FileRow>("SELECT path, size, mtime, blob FROM nodes WHERE kind = 'file' AND path > ? AND path < ? ORDER BY path", `${ROOT}/${after}`, `${ROOT}0`)
					: sql.exec<FileRow>("SELECT path, size, mtime, blob FROM nodes WHERE kind = 'file' AND path > ? AND path <= ? ORDER BY path", `${ROOT}/${after}`, `${ROOT}/${upto}`)
			).toArray();
			return rows.map((row) => ({ path: row.path.slice(ROOT.length + 1), size: row.size, version: versionOf(row) }));
		},
		nested() {
			const rows = sql.exec<{ path: string }>("SELECT path FROM nodes WHERE path > ? AND path < ? AND path LIKE '%/.git'", `${ROOT}/`, `${ROOT}0`).toArray();
			return rows.map((row) => parentOf(row.path)).filter((folder) => folder !== ROOT).map((folder) => folder.slice(ROOT.length + 1));
		},
		at,
		async read(path, version) {
			const found = store.at(full(path));
			if (found === undefined || found.blob === null || versionOf({ blob: found.blob, size: found.entry.size, mtime: found.entry.mtimeMs }) !== version) throw new StoreError("invalid", `${path} changed meanwhile`, path);
			return store.readBlob(found.blob, 0, found.entry.size);
		},
		async write(path, bytes, by, expected) {
			const now = at(path);
			if (expected === "new" ? now !== "free" : now === "free" || now === "blocked" || now.version !== expected) return false;
			const entry = expected === "new" ? undefined : store.at(full(path))!.entry;
			try {
				await store.write(full(path), bytes, { by, batch: crypto.randomUUID() }, { parents: true, within: ROOT, ...(entry === undefined ? { exclusive: true } : { expected: { mtimeMs: entry.mtimeMs, size: entry.size } }) });
				return true;
			} catch (error) {
				// There since, or changed since: the next pass sees what is there then.
				if (error instanceof StoreError && (error.errno === "EEXIST" || error.errno === "CONFLICT")) return false;
				throw error;
			}
		},
	};
}

/** The records, in the workspace's own database. */
export function storeRecords(sql: SqlStorage): SyncRecords {
	sql.exec(`
		CREATE TABLE IF NOT EXISTS sync_seen (machine TEXT NOT NULL, path TEXT NOT NULL, hash TEXT NOT NULL, PRIMARY KEY (machine, path)) WITHOUT ROWID;
		CREATE TABLE IF NOT EXISTS sync_hash (version TEXT PRIMARY KEY, hash TEXT NOT NULL) WITHOUT ROWID;
	`);
	return {
		seen: (machine, path) => sql.exec<{ hash: string }>("SELECT hash FROM sync_seen WHERE machine = ? AND path = ?", machine, path).toArray()[0]?.hash,
		setSeen: (machine, path, hash) => void sql.exec("INSERT OR REPLACE INTO sync_seen VALUES (?, ?, ?)", machine, path, hash),
		hash: (version) => sql.exec<{ hash: string }>("SELECT hash FROM sync_hash WHERE version = ?", version).toArray()[0]?.hash,
		setHash: (version, hash) => void sql.exec("INSERT OR REPLACE INTO sync_hash VALUES (?, ?)", version, hash),
	};
}

/** Hashes of versions no file has any more. */
export function sweepHashes(sql: SqlStorage): void {
	sql.exec("DELETE FROM sync_hash WHERE version NOT IN (SELECT blob || ':' || size || ':' || mtime FROM nodes WHERE kind = 'file')");
}
