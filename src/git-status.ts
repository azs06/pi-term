import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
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
	readonly branch?: string;
	readonly upstream?: string;
	readonly ahead: number;
	readonly behind: number;
	readonly changes: readonly RepoChange[];
	/** More files changed than are listed. */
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
	let ahead = 0;
	let behind = 0;
	const changes: RepoChange[] = [];
	let more = false;
	const add = (change: RepoChange) => {
		if (changes.length < MAX_CHANGES) changes.push(change);
		else more = true;
	};
	for (const line of text.split("\n")) {
		if (line.startsWith("# branch.head ")) branch = line.slice("# branch.head ".length);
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
	return { path, branch: branch === "(detached)" ? undefined : branch, upstream, ahead, behind, changes, more };
}

const quote = (path: string) => `'${path.replaceAll("'", `'\\''`)}'`;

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
		const command = `cd ${quote(absolute(folder.path))} 2>/dev/null && top=$(git rev-parse --show-toplevel 2>/dev/null) && echo "# toplevel $top" && git --no-optional-locks status --porcelain=v2 --branch --untracked-files=normal 2>/dev/null | head -n ${MAX_CHANGES + 20}`;
		const result = await env.exec(
			command,
			{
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
