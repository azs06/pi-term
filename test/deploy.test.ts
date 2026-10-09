import { env } from "cloudflare:workers";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { beforeEach, expect, it } from "vitest";
import { setAgentDepsFactory } from "../src/agent-do.ts";
import { deployExtension } from "../src/deploy/extension.ts";

const MAIN = "a".repeat(40);
const OLD = "b".repeat(40);
const BRANCH = "c".repeat(40);

/** A fake GitHub: main's head, a compare answer per sha, and the dispatches it received. */
function fakeGitHub(dispatched: unknown[]) {
	return {
		api: async (path: string, init: { method?: string; body?: unknown } = {}) => {
			if (path.endsWith("/commits/main")) return Response.json({ sha: MAIN, commit: { message: "Merge pull request #42\n\nmore" } });
			if (path.includes("/compare/")) return Response.json({ status: path.includes(BRANCH) ? "diverged" : path.includes(OLD) ? "behind" : "identical" });
			if (path.endsWith("/dispatches") && init.method === "POST") {
				dispatched.push(init.body);
				return new Response(null, { status: 204 });
			}
			if (path.includes("/runs")) return Response.json({ workflow_runs: [{ status: "completed", conclusion: "success", html_url: "https://gh/run/1", created_at: "2026-10-10T01:00:00Z", head_sha: OLD }] });
			return new Response("not found", { status: 404 });
		},
	};
}

const main = fauxProvider({ provider: "faux", models: [{ id: "tools" }] });
let dispatched: unknown[];

beforeEach(() => {
	dispatched = [];
	main.setResponses([]);
});

it("reports status, refuses a commit that isn't on main, and deploys a merged one once approved", async () => {
	const ext = deployExtension(() => fakeGitHub(dispatched) as never, "azs06/pi-term");
	const tool = ext.tools![0] as unknown as { execute: (args: unknown, api: unknown) => Promise<{ content: { text: string }[]; isError?: boolean }> };
	const status = await tool.execute({ action: "status" }, { conversationId: ROOT_CONVERSATION_ID });
	expect(status.content[0].text).toContain(`main is at ${MAIN} (Merge pull request #42)`);
	expect(status.content[0].text).toContain("bbbbbbb completed/success https://gh/run/1");
	const refused = await tool.execute({ action: "request", sha: BRANCH }, { conversationId: ROOT_CONVERSATION_ID });
	expect(refused.isError).toBe(true);
	expect(refused.content[0].text).toContain("is not on main (diverged)");
	expect(dispatched).toEqual([]);
	const ok = await tool.execute({ action: "request", sha: OLD }, { conversationId: ROOT_CONVERSATION_ID });
	expect(ok.content[0].text).toContain("Deploy of bbbbbbb started");
	expect(dispatched).toEqual([{ ref: "main", inputs: { sha: OLD } }]);
});

it("waits for the user's approval before a deploy request runs", async () => {
	setAgentDepsFactory(() => {
		const models = createModels();
		models.setProvider(main.provider);
		return { models, model: { provider: "faux", modelId: "tools" }, github: fakeGitHub(dispatched) as never, selfDeployRepo: "azs06/pi-term" };
	});
	main.setResponses([fauxAssistantMessage([fauxToolCall("deploy", { action: "request", sha: MAIN })], { stopReason: "toolUse" }), fauxAssistantMessage("ok")]);
	const stub = env.AGENT.get(env.AGENT.idFromName("deploy"));
	const { submissionId } = (await (await stub.fetch("https://agent/submit", { method: "POST", body: JSON.stringify({ text: "deploy main" }) })).json()) as { submissionId: number };
	let pending: { id: string; what: string; detail: string }[] = [];
	for (let i = 0; i < 200 && pending.length === 0; i++) {
		pending = ((await (await stub.fetch("https://agent/approvals")).json()) as { pending: typeof pending }).pending;
		if (pending.length === 0) await new Promise((resolve) => setTimeout(resolve, 20));
	}
	expect(pending).toMatchObject([{ what: "Deploy pi-term", detail: `main at ${MAIN.slice(0, 12)}` }]);
	expect(dispatched).toEqual([]);
	await stub.fetch(`https://agent/approvals/${pending[0].id}`, { method: "POST", body: JSON.stringify({ approve: true }) });
	await stub.fetch(`https://agent/wait?submission=${submissionId}`);
	expect(dispatched).toEqual([{ ref: "main", inputs: { sha: MAIN } }]);
});
