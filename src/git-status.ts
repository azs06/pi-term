import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { githubRepo } from "./github/prs.ts";
import type { RemoteExecutionEnv } from "./runner/remote-env.ts";

/**
 * The git state of the repos in the agent's folders, for the chat's git bar: branch, ahead/behind, and changed files.
 * It runs `git status` on the connected machine through the runner's sandboxed shell, so it sees exactly what the
 * agent may see, and never writes (no optional locks, so not even the index is refreshed).
 */

export type RepoChange = { readonly code: string; readonly path: string };

export type RepoStatus = {
	/** The repo's top folder, as the agent would write it (`~/…` under the home folder). */
	readonly path: string;
	/** "owner/name" when its origin is on GitHub: the agent's PRs are matched to it. */
	readonly github?: string;
	readonly branch?: string;
	readonly upstream?: string;
	readonly ahead: number;
	readonly behind: number;
	readonly changes: readonly RepoChange[];
	readonly more: boolean;
};

/** Files listed per repo; the count beyond this is reported as `more`. */
export const MAX_CHANGES = 200;

/** `XY` from porcelain v2 as a short code: "M", "A", "D", "R", "AM"…; "?" for untracked, "U…" for conflicts. */
function code(xy: string): string {
	const short = xy.replaceAll(".", "");
	return short === "" ? "M" : short;
}

/** Parses `git status --porcelain=v2 --branch` (without -z). */
export function parseStatus(text: string, path: string): RepoStatus {
	let branch: string | undefined;
	let upstream: string | undefined;
	let github: string | undefined;
	let ahead = 0;
	let behind = 0;
	const changes: RepoChange[] = [];
	let more = false;
	const add = (change: RepoChange) => {
		if (changes.length < MAX_CHANGES) changes.push(change);
		else more = true;
	};
	for (const line of text.split("\n")) {
		if (line.startsWith("# origin ")) github = githubRepo(line.slice("# origin ".length));
		else if (line.startsWith("# branch.head ")) branch = line.slice("# branch.head ".length);
		else if (line.startsWith("# branch.upstream ")) upstream = line.slice("# branch.upstream ".length);
		else if (line.startsWith("# branch.ab ")) {
			const [, a, b] = /^# branch\.ab \+(\d+) -(\d+)/.exec(line) ?? [];
			ahead = Number(a ?? 0);
			behind = Number(b ?? 0);
		} else if (line.startsWith("1 ")) add({ code: code(line.slice(2, 4)), path: line.split(" ").slice(8).join(" ") });
		else if (line.startsWith("2 ")) add({ code: code(line.slice(2, 4)), path: line.split(" ").slice(9).join(" ").split("\t")[0] });
		else if (line.startsWith("u ")) add({ code: `U${code(line.slice(2, 4))}`.slice(0, 3), path: line.split(" ").slice(10).join(" ") });
		else if (line.startsWith("? ")) add({ code: "?", path: line.slice(2) });
	}
	return { path, ...(github === undefined ? {} : { github }), branch: branch === "(detached)" ? undefined : branch, upstream, ahead, behind, changes, more };
}

/**
 * The status of every repo the folders lie in (each repo once). A folder that is not in a repo, is missing, or cannot
 * be read is left out.
 */
export async function repoStatuses(
	env: Pick<RemoteExecutionEnv, "exec">,
	folders: readonly { readonly path: string }[],
	home: string | undefined,
): Promise<RepoStatus[]> {
	const absolute = (path: string) => (home !== undefined && (path === "~" || path.startsWith("~/")) ? `${home}${path.slice(1)}` : path);
	const shown = (path: string) => (home !== undefined && (path === home || path.startsWith(`${home}/`)) ? `~${path.slice(home.length)}` : path);
	const seen = new Set<string>();
	const repos: RepoStatus[] = [];
	for (const folder of folders.slice(0, 32)) {
		let output = "";
		const command = `top=$(git rev-parse --show-toplevel 2>/dev/null) && echo "# toplevel $top" && echo "# origin $(git config --get remote.origin.url)" && git --no-optional-locks status --porcelain=v2 --branch --untracked-files=all 2>/dev/null | head -n ${MAX_CHANGES + 20}`;
		const result = await env.exec(
			command,
			{
				// The runner runs commands only from a granted folder, so each starts in its own.
				cwd: absolute(folder.path),
				timeout: 10,
				onOutput: (text) => {
					if (output.length < 256 * 1024) output += text;
				},
			},
			BACKGROUND_CONTEXT,
		);
		if (!result.ok || result.value.exitCode !== 0) continue;
		const top = /^# toplevel (.+)$/m.exec(output)?.[1];
		if (top === undefined || seen.has(top)) continue;
		seen.add(top);
		// `head` keeps more lines than the parser lists, so a cut list is still reported as `more`.
		repos.push(parseStatus(output, shown(top)));
	}
	return repos;
}

/** The longest diff shown; longer ones are cut with a note. */
export const MAX_DIFF_BYTES = 200_000;

const quote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

/**
 * One changed file's diff against HEAD (an untracked file shows as all added), read-only through the runner's shell.
 * `repo` is the repo's path as the git bar shows it; `file` is relative to it. Undefined when it can't be read.
 */
export async function repoDiff(env: Pick<RemoteExecutionEnv, "exec">, repo: string, file: string, home: string | undefined): Promise<{ diff: string; cut: boolean } | undefined> {
	if (file === "" || file.startsWith("/") || file.split("/").includes("..")) return undefined;
	const cwd = home !== undefined && (repo === "~" || repo.startsWith("~/")) ? `${home}${repo.slice(1)}` : repo;
	const f = quote(file);
	const command = `if git ls-files --error-unmatch -- ${f} >/dev/null 2>&1; then git --no-optional-locks diff --no-color --no-ext-diff HEAD -- ${f}; else git --no-optional-locks diff --no-color --no-ext-diff --no-index -- /dev/null ${f}; fi | head -c ${MAX_DIFF_BYTES + 1}; true`;
	let output = "";
	const result = await env.exec(
		command,
		{
			cwd,
			timeout: 15,
			onOutput: (text) => {
				if (output.length <= MAX_DIFF_BYTES + 1) output += text;
			},
		},
		BACKGROUND_CONTEXT,
	);
	if (!result.ok || result.value.exitCode !== 0) return undefined;
	const cut = output.length > MAX_DIFF_BYTES;
	return { diff: cut ? output.slice(0, MAX_DIFF_BYTES) : output, cut };
}

/*
 * A coding session's changes (the Changes panel): from its checkout, against where its branch left the base
 * ("branch": committed and not, as its pull request will show them) or against HEAD ("uncommitted").
 */

export type ChangeScope = "branch" | "uncommitted";

/** A changed file with its line counts; none for a binary file or an untracked one (counted when its diff is read). */
export type BranchFile = RepoChange & { readonly added?: number; readonly removed?: number };

export type BranchChanges = { readonly files: readonly BranchFile[]; readonly more: boolean };

/** Sets $from in the checkout: HEAD, or the commit its branch left `base` at (HEAD when that can't be found). */
function fromCommit(scope: ChangeScope, base: string): string {
	if (scope === "uncommitted") return "from=HEAD";
	const ref = base === "HEAD" ? "origin/HEAD" : `origin/${base}`;
	return `from=$(git merge-base HEAD ${quote(ref)} 2>/dev/null || git rev-parse HEAD)`;
}

/** Parses branchChanges' output: `N\t<added>\t<removed>\t<path>`, `S\t<status>\t<path>` and `U\t<path>` lines. */
export function parseBranchChanges(text: string): BranchChanges {
	const counts = new Map<string, { added?: number; removed?: number }>();
	const files: BranchFile[] = [];
	let more = false;
	const add = (file: BranchFile) => {
		if (files.length < MAX_CHANGES) files.push(file);
		else more = true;
	};
	const lines = text.split("\n");
	for (const line of lines) {
		const [kind, a, b, ...rest] = line.split("\t");
		// A binary file counts "-" for both.
		if (kind === "N" && rest.length > 0) counts.set(rest.join("\t"), a === "-" ? {} : { added: Number(a), removed: Number(b) });
	}
	for (const line of lines) {
		const [kind, status, ...rest] = line.split("\t");
		if (kind === "S" && status && rest.length > 0) {
			const path = rest.join("\t");
			add({ code: status.slice(0, 1), path, ...counts.get(path) });
		} else if (kind === "U" && status) add({ code: "?", path: [status, ...rest].join("\t") });
	}
	return { files, more };
}

/** The user's own folder may be on a branch of theirs: its changes aren't the session's then. A rebase has none checked out. */
const onlyOn = (branch: string | undefined): string[] => (branch === undefined ? [] : [`h=$(git symbolic-ref -q HEAD); [ -z "$h" ] || [ "$h" = ${quote(`refs/heads/${branch}`)} ] || exit 3`]);

/** The files a session's checkout (`dir`) changed in `scope`, read-only; undefined when it can't be read there, or isn't on `only`. */
export async function branchChanges(env: Pick<RemoteExecutionEnv, "exec">, dir: string, base: string, scope: ChangeScope, only?: string): Promise<BranchChanges | undefined> {
	const git = "git -c core.quotePath=false --no-optional-locks";
	const lines = MAX_CHANGES + 20;
	const command = [
		...onlyOn(only),
		fromCommit(scope, base),
		`${git} diff --no-color --no-ext-diff --no-renames --numstat "$from" | head -n ${lines} | sed 's/^/N\t/'`,
		`${git} diff --no-color --no-ext-diff --no-renames --name-status "$from" | head -n ${lines} | sed 's/^/S\t/'`,
		`${git} ls-files --others --exclude-standard | head -n ${lines} | sed 's/^/U\t/'`,
	].join("\n");
	let output = "";
	const result = await env.exec(
		command,
		{
			cwd: dir,
			timeout: 15,
			onOutput: (text) => {
				if (output.length < 512 * 1024) output += text;
			},
		},
		BACKGROUND_CONTEXT,
	);
	if (!result.ok || result.value.exitCode !== 0) return undefined;
	return parseBranchChanges(output);
}

/** One file's diff in a session's checkout, in `scope` (an untracked file shows as all added); undefined when it can't be read. */
export async function branchDiff(env: Pick<RemoteExecutionEnv, "exec">, dir: string, base: string, scope: ChangeScope, file: string, only?: string): Promise<{ diff: string; cut: boolean } | undefined> {
	if (file === "" || file.startsWith("/") || file.split("/").includes("..")) return undefined;
	const f = quote(file);
	const git = "git --no-optional-locks";
	const command = [
		...onlyOn(only),
		fromCommit(scope, base),
		`if [ -e ${f} ] && ! git ls-files --error-unmatch -- ${f} >/dev/null 2>&1; then ${git} diff --no-color --no-ext-diff --no-index -- /dev/null ${f}; else ${git} diff --no-color --no-ext-diff --no-renames "$from" -- ${f}; fi | head -c ${MAX_DIFF_BYTES + 1}; true`,
	].join("\n");
	let output = "";
	const result = await env.exec(
		command,
		{
			cwd: dir,
			timeout: 15,
			onOutput: (text) => {
				if (output.length <= MAX_DIFF_BYTES + 1) output += text;
			},
		},
		BACKGROUND_CONTEXT,
	);
	if (!result.ok || result.value.exitCode !== 0) return undefined;
	const cut = output.length > MAX_DIFF_BYTES;
	return { diff: cut ? output.slice(0, MAX_DIFF_BYTES) : output, cut };
}
