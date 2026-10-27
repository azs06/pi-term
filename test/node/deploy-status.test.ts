import { describe, expect, it } from "vitest";
import { buildOf, firstParent, liveOf, statusText, workersBuild } from "../../src/deploy/status.ts";

// pi-term's deploys (src/deploy/status.ts): main's Workers Builds, read from their GitHub check runs.

const VERSION = "89fd21bb-9f93-4f22-9634-97d3f6d09df2";
/** A Workers Build's check run, as GitHub gave it for 460f701 (2026-10-27). */
const run = (over: object = {}) => ({
	name: "Workers Builds: pi-term",
	status: "completed",
	conclusion: "success",
	completed_at: "2026-10-27T12:40:30Z",
	details_url: "https://dash.cloudflare.com/acc/workers/services/view/pi-term/production/builds/e6bc",
	html_url: "https://github.com/azs06/pi-term/runs/1",
	app: { slug: "cloudflare-workers-and-pages" },
	output: { summary: `\nBuild ID: [e6bc](https://dash.cloudflare.com/x)\nScript: [pi-term](https://dash.cloudflare.com/y)\nVersion ID: ${VERSION}\n` },
	...over,
});
const commit = (sha: string, message: string, parents: string[] = [], date = "2026-10-27T12:39:35Z") => ({ sha, parents: parents.map((p) => ({ sha: p })), commit: { message, committer: { date } } });

describe("main's history", () => {
	it("follows first parents, leaving out the commits a merge brought in", () => {
		const commits = [commit("m2", "Merge pull request #2 from a/b", ["m1", "b2"]), commit("b2", "branch work", ["b1"]), commit("m1", "Merge pull request #1 from a/c", ["m0", "c1"]), commit("b1", "older branch work"), commit("m0", "first")];
		expect(firstParent(commits).map((c) => c.sha)).toEqual(["m2", "m1", "m0"]);
		expect(firstParent(commits, 2).map((c) => c.sha)).toEqual(["m2", "m1"]);
	});
});

describe("a commit's build", () => {
	it("is the Worker's own Workers Build among its checks", () => {
		const other = run({ name: "Workers Builds: pi-term-apps" });
		const ci = run({ app: { slug: "github-actions" } });
		expect(workersBuild([ci, other, run()])).toEqual(run());
		expect(workersBuild([ci, other])).toBeUndefined();
	});

	it("reads its state, when it finished, its version and its link; a merge is named by its PR's title", () => {
		const build = buildOf(commit("460f7011", "Merge pull request #198 from azs06/pi/code-review-tool\n\nCode review: Claude Opus 5.5 reviews a PR"), run());
		expect(build).toEqual({
			sha: "460f7011",
			title: "Code review: Claude Opus 5.5 reviews a PR",
			pr: 198,
			committedAt: Date.parse("2026-10-27T12:39:35Z"),
			state: "success",
			finishedAt: Date.parse("2026-10-27T12:40:30Z"),
			versionId: VERSION,
			url: "https://dash.cloudflare.com/acc/workers/services/view/pi-term/production/builds/e6bc",
		});
	});

	it("says queued, deploying, failed, cancelled, or no build at all", () => {
		const c = commit("a", "Direct push to main");
		expect(buildOf(c, run({ status: "queued", conclusion: null, completed_at: null })).state).toBe("queued");
		expect(buildOf(c, run({ status: "in_progress", conclusion: null, completed_at: null }))).toMatchObject({ state: "in_progress", title: "Direct push to main" });
		expect(buildOf(c, run({ status: "in_progress", conclusion: null })).finishedAt).toBeUndefined();
		expect(buildOf(c, run({ conclusion: "failure" })).state).toBe("failed");
		expect(buildOf(c, run({ conclusion: "cancelled" })).state).toBe("cancelled");
		expect(buildOf(c, undefined)).toEqual({ sha: "a", title: "Direct push to main", committedAt: Date.parse("2026-10-27T12:39:35Z"), state: "none" });
	});
});

describe("what is live", () => {
	const deployed = buildOf(commit("old", "Merge pull request #1 from a/b\n\nOld"), run());
	const newer = buildOf(commit("new", "Merge pull request #2 from a/c\n\nNew"), run({ output: { summary: "Version ID: 11111111-2222-3333-4444-555555555555" } }));

	it("is the build whose version the Worker runs, even when a newer one succeeded", () => {
		expect(liveOf([newer, deployed], { id: VERSION })).toEqual({ live: deployed });
	});

	it("is none of them for a version they didn't deploy (by hand, or older)", () => {
		expect(liveOf([newer, deployed], { id: "99999999-9999-9999-9999-999999999999" })).toEqual({});
	});

	it("is the newest success, guessed, when the Worker doesn't say its version", () => {
		expect(liveOf([newer, deployed], undefined)).toEqual({ live: newer, guessed: true });
	});

	it("is said in words for the agent, with the newest commit's build when it is still going", () => {
		const deploying = buildOf(commit("abcdef12", "Merge pull request #3 from a/d\n\nNewest"), run({ status: "in_progress", conclusion: null }));
		const text = statusText({ repo: "azs06/pi-term", running: { id: VERSION }, live: deployed, builds: [deploying, newer, deployed], checkedAt: Date.parse("2026-10-27T13:00:00Z") });
		expect(text).toContain("Live: old (PR #1) \"Old\", deployed 2026-10-27 12:40 UTC, version " + VERSION + ".");
		expect(text).toContain('Newest commit on main: abcdef1 (PR #3) "Newest", deploying.');
		expect(text).toContain("- new (PR #2) \"New\": deployed 2026-10-27 12:40 UTC, version 11111111-2222-3333-4444-555555555555");
		const failed = buildOf(commit("f", "x"), run({ conclusion: "failure" }));
		expect(statusText({ repo: "r/p", builds: [failed], checkedAt: 0 })).toContain("A failed build's reason is in its log, in Cloudflare's dashboard");
	});
});
