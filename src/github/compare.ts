import type { BranchChanges, BranchFile } from "../git-status.ts";
import { MAX_DIFF_BYTES } from "../git-status.ts";
import type { GitHubApp } from "./app.ts";

/**
 * A coding session's branch against its base on GitHub (the Changes panel, when neither machine is on): what was
 * pushed, from where the branch left the base, as its pull request shows it. GitHub lists 300 files at most.
 */

type ComparedFile = { filename: string; status: string; additions: number; deletions: number; patch?: string; previous_filename?: string };

const STATUS: Record<string, string> = { added: "A", removed: "D", modified: "M", renamed: "R", copied: "C", changed: "M", unchanged: "M" };
const COMPARE_LIMIT = 300;

export class CompareError extends Error {}

/** The compared files of `branch` against `base` ("HEAD": the repo's default branch). */
async function compared(github: Pick<GitHubApp, "api">, repo: string, base: string, branch: string): Promise<ComparedFile[]> {
	let from = base;
	if (from === "HEAD") {
		const response = await github.api(`/repos/${repo}`);
		if (!response.ok) throw new CompareError(`Could not read ${repo} on GitHub (${response.status}).`);
		from = ((await response.json()) as { default_branch?: string }).default_branch ?? "main";
	}
	const response = await github.api(`/repos/${repo}/compare/${encodeURIComponent(from)}...${encodeURIComponent(branch)}?per_page=${COMPARE_LIMIT}`);
	if (response.status === 404) throw new CompareError(`${branch} isn't on GitHub yet: the session pushes it before its turn ends.`);
	if (!response.ok) throw new CompareError(`GitHub couldn't compare ${branch} with ${from} (${response.status}).`);
	return ((await response.json()) as { files?: ComparedFile[] }).files ?? [];
}

export async function compareChanges(github: Pick<GitHubApp, "api">, repo: string, base: string, branch: string): Promise<BranchChanges> {
	const files = await compared(github, repo, base, branch);
	return {
		files: files.map((file): BranchFile => ({ code: STATUS[file.status] ?? "M", path: file.filename, added: file.additions, removed: file.deletions })),
		more: files.length >= COMPARE_LIMIT,
	};
}

/** One file's diff from the comparison, as a patch with its headers; "" when GitHub shows none (a binary or large file). */
export async function compareDiff(github: Pick<GitHubApp, "api">, repo: string, base: string, branch: string, path: string): Promise<{ diff: string; cut: boolean } | undefined> {
	const file = (await compared(github, repo, base, branch)).find((each) => each.filename === path);
	if (file === undefined) return undefined;
	if (file.patch === undefined) return { diff: "", cut: false };
	const before = file.previous_filename ?? file.filename;
	const diff = [
		`diff --git a/${before} b/${file.filename}`,
		file.status === "added" ? "--- /dev/null" : `--- a/${before}`,
		file.status === "removed" ? "+++ /dev/null" : `+++ b/${file.filename}`,
		file.patch,
		"",
	].join("\n");
	const cut = diff.length > MAX_DIFF_BYTES;
	return { diff: cut ? diff.slice(0, MAX_DIFF_BYTES) : diff, cut };
}
