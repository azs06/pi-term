import type { GitHubNotice } from "./webhook.ts";

/**
 * The pull requests the agent opened, for the sidebar's projects: each with its state, its CI, and its review. A PR is
 * recorded when github_pr opens (or finds) it, and kept current by the App's webhook deliveries (webhook.ts), which
 * name only the agent's branches; one that first shows up in a delivery is recorded then. Nothing here calls GitHub.
 */

export type TrackedPr = {
	readonly repo: string;
	readonly number: number;
	readonly title: string;
	readonly url: string;
	/** The agent's branch: CI deliveries name the branch, not always the PR. */
	readonly head: string;
	readonly state: "open" | "merged" | "closed";
	/** Checks that failed on the latest commits and have not passed since; empty when none did. */
	readonly failing: readonly string[];
	/** Some check passed on the latest commits. */
	readonly passed: boolean;
	readonly review: "none" | "approved" | "changes_requested";
	/** The user cleared it from Today's Needs attention: until a check fails or changes are requested again. */
	readonly cleared?: true;
	readonly openedAt: number;
	readonly updatedAt: number;
};

const PREFIX = "github-pr:";
/** Merged and closed PRs are kept this long, and at most this many PRs in all, newest first. */
const CLOSED_KEPT_MS = 30 * 24 * 60 * 60_000;
const MAX_KEPT = 50;

type Kv = Pick<SyncKvStorage, "get" | "put" | "delete" | "list">;

export class PullRequests {
	constructor(
		private readonly kv: Kv,
		private readonly now: () => number = Date.now,
	) {}

	/** github_pr opened this PR, or found it already open. */
	opened(pr: { repo: string; number: number; title: string; url: string; head: string }): void {
		const known = this.get(pr.repo, pr.number);
		const at = this.now();
		this.put({ failing: [], passed: false, review: "none", openedAt: at, ...known, ...pr, state: "open", updatedAt: at });
	}

	update(notice: GitHubNotice): void {
		// A CI delivery may name only the branch; one naming the PR may still lack its title (CI again), so it can't add one.
		const known = notice.pr === undefined ? this.openOn(notice.repo, notice.branch) : this.get(notice.repo, notice.pr.number);
		if (known === undefined && (notice.pr?.title === undefined || !notice.pr.url)) return;
		const at = this.now();
		const base: TrackedPr = known ?? {
			repo: notice.repo,
			number: notice.pr?.number ?? 0,
			title: notice.pr?.title ?? "",
			url: notice.pr?.url ?? "",
			head: notice.branch,
			state: "open",
			failing: [],
			passed: false,
			review: "none",
			openedAt: at,
			updatedAt: at,
		};
		let next: TrackedPr = { ...base, ...(notice.pr?.title ? { title: notice.pr.title } : {}), updatedAt: at };
		if (notice.pushed) next = { ...next, failing: [], passed: false };
		if (notice.ci !== undefined) {
			const failing = next.failing.filter((key) => key !== notice.ci?.key);
			next = notice.ci.failed ? { ...next, failing: [...failing, notice.ci.key] } : { ...next, failing, passed: true };
		}
		if (notice.review === "approved" || notice.review === "changes_requested") next = { ...next, review: notice.review };
		if (notice.ci?.failed || notice.review === "changes_requested") next = { ...next, cleared: undefined };
		if (notice.closed) next = { ...next, state: notice.merged ? "merged" : "closed" };
		if (notice.reopened) next = { ...next, state: "open" };
		this.put(next);
	}

	clear(repo: string, number: number): boolean {
		const pr = this.get(repo, number);
		if (pr === undefined) return false;
		this.put({ ...pr, cleared: true });
		return true;
	}

	/** Whether a PR the agent opened (any state) is from this branch: the webhook counts its news as the agent's. */
	hasHead(repo: string, head: string): boolean {
		return this.list().some((pr) => pr.repo.toLowerCase() === repo.toLowerCase() && pr.head === head);
	}

	list(): TrackedPr[] {
		return Array.from(this.kv.list<TrackedPr>({ prefix: PREFIX }), ([, pr]) => pr).sort((a, b) => b.openedAt - a.openedAt);
	}

	private get(repo: string, number: number): TrackedPr | undefined {
		return this.kv.get<TrackedPr>(`${PREFIX}${repo}#${number}`);
	}

	/** The open PR from `head`, the newest if there were several. */
	private openOn(repo: string, head: string): TrackedPr | undefined {
		return this.list().find((pr) => pr.repo === repo && pr.head === head && pr.state === "open");
	}

	private put(pr: TrackedPr): void {
		this.kv.put(`${PREFIX}${pr.repo}#${pr.number}`, pr);
		const now = this.now();
		this.list().forEach((kept, index) => {
			if (index >= MAX_KEPT || (kept.state !== "open" && now - kept.updatedAt > CLOSED_KEPT_MS)) this.kv.delete(`${PREFIX}${kept.repo}#${kept.number}`);
		});
	}
}

/** The repos with the agent's PRs that no repo on the machine is a clone of, each with its PRs. */
export function gitHubProjects(prs: readonly TrackedPr[], repos: readonly { readonly github?: string }[]): { repo: string; prs: TrackedPr[] }[] {
	const local = new Set(repos.map((repo) => repo.github));
	const projects = new Map<string, TrackedPr[]>();
	for (const pr of prs) if (!local.has(pr.repo)) projects.set(pr.repo, [...(projects.get(pr.repo) ?? []), pr]);
	return [...projects].map(([repo, list]) => ({ repo, prs: list }));
}

export function githubRepo(remote: string): string | undefined {
	const match = /^(?:https:\/\/(?:[^@/]+@)?github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/.exec(remote.trim());
	return match === null ? undefined : `${match[1]}/${match[2]}`;
}
