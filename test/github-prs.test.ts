import { describe, expect, it } from "vitest";
import { gitHubProjects, githubRepo, PullRequests } from "../src/github/prs.ts";
import type { GitHubNotice } from "../src/github/webhook.ts";

/** The parts of the Durable Object's KV the list uses, in memory. */
function memoryKv() {
	const map = new Map<string, unknown>();
	return {
		get: <T>(key: string) => map.get(key) as T | undefined,
		put: (key: string, value: unknown) => void map.set(key, structuredClone(value)),
		delete: (key: string) => map.delete(key),
		list: <T>({ prefix = "" }: { prefix?: string } = {}) => [...map].filter(([key]) => key.startsWith(prefix)) as [string, T][],
	} as unknown as SyncKvStorage;
}

const DAY = 24 * 60 * 60_000;
const notice = (fields: Partial<GitHubNotice>): GitHubNotice => ({ repo: "me/app", branch: "pi/fix", title: "", text: "", url: "", ...fields });
const opened = { repo: "me/app", number: 4, title: "Fix the parser", url: "https://github.com/me/app/pull/4", head: "pi/fix" };

describe("the agent's pull requests", () => {
	it("tracks CI by branch until a new push, then reviews and the merge", () => {
		const prs = new PullRequests(memoryKv());
		prs.opened(opened);
		expect(prs.list()).toMatchObject([{ number: 4, state: "open", failing: [], passed: false, review: "none" }]);

		// CI names the branch, not always the PR.
		prs.update(notice({ ci: { key: "lint", failed: false } }));
		prs.update(notice({ ci: { key: "test", failed: true } }));
		expect(prs.list()[0]).toMatchObject({ failing: ["test"], passed: true });
		prs.update(notice({ ci: { key: "test", failed: false } }));
		expect(prs.list()[0]).toMatchObject({ failing: [], passed: true });
		prs.update(notice({ ci: { key: "test", failed: true } }));
		prs.update(notice({ pushed: true, pr: { number: 4 } }));
		expect(prs.list()[0]).toMatchObject({ failing: [], passed: false });

		prs.update(notice({ review: "changes_requested", pr: { number: 4 } }));
		prs.update(notice({ review: "commented", pr: { number: 4 } }));
		expect(prs.list()[0].review).toBe("changes_requested");
		prs.update(notice({ review: "approved", pr: { number: 4 } }));
		prs.update(notice({ closed: true, merged: true, pr: { number: 4 } }));
		expect(prs.list()[0]).toMatchObject({ review: "approved", state: "merged" });
		// A closed PR's branch no longer takes CI; reopened, it is open again.
		prs.update(notice({ ci: { key: "test", failed: true } }));
		expect(prs.list()[0].failing).toEqual([]);
		prs.update(notice({ reopened: true, pr: { number: 4 } }));
		expect(prs.list()[0].state).toBe("open");
	});

	it("knows the branches its PRs come from, for the webhook", () => {
		const prs = new PullRequests(memoryKv());
		prs.opened({ ...opened, head: "feature/login" });
		expect(prs.hasHead("me/app", "feature/login")).toBe(true);
		expect(prs.hasHead("Me/App", "feature/login")).toBe(true);
		expect(prs.hasHead("me/app", "Feature/Login")).toBe(false);
		expect(prs.hasHead("me/other", "feature/login")).toBe(false);
	});

	it("records a PR it first hears of from a delivery that names it, and ignores CI it can't place", () => {
		const prs = new PullRequests(memoryKv());
		prs.update(notice({ branch: "pi/other", ci: { key: "test", failed: true } }));
		prs.update(notice({ ci: { key: "test", failed: true }, pr: { number: 7 } }));
		expect(prs.list()).toEqual([]);
		prs.update(notice({ review: "approved", pr: { number: 7, title: "Older work", url: "https://github.com/me/app/pull/7" } }));
		expect(prs.list()).toMatchObject([{ number: 7, title: "Older work", head: "pi/fix", state: "open", review: "approved" }]);
	});

	it("keeps open PRs, drops closed ones after 30 days, and keeps 50 at most", () => {
		let now = 0;
		const prs = new PullRequests(memoryKv(), () => now);
		prs.opened({ ...opened, number: 1 });
		prs.opened({ ...opened, number: 2, head: "pi/two" });
		prs.update(notice({ closed: true, pr: { number: 2 } }));
		now = 31 * DAY;
		prs.opened({ ...opened, number: 3, head: "pi/three" });
		expect(prs.list().map((pr) => pr.number)).toEqual([3, 1]);
		for (let n = 10; n < 70; n++) {
			now += 1;
			prs.opened({ ...opened, number: n, head: `pi/${n}` });
		}
		expect(prs.list()).toHaveLength(50);
		expect(prs.list()[0].number).toBe(69);
	});

	it("groups PRs in repos no machine has into GitHub projects", () => {
		const prs = new PullRequests(memoryKv());
		prs.opened(opened);
		prs.opened({ ...opened, repo: "me/site", number: 2, head: "pi/site" });
		expect(gitHubProjects(prs.list(), [{ github: "me/app" }, {}])).toMatchObject([{ repo: "me/site", prs: [{ number: 2 }] }]);
	});

	it("reads owner/name from GitHub remotes only", () => {
		expect(githubRepo("https://github.com/azs06/pi-term.git")).toBe("azs06/pi-term");
		expect(githubRepo("https://github.com/azs06/pi-term")).toBe("azs06/pi-term");
		expect(githubRepo("git@github.com:azs06/pi-term.git\n")).toBe("azs06/pi-term");
		expect(githubRepo("ssh://git@github.com/azs06/pi-term")).toBe("azs06/pi-term");
		expect(githubRepo("https://gitlab.com/azs06/pi-term.git")).toBeUndefined();
		expect(githubRepo("")).toBeUndefined();
	});
});
