import { execFileSync, spawn } from "node:child_process";
import { type Dirent, existsSync, linkSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { basename, dirname, extname, join, relative } from "node:path";
import { type FromRunner, INSTRUCTIONS_FILE, type NotesFlushed, type NotesFrame, type NotesKeepFrame, type NotesReport, RECOVERED_NOTES, RESTARTING, SKILLS_DIR } from "../src/runner/protocol.ts";
import { type AccessControl, canonical, within } from "./access.ts";
import { isVideo, MAX_NOTE_BYTES, type MediaFiles, type MediaSync, NESTED_REPO, POINTERS, repoAt, SKIPPED_DIRS, type Scan, scanNotes } from "./media.ts";

/** Writes settle for this long before a sync, so a burst of edits becomes one commit. */
const DEBOUNCE_MS = 2_000;
/** A connected machine also pulls this often, in case a nudge from another machine was missed. */
const PERIODIC_MS = 15 * 60_000;
/** Credentials are renewed this long before they expire. */
const RENEW_BEFORE_MS = 5 * 60_000;
/** The folder the git dir last synced, kept in its own config, so a new folder is restored rather than emptied. */
const WORKTREE_KEY = "pi-term.worktree";
/** A tool call waits at most this long for a sync in progress (so it sees pulled notes). */
const SYNC_WAIT_MS = 30_000;
/** A failed sync is retried after this long, doubling up to RETRY_MAX_MS: unpushed notes should not wait for the next pull. */
const RETRY_MIN_MS = 30_000;
const RETRY_MAX_MS = 5 * 60_000;
/** Paths a pull did not write because this machine has something else there (checkout), in the git dir. */
const HELD_FILE = "pi-term-held.json";
/** What a sync did that no later one finds again, until a report carries it (tell), in the git dir. */
const UNTOLD_FILE = "pi-term-untold.json";

/** A path a pull did not write (checkout), and whether the repo has a gitlink there. */
type Held = { path: string; gitlink: boolean };
/**
 * What still clashes at a held path: `root` is what of this machine's is in the way. Both stay at HEAD's version in
 * the index meanwhile, and `why` is reported each sync. `root` is "" once nothing of this machine's is there any more.
 */
type Hold = Held & { root: string; why: string };

/**
 * How long one git command may run before it is stopped: a fetch or push that stalls (an Artifacts outage, a dropped
 * connection) would otherwise hold the sync forever, since a sync asked for meanwhile waits on the one running, and so
 * would every tool call (ready) and the flush before the cloud machine stops. git ends a transfer that stalls itself
 * (LOW_SPEED), so the network limit is only a backstop, and generous: a fetch or push can't resume, and the cloud
 * machine fetches the whole history at every start, so one cut short for its size would fail on every retry. A stopped
 * git is asked to end (SIGTERM: it removes its lock files then), and killed `killGraceMs` later. Tests shorten these.
 */
export const gitTiming = { networkMs: 15 * 60_000, treeMs: 15 * 60_000, localMs: 60_000, killGraceMs: 5_000 };
const NETWORK_COMMANDS = new Set(["fetch", "push", "pull", "clone", "ls-remote"]);
/**
 * Commands whose work grows with the workspace (hashing every file of a first `add`, writing every file of a
 * checkout): a slow disk and a large workspace can take minutes, and one cut short would fail on every retry, so
 * they get `treeMs`, as long as a fetch. git does not wait on locks (it fails at once), so the long limit only
 * matters for a disk that stalls.
 */
const TREE_COMMANDS = new Set(["add", "commit", "status", "checkout", "read-tree", "update-index", "reset", "rm", "diff", "diff-tree", "ls-files", "ls-tree", "merge-tree", "unpack-file", "hash-object"]);
/** A transfer slower than this many bytes a second for this many seconds is ended by git (curl's low-speed limit). */
const LOW_SPEED: [string, string][] = [
	["http.lowSpeedLimit", "1000"],
	["http.lowSpeedTime", "30"],
];
/** A lock file in the git dir older than the longest a git command may run, plus this, belongs to no running git. */
const STALE_LOCK_MARGIN_MS = 60_000;

/**
 * A failed last flush keeps at most this much of the workspace in ~/cloud (smallest files first; the rest is listed):
 * ~/cloud is not saved at all past 3 GB, which would lose the kept notes with everything else.
 */
const KEEP_MAX_BYTES = 200 * 1024 ** 2;
/** What all the keep folders together may hold; past it, a stop keeps nothing more until older ones are deleted. */
const KEEP_TOTAL_BYTES = 500 * 1024 ** 2;
/** Inside the keep folder: the kept files, at their paths in the workspace, and the list of what else to know. */
const KEEP_FILES = "workspace";
const KEEP_LIST = "KEPT.txt";
/**
 * A last flush waits `syncWaitMs` for the sync before keeping what is here, and the keep copies for at most `copyMs`
 * (what is left is listed): its answer must reach the agent within its limit (cloudTiming.keepFlushMs, 2 minutes).
 */
export const keepTiming = { syncWaitMs: 30_000, copyMs: 60_000 };
/**
 * The folders found to be git repositories of their own, each with the commit HEAD was at when it was first found
 * (the base its return is merged from: settleNested), in the git dir.
 */
const NESTED_FILE = "pi-term-nested.json";
/** A sync commits and pulls again this many times when what it is about to write keeps changing here, then fails. */
const PULL_ATTEMPTS = 3;

/** A pull that would have written over, or deleted, what changed here since its commit. Nothing was written. */
class ChangedDuringPull extends Error {
	constructor(paths: readonly string[]) {
		super(`${paths.slice(0, 5).join(", ")} changed here while the sync was pulling it; nothing was overwritten, and it will be tried again`);
	}
}

type Credentials = Omit<NotesFrame, "type" | "sync">;

/** What a keep wrote: its folder, the files copied, and how many were not (listed in KEPT.txt). */
type Kept = { folder: string; files: number; left: number };

/** A path as KEPT.txt shows it: quoted when it holds a control character, so a name with a newline can't forge a line. */
function shown(path: string): string {
	return /[\u0000-\u001f\u007f]/.test(path) ? JSON.stringify(path) : path;
}

/** At most this many entries are looked at when measuring the keep folders; more counts as the budget used up. */
const TREE_ENTRIES_MAX = 50_000;

/**
 * The bytes of the files under `root`, walked by hand so no symlink is followed (the folder is the agent's to write: a
 * link to `/` would walk the whole disk, and one to a big folder would count it), over at most TREE_ENTRIES_MAX
 * entries. No folder there: 0. A folder that can't be read, or too many entries: Infinity, so the budget counts as used
 * up rather than ignored.
 */
export function treeBytes(root: string): number {
	let total = 0;
	let seen = 0;
	const folders = [root];
	for (let folder = folders.pop(); folder !== undefined; folder = folders.pop()) {
		let entries: Dirent[];
		try {
			entries = readdirSync(folder, { withFileTypes: true });
		} catch (error) {
			if (folder === root && (error as NodeJS.ErrnoException).code === "ENOENT") return 0;
			return Number.POSITIVE_INFINITY;
		}
		for (const entry of entries) {
			if (++seen > TREE_ENTRIES_MAX) return Number.POSITIVE_INFINITY;
			const path = join(folder, entry.name);
			if (entry.isDirectory()) folders.push(path);
			else if (entry.isFile()) {
				try {
					total += lstatSync(path).size;
				} catch {
					// Gone since.
				}
			}
		}
	}
	return total;
}

/** What the sync needs from the access policy: the same rules the agent's tools follow. */
export type NotesAccess = Pick<AccessControl, "check" | "policy">;

type Git = (args: string[], options?: { codes?: number[]; cwd?: string; env?: Record<string, string>; input?: string }) => Promise<string>;

/**
 * Keeps the notes folder in step with the notes repo (an Artifacts repo every machine syncs through): commits local
 * changes as the user, merges the remote (never forcing; a conflict leaves markers and is reported), and pushes. The
 * standing instructions and the skills go into the agent's prompt as they are, so a conflict there leaves no markers:
 * the remote side is kept, and this machine's side is written beside it as `USER (conflict from <machine>).md`.
 *
 * The git directory lives in the runner's own protected state folder, not in the notes folder: the agent can write
 * the notes folder, and a hook or config it planted in `.git` would run with the runner's rights. Credentials stay in
 * memory and reach git only through its environment (other users can read a process's arguments, not its environment).
 *
 * The sync follows the agent's access rules on this machine: a folder the agent may not write is skipped entirely, and
 * inside it, a protected path is neither uploaded nor written by a pull. The repo keeps whatever it already has there,
 * so another machine's copy is not deleted; the local files simply stay as they are.
 *
 * Videos never enter the repo: they go to R2, with a pointer in the repo (runner/media.ts). Package caches, build
 * output, and other files too large for the repo are left out and reported.
 *
 * A folder that is a git repository of its own (a `.git` folder, file or link in it, as the disk says, never the
 * index) is never synced, either way, and each sync's report says so: nothing of it is added (not even a gitlink), and
 * a pull writes and deletes nothing in it, whatever another machine has at that path, so the repo keeps the other
 * machine's version there. Once it stops being one (its `.git` removed, or the folder deleted), it is merged back
 * rather than taken for deleted (settleNested). On the cloud machine, where the workspace is lost at a stop, one counts
 * as unpushed, and a stop's keep copies its bytes.
 */
export class NotesSync {
	private credentials: Credentials | undefined;
	private waiting: (() => void)[] = [];
	private timer: ReturnType<typeof setTimeout> | undefined;
	private running: Promise<void> | undefined;
	/** The mode of a sync requested while one ran; "remote" wins. */
	private again: "local" | "remote" | undefined;
	/** The last network sync failed (and why), so local commits may be unpushed. */
	private behind = false;
	private lastError: string | undefined;
	private periodic: ReturnType<typeof setInterval> | undefined;
	private retry: ReturnType<typeof setTimeout> | undefined;
	private retryMs = RETRY_MIN_MS;
	private paused = false;
	private flushes = 0;
	/**
	 * Why this machine's workspace is never synced, when it isn't (PI_TERM_NOTES_SYNC=off, runner/main.ts): credentials
	 * the agent sends start nothing, and a flush is answered at once, as not done, so the agent doesn't wait for it.
	 */
	off: string | undefined;

	/** The notes folder (the work tree). */
	readonly dir: string;
	/** Where the git directory lives; inside the runner's protected state folder. */
	readonly gitDir: string;
	private readonly send: (frame: FromRunner) => void;
	private readonly log: (message: string) => void;
	private readonly access: NotesAccess;
	/** Videos to and from R2; without it, videos are still kept out of the repo, and reported. */
	private readonly media: MediaSync | undefined;
	/** The confined file helper's copy and write, for keeping unpushed notes (keep); without it, nothing is kept. */
	private readonly files: Pick<MediaFiles, "copy" | "write"> | undefined;
	/** The only folder a keep may write into (a new folder in it each time): ~/cloud/recovered-notes, canonical. */
	private readonly keepRoot: string;
	/** This machine's name, as conflict copies show it. */
	private readonly machine: string;

	constructor(
		dir: string,
		gitDir: string,
		access: NotesAccess,
		send: (frame: FromRunner) => void,
		log: (message: string) => void,
		media?: MediaSync,
		files?: Pick<MediaFiles, "copy" | "write">,
		keepRoot = join(homedir(), RECOVERED_NOTES),
		machine: string = hostname(),
	) {
		this.dir = dir;
		this.gitDir = gitDir;
		this.access = access;
		this.send = send;
		this.log = log;
		this.media = media;
		this.files = files;
		// Its parent canonical (a link in the home path must not refuse every keep); the folder itself is checked at each keep.
		this.keepRoot = join(canonical(dirname(keepRoot)), basename(keepRoot));
		this.machine = machine;
	}

	/** While connected, also pull now and then. */
	connected(): void {
		if (this.off !== undefined) return;
		clearInterval(this.periodic);
		this.periodic = setInterval(() => void this.sync("remote"), PERIODIC_MS);
		this.periodic.unref?.();
	}

	disconnected(): void {
		clearInterval(this.periodic);
		this.periodic = undefined;
		clearTimeout(this.retry);
	}

	/** Start no sync until `resume`: the runner is about to be restarted, and syncs as it connects again. */
	pause(): void {
		this.paused = true;
	}

	resume(): void {
		this.paused = false;
		if (this.again !== undefined && this.running === undefined) void this.sync(this.again);
	}

	get busy(): boolean {
		return this.running !== undefined || this.flushes > 0;
	}

	/** Resolves when no sync is running (or after a bounded wait), so a tool call sees freshly pulled notes. */
	ready(): Promise<void> {
		if (this.running === undefined) return Promise.resolve();
		return Promise.race([this.running, new Promise<void>((resolve) => setTimeout(resolve, SYNC_WAIT_MS).unref?.())]);
	}

	/** Credentials from the agent. `sync` starts a sync at once, so a tool call right behind it waits for it. */
	configure(frame: NotesFrame): void {
		if (this.off !== undefined) return this.unsynced(frame.flush);
		const { type: _type, sync, flush, keep, expect, ...credentials } = frame;
		this.credentials = credentials;
		for (const wake of this.waiting.splice(0)) wake();
		if (flush !== undefined) void this.flush(flush, keep, expect);
		else if (sync) void this.sync("remote");
	}

	/**
	 * The last flush before a stop, when the agent has no fresh credentials to send (an Artifacts outage): the sync goes
	 * ahead with what this runner holds, and the keep runs as with `configure`'s.
	 */
	keepNow(frame: NotesKeepFrame): void {
		if (this.off !== undefined) return this.unsynced(frame.flush);
		void this.flush(frame.flush, frame.keep);
	}

	/** A flush asked of a machine whose workspace is never synced: nothing here is in the repo, and nothing is kept. */
	private unsynced(flush: number | undefined): void {
		if (flush !== undefined) this.send({ type: "notes-flushed", id: flush, ok: false, error: this.off });
	}

	/**
	 * Sync now, then tell the agent whether every local note is in the repo (the cloud machine is stopped only then).
	 * With `keep` (the last try before a stop), a failure first copies what the repo lacks there (keep); the sync is
	 * waited for only so long then, since an answer that comes after the agent stopped waiting would keep nothing.
	 */
	private async flush(id: number, keep?: string, expect?: readonly string[]): Promise<void> {
		this.flushes++;
		await this.flushNow(id, keep, expect).finally(() => this.flushes--);
	}

	private async flushNow(id: number, keep?: string, expect?: readonly string[]): Promise<void> {
		const synced = this.sync("remote").then(() => true);
		let timer: ReturnType<typeof setTimeout> | undefined;
		const done = keep === undefined ? await synced : await Promise.race([synced, new Promise<false>((resolve) => (timer = setTimeout(() => resolve(false), keepTiming.syncWaitMs)))]);
		clearTimeout(timer);
		let error = !done ? `the sync did not finish within ${keepTiming.syncWaitMs / 1000} s` : this.behind ? (this.lastError ?? "the last sync failed") : undefined;
		if (error === undefined && this.paused) error = `the runner is ${RESTARTING}`;
		if (error === undefined && this.media !== undefined && this.media.pending > 0) error = `${this.media.pending} videos are not yet stored`;
		if (error === undefined && (await this.pendingChanges().catch(() => true))) error = "the workspace changed during the sync";
		// Never synced, so on this machine only: a stop would lose it.
		if (error === undefined) {
			const nested = await scanNotes(canonical(this.dir), this.protectedRoots()).then((scan) => scan.nested, () => ["(the workspace could not be read)"]);
			if (nested.length > 0) error = `${nested.join(", ")}: ${nested.length === 1 ? "a git repository" : "git repositories"} of its own, never synced`;
		}
		// What this machine has at a held path is in no repo: a stop would lose it, so this is not a clean flush.
		if (error === undefined) {
			try {
				const held = this.holds().filter((hold) => hold.root !== "");
				if (held.length > 0) error = `not synced, where another machine has something else: ${held.map((hold) => hold.path).join(", ")}`;
			} catch (caught) {
				error = caught instanceof Error ? caught.message : String(caught);
			}
		}
		let kept: Partial<NotesFlushed> = {};
		if (error !== undefined && keep !== undefined) {
			try {
				const result = await this.keep(keep, error);
				kept = result === undefined ? { nothingToKeep: true } : { kept: result.folder, keptFiles: result.files, notKept: result.left };
				this.log(result === undefined ? "workspace keep: nothing here differs from the repo" : `workspace keep: ${result.files} files copied to ${result.folder}, ${result.left} not`);
			} catch (thrown) {
				kept = { keepError: (thrown instanceof Error ? thrown.message : String(thrown)).slice(0, 300) };
				this.log(`workspace keep failed: ${kept.keepError}`);
			}
		}
		// Files the agent needs carried (a hand-off): each must be in the pushed repo as it is here, which a sync that went
		// well doesn't prove (an ignore rule, or one of the sync's own skips, leaves a file out without an error).
		let expected: Partial<NotesFlushed> = {};
		if (expect !== undefined && error === undefined) {
			try {
				expected = { expected: { missing: await this.missingFromHead(expect) } };
			} catch (caught) {
				error = `could not check what the repo holds: ${caught instanceof Error ? caught.message : String(caught)}`.slice(0, 500);
			}
		}
		this.send({ type: "notes-flushed", id, ok: error === undefined, ...(error !== undefined && { error }), ...kept, ...expected });
	}

	/** Which of these workspace files the repo's HEAD doesn't hold with the content they have here (or at all). */
	async missingFromHead(paths: readonly string[]): Promise<string[]> {
		if (paths.length === 0) return [];
		const git = this.git(undefined);
		// The whole tree, read once (ls-tree takes no literal pathspecs): a workspace's notes are not that many.
		const wanted = new Set(paths);
		const inHead = new Map<string, string>();
		for (const entry of (await git(["ls-tree", "-r", "-z", "--full-tree", "HEAD"])).split("\0").filter(Boolean)) {
			const tab = entry.indexOf("\t");
			if (wanted.has(entry.slice(tab + 1))) inHead.set(entry.slice(tab + 1), entry.slice(0, tab).split(" ")[2]!);
		}
		const missing: string[] = [];
		for (const path of paths) {
			const sha = inHead.get(path);
			const absolute = join(this.dir, path);
			const stat = lstatSync(absolute, { throwIfNoEntry: false });
			if (sha === undefined || !stat?.isFile() || (await git(["hash-object", "--no-filters", "--", absolute])).trim() !== sha) missing.push(path);
		}
		return missing;
	}

	/** Something may have changed in the notes folder: commit and push it soon (no network if nothing changed). */
	touched(): void {
		if (this.off !== undefined) return;
		clearTimeout(this.timer);
		this.timer = setTimeout(() => void this.sync("local"), DEBOUNCE_MS);
		this.timer.unref?.();
	}

	/**
	 * Run one sync now; one requested meanwhile runs afterwards. "local" only commits, and goes on to fetch, merge, and
	 * push when there was something to commit; "remote" always does.
	 */
	sync(mode: "local" | "remote" = "remote"): Promise<void> {
		if (this.off !== undefined) return Promise.resolve();
		if (this.running) {
			this.again = this.again === "remote" || mode === "remote" ? "remote" : "local";
			return this.running;
		}
		if (this.paused) {
			this.again = this.again === "remote" ? "remote" : mode;
			return Promise.resolve();
		}
		this.running = (async () => {
			let next: "local" | "remote" | undefined = mode;
			while (next !== undefined) {
				this.again = undefined;
				const report = await this.syncOnce(next);
				if (report !== undefined) {
					this.behind = !report.ok;
					this.lastError = report.error;
					this.send(report);
					if (!report.ok) this.log(`workspace sync failed: ${report.error}`);
					else if (report.skipped?.length) this.log(`workspace sync: left out ${report.skipped.join("; ")}`);
					else if (report.conflicts.length > 0) this.log(`workspace sync: conflicts in ${report.conflicts.join(", ")}`);
					this.retryLater(!report.ok);
				}
				next = this.paused ? undefined : this.again;
			}
		})().finally(() => {
			this.running = undefined;
		});
		return this.running;
	}

	/** After a failure, try again soon (backing off); a success resets the delay. A folder never synced here is not retried. */
	private retryLater(failed: boolean): void {
		clearTimeout(this.retry);
		if (!failed) {
			this.retryMs = RETRY_MIN_MS;
			return;
		}
		if (this.access.check(this.dir, "write") !== undefined) return;
		this.retry = setTimeout(() => void this.sync("remote"), this.retryMs);
		this.retry.unref?.();
		this.retryMs = Math.min(this.retryMs * 2, RETRY_MAX_MS);
	}

	private async credentialsNow(): Promise<Credentials | undefined> {
		const fresh = (c: Credentials | undefined) => c !== undefined && Date.parse(c.expiresAt) - Date.now() > RENEW_BEFORE_MS;
		if (fresh(this.credentials)) return this.credentials;
		this.send({ type: "notes-request" });
		await new Promise<void>((resolve) => {
			this.waiting.push(resolve);
			setTimeout(resolve, 15_000).unref?.();
		});
		return fresh(this.credentials) ? this.credentials : undefined;
	}

	private async syncOnce(mode: "local" | "remote", attempt = 1): Promise<NotesReport | undefined> {
		const report = (fields: Partial<NotesReport>): NotesReport => ({ type: "notes-report", ok: true, pushed: false, conflicts: [], ...fields });
		// What a merge wrote into the folder: reported even when something after it fails, as no later sync finds it.
		let conflicts: string[] = [];
		let copies: { path: string; copy: string }[] = [];
		try {
			const blocked = this.access.check(this.dir, "write");
			if (blocked !== undefined) return mode === "remote" ? report({ ok: false, error: `the workspace is not synced on this machine: ${blocked}` }) : undefined;
			const scan = await scanNotes(canonical(this.dir), this.protectedRoots());
			const excluded = [...this.excluded(), ...scan.excludes];
			if (mode === "local" && !this.behind && !(await this.hasChanges([...excluded, ...nestedOut(scan.nested), ...this.heldOut()])) && !(await this.media?.changed(scan))) return undefined;
			const credentials = await this.credentialsNow();
			if (credentials === undefined) return report({ ok: false, error: "no workspace credentials from the agent" });
			const git = this.git(credentials);
			this.clearStaleLocks();
			const missing = !existsSync(this.dir);
			// Before the folder is made again: from here until the restore finishes it must not pass for one in step,
			// whatever stops the sync in between (or its files not restored yet would be committed as deleted).
			if (missing && existsSync(this.gitDir)) await git(["config", "--local", "--unset-all", WORKTREE_KEY], { codes: [5], cwd: this.gitDir });
			mkdirSync(this.dir, { recursive: true });
			if (!existsSync(this.gitDir)) {
				await git(["init", "--quiet", "--initial-branch=main"]);
				await git(["remote", "add", "origin", credentials.remote]);
			} else {
				await git(["remote", "set-url", "origin", credentials.remote]);
				await this.adoptFolder(git, missing);
			}
			await git(["config", "--local", WORKTREE_KEY, canonical(this.dir)]);
			// Recorded before anything is left out, and merged back if one is not a repository any more.
			await this.settleNested(git, scan.nested);
			// Paths an earlier pull held back keep the repo's version while they still clash (checkout).
			let holds = await this.settleHolds(git);

			// Videos go to R2 first, so their pointers are in this commit.
			const stored = await this.storeMedia(git, scan);
			this.tell(stored.settled);
			const skipped = [...scan.skipped, ...scan.nested.map((rel) => `${rel} (${NESTED_REPO})`), ...stored.problems];
			// Protected paths are left out: their local files are never staged (a note committed before its rule existed
			// keeps the repo's version). So are videos and skipped files, and repositories of their own; and no gitlink is
			// in the index while `add` runs (dropGitlinks).
			await this.dropGitlinks(git);
			await git(["add", "--all", "--", ".", ...(await this.addable(git, [...excluded, ...nestedOut(scan.nested)]))]);
			// Pointers are staged even where an ignore rule covers them: a video stored in R2 without its pointer in the
			// repo would be lost with this machine.
			// The first add may have recorded a gitlink (a repository that appeared since the scan): an add over one already
			// in the index runs git inside it, so it goes first.
			await this.dropGitlinks(git);
			if (existsSync(join(this.dir, POINTERS)) || (await git(["ls-files", "--", `:(top,literal)${POINTERS}`])).trim() !== "") {
				await git(["add", "--all", "--force", "--", `:(top,literal)${POINTERS}`, ...(await this.addable(git, this.excluded()))]);
			}
			await this.unstageHeld(git, holds);
			// Whatever the adds took from a repository of its own goes back to the repo's version, decided by the disk
			// (repoAt) rather than a pathspec: one git ignores can't be left out by pathspec, one named in other case on a
			// disk that ignores case escapes it, and one that appeared since the scan (or under .media) was recorded as a
			// gitlink.
			const late = await this.dropGitlinks(git);
			// So does whatever of a protected path they took anyway (its folder named in other case, or ignored): the access
			// rules decide, as everywhere else.
			await this.unstageWhere(git, (path) => repoAt(this.dir, join(this.dir, path)) !== undefined || this.access.check(join(this.dir, path), "write") !== undefined);
			for (const path of late) {
				if (!scan.nested.includes(path) && repoAt(this.dir, join(this.dir, path)) !== undefined) skipped.push(`${path} (${NESTED_REPO})`);
			}
			// Then what must not be committed is taken back out: unusable pointers, and anything that got past the rules
			// (a video or a large file that appeared since the scan).
			skipped.push(...(await this.unstage(git, stored.unusable)));
			const staged = (await git(["diff", "--cached", "--name-status"])).trim();
			// Only with something staged: a commit with nothing to commit prints a full status, which looks into gitlinks.
			if (staged) await git(["commit", "--quiet", "--message", commitMessage(staged)]);

			await git(["fetch", "--quiet", "origin"]);
			const remoteHead = (await git(["rev-parse", "--verify", "--quiet", "refs/remotes/origin/main"], { codes: [1] })).trim();
			const localHead = (await git(["rev-parse", "--verify", "--quiet", "HEAD"], { codes: [1] })).trim();
			if (remoteHead && remoteHead !== localHead && !(localHead && (await this.isAncestor(git, remoteHead, localHead)))) {
				let target = remoteHead;
				let merge = { conflicts, copies };
				if (localHead && !(await this.isAncestor(git, localHead, remoteHead))) {
					// Merged without touching the folder; conflicting notes get both sides between markers, for the user (but
					// instructions and skills, which keepRemote settles without markers).
					const out = await git(["merge-tree", "--write-tree", "--name-only", "--no-messages", "--allow-unrelated-histories", localHead, remoteHead], { codes: [1] });
					const [merged, ...conflicted] = out.split("\n").filter(Boolean);
					const resolved = await this.keepRemote(git, merged, [...new Set(conflicted)], localHead, remoteHead);
					merge = { copies: resolved.copies, conflicts: [...new Set(conflicted)].filter((path) => !resolved.copies.some((c) => c.path === path)) };
					const tree = resolved.tree;
					target = (await git(["commit-tree", tree, "-p", localHead, "-p", remoteHead, "-m", "Merge workspace"])).trim();
				}
				holds = await this.checkout(git, localHead, target);
				({ conflicts, copies } = merge);
				// The pull brought gitlinks (an older runner's), now out of the index: their removal goes with this push.
				const dropped = (await git(["diff", "--cached", "--name-status"])).trim();
				if (dropped) await git(["commit", "--quiet", "--message", commitMessage(dropped)]);
			}
			// One with nothing of this machine's left in its way (inside a repository of its own now) has nothing to say.
			skipped.push(...holds.filter((hold) => hold.root !== "").map((hold) => `${hold.path} (${hold.why}: both are kept as they are, and neither is synced until the one here is moved)`));
			if (this.media !== undefined) {
				const materialized = await this.media.materialize();
				skipped.push(...materialized.problems);
				// A video edited on two machines left its pointer conflicted: the next sync settles it.
				if (materialized.conflicted) this.touched();
			}

			const head = (await git(["rev-parse", "--verify", "--quiet", "HEAD"], { codes: [1] })).trim();
			const pushed = head !== "" && head !== remoteHead;
			if (pushed) await git(["push", "--quiet", "origin", "HEAD:refs/heads/main"]);
			skipped.push(...this.untold());
			rmSync(join(this.gitDir, UNTOLD_FILE), { force: true });
			return report({ pushed, conflicts, ...(copies.length > 0 && { copies }), ...(skipped.length > 0 && { skipped }) });
		} catch (error) {
			// Commit what changed meanwhile, and merge it with what was pulled.
			if (error instanceof ChangedDuringPull && attempt < PULL_ATTEMPTS) return this.syncOnce("remote", attempt + 1);
			return report({ ok: false, error: (error instanceof Error ? error.message : String(error)).slice(0, 500), conflicts, ...(copies.length > 0 && { copies }) });
		}
	}

	/**
	 * The repo's files are restored, never committed as deleted, when this folder is not the one the git dir last synced
	 * (the move from ~/notes to ~/workspace, a changed PI_TERM_NOTES, or a runner too old to have recorded it), or when
	 * it is gone. Only missing files are written: anything already in the folder stays as it is and is committed as
	 * this machine's change. The videos are then fetched again rather than taken for deleted.
	 */
	private async adoptFolder(git: Git, missing: boolean): Promise<void> {
		const synced = (await git(["config", "--local", "--get", WORKTREE_KEY], { codes: [1] })).trim();
		if (!missing && synced === canonical(this.dir)) return;
		if ((await git(["rev-parse", "--verify", "--quiet", "HEAD"], { codes: [1] })).trim() === "") return;
		const absent = (await git(["ls-tree", "-r", "-z", "--name-only", "HEAD"]))
			.split("\0")
			// A path under a file of this machine's is left alone too: writing it would replace that file with a folder.
			.filter((path) => path !== "" && !existsSync(join(this.dir, path)) && this.blocker(path) === undefined && this.access.check(join(this.dir, path), "write") === undefined && repoAt(this.dir, join(this.dir, path)) === undefined);
		// Until the restore finishes, the folder is not recorded as synced: one interrupted is done again next time, rather
		// than its folder (made already) taken for one in step, and the files not yet restored committed as deleted.
		await git(["config", "--local", "--unset-all", WORKTREE_KEY], { codes: [5] });
		this.log(`workspace sync: ${this.dir} is ${missing ? "new" : synced ? `not ${synced}, the folder last synced` : "not yet recorded"}; restoring ${absent.length} files from the repo`);
		for (let i = 0; i < absent.length; i += 200) await git(["checkout", "--quiet", "HEAD", "--", ...absent.slice(i, i + 200).map((path) => `:(top,literal)${path}`)]);
		this.media?.forget();
	}

	/**
	 * A git killed outright (one that ignored the end of its timeout, or a machine that died mid-sync) leaves its lock
	 * files, and every later sync would fail on them. Only this runner uses this git dir, and none of its commands runs
	 * longer than gitTiming allows, so a lock older than that is nobody's; a newer one is left alone.
	 */
	private clearStaleLocks(): void {
		const before = Date.now() - Math.max(gitTiming.networkMs, gitTiming.localMs) - gitTiming.killGraceMs - STALE_LOCK_MARGIN_MS;
		let refs: string[] = [];
		try {
			refs = readdirSync(join(this.gitDir, "refs"), { recursive: true, encoding: "utf8" }).map((rel) => join("refs", rel));
		} catch {
			// No refs yet.
		}
		for (const rel of ["index.lock", "HEAD.lock", "config.lock", "packed-refs.lock", "shallow.lock", ...refs.filter((rel) => rel.endsWith(".lock"))]) {
			const path = join(this.gitDir, rel);
			try {
				const stat = lstatSync(path);
				if (!stat.isFile() || stat.mtimeMs > before) continue;
				rmSync(path, { force: true });
				this.log(`workspace sync: removed ${rel}, left by a git that was stopped`);
			} catch {
				// Not there.
			}
		}
	}

	/**
	 * The cloud machine is about to stop with notes the repo does not have (its last flush failed), and the workspace is
	 * not kept between starts: copy each file changed here since this machine was last in step with the repo, with the
	 * deletions and anything left out listed beside them, into `into` (in ~/cloud, which is saved). Local git only, and
	 * no index writes, so a sync still running is not disturbed. Protected paths are neither copied nor named; nor are
	 * ignored files, package caches, or files too large for the repo (the sync leaves those out too). A git repository of
	 * its own, never synced, is copied whole, as bytes (repoFiles). Returns what was kept, or nothing when nothing
	 * differs; throws when something differs but nothing of it could be kept, so the agent never says notes were kept
	 * when none were.
	 *
	 * `into` must be a new folder directly in `keepRoot` (~/cloud/recovered-notes), reached through no symlink: one
	 * elsewhere would not be in the save, and the agent would say it was. All the folders there share KEEP_TOTAL_BYTES,
	 * so stops that keep failing can't push ~/cloud past what is saved.
	 *
	 * The confined file helper makes the copies, as the agent's user: the workspace and ~/cloud are both the agent's to
	 * write, so a symlink planted in either must not turn the runner's own rights on another file.
	 */
	private async keep(into: string, why: string): Promise<Kept | undefined> {
		if (this.files === undefined) throw new Error("this runner has no file helper to copy with");
		if (!existsSync(this.gitDir)) throw new Error("the workspace was never synced on this machine");
		const dir = canonical(this.dir);
		const placed = () => canonical(into) === into && dirname(into) === this.keepRoot && this.access.check(into, "write") === undefined;
		if (!placed() || existsSync(into)) throw new Error(`${into} is not a new folder in ${this.keepRoot}`);
		const budget = Math.min(KEEP_MAX_BYTES, KEEP_TOTAL_BYTES - treeBytes(this.keepRoot));
		const scan = await scanNotes(dir, this.protectedRoots());
		const excluded = [...this.excluded(), ...scan.excludes, ...nestedOut(scan.nested)];
		const git = this.git(undefined);
		const env = { GIT_OPTIONAL_LOCKS: "0" };
		// What this machine had in step with the repo: where HEAD and the fetched remote meet, not the remote itself. A sync
		// that fetched and then failed before checking out leaves the remote ahead, and its new files are not this
		// machine's work (nor are files it lacks deletions made here). No common commit: everything here is kept.
		const remote = (await git(["rev-parse", "--verify", "--quiet", "refs/remotes/origin/main"], { codes: [1], env })).trim();
		const head = (await git(["rev-parse", "--verify", "--quiet", "HEAD"], { codes: [1], env })).trim();
		const base = remote && head ? (await git(["merge-base", head, remote], { codes: [1], env })).trim() : "";
		// Every file here, tracked or not, from one read of the index: a sync still running may stage files between two
		// reads, and a file read as untracked by neither would be missed.
		const here = (await git(["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", ".", ...excluded], { env })).split("\0").filter(Boolean);
		const changed = new Set<string>();
		const deleted: string[] = [];
		if (base) {
			// What the pushed workspace lacks, and what differs from it (or is gone) among the files it has.
			const pushed = new Set((await git(["ls-tree", "-r", "-z", "--name-only", base], { env })).split("\0"));
			for (const path of here) if (!pushed.has(path)) changed.add(path);
			const fields = (await git(["diff", "--ignore-submodules=all", "--name-status", "-z", "--no-renames", base, "--", ".", ...excluded], { env })).split("\0");
			for (let i = 0; i + 1 < fields.length; i += 2) {
				const [status, path] = [fields[i], fields[i + 1]];
				if (status !== "D") changed.add(path);
				else if (!isVideo(path) && !existsSync(join(dir, path))) deleted.push(path);
			}
		} else for (const path of here) changed.add(path);
		// Videos are never in git: one is kept unless its pointer is in the pushed workspace (it is in R2 then), and all are
		// while any video here is not yet stored (an edited one has the old pointer) or R2 is out of reach.
		const pointed = base ? new Set((await git(["ls-tree", "-r", "-z", "--name-only", base, "--", POINTERS], { env })).split("\0")) : new Set<string>();
		const unstored = this.media === undefined || this.media.pending > 0;
		for (const path of [...changed]) if (isVideo(path)) changed.delete(path);
		for (const rel of scan.videos.keys()) if (unstored || !pointed.has(`${POINTERS}/${rel}.json`)) changed.add(rel);

		const candidates: { rel: string; size: number }[] = [];
		const left: string[] = [];
		for (const rel of changed) {
			const path = join(dir, rel);
			if (this.access.check(path, "read") !== undefined) continue;
			let stat;
			try {
				stat = lstatSync(path);
			} catch {
				continue; // gone since
			}
			if (stat.isFile()) candidates.push({ rel, size: stat.size });
			else left.push(`${shown(rel)} (not a plain file)`);
		}
		// A repository of its own is on this machine only: its bytes are kept, its own git data included (its commits may
		// be nowhere else), read without git.
		for (const root of scan.nested) this.repoFiles(dir, root, candidates, left);
		candidates.sort((a, b) => a.size - b.size || a.rel.localeCompare(b.rel));
		const copied: string[] = [];
		let total = 0;
		const deadline = Date.now() + keepTiming.copyMs;
		for (const { rel, size } of candidates) {
			if (Date.now() >= deadline) {
				left.push(`${shown(rel)} (not copied: out of time, the stop could not wait longer)`);
				continue;
			}
			if (total + size > budget) {
				left.push(
					`${shown(rel)} (${Math.ceil(size / 1024 ** 2)} MB: past the ${KEEP_MAX_BYTES / 1024 ** 2} MB kept at a stop, or the ${KEEP_TOTAL_BYTES / 1024 ** 2} MB all of ${basename(this.keepRoot)}/ may hold; delete older folders there)`,
				);
				continue;
			}
			try {
				await this.files.copy(join(dir, rel), join(into, KEEP_FILES, rel));
				total += size;
				copied.push(shown(rel));
			} catch (error) {
				left.push(`${shown(rel)} (${(error instanceof Error ? error.message : String(error)).slice(0, 200)})`);
			}
		}
		if (copied.length === 0 && deleted.length === 0 && left.length === 0) return undefined;
		if (copied.length === 0 && deleted.length === 0) throw new Error(`nothing could be kept: ${left.length} files differ, the first ${left.sort()[0]}`);
		const list = (title: string, paths: string[]) => (paths.length === 0 ? [] : [title, ...paths.sort().slice(0, 1000).map((path) => `  ${path}`), ...(paths.length > 1000 ? [`  and ${paths.length - 1000} more`] : []), ""]);
		await this.files.write(
			join(into, KEEP_LIST),
			[
				`Kept by PiTerm at ${new Date().toISOString()}: the cloud machine was stopped before these changes to ~/${basename(dir)} reached the workspace repo (${why.replace(/[\u0000-\u001f\u007f]+/g, " ")}).`,
				`${KEEP_FILES}/ holds each file changed on the machine since it was last in step with the repo, as it was there. Compare them with ~/${basename(dir)}, copy back what is missing, then delete this folder.`,
				"",
				...list("Copied:", copied),
				...list("Deleted on the machine, not yet in the repo:", deleted.map(shown)),
				...list("Not kept:", left),
			].join("\n"),
		);
		// Swapped for a symlink meanwhile: the copies went somewhere the save doesn't reach.
		if (!placed()) throw new Error(`${into} moved while it was written`);
		return { folder: into, files: copied.length, left: left.length };
	}

	/** The repositories of their own recorded here, each with the commit HEAD was at when it was first found (NESTED_FILE). */
	private nestedRecord(): Record<string, string> {
		const file = join(this.gitDir, NESTED_FILE);
		if (!existsSync(file)) return {};
		// Unreadable is a failure, not "none": a folder that stopped being a repository would be taken for deleted.
		return JSON.parse(readFileSync(file, "utf8")) as Record<string, string>;
	}

	private saveNested(record: Record<string, string>): void {
		const file = join(this.gitDir, NESTED_FILE);
		if (Object.keys(record).length === 0) {
			rmSync(file, { force: true });
			return;
		}
		writeFileSync(`${file}.tmp`, JSON.stringify(record));
		renameSync(`${file}.tmp`, file);
	}

	/**
	 * Record each repository of its own found now (`current`), with the commit HEAD is at, before anything about it is
	 * left out; and merge back each recorded one that is not a repository any more (rejoin), dropping its record only
	 * once that is done, so one cut short is done again next time rather than its files committed as deleted. What the
	 * merges report is kept to be told (tell) before the record goes.
	 */
	private async settleNested(git: Git, current: readonly string[]): Promise<void> {
		const recorded = this.nestedRecord();
		const head = (await git(["rev-parse", "--verify", "--quiet", "HEAD"], { codes: [1] })).trim();
		const record = { ...recorded };
		for (const root of current) if (!(root in record)) record[root] = head;
		if (Object.keys(record).length !== Object.keys(recorded).length) this.saveNested(record);
		for (const root of Object.keys(recorded)) {
			if (current.includes(root)) continue;
			const absolute = join(this.dir, root);
			// Still in one (a folder above it became a repository), or protected now: still left alone.
			if (repoAt(this.dir, absolute) !== undefined || this.access.check(absolute, "write") !== undefined) continue;
			this.tell(await this.rejoin(git, root, recorded[root]));
			delete record[root];
			this.saveNested(record);
		}
	}

	/** Only messages: a file that can't be read (cut short by a power loss) is passed over, never a failed sync. */
	private untold(): string[] {
		try {
			const saved: unknown = JSON.parse(readFileSync(join(this.gitDir, UNTOLD_FILE), "utf8"));
			return Array.isArray(saved) ? (saved as string[]) : [];
		} catch {
			return [];
		}
	}

	/** Keep `messages` for the next report that gets through: this sync may be run again, or fail. */
	private tell(messages: readonly string[]): void {
		if (messages.length === 0) return;
		const file = join(this.gitDir, UNTOLD_FILE);
		writeFileSync(`${file}.tmp`, JSON.stringify([...new Set([...this.untold(), ...messages])]));
		renameSync(`${file}.tmp`, file);
	}

	/**
	 * `root` was a repository of its own and is not any more (its `.git` removed, or the folder deleted): what the repo
	 * has there is merged with what is here, from `base` (HEAD when it was first found), so neither machine loses
	 * anything. A file the repo has and this machine lacks is written, unless it was deleted here while the repo's copy
	 * stayed as it was (and the folder is still here: a deleted folder is not a deletion of the other machine's files).
	 * A file changed on one side only takes that side's version. A file changed on both (or with no base to tell) keeps
	 * this machine's version, with the repo's written beside it as `<name> (conflict <hash>)<ext>` and reported. Files
	 * only here are committed as this machine's, as any other. Returns the reports.
	 */
	private async rejoin(git: Git, root: string, base: string): Promise<string[]> {
		if ((await git(["rev-parse", "--verify", "--quiet", "HEAD"], { codes: [1] })).trim() === "") return [];
		const under = (path: string) => path === root || path.startsWith(`${root}/`);
		const entries = async (commit: string) =>
			new Map(
				(await git(["ls-tree", "-r", "-z", commit]))
					.split("\0")
					.filter(Boolean)
					.map((line) => {
						const tab = line.indexOf("\t");
						const [mode, , sha] = line.slice(0, tab).split(" ");
						return [line.slice(tab + 1), { mode, sha }] as const;
					})
					.filter(([path]) => under(path)),
			);
		const theirs = await entries("HEAD");
		const before = base === "" ? undefined : await entries(base).catch(() => undefined);
		const gone = lstatSync(join(this.dir, root), { throwIfNoEntry: false }) === undefined;
		/** To write back the repo's version of, with what was here when that was decided (nothing: undefined). */
		const restore: { path: string; sha: string; was: string | undefined; had: string | undefined }[] = [];
		const reports: string[] = [];
		const beside = async (path: string, sha: string) => {
			const copy = await this.writeCopy(git, path, sha);
			reports.push(`${path} (changed on both machines while ${root} was a git repository of its own: this machine's version is kept, and the workspace repo's is beside it as ${basename(copy)})`);
		};
		for (const [path, { mode, sha }] of theirs) {
			const absolute = join(this.dir, path);
			// A repository of its own still inside it (or a folder above made one meanwhile) is left as it is.
			if (mode === "160000" || this.access.check(absolute, "write") !== undefined || repoAt(this.dir, absolute) !== undefined) continue;
			const above = this.nonFolderAbove(path);
			if (above !== undefined) {
				reports.push(`${path} (not written back from the workspace repo: this machine has the file ${above} in the way)`);
				continue;
			}
			const stat = lstatSync(absolute, { throwIfNoEntry: false });
			const was = before?.get(path)?.sha;
			if (stat === undefined) {
				if (!gone && was === sha) continue; // deleted here while apart, unchanged there
				restore.push({ path, sha, was, had: undefined });
				continue;
			}
			if (mode === "120000") continue; // a link: this machine's stays
			const local = stat.isFile() && stat.size <= MAX_NOTE_BYTES ? (await git(["hash-object", "--no-filters", "--", absolute])).trim() : undefined;
			if (local === sha) continue;
			if (local !== undefined && was !== undefined) {
				// Unchanged here: the repo's version (this one is in the history).
				if (local === was) {
					restore.push({ path, sha, was, had: local });
					continue;
				}
				if (sha === was) continue; // unchanged there: this machine's version is committed
			}
			await beside(path, sha);
		}
		let written = 0;
		for (let i = 0; i < restore.length; i += 200) {
			const batch = restore.slice(i, i + 200);
			// Looked at again just before the write, in one go: deciding took a while, and what was edited meanwhile stays.
			const now = await this.hashes(git, batch.map((each) => each.path));
			// Deleted since, it is written all the same where a file missing from the start would have been.
			const rootGone = lstatSync(join(this.dir, root), { throwIfNoEntry: false }) === undefined;
			const still = batch.filter((each) => now.get(each.path) === each.had || (now.get(each.path) === undefined && (rootGone || each.sha !== each.was)));
			if (still.length > 0) await git(["checkout", "--quiet", "HEAD", "--", ...still.map((each) => `:(top,literal)${each.path}`)]);
			written += still.length;
			for (const { path, sha, was } of batch.filter((each) => !still.includes(each))) {
				// Changed here meanwhile: kept, with the repo's beside it unless only this side changed.
				if (now.get(path) === undefined || now.get(path) === sha || sha === was) continue;
				const above = this.nonFolderAbove(path);
				if (above === undefined) await beside(path, sha);
				else reports.push(`${path} (not written back from the workspace repo: this machine has the file ${above} in the way)`);
			}
		}
		this.log(`workspace sync: ${root} is no longer a git repository of its own; ${written} files written back from the repo, ${reports.length} reported`);
		return reports;
	}

	/** The blob id of what is at each path here: none for nothing there, "" for what is not a plain file. */
	private async hashes(git: Git, paths: readonly string[]): Promise<Map<string, string>> {
		const found = new Map<string, string>();
		const files: string[] = [];
		for (const path of paths) {
			const stat = this.nonFolderAbove(path) === undefined ? lstatSync(join(this.dir, path), { throwIfNoEntry: false }) : null;
			if (stat === undefined) continue;
			if (stat?.isFile()) files.push(path);
			else found.set(path, "");
		}
		if (files.length === 0) return found;
		const ids = (await git(["hash-object", "--no-filters", "--", ...files.map((path) => join(this.dir, path))])).split("\n");
		files.forEach((path, i) => found.set(path, ids[i]));
		return found;
	}

	/**
	 * Write the blob `sha` beside `path` as its conflict copy, never over anything already there (an earlier run's copy
	 * is left as it is). git writes the blob into a temporary file in the workspace; it is linked to its name, not copied,
	 * so a link planted at that name is not followed.
	 */
	private async writeCopy(git: Git, path: string, sha: string): Promise<string> {
		const copy = conflictCopy(path, sha);
		const temp = join(this.dir, (await git(["unpack-file", sha])).trim());
		try {
			linkSync(temp, join(this.dir, copy));
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
		} finally {
			rmSync(temp, { force: true });
		}
		return copy;
	}

	/** The nearest path above `path` (relative) that is not a folder here (a file, a symlink); none if all are folders. */
	private nonFolderAbove(path: string): string | undefined {
		const parts = path.split("/");
		for (let i = 1; i < parts.length; i++) {
			const above = parts.slice(0, i).join("/");
			const stat = lstatSync(join(this.dir, above), { throwIfNoEntry: false });
			if (stat === undefined) return undefined;
			if (!stat.isDirectory()) return above;
		}
		return undefined;
	}

	/**
	 * The files of the repository of its own at `root` (relative), for a keep: walked by hand without following links,
	 * its `.git` included, over at most TREE_ENTRIES_MAX entries. Package caches and build output are listed, not
	 * copied; protected paths are neither copied nor named. Adds to `candidates` and `left`.
	 */
	private repoFiles(dir: string, root: string, candidates: { rel: string; size: number }[], left: string[]): void {
		let seen = 0;
		const folders = [root];
		for (let rel = folders.pop(); rel !== undefined; rel = folders.pop()) {
			let entries: Dirent[];
			try {
				entries = readdirSync(join(dir, ...rel.split("/")), { withFileTypes: true });
			} catch (error) {
				left.push(`${shown(rel)}/ (could not be read: ${(error instanceof Error ? error.message : String(error)).slice(0, 100)})`);
				continue;
			}
			for (const entry of entries) {
				const child = `${rel}/${entry.name}`;
				const path = join(dir, ...child.split("/"));
				if (this.access.check(path, "read") !== undefined) continue;
				if (++seen > TREE_ENTRIES_MAX) {
					left.push(`${shown(root)}/ (a git repository of its own with over ${TREE_ENTRIES_MAX} entries: the rest not kept)`);
					return;
				}
				if (entry.isDirectory()) {
					if (entry.name !== ".git" && SKIPPED_DIRS.has(entry.name)) left.push(`${shown(child)}/ (a package cache or build output: not kept)`);
					else folders.push(child);
				} else if (entry.isFile()) {
					try {
						candidates.push({ rel: child, size: lstatSync(path).size });
					} catch {
						// Gone since.
					}
				} else left.push(`${shown(child)} (not a plain file)`);
			}
		}
	}

	/**
	 * The merged tree, and the files settled, with the remote side of each conflicted instructions or skill file in place of the markers, and
	 * this machine's side beside it as a conflict copy (which the skills loader does not read: only `SKILL.md` is a
	 * skill). Only files both sides still have: a file deleted on one side merges without markers.
	 */
	private async keepRemote(git: Git, tree: string, conflicts: string[], local: string, remote: string): Promise<{ tree: string; copies: { path: string; copy: string }[] }> {
		const prompted = conflicts.filter((path) => (path === INSTRUCTIONS_FILE || path.startsWith(`${SKILLS_DIR}/`)) && !basename(path).includes(" (conflict from "));
		const copies: { path: string; copy: string }[] = [];
		if (prompted.length === 0) return { tree, copies };
		const blob = async (commit: string, path: string) => {
			const [entry] = (await git(["ls-tree", "-z", commit, "--", path])).split("\0");
			const match = entry?.match(/^(\d+) blob ([0-9a-f]+)\t(.*)$/s);
			return match && match[3] === path ? { mode: match[1], sha: match[2] } : undefined;
		};
		// A scratch index, so the git dir's own index (the last checkout) is not disturbed.
		const index = join(this.gitDir, "pi-term-merge-index");
		try {
			await git(["read-tree", tree], { env: { GIT_INDEX_FILE: index } });
			for (const path of prompted) {
				const [ours, theirs] = [await blob(local, path), await blob(remote, path)];
				if (ours === undefined || theirs === undefined) continue;
				let copy = conflictCopyFrom(path, this.machine);
				for (let n = 2; await blob(tree, copy); n++) copy = conflictCopyFrom(path, `${this.machine} ${n}`);
				await git(["update-index", "--add", "--cacheinfo", `${theirs.mode},${theirs.sha},${path}`], { env: { GIT_INDEX_FILE: index } });
				await git(["update-index", "--add", "--cacheinfo", `${ours.mode},${ours.sha},${copy}`], { env: { GIT_INDEX_FILE: index } });
				this.log(`workspace sync: ${path} conflicted; kept the other machine's version, this one's is in ${copy}`);
				copies.push({ path, copy });
			}
			return { tree: (await git(["write-tree"], { env: { GIT_INDEX_FILE: index } })).trim(), copies };
		} finally {
			rmSync(index, { force: true });
		}
	}

	/** The protected paths inside the notes folder, absolute and canonical. */
	private protectedRoots(): string[] {
		const dir = canonical(this.dir);
		return this.access.policy().deny.filter((root) => root !== dir && within(root, dir));
	}

	/** Pathspecs leaving out the protected paths inside the notes folder. */
	private excluded(): string[] {
		const dir = canonical(this.dir);
		return this.protectedRoots().map((root) => `:(top,literal,exclude)${relative(dir, root)}`);
	}

	/** Whether anything here is not yet in the repo or R2: changed notes, changed videos, or an unstaged pointer. */
	private async pendingChanges(): Promise<boolean> {
		const scan = await scanNotes(canonical(this.dir), this.protectedRoots());
		if (await this.hasChanges([...this.excluded(), ...scan.excludes, ...nestedOut(scan.nested), ...this.heldOut()])) return true;
		if (this.media === undefined) return false;
		if (await this.media.changed(scan)) return true;
		// Pointers are left out of the status above; any usable one not committed as it is means a video could be lost.
		const pointers = await this.media.pointers();
		const git = this.git(undefined);
		if (!existsSync(this.gitDir)) return pointers.valid.size > 0;
		const untracked = new Set((await git(["ls-files", "--others", "-z", "--", `:(top,literal)${POINTERS}`])).split("\0").filter(Boolean));
		const modified = (await git(["diff", "--ignore-submodules=all", "--name-only", "-z", "HEAD", "--", `:(top,literal)${POINTERS}`], { codes: [128] })).split("\0").filter(Boolean);
		return modified.length > 0 || [...pointers.valid.keys()].some((rel) => untracked.has(`${POINTERS}/${rel}.json`));
	}

	/** Unstage what must not be committed: `unusable` pointers, videos, and files too large for the repo. */
	private async unstage(git: Git, unusable: ReadonlySet<string>): Promise<string[]> {
		const staged = (await git(["diff", "--cached", "--name-only", "-z", "--diff-filter=AM"])).split("\0").filter(Boolean);
		const refused = staged.filter((path) => {
			if (isVideo(path) || unusable.has(path)) return true;
			try {
				return lstatSync(join(this.dir, path)).size > MAX_NOTE_BYTES;
			} catch {
				return false;
			}
		});
		if (refused.length === 0) return [];
		const hasHead = (await git(["rev-parse", "--verify", "--quiet", "HEAD"], { codes: [1] })).trim() !== "";
		for (let i = 0; i < refused.length; i += 200) {
			const paths = refused.slice(i, i + 200).map((path) => `:(top,literal)${path}`);
			// --force: without it, `rm` asks a gitlink's repository (git status inside it, its config and all) whether it is
			// safe to remove; with --cached, --force only skips that, and the files stay.
			await git(hasHead ? ["reset", "--quiet", "--", ...paths] : ["rm", "--cached", "--force", "--quiet", "--", ...paths]);
		}
		// Unusable pointers were reported when they were read.
		return refused
			.filter((path) => !unusable.has(path))
			.map((path) => `${path} (${isVideo(path) ? "a video, appeared during the sync; stored at the next" : `over the ${MAX_NOTE_BYTES / 1024 ** 2} MB a note may be`})`);
	}

	/**
	 * Store this machine's new and changed videos in R2 and write their pointers, then stop tracking any video the repo
	 * still holds (from before this rule) once its pointer is there. Returns the problems, one per file.
	 */
	private async storeMedia(git: Git, scan: Scan): Promise<{ problems: string[]; unusable: Set<string>; settled: string[] }> {
		if (this.media === undefined) {
			return { problems: [...scan.videos.keys()].map((rel) => `${rel} (a video: kept in R2, which this machine cannot reach)`), unusable: new Set(), settled: [] };
		}
		const { problems, unusable, settled } = await this.media.prepare(scan);
		const pointers = (await this.media.pointers()).valid;
		const tracked = existsSync(this.gitDir) ? (await git(["ls-files", "-z"])).split("\0").filter((path) => isVideo(path) && pointers.has(path)) : [];
		for (let i = 0; i < tracked.length; i += 200) {
			// --force, so a gitlink by a video's name is not looked inside (unstage).
			await git(["rm", "--cached", "--force", "--quiet", "--ignore-unmatch", "--",...tracked.slice(i, i + 200).map((path) => `:(top,literal)${path}`)]);
		}
		return { problems, unusable, settled };
	}

	/** Exit code 1 means "no"; any other failure surfaces in the merge that follows. */
	private isAncestor(git: Git, ancestor: string, of: string): Promise<boolean> {
		return git(["merge-base", "--is-ancestor", ancestor, of]).then(
			() => true,
			() => false,
		);
	}

	/**
	 * Move HEAD from `from` to `to`, writing the notes that changed into the folder, except where the agent may not
	 * write, or in a git repository of its own: those files stay as they are. All local changes were committed first, but
	 * the fetch since took a while: if a commit made now would take something this would write or delete, nothing is
	 * written and it throws (ChangedDuringPull), for the sync to commit that and merge again. That is checked once, just
	 * before the writes: something written while they are under way (milliseconds, more for a large pull) is still lost.
	 *
	 * Deletions run first, so a note another machine renamed only in case is not removed again after it is written (on
	 * a disk that ignores case, both names are one file), and a folder replaced by a file (or the reverse) is emptied
	 * before the file is written. A path where this machine has something the repo does not (a folder, a file below
	 * which the new path lies, or a file the repo leaves out: ignored, too large, or the same name in other case) is not
	 * written: git would replace or overwrite it. It is held instead: kept at HEAD's version in the index until nothing
	 * clashes there (unstageHeld), so the repo keeps the other machine's version, and reported each sync. Returns the
	 * paths held.
	 */
	private async checkout(git: Git, from: string, to: string): Promise<Hold[]> {
		const base = from || (await git(["hash-object", "-t", "tree", "/dev/null"])).trim(); // nothing yet: the empty tree
		// Raw, for the modes: ":<old mode> <new mode> <old id> <new id> <status>", then the path.
		const fields = (await git(["diff-tree", "-r", "-z", "--no-renames", base, to])).split("\0");
		const writes: { path: string; gitlink: boolean; added: boolean; sha: string }[] = [];
		const removed: { path: string; added: false; sha: string }[] = [];
		// A video the repo stops tracking because it moved to R2 stays: its pointer is in the new commit.
		const pointed = new Set((await git(["ls-tree", "-r", "-z", "--name-only", to, "--", POINTERS])).split("\0").filter(Boolean));
		// Gitlinks are never synced (dropGitlinks): one is never written (git would put a folder over whatever is here),
		// and a file an older runner turned into a gitlink, at or above it, is not deleted here (its folder is a
		// repository there, not gone): it stays, and is committed again.
		const links = (await git(["ls-tree", "-r", "-z", to])).split("\0").filter((entry) => entry.startsWith("160000 ")).map((entry) => entry.slice(entry.indexOf("\t") + 1));
		const linked = (path: string) => links.some((link) => path === link || path.startsWith(`${link}/`));
		const held = new Map(this.saved().map((entry) => [entry.path, entry]));
		for (let i = 0; i + 1 < fields.length; i += 2) {
			const [meta, path] = [fields[i], fields[i + 1]];
			const [, mode, , oldSha, status] = meta.split(" ");
			// What is at a held path is this machine's own, never the repo's: the repo's deletion ends the hold and leaves it.
			if (status === "D" && held.delete(path)) continue;
			// A path left as it is here is never held either.
			if (await this.leftHere(git, path, status === "A", oldSha)) continue;
			if (status === "D" && isVideo(path) && pointed.has(`${POINTERS}/${path}.json`)) continue;
			if (linked(path)) continue;
			if (status === "D") removed.push({ path, added: false, sha: oldSha });
			else writes.push({ path, gitlink: mode === "160000", added: status === "A", sha: oldSha });
		}
		// Last before anything is written. Not video pointers: the runner's own, and an unusable one is never committed.
		const touched = [...removed, ...writes];
		const changed = await this.changedSinceCommit(git, touched.map((each) => each.path).filter((path) => !path.startsWith(`${POINTERS}/`)));
		// Asked again, after the scan that check made: what became a repository or protected since the paths were chosen is
		// left out of the scan's status too. The next attempt leaves it out of the paths.
		for (const each of touched) if (await this.leftHere(git, each.path, each.added, each.sha)) changed.push(each.path);
		if (changed.length > 0) throw new ChangedDuringPull(changed);
		for (const { path } of removed) {
			// Under a file here, nothing of the repo's can be there.
			if (this.blocker(path) !== undefined) continue;
			// A gitlink's deletion (its repository removed on the other machine) leaves the folder here alone.
			if (lstatSync(join(this.dir, path), { throwIfNoEntry: false })?.isDirectory()) continue;
			rmSync(join(this.dir, path), { force: true });
			// Like git, drop folders the deletion left empty.
			for (let parent = dirname(join(this.dir, path)); within(parent, this.dir) && parent !== this.dir; parent = dirname(parent)) {
				try {
					rmdirSync(parent);
				} catch {
					break;
				}
			}
		}
		const update: string[] = [];
		const holds: Hold[] = [];
		for (const { path, gitlink, added } of writes) {
			// A held path stays held while anything of this machine's is there, whatever the other machine did to it.
			const clash = this.clash(path, gitlink, added || held.has(path));
			held.delete(path);
			if (clash === undefined) update.push(path);
			else holds.push(clash);
		}
		for (const [path, entry] of held) holds.push(this.clash(path, entry.gitlink, true) ?? { ...entry, root: "", why: "" });
		// Recorded before HEAD moves: a sync stopped in between must not take a held path for this machine's deletion.
		this.save(holds);
		for (let i = 0; i < update.length; i += 200) await git(["checkout", "--quiet", to, "--", ...update.slice(i, i + 200).map((path) => `:(top,literal)${path}`)]);
		await git(["update-ref", "HEAD", to]);
		await git(["read-tree", to]);
		// A gitlink another machine (an older runner) committed leaves the index before anything compares it: the next
		// commit takes it out of the repo.
		await this.dropGitlinks(git);
		await git(["update-index", "-q", "--refresh"], { codes: [1] });
		return holds.filter((hold) => hold.root !== "");
	}

	/**
	 * Which of `paths` a commit made now would take: written or made here since the last one. Asked of the disk and the
	 * rules as they are now (a repository that stopped being one, a note trimmed to fit), with what a commit leaves out
	 * left out here too, so a difference it would never take (held, too large, protected, ignored) stops no pull. A file
	 * deleted here meanwhile is not counted: writing over nothing loses nothing.
	 */
	private async changedSinceCommit(git: Git, paths: readonly string[]): Promise<string[]> {
		if (paths.length === 0) return [];
		const scan = await scanNotes(canonical(this.dir), this.protectedRoots());
		const left = [...this.excluded(), ...scan.excludes, ...nestedOut(scan.nested), ...this.heldOut()];
		const status = await git(["status", "--porcelain", "-z", "--no-renames", "--untracked-files=all", "--ignore-submodules=all", "--", ".", ...left]);
		const wanted = new Set(paths);
		// "XY path": Y is the folder against the index, which holds the last commit.
		return status
			.split("\0")
			.filter((entry) => entry !== "" && entry[1] !== " " && entry[1] !== "D" && wanted.has(entry.slice(3)))
			.map((entry) => entry.slice(3));
	}

	/**
	 * Whether a pull leaves `path` as it is here, whatever the other machine did to it: where the agent may not write, in
	 * a repository of its own (as the disk says now, whatever the scan found), or holding this machine's only copy.
	 */
	private async leftHere(git: Git, path: string, added: boolean, sha: string): Promise<boolean> {
		if (this.access.check(join(this.dir, path), "write") !== undefined || repoAt(this.dir, join(this.dir, path)) !== undefined) return true;
		// Changed here and taken by no commit: the repo keeps the other's version. (A path added there is clash's.)
		return !added && (await this.onlyCopyHere(git, path, sha));
	}

	/**
	 * Whether `path` here is a plain file no commit takes (too large for the repo, a video, in a skipped folder) and not
	 * the blob `sha`: changed here, and in no history.
	 */
	private async onlyCopyHere(git: Git, path: string, sha: string): Promise<boolean> {
		// Under a file here, nothing is at the path (and lstat would throw, failing this and every later sync).
		if (this.blocker(path) !== undefined) return false;
		const stat = lstatSync(join(this.dir, path), { throwIfNoEntry: false });
		if (!stat?.isFile()) return false;
		if (stat.size <= MAX_NOTE_BYTES && !isVideo(path) && !path.split("/").slice(0, -1).some((folder) => SKIPPED_DIRS.has(folder))) return false;
		return (await git(["hash-object", "--no-filters", "--", join(this.dir, path)])).trim() !== sha;
	}

	/**
	 * `excludes` for a `git add`, without the literal ones naming a path git ignores here: `add` fails on any pathspec,
	 * an exclude one too, that names an ignored path, and it would not add an ignored file anyway (unstageWhere and
	 * unstage catch a tracked one).
	 */
	private async addable(git: Git, excludes: readonly string[]): Promise<string[]> {
		const prefix = ":(top,literal,exclude)";
		const literal = excludes.filter((spec) => spec.startsWith(prefix)).map((spec) => spec.slice(prefix.length));
		if (literal.length === 0) return [...excludes];
		const ignored = new Set((await git(["check-ignore", "--no-index", "-z", "--stdin"], { codes: [1], input: literal.map((path) => `${path}\0`).join("") })).split("\0").filter(Boolean));
		return excludes.filter((spec) => !(spec.startsWith(prefix) && ignored.has(spec.slice(prefix.length))));
	}

	/** Put every staged path `refused` picks back to HEAD's version in the index (out of it, with no HEAD yet). */
	private async unstageWhere(git: Git, refused: (path: string) => boolean): Promise<void> {
		const staged = (await git(["diff", "--cached", "--name-only", "-z", "--no-renames"])).split("\0").filter(Boolean).filter(refused);
		if (staged.length === 0) return;
		const hasHead = (await git(["rev-parse", "--verify", "--quiet", "HEAD"], { codes: [1] })).trim() !== "";
		for (let i = 0; i < staged.length; i += 200) {
			const paths = staged.slice(i, i + 200).map((path) => `:(top,literal)${path}`);
			await git(hasHead ? ["reset", "--quiet", "--no-refresh", "--", ...paths] : ["rm", "--cached", "--force", "--quiet", "--", ...paths]);
		}
	}

	/** The nearest path above `path` (relative) that is not a folder here (a file, a symlink); none if all are folders. */
	private blocker(path: string): string | undefined {
		const parts = path.split("/");
		for (let i = 1; i < parts.length; i++) {
			const above = parts.slice(0, i).join("/");
			const stat = lstatSync(join(this.dir, above), { throwIfNoEntry: false });
			if (stat === undefined) return undefined;
			if (!stat.isDirectory()) return above;
		}
		return undefined;
	}

	/**
	 * What of this machine's a write of the repo's `path` would replace, if anything: a file above it, a folder at it
	 * (unless the repo has a gitlink there, which git writes as a folder), or, for a path `added` since the last commit
	 * here, a file at it the repo never had from this machine.
	 */
	private clash(path: string, gitlink: boolean, added: boolean): Hold | undefined {
		const blocker = this.blocker(path);
		if (blocker !== undefined) return { path, gitlink, root: blocker, why: `another machine has this in a folder, where this machine has the file ${blocker}` };
		const stat = lstatSync(join(this.dir, path), { throwIfNoEntry: false });
		if (stat === undefined) return undefined;
		if (stat.isDirectory()) return gitlink ? undefined : { path, gitlink, root: path, why: "another machine has a file here, and this machine a folder" };
		if (added || gitlink) return { path, gitlink, root: path, why: "another machine added this, where this machine has a file of its own the repo leaves out (ignored, too large, or the same name in other case)" };
		return undefined;
	}

	/** The paths held back by earlier pulls, as recorded (checkout). */
	private saved(): Held[] {
		const file = join(this.gitDir, HELD_FILE);
		if (!existsSync(file)) return [];
		// Unreadable is a failure, not "nothing held": the next add would commit held paths as deleted.
		return (JSON.parse(readFileSync(file, "utf8")) as Held[]).map(({ path, gitlink }) => ({ path, gitlink }));
	}

	private save(holds: readonly Held[]): void {
		const file = join(this.gitDir, HELD_FILE);
		const kept = holds.map(({ path, gitlink }) => ({ path, gitlink }));
		if (kept.length === 0) {
			rmSync(file, { force: true });
			return;
		}
		writeFileSync(`${file}.tmp`, JSON.stringify(kept));
		renameSync(`${file}.tmp`, file);
	}

	/** The held paths, each with what still clashes there; without git, so a held path stays held until a sync settles it. */
	private holds(): Hold[] {
		return this.saved().map((entry) => this.clash(entry.path, entry.gitlink, true) ?? { ...entry, root: "", why: "" });
	}

	/** Pathspecs leaving out what is held: the path the repo has, and what of this machine's is in its way. */
	private heldOut(): string[] {
		const paths = new Set(this.holds().filter((hold) => hold.root !== "").flatMap((hold) => [hold.path, hold.root]));
		return [...paths].map((path) => `:(top,literal,exclude)${path}`);
	}

	/**
	 * After the adds, put what is held back to HEAD's version in the index, so the commit keeps the other machine's.
	 * (Not left out of the add by pathspec: `add` fails when any pathspec, an exclude one too, reaches a path git ignores.)
	 */
	private async unstageHeld(git: Git, holds: readonly Hold[]): Promise<void> {
		// Never an empty root: as a pathspec it names everything, and the whole commit would be taken back.
		const paths = [...new Set(holds.flatMap((hold) => [hold.path, hold.root]).filter((path) => path !== ""))];
		// --no-refresh: no comparing folders afterwards (a held folder may be a repository of its own: a gitlink's compare looks inside).
		for (let i = 0; i < paths.length; i += 200) await git(["reset", "--quiet", "--no-refresh", "--", ...paths.slice(i, i + 200).map((path) => `:(top,literal)${path}`)]);
	}

	/**
	 * Before a commit: a held path where nothing of this machine's is left gets the repo's version written (so it is not
	 * committed as deleted), and one whose file here now matches the repo's is in step; both stop being held. Returns
	 * the paths still held.
	 */
	private async settleHolds(git: Git): Promise<Hold[]> {
		const holds = this.holds();
		const kept: Hold[] = [];
		for (const hold of holds) {
			// The entry it was held for is gone from the repo (taken out by a newer rule, say): nothing to hold any more.
			if ((await git(["rev-parse", "--verify", "--quiet", `HEAD:${hold.path}`], { codes: [1] })).trim() === "") continue;
			if (repoAt(this.dir, join(this.dir, hold.path)) !== undefined) {
				kept.push(hold);
				continue;
			}
			if (hold.root === "") {
				const head = (await git(["rev-parse", "--verify", "--quiet", `HEAD:${hold.path}`], { codes: [1] })).trim();
				if (head !== "" && this.access.check(join(this.dir, hold.path), "write") === undefined) await git(["checkout", "--quiet", "HEAD", "--", `:(top,literal)${hold.path}`]);
			} else if (!(hold.root === hold.path && (await this.matchesHead(git, hold.path)))) kept.push(hold);
		}
		// After the writes: a sync stopped before this finds them written, and in step, next time.
		if (kept.length !== holds.length) this.save(kept);
		return kept;
	}

	/** Whether `path` here is a plain file with the content HEAD has there (read without filters, and never through a symlink). */
	private async matchesHead(git: Git, path: string): Promise<boolean> {
		const stat = lstatSync(join(this.dir, path), { throwIfNoEntry: false });
		if (!stat?.isFile() || stat.size > MAX_NOTE_BYTES) return false;
		const head = (await git(["rev-parse", "--verify", "--quiet", `HEAD:${path}`], { codes: [1] })).trim();
		return head !== "" && (await git(["hash-object", "--no-filters", "--", join(this.dir, path)])).trim() === head;
	}

	/**
	 * Take every gitlink out of the index, leaving its folder alone, and return their paths. A gitlink is what `git add`
	 * records for a folder that is a git repository of its own. Such a folder is never synced, and the agent can give it
	 * config of its own (a clean filter, core.sshCommand): with a gitlink in the index, `git add` over it, a plain `git
	 * status` or `git diff`, and `git fetch` would run git inside it with that config, as the runner, outside the
	 * sandbox. A first `add` over such a folder only records the gitlink, running nothing there; so with none in the
	 * index when `add` runs (this runs just before and after each one, and after a pull), nothing ever does. Every status
	 * and diff passes --ignore-submodules=all too, fetch and push never recurse, nothing fetches lazily (git()), and `rm
	 * --cached` passes --force (unstage). This also takes out gitlinks an older runner committed, here or elsewhere: the
	 * next commit removes them from the repo. Neither `ls-files --stage` nor `update-index --force-remove` looks inside
	 * one, nor reads `.gitmodules`. A failure throws, failing the sync.
	 */
	private async dropGitlinks(git: Git): Promise<string[]> {
		const links = (await git(["ls-files", "--stage", "-z"]))
			.split("\0")
			.filter((entry) => entry.startsWith("160000 "))
			.map((entry) => entry.slice(entry.indexOf("\t") + 1));
		if (links.length > 0) await git(["update-index", "--force-remove", "-z", "--stdin"], { input: links.map((path) => `${path}\0`).join("") });
		return links;
	}

	/** Whether the notes folder differs from the last commit; a cheap local check, no credentials needed. */
	private async hasChanges(excluded: string[]): Promise<boolean> {
		if (!existsSync(this.gitDir)) return existsSync(this.dir);
		// Never into a gitlink: its repository's own config would run (dropGitlinks).
		const status = await this.git(undefined)(["status", "--porcelain", "--ignore-submodules=all", "--untracked-files=all", "--", ".", ...excluded]);
		return status.trim() !== "";
	}

	/** The user's global ignore file, so notes sync skips what their other repos skip (`.DS_Store`, ...). */
	private excludesFile: string | undefined | null = null;

	/** git against the notes work tree and the protected git dir, authenticated and authored through the environment. */
	private git(credentials: Credentials | undefined): Git {
		const token = credentials?.token ?? "";
		if (this.excludesFile === null) {
			try {
				this.excludesFile = execFileSync("git", ["config", "--global", "--path", "core.excludesFile"], { encoding: "utf8" }).trim() || undefined;
			} catch {
				this.excludesFile = undefined; // not set
			}
		}
		// Config through the environment: the token never appears in arguments or on disk. The user's global and system
		// config do not apply: the agent's commands may be able to write them (a grant of ~, or a tool path), and a filter
		// or helper named there would run here, outside the sandbox. Only the ignore file is carried over.
		const config: [string, string][] = [
			["core.hooksPath", "/dev/null"],
			["commit.gpgSign", "false"],
			["core.fsmonitor", "false"],
			// Never into a gitlink: a fetch recursing into a populated one runs that repository's own config (core.sshCommand,
			// say), and beats a `.gitmodules` asking for it (dropGitlinks).
			["fetch.recurseSubmodules", "false"],
			["submodule.recurse", "false"],
			["push.recurseSubmodules", "no"],
			["http.extraHeader", credentials ? `Authorization: Bearer ${credentials.token}` : ""],
			...LOW_SPEED,
			...(this.excludesFile !== undefined ? [["core.excludesFile", this.excludesFile] as [string, string]] : []),
		];
		const env: NodeJS.ProcessEnv = {
			...process.env,
			GIT_DIR: this.gitDir,
			GIT_WORK_TREE: this.dir,
			GIT_TERMINAL_PROMPT: "0",
			// Merging a gitlink changed on both sides opens the repository at its path; one that is a partial clone would
			// fetch the commits it lacks, with its own config (core.sshCommand, say). Missing objects stay missing instead.
			GIT_NO_LAZY_FETCH: "1",
			...(credentials && {
				GIT_AUTHOR_NAME: credentials.author.name,
				GIT_AUTHOR_EMAIL: credentials.author.email,
				GIT_COMMITTER_NAME: credentials.author.name,
				GIT_COMMITTER_EMAIL: credentials.author.email,
			}),
			GIT_CONFIG_GLOBAL: "/dev/null",
			GIT_CONFIG_NOSYSTEM: "1",
			GIT_CONFIG_COUNT: String(config.length),
			...Object.fromEntries(config.flatMap(([key, value], i) => [[`GIT_CONFIG_KEY_${i}`, key], [`GIT_CONFIG_VALUE_${i}`, value]])),
		};
		return (args, options) =>
			new Promise((resolve, reject) => {
				const limit = NETWORK_COMMANDS.has(args[0]) ? gitTiming.networkMs : TREE_COMMANDS.has(args[0]) ? gitTiming.treeMs : gitTiming.localMs;
				// A group of its own, so a timeout stops the helpers a fetch or push runs (git-remote-https) with it.
				const child = spawn("git", args, { cwd: options?.cwd ?? this.dir, env: options?.env ? { ...env, ...options.env } : env, detached: true, stdio: [options?.input === undefined ? "ignore" : "pipe", "pipe", "pipe"] });
				// A git that exits before reading it all fails by its exit code; the broken pipe alone must not throw.
				child.stdin?.on("error", () => {});
				if (options?.input !== undefined) child.stdin?.end(options.input);
				const stdout: Buffer[] = [];
				const stderr: Buffer[] = [];
				let outBytes = 0;
				let errBytes = 0;
				let stopped: string | undefined;
				let kill: ReturnType<typeof setTimeout> | undefined;
				/** Signal the whole group; false once nothing in it is left. */
				const signal = (name: NodeJS.Signals | 0): boolean => {
					try {
						if (child.pid !== undefined) process.kill(-child.pid, name);
						return true;
					} catch {
						return false;
					}
				};
				const stop = (why: string) => {
					if (stopped !== undefined) return;
					stopped = why;
					// SIGTERM first: git removes its lock files on it, so the next sync finds the repo as it was.
					signal("SIGTERM");
					kill = setTimeout(() => signal("SIGKILL"), gitTiming.killGraceMs);
					kill.unref();
				};
				// Once git and every helper of its group are gone, nothing is left to kill (and its number may be reused).
				child.on("close", () => kill !== undefined && !signal(0) && clearTimeout(kill));
				const timer = setTimeout(() => stop(`timed out after ${limit / 1000} s; stopped`), limit);
				child.stdout!.on("data", (chunk: Buffer) => {
					outBytes += chunk.length;
					if (outBytes > 16 * 1024 * 1024) stop("more output than expected; stopped");
					else stdout.push(chunk);
				});
				child.stderr!.on("data", (chunk: Buffer) => {
					if (errBytes < 64 * 1024) stderr.push(chunk);
					errBytes += chunk.length;
				});
				const fail = (message: string) => reject(new Error(`git ${args[0]}: ${(token ? redact(message, token) : message).trim()}`));
				const finish = (code: number | null, killedBy: NodeJS.Signals | null) => {
					clearTimeout(timer);
					// The SIGKILL still comes for any helper that outlives git (one stalled in the network, say), unless the group is gone.
					if (stopped !== undefined) {
						if (!signal(0)) clearTimeout(kill);
						return fail(stopped);
					}
					// Some commands answer with an exit code (1: "no", or "merged with conflicts"); those count as output.
					if (code === 0 || (code !== null && options?.codes?.includes(code))) return resolve(Buffer.concat(stdout).toString("utf8"));
					fail(Buffer.concat(stderr).toString("utf8") || `exited with ${code ?? killedBy}`);
				};
				child.on("error", (error) => {
					clearTimeout(timer);
					fail(error.message);
				});
				// A stopped git settles as soon as it exits, not once every helper holding its pipes has gone too.
				child.on("exit", (code, killedBy) => stopped !== undefined && finish(code, killedBy));
				child.on("close", finish);
			});
	}
}

/** Pathspecs leaving the repositories of their own `roots` out of a status or a listing (for an `add`, through addable). */
function nestedOut(roots: readonly string[]): string[] {
	return roots.map((root) => `:(top,literal,exclude)${root}`);
}

/** Where the workspace repo's side of a note changed on both machines is kept: `notes/a (conflict 1a2b3c4d).md`. */
function conflictCopy(path: string, sha: string): string {
	const slash = path.lastIndexOf("/");
	const name = path.slice(slash + 1);
	const dot = name.lastIndexOf(".");
	const tag = ` (conflict ${sha.slice(0, 8)})`;
	return `${path.slice(0, slash + 1)}${dot > 0 ? `${name.slice(0, dot)}${tag}${name.slice(dot)}` : `${name}${tag}`}`;
}

/** A plain message like the user's own: "Add groceries.md", "Update 3 files". */
export function commitMessage(nameStatus: string): string {
	const changes = nameStatus.split("\n").map((line) => line.split("\t"));
	if (changes.length === 1) {
		const [status, path] = changes[0];
		const verb = status.startsWith("A") ? "Add" : status.startsWith("D") ? "Delete" : "Update";
		return `${verb} ${basename(path)}`;
	}
	return `Update ${changes.length} files`;
}

/** Where this machine's side of a conflicted prompt file is kept: `pi-term/USER (conflict from studio).md`. */
export function conflictCopyFrom(path: string, machine: string): string {
	const name = basename(path);
	const ext = extname(name);
	const label = machine.replace(/[/\\\0-\x1f]/g, "-");
	return `${path.slice(0, path.length - name.length)}${name.slice(0, name.length - ext.length)} (conflict from ${label})${ext}`;
}

function redact(text: string, token: string): string {
	let out = text.replaceAll(token, "<token>");
	for (const piece of token.split(/[^A-Za-z0-9_]+/)) if (piece.length >= 8) out = out.replaceAll(piece, "<token>");
	return out;
}
