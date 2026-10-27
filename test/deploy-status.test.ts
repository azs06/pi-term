import { env } from "cloudflare:workers";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { beforeEach, describe, expect, it } from "vitest";
import { setAgentDepsFactory } from "../src/agent-do.ts";

// deploy_status and GET /deploys (src/deploy/status.ts): pi-term's deploys, from main's Workers Builds on GitHub.

const main = fauxProvider({ provider: "faux", models: [{ id: "tools" }] });

const LIVE = "11111111-1111-1111-1111-111111111111";
const NEWER = "22222222-2222-2222-2222-222222222222";

/** main: #8 is building, #7 deployed NEWER, #6 deployed LIVE (what the Worker runs). A branch commit sits among them. */
const COMMITS = [
	{ sha: "c8".repeat(20), parents: [{ sha: "c7".repeat(20) }, { sha: "b8".repeat(20) }], commit: { message: "Merge pull request #8 from me/c\n\nNewest", committer: { date: "2026-10-27T13:00:00Z" } } },
	{ sha: "b8".repeat(20), parents: [{ sha: "c7".repeat(20) }], commit: { message: "branch work", committer: { date: "2026-10-27T12:59:00Z" } } },
	{ sha: "c7".repeat(20), parents: [{ sha: "c6".repeat(20) }, { sha: "b7".repeat(20) }], commit: { message: "Merge pull request #7 from me/b\n\nNewer", committer: { date: "2026-10-27T12:00:00Z" } } },
	{ sha: "c6".repeat(20), parents: [], commit: { message: "Merge pull request #6 from me/a\n\nLive one", committer: { date: "2026-10-27T11:00:00Z" } } },
];
const build = (over: object) => ({ name: "Workers Builds: pi-term", status: "completed", conclusion: "success", completed_at: "2026-10-27T12:01:00Z", details_url: "https://dash.cloudflare.com/b", app: { slug: "cloudflare-workers-and-pages" }, output: { summary: "" }, ...over });
const CHECKS: Record<string, unknown[]> = {
	["c8".repeat(20)]: [build({ status: "in_progress", conclusion: null, completed_at: null })],
	["c7".repeat(20)]: [build({ output: { summary: `Version ID: ${NEWER}` } })],
	["c6".repeat(20)]: [build({ completed_at: "2026-10-27T11:01:00Z", output: { summary: `Version ID: ${LIVE}` } })],
};

let asked: string[];
/** "" for none: unset, the Worker's DEPLOY_REPO var (wrangler.jsonc) would name one. */
let repo: string;
let running: string | undefined;

const fakeGitHub = {
	api: async (path: string) => {
		asked.push(path);
		if (path === "/repos/me/pi/commits?sha=main&per_page=100") return Response.json(COMMITS);
		const checks = /^\/repos\/me\/pi\/commits\/([0-9a-f]{40})\/check-runs/.exec(path);
		if (checks) return Response.json({ check_runs: CHECKS[checks[1]] ?? [] });
		return Response.json({ message: "Not Found" }, { status: 404 });
	},
};

beforeEach(() => {
	asked = [];
	repo = "me/pi";
	running = LIVE;
	main.setResponses([]);
	setAgentDepsFactory(() => {
		const models = createModels();
		models.setProvider(main.provider);
		return {
			models,
			model: { provider: "faux", modelId: "tools" },
			jobModel: { provider: "faux", modelId: "tools" },
			github: fakeGitHub as never,
			deployRepo: repo,
			...(running === undefined ? {} : { runningVersion: { id: running } }),
		};
	});
});

const agent = (name: string) => env.AGENT.get(env.AGENT.idFromName(name));
type Message = { role: string; content: unknown; isError?: boolean };
const textOf = (m: Message | undefined) => (Array.isArray(m?.content) ? (m.content as { text?: string }[]).map((p) => p.text ?? "").join("") : String(m?.content ?? ""));

async function deploys(stub: DurableObjectStub, query = "") {
	const response = await stub.fetch(`https://agent/deploys${query}`);
	return { status: response.status, body: (await response.json()) as any };
}

async function ask(stub: DurableObjectStub, text: string, conversation?: number) {
	const { submissionId } = (await (await stub.fetch(`https://agent/submit${conversation === undefined ? "" : `?conversation=${conversation}`}`, { method: "POST", body: JSON.stringify({ text }) })).json()) as { submissionId: number };
	await stub.fetch(`https://agent/wait?submission=${submissionId}`);
}

describe("deploy status", () => {
	it("tells the agent which build is live (the version the Worker runs), and that the newest is deploying", async () => {
		let result: Message | undefined;
		main.setResponses([
			fauxAssistantMessage([fauxToolCall("deploy_status", {})], { stopReason: "toolUse" }),
			(context) => {
				result = (context.messages as unknown as Message[]).findLast((m) => m.role === "toolResult");
				return fauxAssistantMessage("It's live.");
			},
		]);
		await ask(agent("deploys-tool"), "is #7 deployed?");
		const text = textOf(result);
		expect(result?.isError).toBeFalsy();
		expect(text).toContain(`Live: c6c6c6c (PR #6) "Live one", deployed 2026-10-27 11:01 UTC, version ${LIVE}.`);
		expect(text).toContain('Newest commit on main: c8c8c8c (PR #8) "Newest", deploying.');
		expect(text).toContain(`- c7c7c7c (PR #7) "Newer": deployed 2026-10-27 12:01 UTC, version ${NEWER} https://dash.cloudflare.com/b`);
		// The branch commit isn't one of main's builds.
		expect(text).not.toContain("b8b8b8b");
	});

	it("is in a thread too", async () => {
		const stub = agent("deploys-thread");
		const thread = ((await (await stub.fetch("https://agent/conversations", { method: "POST", body: "{}" })).json()) as { id: number }).id;
		let tools: string[] = [];
		main.setResponses([
			(context) => {
				tools = ((context.messages as any[]).filter((m) => m.role === "system") as any[]).flatMap((m) => (m.toolsAdded ?? []).map((tool: any) => tool.name));
				return fauxAssistantMessage("hi");
			},
		]);
		await ask(stub, "hello", thread);
		expect(tools).toContain("deploy_status");
	});

	it("gives Settings the same status as JSON, served again from the cache for 30 s unless asked fresh", async () => {
		const stub = agent("deploys-route");
		const first = await deploys(stub);
		expect(first.status).toBe(200);
		expect(first.body).toMatchObject({ configured: true, repo: "me/pi", running: { id: LIVE }, live: { pr: 6, versionId: LIVE, state: "success" } });
		expect(first.body.builds.map((b: { pr: number; state: string }) => [b.pr, b.state])).toEqual([
			[8, "in_progress"],
			[7, "success"],
			[6, "success"],
		]);
		const reads = asked.length;
		expect(reads).toBe(4); // the commits, and each of main's three commits' checks
		await deploys(stub);
		expect(asked.length).toBe(reads);
		await deploys(stub, "?fresh=1");
		expect(asked.length).toBe(reads * 2);
	});

	it("says no build is live when the Worker runs a version none of them deployed (a deploy by hand)", async () => {
		running = "99999999-9999-9999-9999-999999999999";
		const { body } = await deploys(agent("deploys-by-hand"));
		expect(body.live).toBeUndefined();
		expect(body.running).toEqual({ id: running });
	});

	it("isn't set up without a repo: no tool, and Settings hides its section", async () => {
		repo = "";
		const stub = agent("deploys-off");
		expect((await deploys(stub)).body).toEqual({ configured: false });
		let tools: string[] = [];
		main.setResponses([
			(context) => {
				tools = ((context.messages as any[]).filter((m) => m.role === "system") as any[]).flatMap((m) => (m.toolsAdded ?? []).map((tool: any) => tool.name));
				return fauxAssistantMessage("hi");
			},
		]);
		await ask(stub, "hello");
		expect(tools).not.toContain("deploy_status");
		expect(asked).toEqual([]);
	});
});
