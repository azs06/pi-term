import { createHash, randomBytes } from "node:crypto";
import { closeSync, constants, type Dirent, fstatSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { WorkspaceFileFrame, WorkspacePutReply, WorkspaceSyncAnswer, WorkspaceSyncAsk, WorkspaceSyncReply } from "../src/runner/protocol.ts";
import { byBytes, fromBase64, isHash, SYNC_CHUNK, SYNC_FILE_BYTES, SYNC_MAX_FILES, SYNC_PASS_BYTES, SYNC_PASS_FILES, SYNC_SKIPPED_DIRS, syncable, under } from "../src/workspace/sync-rules.ts";
import type { AccessControl } from "./access.ts";

/**
 * Keeps this machine's workspace folder in step with the cloud workspace's, whose copy is the one of record
 * (docs/workspace-sync.md; the server's side is src/workspace/sync.ts). A pass lists the folder's files with their
 * hashes, and for each the version last had in common (`base`, kept across restarts); the server says which files to
 * send and which it has another version of. Then, one file at a time:
 *
 * - a file is sent only as it was read whole, and the server takes it only when the bytes match their hash;
 * - a file from the server is written only where nothing is, or over a file that is still, as read at that moment,
 *   the version last synced. A file edited here since is left alone. One that can't be read is never written over;
 * - when both sides changed, the server keeps this machine's version as a conflict copy, and only once that copy is
 *   on this disk too is the file replaced by the server's.
 *
 * Nothing is deleted on either side. No link is followed: a symlink is neither read nor written through, a file with
 * other hard links is left out (the agent can write this folder, and this reads with the runner's rights), and a
 * folder that is a git repository of its own is not looked into.
 */

/** How long an answer is waited for, and when passes run. Tests shorten these. */
export const syncTiming = { replyMs: 60_000, settleMs: 3_000, moreMs: 30_000, everyMs: 5 * 60_000 };

type Listed = { path: string; stamp: string; hash: string };
type Read = { bytes: Buffer; hash: string; stamp: string } | { error: string };
/** What a pass did, for the log and the tests. */
export type Passed = { sent: string[]; taken: string[]; conflicts: string[]; left: string[]; more: boolean; off?: string };

/** With more files than this (beside what is left out), the folder does not sync at all. */
const WALK_MAX = 4 * SYNC_MAX_FILES;
/** Reading for the first pass gives way to the runner's other work after this many bytes. */
const READ_SLICE = 8 * 1024 * 1024;

const stampOf = (stat: { ino: number; size: number; mtimeMs: number }) => `${stat.ino}:${stat.size}:${stat.mtimeMs}`;
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

export class WorkspaceFolderSync {
	/** Why this machine does not sync, once the server said so (or PI_TERM_WORKSPACE_SYNC=off): nothing is asked again until the next connection. */
	off: string | undefined;
	private send: ((frame: WorkspaceSyncAsk) => void) | undefined;
	/** The version of each path last had in common with the server. A path no longer on disk keeps its: it was deleted here. */
	private base: Map<string, string>;
	private readonly hashes = new Map<string, { stamp: string; hash: string }>();
	private readonly waiting = new Map<string, (answer: WorkspaceSyncAnswer | undefined) => void>();
	private running: Promise<Passed> | undefined;
	private timer: ReturnType<typeof setTimeout> | undefined;
	private dueAt = 0;
	/** The folder and the cloud workspace as the last pass left them, when it had nothing to do. */
	private clean: { folder: string; stamp: string } | undefined;
	/** The folder as the last look found it (`poll`). */
	private looked: string | undefined;
	private passes = 0;
	/**
	 * What was refused, and in what state (the versions on both sides): the same file in the same state is not moved
	 * again for an hour, since each try carries its bytes.
	 */
	private readonly refused = new Map<string, { state: string; until: number }>();

	private readonly dir: string;
	/** Where `base` is kept; none: only in memory (a test). */
	private readonly statePath: string | undefined;
	private readonly access: Pick<AccessControl, "check">;
	private readonly log: (message: string) => void;

	constructor(dir: string, statePath: string | undefined, access: Pick<AccessControl, "check">, log: (message: string) => void = () => {}) {
		this.dir = dir;
		this.statePath = statePath;
		this.access = access;
		this.log = log;
		this.base = new Map();
		if (statePath === undefined) return;
		try {
			const kept = JSON.parse(readFileSync(statePath, "utf8")) as { base?: Record<string, unknown> };
			for (const [path, hash] of Object.entries(kept.base ?? {})) if (syncable(path) && isHash(hash)) this.base.set(path, hash);
		} catch {
			// None yet, or unreadable: every file is then one this machine has not synced, so nothing is written over.
		}
	}

	private save(): void {
		if (this.statePath === undefined) return;
		try {
			mkdirSync(dirname(this.statePath), { recursive: true });
			const part = `${this.statePath}.${randomBytes(8).toString("hex")}.part`;
			writeFileSync(part, JSON.stringify({ base: Object.fromEntries(this.base) }), { flag: "wx", mode: 0o600 });
			renameSync(part, this.statePath);
		} catch (error) {
			this.log(`workspace sync: the versions this machine has could not be noted (${String(error)})`);
		}
	}

	// ---- When

	/** A new connection: sync soon, and from then on. */
	connected(send: (frame: WorkspaceSyncAsk) => void, off?: string): void {
		this.link(send, off);
		this.schedule(syncTiming.settleMs);
	}

	/** Where the questions go, with no pass of its own accord (`connected` without the timers: a test runs each pass). */
	link(send: (frame: WorkspaceSyncAsk) => void, off?: string): void {
		this.disconnected();
		this.send = send;
		this.off = off;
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

	/** A look at the folder, with no file read: a pass if anything in it changed (an edit by hand, a notes pull). */
	poll(): void {
		if (this.send === undefined || this.off !== undefined || this.running !== undefined) return;
		const walked = this.walk();
		if (walked.over === true) return;
		const folder = walked.files.map((file) => `${file.path}\n${file.stamp}\n`).join("");
		if (this.looked !== undefined && folder !== this.looked) this.schedule(syncTiming.settleMs);
		this.looked = folder;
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
					const did = [passed.sent.length > 0 && `${passed.sent.length} sent`, passed.taken.length > 0 && `${passed.taken.length} taken`, passed.conflicts.length > 0 && `${passed.conflicts.length} kept as conflict copies (${passed.conflicts.slice(0, 3).join(", ")})`, passed.left.length > 0 && `${passed.left.length} left (${passed.left.slice(0, 3).join("; ")})`].filter(Boolean);
					if (did.length > 0) this.log(`workspace sync: ${did.join(", ")}`);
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

	/** Whether a folder is a git repository of its own, as the disk says. */
	private holdsRepo(folder: string): boolean {
		try {
			return lstatSync(join(folder, ".git"), { throwIfNoEntry: false }) !== undefined;
		} catch {
			return false;
		}
	}

	/** The folder at or above a path that is a repository of its own, if any; the workspace folder itself never counts. */
	private repoAbove(path: string): string | undefined {
		const parts = path.split("/");
		for (let n = 1; n < parts.length; n++) if (this.holdsRepo(join(this.dir, ...parts.slice(0, n)))) return parts.slice(0, n).join("/");
		return undefined;
	}

	/** The plain files that may sync, in byte order, with no file opened and no link followed; and the repositories passed by. */
	private walk(): { files: { path: string; stamp: string; size: number }[]; nested: string[]; over?: boolean } {
		const files: { path: string; stamp: string; size: number }[] = [];
		const nested: string[] = [];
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
					if (SYNC_SKIPPED_DIRS.has(entry.name) || !syncable(`${path}/x`)) continue;
					if (this.holdsRepo(join(this.dir, path))) nested.push(path);
					else folders.push(path);
				} else if (entry.isFile() && syncable(path)) {
					// Far more than a pass may list: not a folder of notes, and walking it all every minute would stall the runner.
					if (files.length >= WALK_MAX) return { files: [], nested, over: true };
					try {
						const stat = lstatSync(join(this.dir, path));
						if (stat.isFile()) files.push({ path, stamp: stampOf(stat), size: stat.size });
					} catch {
						// Gone since.
					}
				}
			}
		}
		return { files: files.sort((a, b) => byBytes(a.path, b.path)), nested };
	}

	/**
	 * A file's bytes, all of them or none: not a link, not a file with other names, not one the agent may not read, and
	 * not one that changed while it was read (a save in progress reads as its beginning).
	 */
	private read(path: string): Read {
		const file = join(this.dir, path);
		const denied = this.access.check(file, "read");
		if (denied !== undefined) return { error: denied };
		let fd: number;
		try {
			fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
		} catch (error) {
			return { error: `${path} could not be opened (${(error as NodeJS.ErrnoException).code ?? String(error)})` };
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
			return { bytes, hash: sha256(bytes), stamp: stampOf(before) };
		} catch (error) {
			return { error: `${path} could not be read (${(error as NodeJS.ErrnoException).code ?? String(error)})` };
		} finally {
			closeSync(fd);
		}
	}

	/**
	 * Writes a file of the server's. `over`: a version the server knows this machine synced, which may be replaced like
	 * the one noted here. Why not, when it is not written; nothing when the file is now the server's.
	 */
	private write(path: string, hash: string, bytes: Uint8Array, over?: string): string | undefined {
		if (!syncable(path) || bytes.byteLength > SYNC_FILE_BYTES || sha256(bytes) !== hash) return `${path} did not arrive whole`;
		if (this.repoAbove(path) !== undefined || this.holdsRepo(join(this.dir, path))) return `${path} is in a git repository of its own here`;
		const file = join(this.dir, path);
		let stamp: string | undefined;
		try {
			stamp = stampOf(lstatSync(file));
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") return `${path} could not be looked at`;
		}
		if (stamp !== undefined) {
			// Something is there (on a disk that ignores case, perhaps under a name spelled otherwise).
			const mine = this.read(path);
			if ("error" in mine) return mine.error;
			if (mine.hash === hash) {
				this.base.set(path, hash);
				return undefined;
			}
			if (mine.hash !== this.base.get(path) && mine.hash !== over) return `${path} changed here too`;
			stamp = mine.stamp;
		}
		const denied = this.access.check(file, "write");
		if (denied !== undefined) return denied;
		let part: string | undefined;
		try {
			// No link anywhere on the way down: the folder the file goes into is the one its path names.
			const folders = path.split("/").slice(0, -1);
			for (let n = 1; n <= folders.length; n++) {
				const above = lstatSync(join(this.dir, ...folders.slice(0, n)), { throwIfNoEntry: false });
				if (above !== undefined && !above.isDirectory()) return `${path} is behind a link, or a file is where its folder would be`;
			}
			mkdirSync(dirname(file), { recursive: true });
			if (realpathSync(dirname(file)) !== join(realpathSync(this.dir), dirname(path))) return `${path} is behind a link`;
			// A name of its own, made anew ("wx"): a link left at a name that could be guessed would be written through.
			part = `${file}.${randomBytes(8).toString("hex")}.part`;
			writeFileSync(part, bytes, { flag: "wx" });
			if (stamp === undefined) {
				// Nothing was there: put in place only if that is still so.
				try {
					linkSync(part, file);
					rmSync(part);
				} catch (error) {
					if ((error as NodeJS.ErrnoException).code === "EEXIST") return `${path} appeared here meanwhile`;
					// A disk without hard links.
					if (lstatSync(file, { throwIfNoEntry: false }) !== undefined) return `${path} appeared here meanwhile`;
					renameSync(part, file);
				}
			} else {
				if (stampOf(lstatSync(file)) !== stamp) return `${path} changed here meanwhile`;
				renameSync(part, file);
			}
			part = undefined;
			this.base.set(path, hash);
			this.hashes.set(path, { stamp: stampOf(lstatSync(file)), hash });
			return undefined;
		} catch (error) {
			return `${path} could not be written (${(error as NodeJS.ErrnoException).code ?? String(error)})`;
		} finally {
			if (part !== undefined) rmSync(part, { force: true });
		}
	}

	// ---- A pass

	/** One pass, or the one already running. */
	pass(): Promise<Passed> {
		this.running ??= this.once().finally(() => {
			this.running = undefined;
			this.save();
		});
		return this.running;
	}

	private async once(): Promise<Passed> {
		const passed: Passed = { sent: [], taken: [], conflicts: [], left: [], more: false };
		if (this.off !== undefined) return { ...passed, off: this.off };
		const pass = `${Date.now().toString(36)}-${++this.passes}-${randomBytes(4).toString("hex")}`;
		const walked = this.walk();
		if (walked.over === true) return { ...passed, left: [`more than ${WALK_MAX} files in the folder: it does not sync`] };
		const unread = new Set<string>();
		let readSince = 0;
		let listed: Listed[] = [];
		for (const file of walked.files) {
			const known = this.hashes.get(file.path);
			if (known?.stamp === file.stamp) {
				listed.push({ path: file.path, stamp: file.stamp, hash: known.hash });
				continue;
			}
			// Left out of the list, and never written over: too long, not readable, or being written.
			const read = file.size > SYNC_FILE_BYTES ? { error: "too long" } : this.read(file.path);
			if ("error" in read) {
				unread.add(file.path);
				if (file.size <= SYNC_FILE_BYTES) passed.left.push(read.error);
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
		if (cut !== undefined) {
			passed.left.push(`${listed.length - SYNC_MAX_FILES} files past the ${SYNC_MAX_FILES} a folder may sync`);
			listed = listed.slice(0, SYNC_MAX_FILES);
		}
		const mine = new Map(listed.map((file) => [file.path, file]));
		const folder = listed.map((file) => `${file.path}\n${file.hash}\n${this.base.get(file.path) ?? ""}\n`).join("");

		// Nothing new here since a pass with nothing to do: ask only whether the cloud workspace changed.
		if (this.clean !== undefined && this.clean.folder === folder) {
			const probe = await this.ask<WorkspaceSyncReply>(`list:${pass}:0`, { type: "workspace-sync", pass, seq: 0, after: "", files: [], probe: true });
			if (probe?.off !== undefined) return { ...passed, off: (this.off = probe.off) };
			if (probe === undefined || probe.stamp === this.clean.stamp) return passed;
		}
		this.clean = undefined;

		let stamp: string | undefined;
		const [want, have]: [string[], NonNullable<WorkspaceSyncReply["have"]>[number][]] = [[], []];
		for (let at = 0, seq = 0; at === 0 || at < listed.length; at += SYNC_CHUNK, seq++) {
			const files = listed.slice(at, at + SYNC_CHUNK);
			const last = at + SYNC_CHUNK >= listed.length;
			const upto = last ? cut : files.at(-1)!.path;
			const reply = await this.ask<WorkspaceSyncReply>(`list:${pass}:${seq}`, {
				type: "workspace-sync",
				pass,
				seq,
				after: at === 0 ? "" : listed[at - 1]!.path,
				...(upto !== undefined && { upto }),
				files: files.map((file) => ({ path: file.path, hash: file.hash, ...(this.base.has(file.path) && { base: this.base.get(file.path)! }) })),
			});
			// No answer (an older server, a closed connection): nothing was changed, and the next pass starts over.
			if (reply === undefined) return { ...passed, left: [...passed.left, "the server did not answer"] };
			if (reply.off !== undefined) return { ...passed, off: (this.off = reply.off) };
			if (seq === 0) stamp = reply.stamp;
			for (const path of reply.same ?? []) if (mine.has(path)) this.base.set(path, mine.get(path)!.hash);
			want.push(...(reply.want ?? []).filter((path) => mine.has(path)));
			have.push(...(reply.have ?? []));
		}

		let [files, bytes] = [0, 0];
		const room = (size: number) => (files < SYNC_PASS_FILES && bytes + size <= SYNC_PASS_BYTES ? (files++, (bytes += size), true) : ((passed.more = true), false));
		const fetch = async (path: string, over?: string): Promise<string | undefined> => {
			const file = await this.ask<WorkspaceFileFrame>(`get:${pass}:${path}`, { type: "workspace-get", pass, path });
			if (file === undefined) return `${path}: the server did not answer`;
			const data = isHash(file.hash) && typeof file.data === "string" ? fromBase64(file.data) : undefined;
			if (data === undefined) return `${path}: ${file.why ?? "not sent"}`;
			bytes += data.byteLength;
			return this.write(path, file.hash!, data, over);
		};

		const again = (path: string, state: string): boolean => {
			const was = this.refused.get(path);
			return was === undefined || was.state !== state || was.until < Date.now();
		};
		const refuse = (path: string, state: string, why: string) => {
			this.refused.set(path, { state, until: Date.now() + 3_600_000 });
			passed.left.push(why);
		};

		for (const path of want) {
			const read = this.read(path);
			if ("error" in read) {
				passed.left.push(read.error);
				continue;
			}
			if (!again(path, `put ${read.hash}`)) continue;
			if (!room(read.bytes.byteLength)) break;
			const base = this.base.get(path);
			const reply = await this.ask<WorkspacePutReply>(`put:${pass}:${path}`, { type: "workspace-put", pass, path, hash: read.hash, ...(base !== undefined && { base }), data: read.bytes.toString("base64") });
			if (reply === undefined) return { ...passed, left: [...passed.left, "the server did not answer"] };
			if (reply.result === "taken" || reply.result === "same") {
				this.base.set(path, read.hash);
				if (reply.result === "taken") passed.sent.push(path);
			} else if (reply.result === "conflict" && syncable(reply.copy) && isHash(reply.hash)) {
				// This machine's version is the server's conflict copy now. Only with that copy on this disk too is the
				// file replaced by the server's, and only if it is still what was sent.
				const failed = (await fetch(reply.copy)) ?? (await fetch(path, read.hash));
				if (failed === undefined) passed.conflicts.push(reply.copy);
				else refuse(path, `put ${read.hash}`, failed);
			} else refuse(path, `put ${read.hash}`, `${path}: ${reply.why ?? "not taken"}`);
		}

		for (const theirs of have) {
			if (!syncable(theirs.path) || !isHash(theirs.hash) || unread.has(theirs.path) || walked.nested.some((folder) => under(theirs.path, folder))) continue;
			const known = mine.get(theirs.path);
			const base = this.base.get(theirs.path);
			if (known === undefined) {
				// Deleted here, and the server's is still the version that was: left deleted. Past the list's end: next time.
				if (base === theirs.hash || (cut !== undefined && byBytes(theirs.path, cut) > 0)) continue;
			} else if (known.hash === theirs.hash) {
				this.base.set(theirs.path, theirs.hash);
				continue;
			} else if (known.hash !== base && known.hash !== theirs.over) continue; // changed here too: its own upload settles it
			const state = `get ${theirs.hash} ${known?.hash ?? ""}`;
			if (!again(theirs.path, state)) continue;
			if (!room(0)) break;
			const failed = await fetch(theirs.path, isHash(theirs.over) ? theirs.over : undefined);
			if (failed === undefined) passed.taken.push(theirs.path);
			else refuse(theirs.path, state, failed);
		}

		const did = passed.sent.length + passed.taken.length + passed.conflicts.length + passed.left.length - unreadable;
		if (did === 0 && !passed.more && cut === undefined && stamp !== undefined) {
			this.clean = { folder: listed.map((file) => `${file.path}\n${file.hash}\n${this.base.get(file.path) ?? ""}\n`).join(""), stamp };
		}
		return passed;
	}
}
