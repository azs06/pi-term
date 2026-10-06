import { execFile } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { basename } from "node:path";
import type { FromRunner, NotesFrame, NotesReport } from "../src/runner/protocol.ts";

/** Writes settle for this long before a sync, so a burst of edits becomes one commit. */
const DEBOUNCE_MS = 2_000;
/** A connected machine also pulls this often, in case a nudge from another machine was missed. */
const PERIODIC_MS = 15 * 60_000;
/** Credentials are renewed this long before they expire. */
const RENEW_BEFORE_MS = 5 * 60_000;
/** A tool call waits at most this long for a sync in progress (so it sees pulled notes). */
const SYNC_WAIT_MS = 30_000;

type Credentials = Omit<NotesFrame, "type" | "sync">;

/**
 * Keeps the notes folder in step with the notes repo (an Artifacts repo every machine syncs through): commits local
 * changes as the user, merges the remote (never forcing; a conflict leaves markers and is reported), and pushes.
 *
 * The git directory lives in the runner's own protected state folder, not in the notes folder: the agent can write
 * the notes folder, and a hook or config it planted in `.git` would run with the runner's rights. Credentials stay in
 * memory and reach git only through its environment (other users can read a process's arguments, not its environment).
 */
export class NotesSync {
	private credentials: Credentials | undefined;
	private waiting: (() => void)[] = [];
	private timer: ReturnType<typeof setTimeout> | undefined;
	private running: Promise<void> | undefined;
	/** The mode of a sync requested while one ran; "remote" wins. */
	private again: "local" | "remote" | undefined;
	/** The last network sync failed, so local commits may be unpushed. */
	private behind = false;
	private periodic: ReturnType<typeof setInterval> | undefined;

	/** The notes folder (the work tree). */
	readonly dir: string;
	/** Where the git directory lives; inside the runner's protected state folder. */
	readonly gitDir: string;
	private readonly send: (frame: FromRunner) => void;
	private readonly log: (message: string) => void;

	constructor(dir: string, gitDir: string, send: (frame: FromRunner) => void, log: (message: string) => void) {
		this.dir = dir;
		this.gitDir = gitDir;
		this.send = send;
		this.log = log;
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
	}

	/** Resolves when no sync is running (or after a bounded wait), so a tool call sees freshly pulled notes. */
	ready(): Promise<void> {
		if (this.running === undefined) return Promise.resolve();
		return Promise.race([this.running, new Promise<void>((resolve) => setTimeout(resolve, SYNC_WAIT_MS).unref?.())]);
	}

	/** Credentials from the agent. `sync` starts a sync at once, so a tool call right behind it waits for it. */
	configure(frame: NotesFrame): void {
		const { type: _type, sync, ...credentials } = frame;
		this.credentials = credentials;
		for (const wake of this.waiting.splice(0)) wake();
		if (sync) void this.sync("remote");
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
					this.send(report);
					if (!report.ok) this.log(`notes sync failed: ${report.error}`);
					else if (report.conflicts.length > 0) this.log(`notes sync: conflicts in ${report.conflicts.join(", ")}`);
				}
				next = this.again;
			}
		})().finally(() => {
			this.running = undefined;
		});
		return this.running;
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
			if (mode === "local" && !this.behind && !(await this.hasChanges())) return undefined;
			const credentials = await this.credentialsNow();
			if (credentials === undefined) return report({ ok: false, error: "no notes credentials from the agent" });
			const git = this.git(credentials);
			mkdirSync(this.dir, { recursive: true });
			if (!existsSync(this.gitDir)) {
				await git(["init", "--quiet", "--initial-branch=main"]);
				await git(["remote", "add", "origin", credentials.remote]);
			} else {
				await git(["remote", "set-url", "origin", credentials.remote]);
			}

			await git(["add", "--all"]);
			const staged = (await git(["diff", "--cached", "--name-status"])).trim();
			if (staged) await git(["commit", "--quiet", "--message", commitMessage(staged)]);

			await git(["fetch", "--quiet", "origin"]);
			const remoteHead = await git(["rev-parse", "--verify", "--quiet", "refs/remotes/origin/main"]).catch(() => "");
			const localHead = await git(["rev-parse", "--verify", "--quiet", "HEAD"]).catch(() => "");
			let conflicts: string[] = [];
			if (remoteHead && !localHead) {
				// Nothing here yet: take the remote as is.
				await git(["reset", "--quiet", "--hard", "refs/remotes/origin/main"]);
			} else if (remoteHead && localHead) {
				const merged = await git(["merge", "--no-edit", "--allow-unrelated-histories", "refs/remotes/origin/main"]).then(
					() => true,
					() => false,
				);
				if (!merged) {
					conflicts = (await git(["diff", "--name-only", "--diff-filter=U"])).split("\n").filter(Boolean);
					if (conflicts.length === 0) throw new Error("merge failed without conflicts");
					// Keep both sides in the file, between markers, and finish the merge; the user resolves it.
					await git(["add", "--all"]);
					await git(["commit", "--quiet", "--no-edit"]);
				}
			}

			const head = await git(["rev-parse", "--verify", "--quiet", "HEAD"]).catch(() => "");
			const pushed = head !== "" && head.trim() !== remoteHead.trim();
			if (pushed) await git(["push", "--quiet", "origin", "HEAD:refs/heads/main"]);
			return report({ pushed, conflicts });
		} catch (error) {
			return report({ ok: false, error: (error instanceof Error ? error.message : String(error)).slice(0, 500) });
		}
	}

	/** Whether the notes folder differs from the last commit; a cheap local check, no credentials needed. */
	private async hasChanges(): Promise<boolean> {
		if (!existsSync(this.gitDir)) return existsSync(this.dir);
		const status = await this.git(undefined)(["status", "--porcelain", "--untracked-files=all"]);
		return status.trim() !== "";
	}

	/** git against the notes work tree and the protected git dir, authenticated and authored through the environment. */
	private git(credentials: Credentials | undefined): (args: string[]) => Promise<string> {
		const token = credentials?.token ?? "";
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
			// Config through the environment: the token never appears in arguments or on disk. The user's own git config
			// still applies, minus what would break or slow unattended commits (signing, fsmonitor) or run hooks.
			GIT_CONFIG_COUNT: "4",
			GIT_CONFIG_KEY_0: "core.hooksPath",
			GIT_CONFIG_VALUE_0: "/dev/null",
			GIT_CONFIG_KEY_1: "commit.gpgSign",
			GIT_CONFIG_VALUE_1: "false",
			GIT_CONFIG_KEY_2: "core.fsmonitor",
			GIT_CONFIG_VALUE_2: "false",
			GIT_CONFIG_KEY_3: "http.extraHeader",
			GIT_CONFIG_VALUE_3: credentials ? `Authorization: Bearer ${credentials.token}` : "",
		};
		return (args) =>
			new Promise((resolve, reject) => {
				execFile("git", args, { cwd: this.dir, env, maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
					if (error) reject(new Error(`git ${args[0]}: ${(token ? redact(stderr || error.message, token) : stderr || error.message).trim()}`));
					else resolve(stdout);
				});
			});
	}
}

/** A plain message like the user's own: "Add groceries.md", "Update 3 notes". */
export function commitMessage(nameStatus: string): string {
	const changes = nameStatus.split("\n").map((line) => line.split("\t"));
	if (changes.length === 1) {
		const [status, path] = changes[0];
		const verb = status.startsWith("A") ? "Add" : status.startsWith("D") ? "Delete" : "Update";
		return `${verb} ${basename(path)}`;
	}
	return `Update ${changes.length} notes`;
}

function redact(text: string, token: string): string {
	let out = text.replaceAll(token, "<token>");
	for (const piece of token.split(/[^A-Za-z0-9_]+/)) if (piece.length >= 8) out = out.replaceAll(piece, "<token>");
	return out;
}
