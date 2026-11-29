import type { GitHubApp } from "../github/app.ts";
import { CONTEXT_FILE_CHARS, type RepoContext } from "./projects.ts";

/**
 * What GitHub projects read through the App (src/github/app.ts), in the Worker: the repos it can reach, for the app's
 * picker, and a repo's CLAUDE.md, AGENTS.md and README, cached as the project's context when it is opened. Its api()
 * never follows a redirect (one leads to storage that must not see the token): a 3xx counts as nothing there.
 */

/** Pages of 100 read for the picker: 1,000 repos at most. */
const MAX_PAGES = 10;

export type InstallationRepo = { readonly repo: string; readonly private: boolean; readonly description: string | null; readonly pushedAt: string | null; readonly defaultBranch: string; readonly archived: boolean };

export class GitHubFailed extends Error {}

type RepoItem = { full_name?: unknown; private?: unknown; description?: unknown; pushed_at?: unknown; default_branch?: unknown; archived?: unknown };

/**
 * The repos the App is installed on, in every account it works through, most recently pushed first; `truncated` when
 * an account had more than MAX_PAGES pages.
 */
export async function listInstallationRepos(app: Pick<GitHubApp, "api"> & Partial<Pick<GitHubApp, "installations">>): Promise<{ repos: InstallationRepo[]; truncated: boolean }> {
	const repos: InstallationRepo[] = [];
	let truncated = false;
	// `/installation/repositories` names no account: each installation is asked by its own.
	const accounts: (string | undefined)[] = app.installations === undefined ? [undefined] : (await app.installations()).map((installation) => installation.account);
	for (const account of accounts) {
		for (let page = 1; page <= MAX_PAGES; page++) {
			const response = await app.api(`/installation/repositories?per_page=100&page=${page}`, account === undefined ? {} : { account });
			if (!response.ok) throw new GitHubFailed(`GitHub answered HTTP ${response.status} listing the App's repos.`);
			const items = (((await response.json()) as { repositories?: RepoItem[] }).repositories ?? []).filter((item) => typeof item.full_name === "string");
			for (const item of items) {
				repos.push({
					repo: item.full_name as string,
					private: item.private === true,
					description: typeof item.description === "string" ? item.description : null,
					pushedAt: typeof item.pushed_at === "string" ? item.pushed_at : null,
					defaultBranch: typeof item.default_branch === "string" ? item.default_branch : "main",
					archived: item.archived === true,
				});
			}
			if (items.length < 100) break;
			if (page === MAX_PAGES) truncated = true;
		}
	}
	repos.sort((a, b) => (b.pushedAt ?? "").localeCompare(a.pushedAt ?? ""));
	return { repos, truncated };
}

/** The repo as GitHub names it (`full_name`) and its default branch; undefined when the App can't reach it. */
export async function fetchRepo(app: Pick<GitHubApp, "api">, repo: string): Promise<{ repo: string; defaultBranch: string } | undefined> {
	const response = await app.api(`/repos/${repo}`);
	if (response.status === 404) return undefined;
	if (response.status >= 300 && response.status < 400) throw new GitHubFailed(`GitHub moved ${repo}: add it by its new name.`);
	if (!response.ok) throw new GitHubFailed(`GitHub answered HTTP ${response.status} reading ${repo}.`);
	const body = (await response.json()) as { full_name?: unknown; default_branch?: unknown };
	return { repo: typeof body.full_name === "string" ? body.full_name : repo, defaultBranch: typeof body.default_branch === "string" ? body.default_branch : "main" };
}

/** A contents API answer's text (base64 with line breaks), or undefined for a missing file, a redirect, or something else. */
async function contentsText(app: Pick<GitHubApp, "api">, path: string): Promise<string | undefined> {
	const response = await app.api(path);
	if (!response.ok) return undefined;
	const body = (await response.json().catch(() => ({}))) as { content?: unknown; encoding?: unknown };
	if (typeof body.content !== "string" || body.encoding !== "base64") return undefined;
	const binary = atob(body.content.replaceAll("\n", ""));
	return new TextDecoder().decode(Uint8Array.from(binary, (char) => char.charCodeAt(0)));
}

export type OpenPullRequest = {
	readonly number: number;
	readonly title: string;
	readonly url: string;
	readonly head: string;
	readonly state: "open";
	readonly updatedAt: number;
};

type PullItem = {
	number?: unknown;
	title?: unknown;
	html_url?: unknown;
	head?: { ref?: unknown };
	updated_at?: unknown;
};

/** Open pull requests in `repo` directly from GitHub (up to 100, newest updated first). */
export async function listOpenPullRequests(app: Pick<GitHubApp, "api">, repo: string): Promise<{ prs: OpenPullRequest[]; more: boolean }> {
	const response = await app.api(`/repos/${repo}/pulls?state=open&sort=updated&direction=desc&per_page=100`);
	if (!response.ok) throw new GitHubFailed(`GitHub answered HTTP ${response.status} listing pull requests in ${repo}.`);
	const items = (await response.json()) as PullItem[];
	if (!Array.isArray(items)) return { prs: [], more: false };
	const prs: OpenPullRequest[] = [];
	for (const item of items) {
		if (typeof item.number !== "number" || typeof item.title !== "string" || typeof item.html_url !== "string") continue;
		const parsed = typeof item.updated_at === "string" ? Date.parse(item.updated_at) : NaN;
		prs.push({
			number: item.number,
			title: item.title,
			url: item.html_url,
			head: typeof item.head?.ref === "string" ? item.head.ref : "",
			state: "open",
			updatedAt: Number.isFinite(parsed) ? parsed : Date.now(),
		});
	}
	return { prs, more: items.length === 100 };
}

/** The repo's context as of now: its default branch, then CLAUDE.md, AGENTS.md and README, each cut to CONTEXT_FILE_CHARS. Four requests. */
export async function fetchRepoContext(app: Pick<GitHubApp, "api">, repo: string, now = Date.now()): Promise<RepoContext> {
	let found: { defaultBranch: string } | undefined;
	try {
		found = await fetchRepo(app, repo);
	} catch (error) {
		return { files: [], cachedAt: now, error: error instanceof Error ? error.message : String(error) };
	}
	if (found === undefined) return { files: [], cachedAt: now, error: "the PiTerm App can't reach it" };
	const files: RepoContext["files"][number][] = [];
	const wanted = [
		["CLAUDE.md", `/repos/${repo}/contents/CLAUDE.md`],
		["AGENTS.md", `/repos/${repo}/contents/AGENTS.md`],
		["README", `/repos/${repo}/readme`],
	] as const;
	for (const [name, path] of wanted) {
		const text = await contentsText(app, path).catch(() => undefined);
		if (text === undefined || text.trim() === "") continue;
		files.push({ name, text: text.slice(0, CONTEXT_FILE_CHARS), cut: text.length > CONTEXT_FILE_CHARS });
	}
	return { files, defaultBranch: found.defaultBranch, cachedAt: now };
}
