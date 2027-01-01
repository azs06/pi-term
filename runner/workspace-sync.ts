import { createHash, randomBytes } from "node:crypto";
import { closeSync, constants, type Dirent, fchmodSync, fstatSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, renameSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import type { WorkspaceFileFrame, WorkspacePutReply, WorkspaceSyncAnswer, WorkspaceSyncAsk, WorkspaceSyncReply } from "../src/runner/protocol.ts";
import { byBytes, conflictCopy, folded, bytesOfBase64, isHash, looksBare, PART, SYNC_COPIES, SYNC_MARKER, syncableFolder, SYNC_CHUNK, SYNC_FILE_BYTES, SYNC_MAX_FILES, SYNC_PASS_BYTES, SYNC_PASS_FILES, syncable, under } from "../src/runner/protocol.ts";
import type { AccessControl } from "./access.ts";

/**
 * Keeps this machine's workspace folder in step with the cloud workspace's, whose copy is the one of record
 * (docs/workspace-sync.md; the server's side is src/workspace/sync.ts). Experimental, and off unless the owner turned
 * it on for this machine (`workspaceSyncChoice`). A pass lists the folder's files with their hashes, and for each the
 * version last had in common (`base`, kept across restarts); the server says which files to send and which it has
 * another version of. Then, one file at a time:
 *
 * - a file is sent only as it was read whole, and the server takes it only when the bytes match their hash;
 * - a file from the server is written only where nothing is, or over a file that is still, as read at that moment,
 *   the version last synced. A file edited here since is left alone. One that can't be read is never written over;
 * - when both sides changed, the server keeps this machine's version as a conflict copy, and only once that copy is
 *   on this disk too is the file replaced by the server's.
 *
 * Nothing is deleted on either side. No link is followed: a symlink is neither read nor written through, a file with
 * other hard links is left out (the agent can write this folder, and this reads with the runner's rights), and a
 * folder that is a git repository of its own is not looked into. No name that begins with a dot is read or written.
 *
 * Node has no way to open a file relative to an open folder, so a link put on the way to a file can't be refused at
 * the open. So a file is read and written from inside its folder (`inside`): this
 * process steps into the workspace folder and down, a folder at a time, checking after each step that where it is
 * is where the path says, and then opens, makes and moves the file by names relative to that place, which no link
 * swapped in afterwards can lead elsewhere. The steps and the write are one stretch of synchronous code, so nothing
 * else in this process runs while its working folder is another (the runner starts no worker threads), and the
 * folder it was in is put back before the stretch ends.
 */

/** A small plain file's text, or none: never through a link, and never waiting for a pipe a command put at its name. */
function smallFile(path: string): string {
	let fd: number;
	try {
		fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	} catch {
		return "";
	}
	try {
		const stat = fstatSync(fd);
		if (!stat.isFile() || stat.size > 4096) return "";
		const text = Buffer.alloc(4096);
		return text.toString("utf8", 0, readSync(fd, text, 0, text.length, 0));
	} catch {
		return "";
	} finally {
		closeSync(fd);
	}
}

/** How long an answer is waited for, when passes run, and how long a refused file and a leftover `.part` file rest. Tests shorten these. */
export const syncTiming = { replyMs: 60_000, settleMs: 3_000, moreMs: 30_000, everyMs: 5 * 60_000, refusedMs: 3_600_000, partMs: 60_000 };

type Listed = { path: string; stamp: string; hash: string };
type Read = { bytes: Buffer; hash: string; stamp: string; mode: number } | { error: string };
type Walked = { files: { path: string; stamp: string; size: number }[]; nested: string[]; parts: string[]; other: number; over?: boolean };
/** What a pass did, for the log and the tests. `note`: what it leaves out for good, in one line. */
export type Passed = { sent: string[]; taken: string[]; conflicts: string[]; left: string[]; more: boolean; off?: string; note?: string };

/** With more files than this (beside what is left out), the folder does not sync at all. */
const WALK_MAX = 4 * SYNC_MAX_FILES;
/** Reading for the first pass gives way to the runner's other work after this many bytes. */
const READ_SLICE = 8 * 1024 * 1024;
/** What git leaves in its directory while a merge, a rebase or the like waits to be finished. */
const MERGE = "git is in the middle of a merge in this folder: nothing syncs until it is finished";
const MERGING = ["MERGE_HEAD", "rebase-merge", "rebase-apply", "CHERRY_PICK_HEAD", "REVERT_HEAD"];

const stampOf = (stat: { ino: number; size: number; mtimeMs: number }) => `${stat.ino}:${stat.size}:${stat.mtimeMs}`;
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const code = (error: unknown) => (error as NodeJS.ErrnoException).code ?? String(error);

/**
 * Whether this machine syncs its folder with the cloud workspace. Only when the owner said so here
 * (PI_TERM_WORKSPACE_SYNC=on), and only when the notes git sync (runner/notes.ts) is off on this machine: one of the
 * two may own the folder. With both on, a merge's conflict markers would be taken for a note's text and sent on.
 * `why`: what to say, once, when it was asked for and can't run.
 */
export function workspaceSyncChoice(env: { PI_TERM_WORKSPACE_SYNC?: string | undefined }, notesSyncOff: boolean): { on: boolean; why?: string } {
	if (env.PI_TERM_WORKSPACE_SYNC !== "on") return { on: false };
	if (!notesSyncOff) return { on: false, why: "the sync with the cloud workspace (PI_TERM_WORKSPACE_SYNC=on) is not running: the notes git sync has this folder, and only one of the two may. Set PI_TERM_NOTES_SYNC=off on this machine to use it" };
	return { on: true };
}

export class WorkspaceFolderSync {
	/** Why this machine does not sync, once the server said so: nothing is asked again until the next connection. */
	off: string | undefined;
	private send: ((frame: WorkspaceSyncAsk) => void) | undefined;
	/** The version of each path last had in common with the server. A path no longer on disk keeps its: it was deleted here. */
	private base = new Map<string, string>();
	/** Names this state: the server forgets what it saw of this machine when it meets another (a lost state file, another folder). */
	private id = randomBytes(16).toString("hex");
	/** The server's epoch the `base` values are from; they count for nothing under another. */
	private epoch: string | undefined;
	private readonly hashes = new Map<string, { stamp: string; hash: string }>();
	private readonly waiting = new Map<string, (answer: WorkspaceSyncAnswer | undefined) => void>();
	private running: Promise<Passed> | undefined;
	private timer: ReturnType<typeof setTimeout> | undefined;
	private dueAt = 0;
	/** The folder and the cloud workspace as the last pass left them, when it had nothing to do; and until when that holds. */
	private clean: { folder: string; stamp: string; until: number } | undefined;
	/** The folder as the last look found it (`poll`). */
	private looked: string | undefined;
	private passes = 0;
	/**
	 * What was refused, and in what state (the versions on both sides): the same file in the same state is not moved
	 * again for an hour, since each try carries its bytes.
	 */
	private readonly refused = new Map<string, { state: string; until: number }>();
	/** Said once, not at every pass. */
	private readonly said = new Set<string>();
	private noted: string | undefined;

	private readonly dir: string;
	/** Where `base` is kept; none: only in memory (a test). */
	private readonly statePath: string | undefined;
	private readonly access: Pick<AccessControl, "check">;
	private readonly log: (message: string) => void;
	/** Git directories that work on this folder from outside it (the notes sync's), beside the folder's own `.git`. */
	private readonly gitDirs: readonly string[];

	/** This machine as the server names it in a conflict copy's name. */
	private readonly machine: string;

	/** The folder this process works in, which `inside` leaves and comes back to: noted once, so that no read or write begins by asking for it. */
	private back: string;
	/**
	 * What ties the state to the folder's contents: a token kept in the state and in SYNC_MARKER at the folder's root,
	 * made anew with every save. A folder that comes with another (an older copy put back, an empty mount point, the
	 * real one mounted again) is not the one the bases were noted of: they are dropped, so a file that differs is kept
	 * twice and none is replaced.
	 */
	private mark: string | undefined;
	/** The state as last saved. */
	private saved: string | undefined;
	/** What the last pass left, as it was logged. */
	private leftSaid: string | undefined;

	constructor(dir: string, statePath: string | undefined, access: Pick<AccessControl, "check">, log: (message: string) => void = () => {}, gitDirs: readonly string[] = [], machine = "") {
		this.machine = machine;
		try {
			this.back = process.cwd();
		} catch {
			this.back = homedir();
		}
		this.dir = dir;
		this.statePath = statePath;
		this.access = access;
		this.log = log;
		this.gitDirs = gitDirs;
		if (statePath === undefined) return;
		try {
			const kept = JSON.parse(readFileSync(statePath, "utf8")) as { id?: unknown; epoch?: unknown; mark?: unknown; base?: Record<string, unknown> };
			// A state with no id or no epoch is not one to go by: its versions are dropped with it.
			if (typeof kept.id !== "string" || !/^[0-9a-f]{32}$/.test(kept.id) || typeof kept.epoch !== "string") return;
			this.id = kept.id;
			this.epoch = kept.epoch;
			if (typeof kept.mark === "string") this.mark = kept.mark;
			for (const [path, hash] of Object.entries(kept.base ?? {})) if (syncable(path) && isHash(hash)) this.base.set(path, hash);
		} catch {
			// None yet, or unreadable: every file is then one this machine has not synced, so nothing is written over.
		}
	}

	private save(): void {
		if (this.statePath === undefined) return;
		// Never a pair for a folder not looked at: a pass that ended before its look (a merge), or whose folder was
		// changed for another meanwhile, would else mark as synced a folder the bases were not noted of.
		this.sameFolder();
		// Nothing noted since the pair was written: a copy of the folder made since is still this folder.
		if (JSON.stringify({ id: this.id, epoch: this.epoch, base: Object.fromEntries(this.base) }) !== this.saved) this.pair();
	}

	/** Writes the state, and the folder's marker with a token made anew. */
	private pair(): void {
		if (this.statePath === undefined) return;
		const state = JSON.stringify({ id: this.id, epoch: this.epoch, base: Object.fromEntries(this.base) });
		// The folder's half first, then the state's: stopped between the two, they differ, and the bases are dropped.
		const mark = randomBytes(16).toString("hex");
		const failed = this.inside<string | undefined>(SYNC_MARKER, false, (name) => {
			const part = `${name}.${randomBytes(8).toString("hex")}.part`;
			try {
				writeFileSync(part, mark, { flag: "wx", mode: 0o600 });
				renameSync(part, name);
				return undefined;
			} catch (error) {
				rmSync(part, { force: true });
				return code(error);
			}
		}, (why) => why);
		if (failed !== undefined) this.once(`the folder could not be marked as the one synced (${failed}): until it can, every file that differs is kept twice`);
		try {
			mkdirSync(dirname(this.statePath), { recursive: true });
			const part = `${this.statePath}.${randomBytes(8).toString("hex")}.part`;
			writeFileSync(part, JSON.stringify({ ...JSON.parse(state), mark }), { flag: "wx", mode: 0o600 });
			renameSync(part, this.statePath);
			[this.mark, this.saved] = [mark, state];
		} catch (error) {
			this.log(`workspace sync: the versions this machine has could not be noted (${String(error)})`);
		}
	}

	/**
	 * Whether the folder is the one the state was noted of (its marker holds the state's token). If not, the bases are
	 * dropped and the folder is marked at once, so that its being changed for another later in the pass is seen too.
	 * What was refused stays refused: it is no more welcome for the bases being gone.
	 */
	private sameFolder(): void {
		if (this.statePath === undefined) return;
		const marker = this.inside<Read>(SYNC_MARKER, false, (name) => this.readHere(SYNC_MARKER, name), (error) => ({ error }));
		if (this.mark !== undefined && "bytes" in marker && marker.bytes.toString("utf8") === this.mark) return;
		if (this.base.size > 0) this.log("workspace sync: this folder is not the one last synced (an older copy, or another disk); starting over, and every file that differs is kept twice");
		this.base.clear();
		this.clean = undefined;
		this.pair();
	}

	private once(what: string): void {
		if (this.said.has(what)) return;
		this.said.add(what);
		this.log(`workspace sync: ${what}`);
	}

	// ---- When

	/** A new connection: sync soon, and from then on. */
	connected(send: (frame: WorkspaceSyncAsk) => void): void {
		this.link(send);
		this.schedule(syncTiming.settleMs);
	}

	/** Where the questions go, with no pass of its own accord (`connected` without the timers: a test runs each pass). */
	link(send: (frame: WorkspaceSyncAsk) => void): void {
		this.disconnected();
		this.send = send;
		this.off = undefined;
		this.clean = undefined;
		this.refused.clear();
	}

	disconnected(): void {
		this.send = undefined;
		clearTimeout(this.timer);
		this.timer = undefined;
		for (const settle of [...this.waiting.values()]) settle(undefined);
	}

	/** The agent changed something here: sync once its writes settle. */
	touched(): void {
		if (this.send !== undefined && this.off === undefined) this.schedule(syncTiming.settleMs);
	}

	/** A look at the folder, with no file read: a pass if anything in it changed (an edit by hand). */
	poll(): void {
		if (this.send === undefined || this.off !== undefined || this.running !== undefined) return;
		const walked = this.walk();
		if (walked.over === true) return;
		const folder = walked.files.map((file) => `${file.path}\n${file.stamp}\n`).join("");
		if (this.looked !== undefined && folder !== this.looked) this.schedule(syncTiming.settleMs);
		this.looked = folder;
	}

	/** A pass in the log: what moved, and what was left, which is said again only when it changes (a file that can't be read is left by every pass). */
	report(passed: Passed): void {
		const moved = [passed.sent.length > 0 && `${passed.sent.length} sent`, passed.taken.length > 0 && `${passed.taken.length} taken`, passed.conflicts.length > 0 && `${passed.conflicts.length} kept as conflict copies (${passed.conflicts.slice(0, 3).join(", ")})`].filter(Boolean);
		const left = passed.left.length > 0 ? `${passed.left.length} left (${passed.left.slice(0, 3).join("; ")})` : undefined;
		const did = [...moved, left !== this.leftSaid && left].filter(Boolean);
		this.leftSaid = left;
		if (did.length > 0) this.log(`workspace sync: ${did.join(", ")}`);
		// What a pass leaves out for good, in one line with counts: said when it changes, not every five minutes.
		if (passed.note !== this.noted && passed.note !== undefined) this.log(`workspace sync: not synced: ${passed.note}`);
		this.noted = passed.note;
	}

	private schedule(ms: number): void {
		// One already due as soon stands: writes that keep coming must not keep putting the pass off.
		if (this.timer !== undefined && this.dueAt <= Date.now() + ms) return;
		clearTimeout(this.timer);
		this.dueAt = Date.now() + ms;
		this.timer = setTimeout(() => {
			this.timer = undefined;
			if (this.send === undefined || this.off !== undefined) return;
			void this.pass()
				.then((passed) => {
					this.report(passed);
					if (passed.off !== undefined) return this.log(`workspace sync is off: ${passed.off}`);
					// After a pass that moved something, another soon: it tells the server which versions this machine now has.
					if (this.send !== undefined && this.timer === undefined) this.schedule(passed.more || passed.sent.length + passed.taken.length + passed.conflicts.length > 0 ? syncTiming.moreMs : syncTiming.everyMs);
				})
				.catch((error: unknown) => {
					this.log(`workspace sync failed: ${String(error)}`);
					if (this.send !== undefined && this.timer === undefined) this.schedule(syncTiming.everyMs);
				});
		}, ms);
		this.timer.unref?.();
	}

	// ---- Talking to the server

	/** An answer from the server, to whichever question waits for it. */
	receive(frame: WorkspaceSyncAnswer): void {
		this.waiting.get(frame.type === "workspace-sync-reply" ? `list:${frame.pass}:${frame.seq}` : `${frame.type === "workspace-file" ? "get" : "put"}:${frame.pass}:${frame.path}`)?.(frame);
	}

	private ask<T extends WorkspaceSyncAnswer>(key: string, frame: WorkspaceSyncAsk): Promise<T | undefined> {
		return new Promise((resolve) => {
			const settle = (answer: WorkspaceSyncAnswer | undefined) => {
				clearTimeout(timeout);
				this.waiting.delete(key);
				resolve(answer as T | undefined);
			};
			const timeout = setTimeout(() => settle(undefined), syncTiming.replyMs);
			this.waiting.set(key, settle);
			if (this.send === undefined) return settle(undefined);
			try {
				this.send(frame);
			} catch {
				settle(undefined);
			}
		});
	}

	// ---- The folder

	/** Whether a folder is a git repository of its own, as the disk says: it holds a `.git` entry, or is a bare one (`also`: with that name in it too). */
	private holdsRepo(folder: string, also?: string): boolean {
		try {
			if (lstatSync(join(folder, ".git"), { throwIfNoEntry: false }) !== undefined) return true;
			return looksBare([...readdirSync(folder), ...(also === undefined ? [] : [also])]);
		} catch {
			return false;
		}
	}

	/**
	 * Whether a path is in a repository of its own: a folder above it holds a `.git` entry (the workspace folder's own
	 * makes none of it: that is left out by its name), or is, or with this path would be, a bare repository.
	 */
	private inRepo(path: string): boolean {
		const parts = path.split("/");
		if (looksBare([...this.names(this.dir), parts[0]!])) return true;
		for (let n = 1; n < parts.length; n++) if (this.holdsRepo(join(this.dir, ...parts.slice(0, n)), parts[n])) return true;
		return false;
	}

	/** Whether anything is at a path here. A name that can't be looked at is one not to write to. */
	private taken(path: string): boolean {
		try {
			return lstatSync(join(this.dir, path), { throwIfNoEntry: false }) !== undefined;
		} catch {
			return true;
		}
	}

	private names(folder: string): string[] {
		try {
			return readdirSync(folder);
		} catch {
			return [];
		}
	}

	/**
	 * Whether git is in the middle of a merge or the like on this folder: files then hold both sides between markers,
	 * which are no one's text. Looked for in the folder's own `.git` and in the git directories given.
	 */
	private merging(): boolean {
		const own = join(this.dir, ".git");
		const dirs = [...this.gitDirs, own];
		try {
			// A `.git` file names the directory.
			const named = /^gitdir: (.+)$/m.exec(smallFile(own))?.[1]?.trim();
			if (named !== undefined) dirs.push(resolve(this.dir, named));
		} catch {
			// Not readable: only the directories known are looked in.
		}
		const there = (path: string) => {
			try {
				return lstatSync(path, { throwIfNoEntry: false }) !== undefined;
			} catch {
				return false;
			}
		};
		return dirs.some((dir) => MERGING.some((name) => there(join(dir, name))));
	}

	/** The plain files that may sync, in byte order, with no file opened and no link followed; the repositories passed by; and this sync's own leftover `.part` files. */
	private walk(): Walked {
		const files: Walked["files"] = [];
		const [nested, parts]: [string[], string[]] = [[], []];
		let other = 0;
		if (looksBare(this.names(this.dir))) return { files, nested: [""], parts, other };
		const folders = [""];
		for (let folder = folders.pop(); folder !== undefined; folder = folders.pop()) {
			let entries: Dirent[];
			try {
				entries = readdirSync(join(this.dir, folder), { withFileTypes: true });
			} catch {
				continue;
			}
			for (const entry of entries) {
				const path = folder === "" ? entry.name : `${folder}/${entry.name}`;
				if (entry.isDirectory()) {
					if (!syncableFolder(path)) continue;
					if (this.holdsRepo(join(this.dir, path))) nested.push(path);
					else folders.push(path);
				} else if (entry.isFile() && PART.test(entry.name) && syncable(path.replace(PART, ""))) parts.push(path);
				else if (entry.isFile() && syncable(path)) {
					// Far more than a pass may list: not a folder of notes, and walking it all every minute would stall the runner.
					if (files.length >= WALK_MAX) return { files: [], nested, parts, other, over: true };
					try {
						const stat = lstatSync(join(this.dir, path));
						if (stat.isFile()) files.push({ path, stamp: stampOf(stat), size: stat.size });
					} catch {
						// Gone since.
					}
				} else if (entry.isFile() && path !== SYNC_MARKER) other++;
			}
		}
		return { files: files.sort((a, b) => byBytes(a.path, b.path)), nested, parts, other };
	}

	/**
	 * A `.part` file of this sync's that no pass is writing (they run one at a time) was left by a runner that stopped
	 * midway. Removed: when it had already been linked to its file's name, that file has one name again and syncs.
	 */
	private sweep(parts: readonly string[]): void {
		for (const path of parts) {
			// From inside its folder, by its name there: a folder swapped for a link leads to no file elsewhere.
			this.inside<void>(path, false, (name) => {
				const stat = lstatSync(name);
				if (stat.isFile() && Date.now() - stat.mtimeMs >= syncTiming.partMs) rmSync(name);
			}, () => {
				// Gone since, or not removable: it is never read as a note either way.
			});
		}
	}

	/**
	 * Does `work` from inside the folder `path` is in, with the file's name there: this process steps into the workspace
	 * folder and down, a folder at a time (made first when `make`), and after each step must be where the path says, so
	 * what `work` opens by that name is in that very folder whatever is put at its path meanwhile. One synchronous
	 * stretch, and the folder this process works in is put back before it ends. `refused`: the answer when the folder
	 * can't be stepped into, or `work` throws.
	 */
	private inside<T>(path: string, make: boolean, work: (name: string) => T, refused: (why: string) => T): T {
		try {
			let at = realpathSync.native(this.dir);
			process.chdir(at);
			if (process.cwd() !== at) return refused(`${path} is behind a link`);
			for (const folder of path.split("/").slice(0, -1)) {
				if (make) {
					try {
						mkdirSync(folder, { mode: 0o700 });
					} catch (error) {
						if (code(error) !== "EEXIST") throw error;
					}
				}
				if (!lstatSync(folder).isDirectory()) return refused(`${path} is behind a link, or a file is where its folder would be`);
				process.chdir(folder);
				at = join(at, folder);
				if (process.cwd() !== at) return refused(`${path} is behind a link`);
			}
			return work(basename(path));
		} catch (error) {
			return refused(`${path} could not be reached (${code(error)})`);
		} finally {
			try {
				process.chdir(this.back);
			} catch {
				// The folder the runner was started in is gone: its home, from here on.
				this.back = homedir();
				try {
					process.chdir(this.back);
				} catch {
					process.chdir((this.back = "/"));
				}
				this.log(`workspace sync: the folder the runner was started in is gone; it works in ${this.back} now`);
			}
		}
	}

	/**
	 * A file's bytes, all of them or none: not a link, not behind one, not a file with other names, not one the agent
	 * may not read, and not one that changed while it was read (a save in progress reads as its beginning).
	 */
	private read(path: string): Read {
		const denied = this.access.check(join(this.dir, path), "read");
		if (denied !== undefined) return { error: denied };
		return this.inside<Read>(path, false, (name) => this.readHere(path, name), (error) => ({ error }));
	}

	/** `read`, of the file of that name in the folder this process has stepped into (`inside`). */
	private readHere(path: string, name: string): Read {
		let fd: number;
		try {
			// Not waiting either: a pipe put at a note's name would hold this open, and the runner with it, for good.
			fd = openSync(name, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
		} catch (error) {
			return { error: `${path} could not be opened (${code(error)})` };
		}
		try {
			const before = fstatSync(fd);
			if (!before.isFile()) return { error: `${path} is not a plain file` };
			if (before.nlink > 1) return { error: `${path} has other hard links` };
			if (before.size > SYNC_FILE_BYTES) return { error: `${path} is over ${SYNC_FILE_BYTES / 1024 / 1024} MB` };
			const bytes = Buffer.alloc(before.size);
			let got = 0;
			while (got < bytes.length) {
				const n = readSync(fd, bytes, got, bytes.length - got, got);
				if (n === 0) break;
				got += n;
			}
			const after = fstatSync(fd);
			if (got !== before.size || after.size !== before.size || after.mtimeMs !== before.mtimeMs) return { error: `${path} was being written` };
			return { bytes, hash: sha256(bytes), stamp: stampOf(before), mode: before.mode & 0o777 };
		} catch (error) {
			return { error: `${path} could not be read (${code(error)})` };
		} finally {
			closeSync(fd);
		}
	}

	/**
	 * A name on the way to `path`, or its own, that this disk has spelled otherwise (another case, another form of an
	 * accent): on a disk that takes the two for one, writing `path` would write that file. Also a link, or a file,
	 * where a folder should be.
	 */
	private inTheWay(path: string): string | undefined {
		const parts = path.split("/");
		let folder = this.dir;
		for (const [n, part] of parts.entries()) {
			let names: string[];
			try {
				names = readdirSync(folder);
			} catch (error) {
				// No such folder yet: nothing below it either.
				return code(error) === "ENOENT" ? undefined : `${path}: a folder above it could not be read`;
			}
			const twin = names.find((name) => name !== part && folded(name) === folded(part));
			if (twin !== undefined) return `${path}: ${parts.slice(0, n).concat(twin).join("/")} is here, which differs only in case or in the form of an accent`;
			folder = join(folder, part);
			if (n < parts.length - 1) {
				const above = lstatSync(folder, { throwIfNoEntry: false });
				if (above !== undefined && !above.isDirectory()) return `${path} is behind a link, or a file is where its folder would be`;
			}
		}
		return undefined;
	}

	/**
	 * Writes a file of the server's. `over`: the version this machine just sent, which the server now keeps as a
	 * conflict copy, and may be replaced like the one last synced. `fresh`: only where nothing is (a conflict copy
	 * takes no file's place). Why not, when it is not written; nothing when the file is now the server's.
	 */
	private write(path: string, hash: string, bytes: Uint8Array, over?: string, fresh = false): string | undefined {
		try {
			if (!syncable(path) || bytes.byteLength > SYNC_FILE_BYTES || sha256(bytes) !== hash) return `${path} did not arrive whole`;
			if (this.merging()) return MERGE;
			if (this.inRepo(path)) return `${path} is in a git repository of its own here`;
			const blocked = this.inTheWay(path);
			if (blocked !== undefined) return blocked;
			const denied = this.access.check(join(this.dir, path), "write");
			if (denied !== undefined) return denied;
			return this.inside<string | undefined>(path, true, (name) => this.writeHere(path, name, hash, bytes, over, fresh), (why) => why);
		} catch (error) {
			// One file that can't be written is left; the pass goes on.
			return `${path} could not be written (${code(error)})`;
		}
	}

	/** `write`, of the file of that name in the folder this process has stepped into (`inside`). */
	private writeHere(path: string, name: string, hash: string, bytes: Uint8Array, over: string | undefined, fresh: boolean): string | undefined {
		let part: string | undefined;
		let fd: number | undefined;
		try {
			let replaced: { stamp: string; mode: number } | undefined;
			if (lstatSync(name, { throwIfNoEntry: false }) !== undefined) {
				const mine = this.readHere(path, name);
				if ("error" in mine) return mine.error;
				if (mine.hash === hash) {
					this.base.set(path, hash);
					return undefined;
				}
				if (fresh) return `${path} is another file here`;
				if (mine.hash !== this.base.get(path) && mine.hash !== over) return `${path} changed here too`;
				replaced = mine;
			}
			// A name of its own, made anew ("wx"): a link left at a name that could be guessed would be written through.
			part = `${name}.${randomBytes(8).toString("hex")}.part`;
			fd = openSync(part, "wx", 0o600);
			for (let done = 0; done < bytes.byteLength; ) done += writeSync(fd, bytes, done, bytes.byteLength - done);
			// A file that was there keeps its mode; a new one is the owner's alone.
			fchmodSync(fd, replaced?.mode ?? 0o600);
			closeSync(fd);
			fd = undefined;
			if (replaced === undefined) {
				// Nothing was there: put in place only if that is still so.
				try {
					linkSync(part, name);
					rmSync(part);
				} catch (error) {
					if (code(error) === "EEXIST" || lstatSync(name, { throwIfNoEntry: false }) !== undefined) return `${path} appeared here meanwhile`;
					// A disk without hard links.
					renameSync(part, name);
				}
			} else {
				if (stampOf(lstatSync(name)) !== replaced.stamp) return `${path} changed here meanwhile`;
				renameSync(part, name);
			}
			part = undefined;
			this.base.set(path, hash);
			this.hashes.set(path, { stamp: stampOf(lstatSync(name)), hash });
			return undefined;
		} catch (error) {
			return `${path} could not be written (${code(error)})`;
		} finally {
			if (fd !== undefined) closeSync(fd);
			// Still in the file's folder: removed by the name it was made under.
			if (part !== undefined) rmSync(part, { force: true });
		}
	}

	// ---- A pass

	/** One pass, or the one already running. */
	pass(): Promise<Passed> {
		this.running ??= this.one().finally(() => {
			this.running = undefined;
			this.save();
		});
		return this.running;
	}

	private async one(): Promise<Passed> {
		const passed: Passed = { sent: [], taken: [], conflicts: [], left: [], more: false };
		if (this.off !== undefined) return { ...passed, off: this.off };
		if (this.merging()) return { ...passed, left: [MERGE] };
		this.sameFolder();
		const pass = `${Date.now().toString(36)}-${++this.passes}-${randomBytes(4).toString("hex")}`;
		const walked = this.walk();
		if (walked.over === true) return { ...passed, left: [`more than ${WALK_MAX} files in the folder: it does not sync`] };
		this.sweep(walked.parts);

		// Two names here that a Mac's disk takes for one: neither is listed, and neither is written over.
		const spelled = new Map<string, string[]>();
		for (const { path } of walked.files) spelled.set(folded(path), [...(spelled.get(folded(path)) ?? []), path]);
		const twins = new Set([...spelled.values()].filter((paths) => paths.length > 1).flat());
		const unread = new Set<string>(twins);
		let [long, readSince] = [0, 0];
		let listed: Listed[] = [];
		for (const file of walked.files) {
			if (twins.has(file.path)) continue;
			const known = this.hashes.get(file.path);
			if (known?.stamp === file.stamp) {
				listed.push({ path: file.path, stamp: file.stamp, hash: known.hash });
				continue;
			}
			// Left out of the list, and never written over: too long, not readable, or being written.
			const read = file.size > SYNC_FILE_BYTES ? { error: "too long" } : this.read(file.path);
			if ("error" in read) {
				unread.add(file.path);
				if (file.size > SYNC_FILE_BYTES) long++;
				else passed.left.push(read.error);
				continue;
			}
			this.hashes.set(file.path, { stamp: read.stamp, hash: read.hash });
			listed.push({ path: file.path, stamp: read.stamp, hash: read.hash });
			if ((readSince += read.bytes.byteLength + 4096) >= READ_SLICE) {
				readSince = 0;
				await new Promise((resolve) => setImmediate(resolve));
			}
		}
		const found = new Set(walked.files.map((file) => file.path));
		for (const path of this.hashes.keys()) if (!found.has(path)) this.hashes.delete(path);
		const unreadable = passed.left.length;
		// Past the most a pass lists, the rest waits: the list then ends at its last path, so the server says nothing of what follows.
		const cut = listed.length > SYNC_MAX_FILES ? listed[SYNC_MAX_FILES - 1]!.path : undefined;
		const past = Math.max(0, listed.length - SYNC_MAX_FILES);
		listed = listed.slice(0, SYNC_MAX_FILES);
		const mine = new Map(listed.map((file) => [file.path, file]));
		const folderNow = () => listed.map((file) => `${file.path}\n${file.hash}\n${this.base.get(file.path) ?? ""}\n`).join("");
		const noted = (cloudTwins = 0) => {
			const notes = [walked.other > 0 && `${walked.other} that are not notes or attachments by their names`, long > 0 && `${long} over ${SYNC_FILE_BYTES / 1024 / 1024} MB`, past > 0 && `${past} past the ${SYNC_MAX_FILES} a folder may sync`, twins.size + cloudTwins > 0 && `${twins.size + cloudTwins} whose names differ only in case or in the form of an accent`].filter(Boolean);
			return notes.length > 0 ? { note: notes.join(", ") } : {};
		};

		// First, which run of the server's records this is, and whether anything there changed.
		const probe = await this.ask<WorkspaceSyncReply>(`list:${pass}:0`, { type: "workspace-sync", pass, seq: 0, state: this.id, after: "", files: [], probe: true });
		if (probe === undefined) return { ...passed, ...noted(), left: [...passed.left, "the server did not answer"] };
		if (probe.off !== undefined) return { ...passed, off: (this.off = probe.off) };
		if (typeof probe.epoch !== "string" || typeof probe.stamp !== "string") return { ...passed, left: [...passed.left, "the server's answer could not be read"] };
		if (probe.epoch !== this.epoch) {
			// Another run of records (the cloud workspace was restored, or this is the first pass): what this machine
			// noted of the server's versions says nothing of the files there now. Every file that differs is then one
			// both sides changed, and is kept twice.
			if (this.epoch !== undefined) this.log("workspace sync: the cloud workspace was restored or is new; starting over, and every file that differs is kept twice");
			this.base.clear();
			this.epoch = probe.epoch;
			this.clean = undefined;
			this.refused.clear();
		}
		const { epoch } = this;
		// Nothing new here since a pass with nothing to do, and nothing there: done.
		if (this.clean !== undefined && this.clean.folder === folderNow() && this.clean.stamp === probe.stamp && Date.now() < this.clean.until) return { ...passed, ...noted() };
		this.clean = undefined;
		const restarted = (): Passed => ({ ...passed, more: true, left: [...passed.left, "the cloud workspace was restored meanwhile; starting over"] });

		const [want, have, cloudTwins]: [string[], NonNullable<WorkspaceSyncReply["have"]>[number][], Set<string>] = [[], [], new Set()];
		for (let at = 0, seq = 1; at === 0 || at < listed.length; at += SYNC_CHUNK, seq++) {
			const files = listed.slice(at, at + SYNC_CHUNK);
			const last = at + SYNC_CHUNK >= listed.length;
			const upto = last ? cut : files.at(-1)!.path;
			const reply = await this.ask<WorkspaceSyncReply>(`list:${pass}:${seq}`, {
				type: "workspace-sync",
				pass,
				seq,
				state: this.id,
				epoch,
				after: at === 0 ? "" : listed[at - 1]!.path,
				...(upto !== undefined && { upto }),
				files: files.map((file) => ({ path: file.path, hash: file.hash, ...(this.base.has(file.path) && { base: this.base.get(file.path)! }) })),
			});
			// No answer (an older server, a closed connection): nothing was changed, and the next pass starts over.
			if (reply === undefined) return { ...passed, left: [...passed.left, "the server did not answer"] };
			if (reply.off !== undefined) return { ...passed, off: (this.off = reply.off) };
			if (reply.restart === true) return restarted();
			for (const path of reply.same ?? []) if (mine.has(path)) this.base.set(path, mine.get(path)!.hash);
			want.push(...(reply.want ?? []).filter((path) => mine.has(path)));
			have.push(...(reply.have ?? []));
			for (const path of reply.twins ?? []) cloudTwins.add(String(path));
		}
		if (cloudTwins.size > 0) this.once(`left alone, because the cloud workspace has a name that differs only in case or in the form of an accent: ${[...cloudTwins].slice(0, 5).join(", ")}`);
		if (twins.size > 0) this.once(`left alone, because two names here differ only in case or in the form of an accent: ${[...twins].slice(0, 6).join(", ")}`);

		let [files, bytes] = [0, 0];
		let restart = false;
		const room = (size: number) => (files < SYNC_PASS_FILES && bytes + size <= SYNC_PASS_BYTES ? (files++, (bytes += size), true) : ((passed.more = true), false));
		const fetch = async (path: string, over?: string, fresh = false): Promise<string | undefined> => {
			const file = await this.ask<WorkspaceFileFrame>(`get:${pass}:${path}`, { type: "workspace-get", pass, state: this.id, epoch, path });
			if (file === undefined) return `${path}: the server did not answer`;
			if (file.restart === true) restart = true;
			const data = isHash(file.hash) && typeof file.data === "string" ? bytesOfBase64(file.data) : undefined;
			if (data === undefined) return `${path}: ${file.why ?? "not sent"}`;
			bytes += data.byteLength;
			return this.write(path, file.hash!, data, over, fresh);
		};
		for (const [path, was] of this.refused) if (was.until < Date.now()) this.refused.delete(path);
		const again = (path: string, state: string): boolean => this.refused.get(path)?.state !== state;
		const refuse = (path: string, state: string, why: string) => {
			this.refused.set(path, { state, until: Date.now() + syncTiming.refusedMs });
			passed.left.push(why);
		};

		for (const path of want) {
			// A merge begun since the pass did: what is between its markers is not sent.
			if (this.merging()) return { ...passed, ...noted(cloudTwins.size), left: [...passed.left, MERGE] };
			const read = this.read(path);
			if ("error" in read) {
				passed.left.push(read.error);
				continue;
			}
			if (!again(path, `put ${read.hash}`)) continue;
			if (!room(read.bytes.byteLength)) break;
			const base = this.base.get(path);
			// The names a conflict copy of this file could get that hold another file here: not to be taken.
			const avoid: number[] = [];
			for (let n = 1; n <= SYNC_COPIES; n++) {
				const copy = conflictCopy(path, this.machine, n);
				if (mine.get(copy)?.hash !== read.hash && this.taken(copy)) avoid.push(n);
			}
			const reply = await this.ask<WorkspacePutReply>(`put:${pass}:${path}`, { type: "workspace-put", pass, state: this.id, epoch, path, hash: read.hash, ...(base !== undefined && { base }), ...(avoid.length > 0 && { avoid }), data: read.bytes.toString("base64") });
			if (reply === undefined) return { ...passed, left: [...passed.left, "the server did not answer"] };
			if (reply.restart === true) return restarted();
			if (reply.result === "taken" || reply.result === "same") {
				this.base.set(path, read.hash);
				if (reply.result === "taken") passed.sent.push(path);
			} else if (reply.result === "conflict" && syncable(reply.copy) && isHash(reply.hash)) {
				// This machine's version is the server's conflict copy now. Only with that copy on this disk too is the
				// file replaced by the server's, and only if it is still what was sent.
				const failed = (await fetch(reply.copy, undefined, true)) ?? (await fetch(path, read.hash));
				if (restart) return restarted();
				if (failed === undefined) passed.conflicts.push(reply.copy);
				else refuse(path, `put ${read.hash}`, failed);
			} else refuse(path, `put ${read.hash}`, `${path}: ${reply.why ?? "not taken"}`);
		}

		for (const theirs of have) {
			if (!syncable(theirs.path) || !isHash(theirs.hash) || unread.has(theirs.path) || walked.nested.some((folder) => folder === "" || under(theirs.path, folder))) continue;
			// Spelled otherwise here: written, it would be that file on a disk that takes the two names for one.
			if ((spelled.get(folded(theirs.path)) ?? []).some((path) => path !== theirs.path)) {
				cloudTwins.add(theirs.path);
				this.once(`left alone, because a name here differs from the cloud workspace's only in case or in the form of an accent: ${theirs.path}`);
				continue;
			}
			const known = mine.get(theirs.path);
			const base = this.base.get(theirs.path);
			if (known === undefined) {
				// Deleted here, and the server's is still the version that was: left deleted. Past the list's end: next time.
				if (base === theirs.hash || (cut !== undefined && byBytes(theirs.path, cut) > 0)) continue;
			} else if (known.hash === theirs.hash) {
				this.base.set(theirs.path, theirs.hash);
				continue;
			} else if (known.hash !== base) continue; // changed here too: its own upload settles it
			const state = `get ${theirs.hash} ${known?.hash ?? ""}`;
			if (!again(theirs.path, state)) continue;
			if (!room(0)) break;
			const failed = await fetch(theirs.path);
			if (restart) return restarted();
			if (failed === undefined) passed.taken.push(theirs.path);
			else refuse(theirs.path, state, failed);
		}

		const did = passed.sent.length + passed.taken.length + passed.conflicts.length + passed.left.length - unreadable;
		if (did === 0 && !passed.more && cut === undefined) {
			// Until a refused file is due again: it is then tried, whatever else is as it was.
			this.clean = { folder: folderNow(), stamp: probe.stamp, until: Math.min(Number.POSITIVE_INFINITY, ...[...this.refused.values()].map((was) => was.until)) };
		}
		return { ...passed, ...noted(cloudTwins.size) };
	}
}
