import { execFile, execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, rmdirSync, rmSync } from "node:fs";
import { hostname } from "node:os";
import { basename, dirname, extname, join, relative } from "node:path";
import { type FromRunner, INSTRUCTIONS_FILE, type NotesFrame, type NotesReport, SKILLS_DIR } from "../src/runner/protocol.ts";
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

type Credentials = Omit<NotesFrame, "type" | "sync">;

/** What the sync needs from the access policy: the same rules the agent's tools follow. */
export type NotesAccess = Pick<AccessControl, "check" | "policy">;

/** `index` points git at another index file than the git dir's own. */
type Git = (args: string[], options?: { codes?: number[]; cwd?: string; index?: string }) => Promise<string>;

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
	/** This machine's name, as conflict copies show it. */
	private readonly machine: string;

	constructor(
		dir: string,
		gitDir: string,
		access: NotesAccess,
		send: (frame: FromRunner) => void,
		log: (message: string) => void,
		media?: MediaSync,
		machine: string = hostname(),
	) {
		this.dir = dir;
		this.gitDir = gitDir;
		this.access = access;
		this.send = send;
		this.log = log;
		this.media = media;
		this.machine = machine;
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
			if (mode === "local" && !this.behind && !(await this.hasChanges(excluded)) && !(await this.media?.changed(scan))) return undefined;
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

			// Videos go to R2 first, so their pointers are in this commit.
			const stored = await this.storeMedia(git, scan);
			const skipped = [...scan.skipped, ...stored.problems];
			// Protected paths are left out: their local files are never staged (a note committed before its rule existed
			// keeps the repo's version). So are videos and skipped files.
			await git(["add", "--all", "--", ".", ...excluded]);
			// Pointers are staged even where an ignore rule covers them: a video stored in R2 without its pointer in the
			// repo would be lost with this machine.
			if (existsSync(join(this.dir, POINTERS)) || (await git(["ls-files", "--", `:(top,literal)${POINTERS}`])).trim() !== "") {
				await git(["add", "--all", "--force", "--", `:(top,literal)${POINTERS}`, ...this.excluded()]);
			}
			// Then what must not be committed is taken back out: unusable pointers, and anything that got past the rules
			// (a video or a large file that appeared since the scan).
			skipped.push(...(await this.unstage(git, stored.unusable)));
			const staged = (await git(["diff", "--cached", "--name-status"])).trim();
			if (staged) await git(["commit", "--quiet", "--message", commitMessage(staged)]);

			await git(["fetch", "--quiet", "origin"]);
			const remoteHead = (await git(["rev-parse", "--verify", "--quiet", "refs/remotes/origin/main"], { codes: [1] })).trim();
			const localHead = (await git(["rev-parse", "--verify", "--quiet", "HEAD"], { codes: [1] })).trim();
			let conflicts: string[] = [];
			let copies: { path: string; copy: string }[] = [];
			if (remoteHead && remoteHead !== localHead && !(localHead && (await this.isAncestor(git, remoteHead, localHead)))) {
				let target = remoteHead;
				if (localHead && !(await this.isAncestor(git, localHead, remoteHead))) {
					// Merged without touching the folder; conflicting notes get both sides between markers, for the user (but
					// instructions and skills, which keepRemote settles without markers).
					const out = await git(["merge-tree", "--write-tree", "--name-only", "--no-messages", "--allow-unrelated-histories", localHead, remoteHead], { codes: [1] });
					const [merged, ...conflicted] = out.split("\n").filter(Boolean);
					const resolved = await this.keepRemote(git, merged, [...new Set(conflicted)], localHead, remoteHead);
					copies = resolved.copies;
					conflicts = [...new Set(conflicted)].filter((path) => !copies.some((c) => c.path === path));
					const tree = resolved.tree;
					target = (await git(["commit-tree", tree, "-p", localHead, "-p", remoteHead, "-m", "Merge workspace"])).trim();
				}
				await this.checkout(git, localHead, target);
			}
			if (this.media !== undefined) {
				const materialized = await this.media.materialize();
				skipped.push(...materialized.problems);
				// A video edited on two machines left its pointer conflicted: the next sync settles it.
				if (materialized.conflicted) this.touched();
			}

			const head = (await git(["rev-parse", "--verify", "--quiet", "HEAD"], { codes: [1] })).trim();
			const pushed = head !== "" && head !== remoteHead;
			if (pushed) await git(["push", "--quiet", "origin", "HEAD:refs/heads/main"]);
			return report({ pushed, conflicts, ...(copies.length > 0 && { copies }), ...(skipped.length > 0 && { skipped }) });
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
			.filter((path) => path !== "" && !existsSync(join(this.dir, path)) && this.access.check(join(this.dir, path), "write") === undefined);
		// Until the restore finishes, the folder is not recorded as synced: one interrupted is done again next time, rather
		// than its folder (made already) taken for one in step, and the files not yet restored committed as deleted.
		await git(["config", "--local", "--unset-all", WORKTREE_KEY], { codes: [5] });
		this.log(`workspace sync: ${this.dir} is ${missing ? "new" : synced ? `not ${synced}, the folder last synced` : "not yet recorded"}; restoring ${absent.length} files from the repo`);
		for (let i = 0; i < absent.length; i += 200) await git(["checkout", "--quiet", "HEAD", "--", ...absent.slice(i, i + 200).map((path) => `:(top,literal)${path}`)]);
		this.media?.forget();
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
			await git(["read-tree", tree], { index });
			for (const path of prompted) {
				const [ours, theirs] = [await blob(local, path), await blob(remote, path)];
				if (ours === undefined || theirs === undefined) continue;
				let copy = conflictCopy(path, this.machine);
				for (let n = 2; await blob(tree, copy); n++) copy = conflictCopy(path, `${this.machine} ${n}`);
				await git(["update-index", "--add", "--cacheinfo", `${theirs.mode},${theirs.sha},${path}`], { index });
				await git(["update-index", "--add", "--cacheinfo", `${ours.mode},${ours.sha},${copy}`], { index });
				this.log(`workspace sync: ${path} conflicted; kept the other machine's version, this one's is in ${copy}`);
				copies.push({ path, copy });
			}
			return { tree: (await git(["write-tree"], { index })).trim(), copies };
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
		if (await this.hasChanges([...this.excluded(), ...scan.excludes])) return true;
		if (this.media === undefined) return false;
		if (await this.media.changed(scan)) return true;
		// Pointers are left out of the status above; any usable one not committed as it is means a video could be lost.
		const pointers = await this.media.pointers();
		const git = this.git(undefined);
		if (!existsSync(this.gitDir)) return pointers.valid.size > 0;
		const untracked = new Set((await git(["ls-files", "--others", "-z", "--", `:(top,literal)${POINTERS}`])).split("\0").filter(Boolean));
		const modified = (await git(["diff", "--name-only", "-z", "HEAD", "--", `:(top,literal)${POINTERS}`], { codes: [128] })).split("\0").filter(Boolean);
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
			await git(hasHead ? ["reset", "--quiet", "--", ...paths] : ["rm", "--cached", "--quiet", "--", ...paths]);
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
			await git(["rm", "--cached", "--quiet", "--ignore-unmatch", "--", ...tracked.slice(i, i + 200).map((path) => `:(top,literal)${path}`)]);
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
	 */
	private async checkout(git: Git, from: string, to: string): Promise<void> {
		const base = from || (await git(["hash-object", "-t", "tree", "/dev/null"])).trim(); // nothing yet: the empty tree
		const fields = (await git(["diff-tree", "-r", "-z", "--no-renames", "--name-status", base, to])).split("\0");
		const update: string[] = [];
		const removed: string[] = [];
		// A video the repo stops tracking because it moved to R2 stays: its pointer is in the new commit.
		const pointed = new Set((await git(["ls-tree", "-r", "-z", "--name-only", to, "--", POINTERS])).split("\0").filter(Boolean));
		for (let i = 0; i + 1 < fields.length; i += 2) {
			const [status, path] = [fields[i], fields[i + 1]];
			if (this.access.check(join(this.dir, path), "write") !== undefined) continue;
			if (status === "D" && isVideo(path) && pointed.has(`${POINTERS}/${path}.json`)) continue;
			(status === "D" ? removed : update).push(path);
		}
		for (let i = 0; i < update.length; i += 200) await git(["checkout", "--quiet", to, "--", ...update.slice(i, i + 200).map((path) => `:(top,literal)${path}`)]);
		for (const path of removed) {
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
		await git(["update-ref", "HEAD", to]);
		await git(["read-tree", to]);
		await git(["update-index", "-q", "--refresh"], { codes: [1] });
	}

	/** Whether the notes folder differs from the last commit; a cheap local check, no credentials needed. */
	private async hasChanges(excluded: string[]): Promise<boolean> {
		if (!existsSync(this.gitDir)) return existsSync(this.dir);
		const status = await this.git(undefined)(["status", "--porcelain", "--untracked-files=all", "--", ".", ...excluded]);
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
			["http.extraHeader", credentials ? `Authorization: Bearer ${credentials.token}` : ""],
			...(this.excludesFile !== undefined ? [["core.excludesFile", this.excludesFile] as [string, string]] : []),
		];
		const env: NodeJS.ProcessEnv = {
			...process.env,
			GIT_DIR: this.gitDir,
			GIT_WORK_TREE: this.dir,
			GIT_TERMINAL_PROMPT: "0",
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
				const withIndex = options?.index !== undefined ? { ...env, GIT_INDEX_FILE: options.index } : env;
				execFile("git", args, { cwd: options?.cwd ?? this.dir, env: withIndex, maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
					// Some commands answer with an exit code (1: "no", or "merged with conflicts"); those count as output.
					if (error && !(typeof error.code === "number" && options?.codes?.includes(error.code))) {
						reject(new Error(`git ${args[0]}: ${(token ? redact(stderr || error.message, token) : stderr || error.message).trim()}`));
					} else resolve(stdout);
				});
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

/** Where this machine's side of a conflicted prompt file is kept: `pi-term/USER (conflict from studio).md`. */
export function conflictCopy(path: string, machine: string): string {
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
