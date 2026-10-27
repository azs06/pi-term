/*
 * Where pi-term's deploys stand: each commit on main gets a Workers Build (Cloudflare's Git integration), which posts a
 * check run on it, "Workers Builds: pi-term", with the build's Version ID in its summary. The Worker knows its own
 * version (the CF_VERSION_METADATA binding), so the build that is live is the one whose Version ID it runs. Read through
 * the GitHub App; nothing here needs a Cloudflare token. The pure parts come first, for the node tests.
 */

/** The GitHub App Cloudflare's Workers Builds posts its check runs as. */
export const WORKERS_BUILDS_APP = "cloudflare-workers-and-pages";
/** The Worker whose builds are pi-term's deploys (wrangler.jsonc `name`): its check run is "Workers Builds: <name>". */
export const WORKER_NAME = "pi-term";
/** The commits of main a status covers. */
export const DEPLOY_LIMIT = 5;

export type BuildState = "queued" | "in_progress" | "success" | "failed" | "cancelled" | "none";

/** One commit on main and its Workers Build. */
export type DeployBuild = {
	readonly sha: string;
	/** The commit's first line. */
	readonly title: string;
	/** The pull request a merge commit brought in. */
	readonly pr?: number;
	/** When the commit was made (ms). */
	readonly committedAt: number;
	/** "none": no Workers Build on it (yet, or ever). */
	readonly state: BuildState;
	/** When the build finished (ms). */
	readonly finishedAt?: number;
	/** The Worker version the build deployed. */
	readonly versionId?: string;
	/** The build in Cloudflare's dashboard (its log is there), else its check on GitHub. */
	readonly url?: string;
};

/** The version the Worker runs (CF_VERSION_METADATA). */
export type Running = { readonly id: string; readonly timestamp?: string };

export type DeployStatus = {
	readonly repo: string;
	/** The version this Worker runs, when it knows. */
	readonly running?: Running;
	/**
	 * The build that is live: the one whose version the Worker runs; else, when it can't tell, the newest that succeeded,
	 * with `guessed`. Undefined when none of these builds is (an older one, or a deploy by hand).
	 */
	readonly live?: DeployBuild;
	readonly guessed?: boolean;
	/** Main's newest commits, newest first. */
	readonly builds: readonly DeployBuild[];
	readonly checkedAt: number;
};

type Commit = { sha: string; parents?: { sha: string }[]; commit?: { message?: string; committer?: { date?: string } } };
type CheckRun = { name?: string; status?: string; conclusion?: string | null; completed_at?: string | null; details_url?: string | null; html_url?: string | null; app?: { slug?: string } | null; output?: { summary?: string | null } | null };

/**
 * Main's own history from its head, by first parents: a page of `commits?sha=main` also holds the commits a merge brought
 * in, which were never main's head and have no build of their own.
 */
export function firstParent(commits: readonly Commit[], limit = DEPLOY_LIMIT): Commit[] {
	const bySha = new Map(commits.map((commit) => [commit.sha, commit]));
	const chain: Commit[] = [];
	for (let at: Commit | undefined = commits[0]; at !== undefined && chain.length < limit; at = bySha.get(at.parents?.[0]?.sha ?? "")) chain.push(at);
	return chain;
}

/** The Worker's own Workers Build among a commit's check runs. */
export function workersBuild(runs: readonly CheckRun[], worker = WORKER_NAME): CheckRun | undefined {
	return runs.find((run) => run.app?.slug === WORKERS_BUILDS_APP && run.name === `Workers Builds: ${worker}`);
}

const FAILED = new Set(["failure", "timed_out", "action_required", "startup_failure"]);

function stateOf(run: CheckRun | undefined): BuildState {
	if (run === undefined) return "none";
	if (run.status === "queued" || run.status === "waiting" || run.status === "requested" || run.status === "pending") return "queued";
	if (run.status !== "completed") return "in_progress";
	if (run.conclusion === "success") return "success";
	if (FAILED.has(run.conclusion ?? "")) return "failed";
	return "cancelled";
}

const time = (value: string | null | undefined) => {
	const at = value ? Date.parse(value) : Number.NaN;
	return Number.isFinite(at) ? at : undefined;
};

/** A commit and its build, as a status lists it. */
export function buildOf(commit: Commit, run: CheckRun | undefined): DeployBuild {
	const message = commit.commit?.message ?? "";
	const [first = ""] = message.split("\n");
	const merged = /^Merge pull request #(\d+) /.exec(first);
	// A merge commit's first line names the branch; its title is the line after the blank one.
	const title = merged ? (message.split("\n").slice(1).find((line) => line.trim() !== "")?.trim() ?? first) : first;
	const state = stateOf(run);
	const finishedAt = state === "success" || state === "failed" || state === "cancelled" ? time(run?.completed_at) : undefined;
	const versionId = /Version ID:\s*([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i.exec(run?.output?.summary ?? "")?.[1];
	const url = run?.details_url || run?.html_url || undefined;
	return {
		sha: commit.sha,
		title: title.slice(0, 200),
		...(merged ? { pr: Number(merged[1]) } : {}),
		committedAt: time(commit.commit?.committer?.date) ?? 0,
		state,
		...(finishedAt === undefined ? {} : { finishedAt }),
		...(versionId === undefined ? {} : { versionId: versionId.toLowerCase() }),
		...(url === undefined ? {} : { url }),
	};
}

/** Which build is live: the one the Worker runs; else, not knowing its version, the newest success, guessed. */
export function liveOf(builds: readonly DeployBuild[], running: Running | undefined): { live?: DeployBuild; guessed?: true } {
	if (running !== undefined) {
		const live = builds.find((build) => build.versionId === running.id.toLowerCase());
		return live === undefined ? {} : { live };
	}
	const newest = builds.find((build) => build.state === "success");
	return newest === undefined ? {} : { live: newest, guessed: true };
}

const STATE_WORDS: Record<BuildState, string> = { queued: "queued", in_progress: "deploying", success: "deployed", failed: "failed", cancelled: "cancelled", none: "no build" };

const utc = (at: number) => `${new Date(at).toISOString().slice(0, 16).replace("T", " ")} UTC`;
const named = (build: DeployBuild) => `${build.sha.slice(0, 7)}${build.pr !== undefined ? ` (PR #${build.pr})` : ""} "${build.title}"`;

/** A status in words, for the agent. */
export function statusText(status: DeployStatus): string {
	const lines = [`pi-term's deploys: Workers Builds of ${status.repo} main, checked ${utc(status.checkedAt)}.`];
	if (status.live !== undefined) {
		const when = status.live.finishedAt === undefined ? "" : `, deployed ${utc(status.live.finishedAt)}`;
		lines.push(`Live: ${named(status.live)}${when}${status.live.versionId ? `, version ${status.live.versionId}` : ""}${status.guessed ? " (the newest successful build; this Worker doesn't say which version it runs)" : ""}.`);
	} else if (status.running !== undefined) {
		lines.push(`Live: version ${status.running.id}, which none of these builds deployed (an older build, or a deploy by hand).`);
	} else {
		lines.push("Live: unknown, no successful build among these.");
	}
	const newest = status.builds[0];
	if (newest !== undefined && newest !== status.live && newest.state !== "success") lines.push(`Newest commit on main: ${named(newest)}, ${STATE_WORDS[newest.state]}.`);
	lines.push("Recent, newest first:");
	for (const build of status.builds) {
		const when = build.finishedAt === undefined ? "" : ` ${utc(build.finishedAt)}`;
		lines.push(`- ${named(build)}: ${STATE_WORDS[build.state]}${when}${build.versionId ? `, version ${build.versionId}` : ""}${build.url ? ` ${build.url}` : ""}`);
	}
	if (status.builds.some((build) => build.state === "failed")) lines.push("A failed build's reason is in its log, in Cloudflare's dashboard (the link); it isn't readable from here.");
	return lines.join("\n");
}

/** What the status needs of the GitHub App. */
export type GitHubReads = { api(path: string, init?: { signal?: AbortSignal }): Promise<Response> };

async function read<T>(response: Response, what: string): Promise<T> {
	if (!response.ok) throw new Error(`${what}: GitHub answered ${response.status} ${(await response.text().catch(() => "")).slice(0, 200)}`);
	return (await response.json()) as T;
}

/** Main's newest commits and their builds, from GitHub: one request for the commits, one per commit for its checks. */
export async function deployStatus(app: GitHubReads, repo: string, running: Running | undefined, now = Date.now(), signal?: AbortSignal): Promise<DeployStatus> {
	const commits = await read<Commit[]>(await app.api(`/repos/${repo}/commits?sha=main&per_page=100`, { signal }), `reading ${repo}'s main`);
	const chain = firstParent(commits);
	const builds = await Promise.all(
		chain.map(async (commit) => {
			const { check_runs } = await read<{ check_runs: CheckRun[] }>(await app.api(`/repos/${repo}/commits/${commit.sha}/check-runs?per_page=100`, { signal }), `reading ${commit.sha.slice(0, 7)}'s checks`);
			return buildOf(commit, workersBuild(check_runs));
		}),
	);
	return { repo, ...(running === undefined ? {} : { running }), ...liveOf(builds, running), builds, checkedAt: now };
}
