import { execFile, execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative } from "node:path";
import type { FromRunner, NotesFrame, NotesReport } from "../src/runner/protocol.ts";
import { type AccessControl, canonical, within } from "./access.ts";
import { isVideo, MAX_NOTE_BYTES, type MediaSync, POINTERS, type Scan, scanNotes } from "./media.ts";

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

/** A path a pull did not write (checkout), and whether the repo has a gitlink there. */
type Held = { path: string; gitlink: boolean };
/**
 * What still clashes at a held path: `root` is what of this machine's is in the way. Both stay at HEAD's version in
 * the index meanwhile, and `why` is reported each sync. `root` is "" once nothing of this machine's is there any more.
 */
type Hold = Held & { root: string; why: string };

type Credentials = Omit<NotesFrame, "type" | "sync">;

/** What the sync needs from the access policy: the same rules the agent's tools follow. */
export type NotesAccess = Pick<AccessControl, "check" | "policy">;

type Git = (args: string[], options?: { codes?: number[]; cwd?: string; input?: string }) => Promise<string>;

/**
 * Keeps the notes folder in step with the notes repo (an Artifacts repo every machine syncs through): commits local
 * changes as the user, merges the remote (never forcing; a conflict leaves markers and is reported), and pushes.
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

	/** The notes folder (the work tree). */
	readonly dir: string;
	/** Where the git directory lives; inside the runner's protected state folder. */
	readonly gitDir: string;
	private readonly send: (frame: FromRunner) => void;
	private readonly log: (message: string) => void;
	private readonly access: NotesAccess;
	/** Videos to and from R2; without it, videos are still kept out of the repo, and reported. */
	private readonly media: MediaSync | undefined;

	constructor(dir: string, gitDir: string, access: NotesAccess, send: (frame: FromRunner) => void, log: (message: string) => void, media?: MediaSync) {
		this.dir = dir;
		this.gitDir = gitDir;
		this.access = access;
		this.send = send;
		this.log = log;
		this.media = media;
	}

	/** While connected, also pull now and then. */
	connected(): void {
		clearInterval(this.periodic);
		this.periodic = setInterval(() => void this.sync("remote"), PERIODIC_MS);
		this.periodic.unref?.();
	}

	disconnected(): void {
		clearInterval(this.periodic);
		this.periodic = undefined;
		clearTimeout(this.retry);
	}

	/** Resolves when no sync is running (or after a bounded wait), so a tool call sees freshly pulled notes. */
	ready(): Promise<void> {
		if (this.running === undefined) return Promise.resolve();
		return Promise.race([this.running, new Promise<void>((resolve) => setTimeout(resolve, SYNC_WAIT_MS).unref?.())]);
	}

	/** Credentials from the agent. `sync` starts a sync at once, so a tool call right behind it waits for it. */
	configure(frame: NotesFrame): void {
		const { type: _type, sync, flush, ...credentials } = frame;
		this.credentials = credentials;
		for (const wake of this.waiting.splice(0)) wake();
		if (flush !== undefined) void this.flush(flush);
		else if (sync) void this.sync("remote");
	}

	/** Sync now, then tell the agent whether every local note is in the repo (the cloud machine is stopped only then). */
	private async flush(id: number): Promise<void> {
		await this.sync("remote");
		let error = this.behind ? (this.lastError ?? "the last sync failed") : undefined;
		if (error === undefined && this.media !== undefined && this.media.pending > 0) error = `${this.media.pending} videos are not yet stored`;
		// What this machine has at a held path is in no repo: a stop would lose it, so this is not a clean flush.
		if (error === undefined) {
			try {
				const held = this.holds().filter((hold) => hold.root !== "");
				if (held.length > 0) error = `not synced, where another machine has something else: ${held.map((hold) => hold.path).join(", ")}`;
			} catch (caught) {
				error = caught instanceof Error ? caught.message : String(caught);
			}
		}
		if (error === undefined && (await this.pendingChanges().catch(() => true))) error = "the workspace changed during the sync";
		this.send({ type: "notes-flushed", id, ok: error === undefined, ...(error !== undefined && { error }) });
	}

	/** Something may have changed in the notes folder: commit and push it soon (no network if nothing changed). */
	touched(): void {
		clearTimeout(this.timer);
		this.timer = setTimeout(() => void this.sync("local"), DEBOUNCE_MS);
		this.timer.unref?.();
	}

	/**
	 * Run one sync now; one requested meanwhile runs afterwards. "local" only commits, and goes on to fetch, merge, and
	 * push when there was something to commit; "remote" always does.
	 */
	sync(mode: "local" | "remote" = "remote"): Promise<void> {
		if (this.running) {
			this.again = this.again === "remote" || mode === "remote" ? "remote" : "local";
			return this.running;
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
				next = this.again;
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

	private async syncOnce(mode: "local" | "remote"): Promise<NotesReport | undefined> {
		const report = (fields: Partial<NotesReport>): NotesReport => ({ type: "notes-report", ok: true, pushed: false, conflicts: [], ...fields });
		try {
			const blocked = this.access.check(this.dir, "write");
			if (blocked !== undefined) return mode === "remote" ? report({ ok: false, error: `the workspace is not synced on this machine: ${blocked}` }) : undefined;
			const scan = await scanNotes(canonical(this.dir), this.protectedRoots());
			const excluded = [...this.excluded(), ...scan.excludes];
			if (mode === "local" && !this.behind && !(await this.hasChanges([...excluded, ...this.heldOut()])) && !(await this.media?.changed(scan))) return undefined;
			const credentials = await this.credentialsNow();
			if (credentials === undefined) return report({ ok: false, error: "no workspace credentials from the agent" });
			const git = this.git(credentials);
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
			// Paths an earlier pull held back keep the repo's version while they still clash (checkout).
			let holds = await this.settleHolds(git);

			// Videos go to R2 first, so their pointers are in this commit.
			const stored = await this.storeMedia(git, scan);
			const skipped = [...scan.skipped, ...stored.problems];
			// Protected paths are left out: their local files are never staged (a note committed before its rule existed
			// keeps the repo's version). So are videos and skipped files, and the gitlinks in the index (gitlinks).
			await git(["add", "--all", "--", ".", ...(await this.addable(git, excluded)), ...(await this.gitlinks(git, holds))]);
			// Pointers are staged even where an ignore rule covers them: a video stored in R2 without its pointer in the
			// repo would be lost with this machine.
			if (existsSync(join(this.dir, POINTERS)) || (await git(["ls-files", "--", `:(top,literal)${POINTERS}`])).trim() !== "") {
				await git(["add", "--all", "--force", "--", `:(top,literal)${POINTERS}`, ...(await this.addable(git, this.excluded())), ...(await this.gitlinks(git, holds))]);
			}
			await this.unstageHeld(git, holds);
			// Whatever of a protected path the adds took anyway goes back: the disk may name its folder in another case
			// than the pathspec, or git may ignore it (addable). The access rules decide, as everywhere else.
			await this.unstageWhere(git, (path) => this.access.check(join(this.dir, path), "write") !== undefined);
			// Then what must not be committed is taken back out: unusable pointers, and anything that got past the rules
			// (a video or a large file that appeared since the scan).
			skipped.push(...(await this.unstage(git, stored.unusable)));
			const staged = (await git(["diff", "--cached", "--name-status"])).trim();
			// Only with something staged: a commit with nothing to commit prints a full status, which looks into gitlinks.
			if (staged) await git(["commit", "--quiet", "--message", commitMessage(staged)]);

			await git(["fetch", "--quiet", "origin"]);
			const remoteHead = (await git(["rev-parse", "--verify", "--quiet", "refs/remotes/origin/main"], { codes: [1] })).trim();
			const localHead = (await git(["rev-parse", "--verify", "--quiet", "HEAD"], { codes: [1] })).trim();
			let conflicts: string[] = [];
			if (remoteHead && remoteHead !== localHead && !(localHead && (await this.isAncestor(git, remoteHead, localHead)))) {
				let target = remoteHead;
				if (localHead && !(await this.isAncestor(git, localHead, remoteHead))) {
					// Merged without touching the folder; conflicting notes get both sides between markers, for the user.
					const out = await git(["merge-tree", "--write-tree", "--name-only", "--no-messages", "--allow-unrelated-histories", localHead, remoteHead], { codes: [1] });
					const [tree, ...conflicted] = out.split("\n").filter(Boolean);
					conflicts = [...new Set(conflicted)];
					target = (await git(["commit-tree", tree, "-p", localHead, "-p", remoteHead, "-m", "Merge workspace"])).trim();
				}
				holds = await this.checkout(git, localHead, target);
			}
			skipped.push(...holds.map((hold) => `${hold.path} (${hold.why}: both are kept as they are, and neither is synced until the one here is moved)`));
			if (this.media !== undefined) {
				const materialized = await this.media.materialize();
				skipped.push(...materialized.problems);
				// A video edited on two machines left its pointer conflicted: the next sync settles it.
				if (materialized.conflicted) this.touched();
			}

			const head = (await git(["rev-parse", "--verify", "--quiet", "HEAD"], { codes: [1] })).trim();
			const pushed = head !== "" && head !== remoteHead;
			if (pushed) await git(["push", "--quiet", "origin", "HEAD:refs/heads/main"]);
			return report({ pushed, conflicts, ...(skipped.length > 0 && { skipped }) });
		} catch (error) {
			return report({ ok: false, error: (error instanceof Error ? error.message : String(error)).slice(0, 500) });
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
			.filter((path) => path !== "" && !existsSync(join(this.dir, path)) && this.blocker(path) === undefined && this.access.check(join(this.dir, path), "write") === undefined);
		// Until the restore finishes, the folder is not recorded as synced: one interrupted is done again next time, rather
		// than its folder (made already) taken for one in step, and the files not yet restored committed as deleted.
		await git(["config", "--local", "--unset-all", WORKTREE_KEY], { codes: [5] });
		this.log(`workspace sync: ${this.dir} is ${missing ? "new" : synced ? `not ${synced}, the folder last synced` : "not yet recorded"}; restoring ${absent.length} files from the repo`);
		for (let i = 0; i < absent.length; i += 200) await git(["checkout", "--quiet", "HEAD", "--", ...absent.slice(i, i + 200).map((path) => `:(top,literal)${path}`)]);
		this.media?.forget();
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
		if (await this.hasChanges([...this.excluded(), ...scan.excludes, ...this.heldOut()])) return true;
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
	private async storeMedia(git: Git, scan: Scan): Promise<{ problems: string[]; unusable: Set<string> }> {
		if (this.media === undefined) {
			return { problems: [...scan.videos.keys()].map((rel) => `${rel} (a video: kept in R2, which this machine cannot reach)`), unusable: new Set() };
		}
		const { problems, unusable } = await this.media.prepare(scan);
		const pointers = (await this.media.pointers()).valid;
		const tracked = existsSync(this.gitDir) ? (await git(["ls-files", "-z"])).split("\0").filter((path) => isVideo(path) && pointers.has(path)) : [];
		for (let i = 0; i < tracked.length; i += 200) {
			// --force, so a gitlink by a video's name is not looked inside (unstage).
			await git(["rm", "--cached", "--force", "--quiet", "--ignore-unmatch", "--",...tracked.slice(i, i + 200).map((path) => `:(top,literal)${path}`)]);
		}
		return { problems, unusable };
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
	 * write: those files stay as they are. All local changes were committed first, so nothing of the user's is lost.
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
		const writes: { path: string; gitlink: boolean; added: boolean }[] = [];
		const removed: string[] = [];
		// A video the repo stops tracking because it moved to R2 stays: its pointer is in the new commit.
		const pointed = new Set((await git(["ls-tree", "-r", "-z", "--name-only", to, "--", POINTERS])).split("\0").filter(Boolean));
		for (let i = 0; i + 1 < fields.length; i += 2) {
			const [meta, path] = [fields[i], fields[i + 1]];
			const [, mode, , oldSha, status] = meta.split(" ");
			if (this.access.check(join(this.dir, path), "write") !== undefined) continue;
			if (status === "D" && isVideo(path) && pointed.has(`${POINTERS}/${path}.json`)) continue;
			// A note grown too large for the repo here is left out of every commit: the other machine's edit or deletion
			// would replace this machine's only copy. The repo keeps the other's version; the scan reports the file.
			if (status !== "A" && (await this.tooLargeHere(git, path, oldSha))) continue;
			if (status === "D") removed.push(path);
			else writes.push({ path, gitlink: mode === "160000", added: status === "A" });
		}
		const held = new Map(this.saved().map((entry) => [entry.path, entry]));
		for (const path of removed) {
			// What is at a held path is this machine's own, never the repo's: the deletion leaves it, and ends the hold.
			if (held.delete(path)) continue;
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
		await git(["update-index", "-q", "--refresh"], { codes: [1] });
		return holds.filter((hold) => hold.root !== "");
	}

	/** Whether `path` here is a plain file too large for the repo, and not the blob `sha` (so changed here). */
	private async tooLargeHere(git: Git, path: string, sha: string): Promise<boolean> {
		const stat = lstatSync(join(this.dir, path), { throwIfNoEntry: false });
		if (!stat?.isFile() || stat.size <= MAX_NOTE_BYTES) return false;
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
		const paths = [...new Set(holds.flatMap((hold) => [hold.path, hold.root]))];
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
	 * Pathspecs leaving out every gitlink in the index: the entry `git add` records for a folder that is a git repository
	 * of its own, as it always has. The agent can make such a folder in the workspace and give it config of its own (a
	 * clean filter, core.sshCommand); with a gitlink in the index, `git add` over it, a plain `git status` or `git diff`,
	 * and `git fetch` run git inside it with that config, as the runner: outside the sandbox. A first `add` over such a
	 * folder only records the gitlink, running nothing there; after that, `add` never covers it (read from the index just
	 * before each one, so a folder that became a repository since the scan is covered too), every status and diff passes
	 * --ignore-submodules=all, fetch and push never recurse and nothing fetches lazily (git()), and `rm --cached` passes
	 * --force (unstage). Nothing else the sync runs looks inside one.
	 * A gitlink whose folder is gone, or is no longer a folder, is taken out of the index instead, as `add` would have
	 * (so its deletion is committed); `update-index --force-remove` neither looks inside one nor minds `.gitmodules`.
	 * A held one (checkout) stays: what is at its path is this machine's, not a deletion.
	 * A failure throws, failing the sync before the `add`.
	 */
	private async gitlinks(git: Git, holds: readonly Hold[]): Promise<string[]> {
		const links = (await git(["ls-files", "--stage", "-z"]))
			.split("\0")
			.filter((entry) => entry.startsWith("160000 "))
			.map((entry) => entry.slice(entry.indexOf("\t") + 1));
		const held = new Set(holds.map((hold) => hold.path));
		const gone = links.filter((path) => !held.has(path) && !lstatSync(join(this.dir, path), { throwIfNoEntry: false })?.isDirectory());
		if (gone.length > 0) await git(["update-index", "--force-remove", "-z", "--stdin"], { input: gone.map((path) => `${path}\0`).join("") });
		return links.filter((path) => !gone.includes(path)).map((path) => `:(top,literal,exclude)${path}`);
	}

	/** Whether the notes folder differs from the last commit; a cheap local check, no credentials needed. */
	private async hasChanges(excluded: string[]): Promise<boolean> {
		if (!existsSync(this.gitDir)) return existsSync(this.dir);
		// Never into a gitlink: its repository's own config would run (gitlinks).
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
			// say), and beats a `.gitmodules` asking for it (gitlinks).
			["fetch.recurseSubmodules", "false"],
			["submodule.recurse", "false"],
			["push.recurseSubmodules", "no"],
			["http.extraHeader", credentials ? `Authorization: Bearer ${credentials.token}` : ""],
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
				const child = execFile("git", args, { cwd: options?.cwd ?? this.dir, env, maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
					// Some commands answer with an exit code (1: "no", or "merged with conflicts"); those count as output.
					if (error && !(typeof error.code === "number" && options?.codes?.includes(error.code))) {
						reject(new Error(`git ${args[0]}: ${(token ? redact(stderr || error.message, token) : stderr || error.message).trim()}`));
					} else resolve(stdout);
				});
				// A git that exits before reading it all fails by its exit code; the broken pipe alone must not throw.
				child.stdin?.on("error", () => {});
				if (options?.input !== undefined) child.stdin?.end(options.input);
			});
	}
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

function redact(text: string, token: string): string {
	let out = text.replaceAll(token, "<token>");
	for (const piece of token.split(/[^A-Za-z0-9_]+/)) if (piece.length >= 8) out = out.replaceAll(piece, "<token>");
	return out;
}
