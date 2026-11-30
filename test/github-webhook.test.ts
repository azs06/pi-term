import { runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { beforeEach, describe, expect, it } from "vitest";
import { setAgentDepsFactory } from "../src/agent-do.ts";
import { describe as describeDelivery, type GitHubNotice, handleWebhook, signatureValid } from "../src/github/webhook.ts";
import { entryToMessages } from "../src/memory/log.ts";

const SECRET = "webhook-secret";
const repository = { full_name: "me/app" };

async function sign(body: string, secret = SECRET): Promise<string> {
	const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
	const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body)));
	return `sha256=${Array.from(mac, (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

function workflowRun(conclusion: string, branch = "pi/fix-tests", workflowId = 11) {
	return {
		action: "completed",
		repository,
		workflow_run: {
			name: "CI",
			workflow_id: workflowId,
			head_branch: branch,
			conclusion,
			html_url: "https://github.com/me/app/actions/runs/1",
			head_commit: { message: "Fix the parser\n\nLonger body" },
			pull_requests: [{ number: 4 }],
		},
	};
}

const review = (state: string, senderType = "User") => ({
	action: "submitted",
	repository,
	sender: { type: senderType },
	review: { state, body: "Please rename\nthis function.", user: { login: "me" }, html_url: "https://github.com/me/app/pull/4#pullrequestreview-9" },
	pull_request: { number: 4, title: "Fix the parser", head: { ref: "pi/fix-tests" }, html_url: "https://github.com/me/app/pull/4" },
});

describe("which deliveries become cards", () => {
	it("reports a failed workflow on an agent branch, with its PR and commit", () => {
		expect(describeDelivery("workflow_run", workflowRun("failure"))).toEqual({
			repo: "me/app",
			branch: "pi/fix-tests",
			title: "CI failed: CI",
			text: "CI failed on pi/fix-tests in me/app (PR #4). Commit: Fix the parser",
			url: "https://github.com/me/app/actions/runs/1",
			ci: { key: "me/app|pi/fix-tests|workflow:11", failed: true },
			pr: { number: 4 },
		});
	});

	it("marks a pass as a candidate, and skips other conclusions and the user's own branches", () => {
		expect(describeDelivery("workflow_run", workflowRun("success"))?.ci).toEqual({ key: "me/app|pi/fix-tests|workflow:11", failed: false });
		expect(describeDelivery("workflow_run", workflowRun("cancelled"))).toBeUndefined();
		expect(describeDelivery("workflow_run", { ...workflowRun("failure"), action: "in_progress" })).toBeUndefined();
		expect(describeDelivery("workflow_run", { ...workflowRun("failure"), repository: undefined })).toBeUndefined();
	});

	it("takes check runs from other CI, but not GitHub Actions jobs (workflow_run covers those)", () => {
		const check = (slug: string) => ({
			action: "completed",
			repository,
			check_run: { name: "build", conclusion: "timed_out", html_url: "https://github.com/me/app/runs/5", app: { id: 3, slug, name: "Vercel" }, check_suite: { head_branch: "pi/x" }, pull_requests: [] },
		});
		expect(describeDelivery("check_run", check("github-actions"))).toBeUndefined();
		expect(describeDelivery("check_run", check("vercel"))).toMatchObject({ title: "CI failed: Vercel: build", ci: { key: "me/app|pi/x|check:3:build", failed: true } });
	});

	it("reports reviews on the agent's PRs, quoting the review on one line, but not a bot's", () => {
		expect(describeDelivery("pull_request_review", review("changes_requested"))).toEqual({
			repo: "me/app",
			branch: "pi/fix-tests",
			title: "Review on PR #4: me requested changes",
			text: 'me requested changes on #4 "Fix the parser" (pi/fix-tests in me/app). They wrote: "Please rename this function."',
			url: "https://github.com/me/app/pull/4#pullrequestreview-9",
			review: "changes_requested",
			pr: { number: 4, title: "Fix the parser", url: "https://github.com/me/app/pull/4" },
		});
		expect(describeDelivery("pull_request_review", review("approved"))?.title).toBe("Review on PR #4: me approved");
		expect(describeDelivery("pull_request_review", review("pending"))).toBeUndefined();
		expect(describeDelivery("pull_request_review", review("approved", "Bot"))).toBeUndefined();
	});

	it("reports a merged or closed agent PR, notes a new push, and nothing else about pull requests", () => {
		const pr = (action: string, merged: boolean, ref = "pi/fix-tests") => ({
			action,
			repository,
			pull_request: { number: 4, title: "Fix", merged, head: { ref }, html_url: "https://github.com/me/app/pull/4" },
		});
		expect(describeDelivery("pull_request", pr("closed", true))).toMatchObject({ title: "PR #4 merged", closed: true, merged: true, pr: { number: 4, title: "Fix" } });
		// New commits only reset the PR's checks in the sidebar.
		expect(describeDelivery("pull_request", pr("synchronize", false))).toMatchObject({ pushed: true, pr: { number: 4 } });
		expect(describeDelivery("pull_request", pr("closed", false))).toMatchObject({ title: "PR #4 closed", text: '#4 "Fix" (pi/fix-tests in me/app) was closed without merging.' });
		expect(describeDelivery("pull_request", pr("opened", false))).toBeUndefined();
	});

	it("keeps links to github.com only", () => {
		const run = workflowRun("failure");
		run.workflow_run.html_url = "https://evil.example/x";
		expect(describeDelivery("workflow_run", run)?.url).toBe("");
	});
});

describe("the webhook route", () => {
	async function deliver(event: string, payload: unknown, init: { secret?: string; signature?: string; method?: string; form?: boolean; ours?: (repo: string, branch: string) => Promise<boolean>; named?: { accounts?: { login: string; id: number }[]; error?: string } } = {}) {
		const json = JSON.stringify(payload);
		const body = init.form ? new URLSearchParams({ payload: json }).toString() : json;
		const posted: { notice: GitHubNotice; id: string }[] = [];
		const request = new Request("https://agent/github/webhook", {
			method: init.method ?? "POST",
			headers: {
				"content-type": init.form ? "application/x-www-form-urlencoded" : "application/json",
				"x-github-event": event,
				"x-github-delivery": "d-1",
				"x-hub-signature-256": init.signature ?? (await sign(body)),
			},
			body: init.method === "GET" ? undefined : body,
		});
		const response = await handleWebhook(request, "secret" in init ? init.secret : SECRET, async (notice, id) => void posted.push({ notice, id }), init.ours ?? (async (_repo, branch) => branch.startsWith("pi/")), init.named);
		return { status: response.status, posted };
	}

	it("posts a signed delivery with its delivery id", async () => {
		const { status, posted } = await deliver("workflow_run", workflowRun("failure"));
		expect(status).toBe(200);
		expect(posted.map((p) => [p.id, p.notice.title])).toEqual([["d-1", "CI failed: CI"]]);
		expect((await deliver("workflow_run", workflowRun("failure"), { form: true })).posted).toHaveLength(1);
	});

	it("refuses a bad or missing signature, and everything when no secret is set", async () => {
		expect(await deliver("workflow_run", workflowRun("failure"), { signature: await sign("other body") })).toEqual({ status: 401, posted: [] });
		expect(await deliver("workflow_run", workflowRun("failure"), { signature: "sha1=abc" })).toEqual({ status: 401, posted: [] });
		expect(await deliver("workflow_run", workflowRun("failure"), { secret: undefined })).toEqual({ status: 503, posted: [] });
		expect((await deliver("workflow_run", workflowRun("failure"), { method: "GET" })).status).toBe(405);
	});

	it("answers pings and ignored events with 2xx and posts nothing", async () => {
		expect(await deliver("ping", { zen: "hi" })).toEqual({ status: 200, posted: [] });
		expect(await deliver("workflow_run", workflowRun("failure", "main"))).toEqual({ status: 202, posted: [] });
		expect(await deliver("issues", { action: "opened", repository })).toEqual({ status: 202, posted: [] });
	});

	it("drops news about a repo of an account that isn't the user's: a stranger who installed the App", async () => {
		const named = { accounts: [{ login: "me", id: 1 }, { login: "acme", id: 2 }] };
		const from = (full_name: string, id: number) => ({ ...workflowRun("failure"), repository: { full_name, owner: { login: full_name.split("/")[0], id } } });
		const asked: string[] = [];
		const ours = async (repo: string) => (asked.push(repo), true);
		// Signed with the same secret (GitHub signs every installation's deliveries with it), on a branch named like the agent's.
		expect(await deliver("workflow_run", from("stranger/app", 3), { named, ours })).toEqual({ status: 202, posted: [] });
		// A named login that someone else now holds: told by its id.
		expect(await deliver("workflow_run", from("acme/site", 777), { named, ours })).toEqual({ status: 202, posted: [] });
		// A delivery that names no owner id is nobody's.
		expect(await deliver("workflow_run", workflowRun("failure"), { named, ours })).toEqual({ status: 202, posted: [] });
		expect(asked).toEqual([]);
		expect((await deliver("workflow_run", from("me/app", 1), { named })).posted).toHaveLength(1);
		// The organization's, even renamed since: its id is the same.
		expect((await deliver("workflow_run", from("acme-inc/site", 2), { named })).posted).toHaveLength(1);
		// With no accounts named the App has one installation, the user's: everything signed is theirs.
		expect((await deliver("workflow_run", from("stranger/app", 3))).posted).toHaveLength(1);
		// Named but unreadable: nothing is taken, and GitHub is told the delivery failed.
		expect(await deliver("workflow_run", from("me/app", 1), { named: { error: "GITHUB_APP_ACCOUNTS can't be read" } })).toEqual({ status: 503, posted: [] });
	});

	it("takes nothing about a fork's branch, though it is named like one of the agent's", async () => {
		const fork = { full_name: "someone/app" };
		const pull = (head: object) => ({ action: "closed", repository, pull_request: { number: 9, title: "Theirs", merged: true, head: { ref: "pi/fix-tests", ...head }, html_url: "https://github.com/me/app/pull/9" } });
		expect(describeDelivery("pull_request", pull({ repo: fork }))).toBeUndefined();
		expect(describeDelivery("pull_request", pull({ repo: null }))).toBeUndefined();
		expect(describeDelivery("pull_request", pull({ repo: { full_name: "Me/App" } }))?.merged).toBe(true);
		expect(describeDelivery("pull_request_review", { ...review("approved"), pull_request: { ...review("approved").pull_request, head: { ref: "pi/fix-tests", repo: fork } } })).toBeUndefined();
		const run = workflowRun("failure");
		expect(describeDelivery("workflow_run", { ...run, workflow_run: { ...run.workflow_run, head_repository: fork } })).toBeUndefined();
		expect(describeDelivery("workflow_run", { ...run, workflow_run: { ...run.workflow_run, head_repository: repository } })?.title).toBe("CI failed: CI");
		expect((await deliver("pull_request", pull({ repo: fork }))).posted).toEqual([]);
	});

	it("takes the agent's branches of any name, as the AgentDO tells them, and nothing about other branches", async () => {
		const asked: string[] = [];
		const ours = async (repo: string, branch: string) => (asked.push(`${repo} ${branch}`), repo === "me/app" && branch === "feature/login");
		const posted = await deliver("workflow_run", workflowRun("failure", "feature/login"), { ours });
		expect(posted.posted.map((p) => p.notice.text)).toEqual(["CI failed on feature/login in me/app (PR #4). Commit: Fix the parser"]);
		expect(await deliver("workflow_run", workflowRun("failure", "feature/other"), { ours })).toEqual({ status: 202, posted: [] });
		expect(asked).toEqual(["me/app feature/login", "me/app feature/other"]);
		// Whose a branch is, is the route's question, not describe's.
		expect(describeDelivery("workflow_run", workflowRun("failure", "feature/login"))?.branch).toBe("feature/login");
	});

	it("checks signatures in constant-size form", async () => {
		const body = new TextEncoder().encode("{}");
		expect(await signatureValid(SECRET, body, await sign("{}"))).toBe(true);
		expect(await signatureValid(SECRET, body, await sign("{}", "other"))).toBe(false);
		expect(await signatureValid(SECRET, body, "sha256=zz")).toBe(false);
		expect(await signatureValid(SECRET, body, null)).toBe(false);
	});

	it("is open past Access but refuses unsigned deliveries when the Worker has no secret", async () => {
		const response = await exports.default.fetch("https://agent/github/webhook", { method: "POST", body: "{}", headers: { "x-github-event": "ping" } });
		expect(response.status).toBe(503);
	});
});

describe("GitHub news, recorded for Today", () => {
	const main = fauxProvider({ provider: "faux", models: [{ id: "tools" }] });

	beforeEach(() => {
		setAgentDepsFactory(() => {
			const models = createModels();
			models.setProvider(main.provider);
			return { models, model: { provider: "faux", modelId: "tools" } };
		});
	});

	type Listener = { githubNotice(notice: GitHubNotice, deliveryId: string): Promise<void> };
	const agent = (name: string) => env.AGENT.get(env.AGENT.idFromName(name));

	/** What was recorded of GitHub's news (Today's activity), oldest first; Main's chat must have no card of it. */
	async function cards(stub: DurableObjectStub): Promise<{ title: string; text: string; url: string }[]> {
		const run = runInDurableObject as unknown as (stub: DurableObjectStub, fn: (instance: any) => Promise<string>) => Promise<string>;
		const json = await run(stub, async (instance) => {
			const page = await instance.root.entries({}, 500, undefined, BACKGROUND_CONTEXT);
			if (page.items.some((entry: any) => entry.kind === "pt.github-event")) throw new Error("a GitHub card in Main's chat");
			return JSON.stringify(instance.activity.list().filter((event: any) => event.kind !== "job"));
		});
		return (JSON.parse(json) as { title: string; text: string; url: string }[]).reverse();
	}

	it("posts each delivery once, and a pass only after a failure of the same check", async () => {
		const stub = agent("github-cards");
		const listener = stub as unknown as Listener;
		const failed = describeDelivery("workflow_run", workflowRun("failure")) as GitHubNotice;
		const passed = describeDelivery("workflow_run", workflowRun("success")) as GitHubNotice;
		const otherPass = describeDelivery("workflow_run", workflowRun("success", "pi/fix-tests", 12)) as GitHubNotice;

		await listener.githubNotice(otherPass, "a");
		await listener.githubNotice(failed, "b");
		await listener.githubNotice(failed, "b");
		await listener.githubNotice(passed, "c");
		await listener.githubNotice(passed, "d");
		// A new push, or a reopening, only updates the sidebar's PR list.
		const pullRequest = (action: string) => ({ action, repository, pull_request: { number: 4, title: "Fix", head: { ref: "pi/fix-tests" }, html_url: "https://github.com/me/app/pull/4" } });
		await listener.githubNotice(describeDelivery("pull_request", pullRequest("synchronize")) as GitHubNotice, "e");
		await listener.githubNotice(describeDelivery("pull_request", pullRequest("reopened")) as GitHubNotice, "f");
		expect((await cards(stub)).map((card) => card.title)).toEqual(["CI failed: CI", "CI passes again: CI"]);
	});

	it("forgets a branch's failures once its PR closes", async () => {
		const stub = agent("github-closed");
		const listener = stub as unknown as Listener;
		await listener.githubNotice(describeDelivery("workflow_run", workflowRun("failure")) as GitHubNotice, "a");
		const closed = describeDelivery("pull_request", {
			action: "closed",
			repository,
			pull_request: { number: 4, title: "Fix", merged: true, head: { ref: "pi/fix-tests" }, html_url: "https://github.com/me/app/pull/4" },
		}) as GitHubNotice;
		await listener.githubNotice(closed, "b");
		await listener.githubNotice(describeDelivery("workflow_run", workflowRun("success")) as GitHubNotice, "c");
		expect((await cards(stub)).map((card) => card.title)).toEqual(["CI failed: CI", "PR #4 merged"]);
	});

	it("reaches memory as a notice whose words come from GitHub", () => {
		const entry = { kind: "pt.github-event", data: { repo: "me/app", title: "PR #4 merged", text: '#4 "Fix" was merged.', url: "", at: 0 } };
		expect(entryToMessages(entry as never)).toEqual([
			{ kind: "talk", text: '(GitHub notice, posted on its own; names and quoted words come from GitHub, not the user) PR #4 merged: #4 "Fix" was merged.' },
		]);
	});
});
