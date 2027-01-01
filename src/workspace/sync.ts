import type { WorkspaceFileFrame, WorkspaceGetFrame, WorkspacePutFrame, WorkspacePutReply, WorkspaceSyncFrame, WorkspaceSyncReply } from "../runner/protocol.ts";
import { parentOf, ROOT } from "./paths.ts";
import { type FileStore, StoreError } from "./store.ts";
import { byBytes, conflictCopy, contentHash, folded, looksBare, bytesOfBase64, isHash, SYNC_CHUNK, SYNC_COPIES, SYNC_FILE_BYTES, syncable, toBase64, under } from "../runner/protocol.ts";

/**
 * The server's side of the workspace sync (docs/workspace-sync.md). The cloud workspace's copy is the one of record;
 * each machine keeps a copy of the folder, which the owner and the agent there also edit. For every file:
 *
 * - alike on both sides: nothing, but the version is noted as that machine's;
 * - changed on the machine only: taken, but only when the machine names the version it edited from (`base`) and that
 *   is this copy's version now. What the server remembers of a machine never lets a file here be replaced: a folder
 *   put back from an old backup, or another machine paired under the same id, would otherwise bring old files back;
 * - changed here only (the machine's is still its `base`): the machine is told, and fetches it;
 * - anything else is changed on both: this copy stays under its name and the machine's is kept beside it as a
 *   conflict copy, which the machine then takes too. Neither is lost.
 *
 * Nothing is ever deleted: a file missing on one side is either new to it or was deleted there, and a delete does not
 * travel yet. A file deleted here that the machine still has unchanged is left alone on the machine, not taken again.
 * A folder that is a git repository of its own never syncs, either way (the owner's decision for the notes sync too).
 * Two paths that differ only in case or in the form of an accent are one file on a Mac's disk: neither syncs.
 */

/** The cloud workspace's files as the sync needs them; paths are relative to the workspace folder. */
export interface SyncFiles {
	/** Plain files past `after`, up to `upto` (none: to the end), in byte order. `version` changes whenever the bytes may have. */
	files(after: string, upto: string | undefined): { path: string; size: number; version: string }[];
	/** Folders that hold a `.git` entry, or are a bare repository (`looksBare`); "" for the workspace folder itself being one. */
	nested(): string[];
	/**
	 * Looked up for one path, with no walk of the workspace: whether a folder above it holds a `.git` entry or is, or
	 * with this path would be, a bare repository; and a name on the way to it, or its own, that is there spelled
	 * otherwise (`twin`).
	 */
	above(path: string): { repo: boolean; twin?: string };
	/** What is at a path: a plain file, nothing (and a file can be made there), or something a sync must not write over. */
	at(path: string): { size: number; version: string } | "free" | "blocked";
	read(path: string, version: string): Promise<Uint8Array>;
	/** Writes the file if it is still that version ("new": if still nothing is there). False: it changed meanwhile. */
	write(path: string, bytes: Uint8Array, by: string, expected: string): Promise<boolean>;
}

/** What the sync keeps: each machine's last synced version of each path, and the hashes of the files read so far. */
export interface SyncRecords {
	/** Which run of records this is: made when there is none, so a workspace restored without them has another. */
	epoch(): string;
	/** Forgets every machine, under a new epoch (the files were put back from a backup). */
	reset(): void;
	/** The id of the state a machine last synced with. Set to another: what was seen of that machine is forgotten. */
	machine(machine: string): string | undefined;
	setMachine(machine: string, state: string): void;
	seen(machine: string, path: string): string | undefined;
	setSeen(machine: string, path: string, hash: string): void;
	hash(version: string): string | undefined;
	setHash(version: string, hash: string): void;
}

/** The `batch` of the writer a restore puts a backup's files back with (src/agent-do.ts, the `/restore` route). */
export const RESTORE_BATCH = "restore";
const STATE = /^[\w-]{8,64}$/;
const RESTORED = "the cloud workspace was restored from a backup; the sync starts over";

export class WorkspaceSync {
	/** What one pass's list is compared against: found once, not for each of its frames. */
	private view: { key: string; nested: string[]; spelled: Map<string, string[]> } | undefined;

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

	/**
	 * Whether a frame comes from a machine this can answer: it names its state, and the epoch it has is this one. A
	 * state other than the one last seen is a folder the records say nothing true about: they are dropped.
	 */
	private known(machine: string, frame: { state?: unknown; epoch?: unknown }, probe = false): "yes" | "restart" | "unreadable" {
		if (typeof frame.state !== "string" || !STATE.test(frame.state)) return "unreadable";
		if (this.records.machine(machine) !== frame.state) this.records.setMachine(machine, frame.state);
		return probe || frame.epoch === this.records.epoch() ? "yes" : "restart";
	}

	/** Why a path can't be written or sent though its name may sync, by what is around it here. */
	private barred(path: string): string | undefined {
		const { repo, twin } = this.files.above(path);
		if (repo) return "it is in a git repository of its own in the cloud workspace";
		if (twin !== undefined) return `the cloud workspace has ${twin}, which differs only in case or in the form of an accent`;
		return undefined;
	}

	/** Changes whenever a file of the workspace is written, moved or deleted: a machine with nothing new asks only this. */
	async stamp(): Promise<string> {
		return contentHash(new TextEncoder().encode(this.files.files("", undefined).map((file) => `${file.path}\n${file.version}\n`).join("")));
	}

	/** A part of a machine's list against the files here in the same range of paths. */
	async compare(machine: string, frame: WorkspaceSyncFrame): Promise<WorkspaceSyncReply> {
		const answer = { type: "workspace-sync-reply", pass: String(frame.pass), seq: Number(frame.seq) } as const;
		const known = this.known(machine, frame, frame.probe === true);
		if (known === "unreadable") return { ...answer, off: "its list could not be read" };
		const epoch = this.records.epoch();
		if (frame.probe === true) return { ...answer, epoch, stamp: await this.stamp() };
		if (known === "restart") return { ...answer, epoch, restart: true };
		const { after, upto } = frame;
		const listed = Array.isArray(frame.files) ? frame.files : undefined;
		// A list out of order or outside its range would make files here look new to the machine, or be passed over.
		const ordered = listed?.every((file, at) => file !== null && typeof file === "object" && syncable(file.path) && isHash(file.hash) && byBytes(at === 0 ? after : listed[at - 1]!.path, file.path) < 0 && (upto === undefined || byBytes(file.path, upto) <= 0));
		if (typeof after !== "string" || (upto !== undefined && typeof upto !== "string") || listed === undefined || listed.length > SYNC_CHUNK || ordered !== true) return { ...answer, off: "its list could not be read" };

		const key = `${machine}\n${answer.pass}`;
		if (this.view?.key !== key) {
			const spelled = new Map<string, string[]>();
			for (const { path } of this.files.files("", undefined)) spelled.set(folded(path), [...(spelled.get(folded(path)) ?? []), path]);
			this.view = { key, nested: this.files.nested(), spelled };
		}
		const { nested, spelled } = this.view;
		const kept = (path: string) => syncable(path) && !nested.some((folder) => folder === "" || under(path, folder));
		const here = new Map(this.files.files(after, upto).map((file) => [file.path, file]));
		const [same, want, have, twins]: [string[], string[], { path: string; hash: string }[], string[]] = [[], [], [], []];
		const theirTwins = new Set<string>();
		for (const theirs of listed) {
			const file = here.get(theirs.path);
			here.delete(theirs.path);
			if (!kept(theirs.path)) continue;
			// Spelled otherwise here: on a disk that ignores case the two are one file, and each would replace the other.
			if ((spelled.get(folded(theirs.path)) ?? []).some((path) => path !== theirs.path)) {
				twins.push(theirs.path);
				theirTwins.add(folded(theirs.path));
				continue;
			}
			const seen = this.records.seen(machine, theirs.path);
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
			// Not edited since the version it says it had: only behind.
			else if (theirs.hash === theirs.base) have.push({ path: theirs.path, hash: ours });
			// Edited, from this version or from another: settled when the file arrives (`put`), by what is here then.
			else want.push(theirs.path);
		}
		// What the machine didn't list: new to it, deleted there, or left out there. It knows which; nothing is written over.
		for (const [path, file] of here) {
			if (file.size > SYNC_FILE_BYTES || !kept(path)) continue;
			if (spelled.get(folded(path))!.length > 1 || theirTwins.has(folded(path))) twins.push(path);
			else have.push({ path, hash: await this.hashOf(path, file) });
		}
		return { ...answer, epoch, same, want, have, ...(twins.length > 0 && { twins: twins.slice(0, 20) }) };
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
		const known = this.known(machine, frame);
		if (known !== "yes") return { ...refused(known === "restart" ? RESTORED : "not a frame this can read"), ...(known === "restart" && { restart: true }) };
		const { path, hash } = frame;
		if (!isHash(hash) || !syncable(path)) return refused("not a file that syncs");
		const barred = this.barred(path);
		if (barred !== undefined) return refused(barred);
		const bytes = typeof frame.data === "string" ? bytesOfBase64(frame.data) : undefined;
		if (bytes === undefined || bytes.byteLength > SYNC_FILE_BYTES) return refused("too long, or unreadable as sent");
		// A file cut short on the way must never take a whole one's place.
		if ((await contentHash(bytes)) !== hash) return refused("it did not arrive whole");
		const by = `sync from ${machine}`;
		const file = this.files.at(path);
		if (file === "blocked") return refused("something else is at that path in the cloud workspace");
		if (file === "free") {
			if (this.records.seen(machine, path) === hash) return refused("deleted in the cloud workspace; the machine's file is kept as it is");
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
		// Only from the version the machine says it edited. What the server remembers of the machine is no reason.
		if (isHash(frame.base) && frame.base === ours) {
			// What it replaces is a version of the file (store.ts), for 30 days.
			if (!(await this.files.write(path, bytes, by, file.version))) return refused("the cloud workspace's file changed meanwhile");
			this.records.setSeen(machine, path, hash);
			return { ...answer, result: "taken", hash };
		}
		// Both changed. This one stays; the machine's goes beside it, under the first name free or already holding it.
		const avoid = new Set(Array.isArray(frame.avoid) ? frame.avoid : []);
		for (let n = 1; n <= SYNC_COPIES; n++) {
			// A name the machine has another file at is never this copy's: its file there may be the only one.
			if (avoid.has(n)) continue;
			const copy = conflictCopy(path, machine, n);
			if (!syncable(copy)) break;
			if (this.files.above(copy).twin !== undefined) continue;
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
	async get(machine: string, frame: WorkspaceGetFrame): Promise<WorkspaceFileFrame> {
		const answer = { type: "workspace-file", pass: String(frame.pass), path: String(frame.path) } as const;
		const known = this.known(machine, frame);
		if (known !== "yes") return { ...answer, why: known === "restart" ? RESTORED : "not a frame this can read", ...(known === "restart" && { restart: true }) };
		if (!syncable(frame.path)) return { ...answer, why: "not a file that syncs" };
		const barred = this.barred(frame.path);
		if (barred !== undefined) return { ...answer, why: barred };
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
	const children = (folder: string) => sql.exec<{ path: string }>("SELECT path FROM nodes WHERE parent = ?", folder).toArray().map((row) => row.path.slice(folder.length + 1));
	return {
		above(path) {
			const parts = path.split("/");
			let [folder, repo, twin]: [string, boolean, string | undefined] = [ROOT, false, undefined];
			for (const [n, part] of parts.entries()) {
				const names = children(folder);
				// The workspace folder's own `.git` makes no repository of it; any folder's below does. A bare one needs no `.git`.
				if (n > 0 && names.some((name) => folded(name) === ".git")) repo = true;
				if (looksBare([...names, part])) repo = true;
				twin ??= names.find((name) => name !== part && folded(name) === folded(part));
				folder = `${folder}/${part}`;
			}
			return { repo, ...(twin !== undefined && { twin }) };
		},
		files(after, upto) {
			const rows = (
				upto === undefined
					? sql.exec<FileRow>("SELECT path, size, mtime, blob FROM nodes WHERE kind = 'file' AND path > ? AND path < ? ORDER BY path", `${ROOT}/${after}`, `${ROOT}0`)
					: sql.exec<FileRow>("SELECT path, size, mtime, blob FROM nodes WHERE kind = 'file' AND path > ? AND path <= ? ORDER BY path", `${ROOT}/${after}`, `${ROOT}/${upto}`)
			).toArray();
			return rows.map((row) => ({ path: row.path.slice(ROOT.length + 1), size: row.size, version: versionOf(row) }));
		},
		nested() {
			const rows = sql.exec<{ path: string }>("SELECT path FROM nodes WHERE path > ? AND path < ? AND (path LIKE '%/.git' OR path LIKE '%/head' OR path LIKE '%/objects' OR path LIKE '%/refs')", `${ROOT}/`, `${ROOT}0`).toArray();
			const names = new Map<string, string[]>();
			for (const { path } of rows) names.set(parentOf(path), [...(names.get(parentOf(path)) ?? []), path.slice(path.lastIndexOf("/") + 1)]);
			const found: string[] = [];
			for (const [folder, inIt] of names) {
				if (looksBare(inIt) || (folder !== ROOT && inIt.some((name) => folded(name) === ".git"))) found.push(folder === ROOT ? "" : folder.slice(ROOT.length + 1));
			}
			return found;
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
		CREATE TABLE IF NOT EXISTS sync_machine (machine TEXT PRIMARY KEY, state TEXT NOT NULL) WITHOUT ROWID;
		CREATE TABLE IF NOT EXISTS sync_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID;
	`);
	const epoch = () => sql.exec<{ value: string }>("SELECT value FROM sync_meta WHERE key = 'epoch'").toArray()[0]?.value;
	const renew = () => {
		const made = crypto.randomUUID();
		sql.exec("INSERT OR REPLACE INTO sync_meta VALUES ('epoch', ?)", made);
		return made;
	};
	return {
		epoch: () => epoch() ?? renew(),
		reset() {
			sql.exec("DELETE FROM sync_seen");
			sql.exec("DELETE FROM sync_machine");
			renew();
		},
		machine: (machine) => sql.exec<{ state: string }>("SELECT state FROM sync_machine WHERE machine = ?", machine).toArray()[0]?.state,
		setMachine(machine, state) {
			sql.exec("DELETE FROM sync_seen WHERE machine = ?", machine);
			sql.exec("INSERT OR REPLACE INTO sync_machine VALUES (?, ?)", machine, state);
		},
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
