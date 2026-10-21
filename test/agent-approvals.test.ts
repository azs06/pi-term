import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import worker from "../src/index.ts";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { ConversationId } from "@earendil-works/pi-durable";
import { beforeEach, describe, expect, it } from "vitest";
import { setAgentDepsFactory } from "../src/agent-do.ts";
import { type Approval, approvalTiming, Approvals, grantFor, MAIN_SCOPE, PUSH_WINDOW_MS } from "../src/approvals/approvals.ts";
import type { LentRemote } from "../src/artifacts/git-proxy.ts";
import { cacheTools, setAskOverride } from "../src/mcp/extension.ts";
import { mintRunnerToken } from "./helpers.ts";
// @ts-expect-error plain JS module shared with the browser
import { agentGrantsPath } from "../public/app/state.js";

// Approvals for dedicated agents (docs/threads.md §18.7, §18.15 decision 1, PR 10): grants per agent, never shared and
// never Main's; parking in the agent's chat; the per-agent connector allowlist; GitHub's gate by the agent's record.

const review = (trees: string[], workflows = "w1") => ({ workflows, trees, detail: "review", active: ["CI"], versions: [], links: [] });
const slack = { name: "mcp", arguments: { action: "call", server: "slack", tool: "post_message", arguments: { channel: "#ideas", text: "Today's picks" } } };
const push = { name: "bash", arguments: { command: "git push origin pi/x" } };
const api = (conversationId: number, taskId: string) => ({ conversationId: conversationId as unknown as ConversationId, taskId });

/** Approvals where conversation 11 is agent a1's chat, 12 a1's helper's, 21 agent a2's; any other is Main's. */
async function scoped(name: string, body: (approvals: Approvals, kv: SyncKvStorage, parked: { ids: string[] }) => Promise<void>) {
	await runInDurableObject(env.STORAGE_PROBE.get(env.STORAGE_PROBE.idFromName(name)), async (_instance, state) => {
		const owners: Record<string, string> = { "11": "a1", "12": "a1", "21": "a2" };
		const parked = { ids: [] as string[] };
		const approvals = new Approvals({
			kv: state.storage.kv,
			unattended: () => false,
			announce: () => {},
			agentOf: (conversationId) => owners[conversationId],
			parks: (conversationId) => conversationId !== "12",
		});
		await body(approvals, state.storage.kv, parked);
	});
}

/** The pending card for a call, once its `check` has asked. */
const card = (approvals: Approvals, id: string) => approvals.pending().find((approval) => approval.id === id);

describe("what an agent may be always allowed", () => {
	it("a plain push, one connector tool, or comments on one repo; in Main, plain pushes only", () => {
		expect(grantFor(slack, {}, "a1")).toEqual({ key: "mcp:slack:post_message", label: "Use slack: post_message" });
		expect(grantFor(slack, {}, MAIN_SCOPE)).toBeUndefined();
		expect(grantFor({ name: "github_comment", arguments: { repo: "Me/Repo", number: 1, body: "hi" } }, {}, "a1")).toEqual({ key: "github_comment:me/repo", label: "Comment on GitHub in me/repo" });
		expect(grantFor(push, { kind: "push" }, "a1")).toEqual({ key: "push", label: "Plain pushes" });
		expect(grantFor(push, { kind: "push" }, MAIN_SCOPE)).toEqual({ key: "push", label: "Plain pushes" });
		// No lasting identity: asked every time.
		for (const call of [
			{ name: "browser", arguments: { action: "click", n: 1 } },
			{ name: "send_email", arguments: { to: ["a@b.c"], subject: "s", text: "t" } },
			{ name: "bash", arguments: { command: "curl -X POST https://x" } },
			{ name: "app", arguments: { action: "share", name: "x", version: 1 } },
		] as { name: string; arguments: Record<string, unknown> }[]) expect(grantFor(call as never, {}, "a1")).toBeUndefined();
	});
});

describe("grants per agent", () => {
	it("names the agent on its card and offers Always for it; Always applies to that agent only, never another or Main", async () => {
		await scoped("agent-grants-own", async (approvals) => {
			const asked = approvals.check(slack, api(11, "t1"), BACKGROUND_CONTEXT);
			await Promise.resolve();
			await new Promise((resolve) => setTimeout(resolve, 0));
			expect(card(approvals, "t1")).toMatchObject({ agentId: "a1", grant: { key: "mcp:slack:post_message" }, what: "Use slack: post_message" });
			// What the app sends can't widen it: the grant is the stored record's.
			expect(approvals.decide("t1", true, true)).toBe(true);
			expect(await asked).toBeUndefined();
			expect(approvals.grants("a1")).toMatchObject([{ kind: "mcp:slack:post_message", label: "Use slack: post_message" }]);
			expect(approvals.grants()).toEqual([]);

			// a1 again, and a1's helper: no card.
			expect(await approvals.check(slack, api(11, "t2"), BACKGROUND_CONTEXT)).toBeUndefined();
			expect(await approvals.check(slack, api(12, "t3"), BACKGROUND_CONTEXT)).toBeUndefined();
			// a2 and Main still ask; Main's card offers no Always for a connector tool, and names no agent.
			void approvals.check(slack, api(21, "t4"), BACKGROUND_CONTEXT);
			void approvals.check(slack, api(1, "t5"), BACKGROUND_CONTEXT);
			await new Promise((resolve) => setTimeout(resolve, 0));
			expect(card(approvals, "t4")).toMatchObject({ agentId: "a2", grant: { key: "mcp:slack:post_message" } });
			expect(card(approvals, "t5")).toBeDefined();
			expect(card(approvals, "t5")?.agentId).toBeUndefined();
			expect(card(approvals, "t5")?.grant).toBeUndefined();
			approvals.decide("t4", false);
			approvals.decide("t5", false);
		});
	});

	it("keeps Main's plain-push grant (old key included) Main's, and an agent's push grant the agent's", async () => {
		await scoped("agent-grants-push", async (approvals, kv) => {
			// From before scopes: still Main's.
			kv.put("approval-grant:push", { kind: "push", at: 1 });
			expect(approvals.grants()).toMatchObject([{ kind: "push" }]);
			expect(approvals.grants("a1")).toEqual([]);
			// An agent starts with none: its push asks, and offers Always for it.
			void approvals.ask("p1", "11", "Push code", "git push origin pi/x", BACKGROUND_CONTEXT, { kind: "push", agentId: "a1", grant: { key: "push", label: "Plain pushes" } });
			void approvals.ask("p2", "1", "Push code", "git push origin pi/y", BACKGROUND_CONTEXT, { kind: "push" });
			void approvals.ask("p3", "21", "Push code", "git push origin pi/z", BACKGROUND_CONTEXT, { kind: "push", agentId: "a2", grant: { key: "push", label: "Plain pushes" } });
			await new Promise((resolve) => setTimeout(resolve, 0));
			// Always for a1 approves a1's waiting pushes only: Main's and a2's still wait.
			expect(approvals.decide("p1", true, true)).toBe(true);
			expect(approvals.pending().map((a) => a.id)).toEqual(["p2", "p3"]);
			expect(approvals.grants("a1")).toMatchObject([{ kind: "push" }]);
			expect(approvals.grants("a2")).toEqual([]);
			// Main's Always (as before) answers Main's only.
			expect(approvals.decide("p2", true, true)).toBe(true);
			expect(approvals.pending().map((a) => a.id)).toEqual(["p3"]);
			expect(kv.get("approval-grant:main:push")).toMatchObject({ kind: "push" });
			// Revoking Main's removes the old key too; a1's stays.
			approvals.revokeGrant("push");
			expect(approvals.grants()).toEqual([]);
			expect(kv.get("approval-grant:push")).toBeUndefined();
			expect(approvals.grants("a1")).toMatchObject([{ kind: "push" }]);
			approvals.decide("p3", false);
		});
	});

	it("asks again once revoked, and forgets every grant of a deleted agent", async () => {
		await scoped("agent-grants-revoke", async (approvals, kv) => {
			kv.put("approval-grant:a1:mcp:slack:post_message", { kind: "mcp:slack:post_message", at: 1 });
			kv.put("approval-grant:a1:push", { kind: "push", at: 2 });
			kv.put("github-ci-approved:a1:me/repo", { repo: "me/repo", workflows: "w1", trees: ["a"], at: 1 });
			kv.put("approval-grant:a2:push", { kind: "push", at: 3 });
			expect(await approvals.check(slack, api(11, "r1"), BACKGROUND_CONTEXT)).toBeUndefined();
			approvals.revokeGrant("mcp:slack:post_message", "a1");
			void approvals.check(slack, api(11, "r2"), BACKGROUND_CONTEXT);
			await new Promise((resolve) => setTimeout(resolve, 0));
			expect(card(approvals, "r2")).toMatchObject({ agentId: "a1" });
			approvals.decide("r2", false);
			approvals.revokeScope("a1");
			expect(approvals.grants("a1")).toEqual([]);
			expect(approvals.ciRepositories("a1")).toEqual([]);
			expect(approvals.grants("a2")).toMatchObject([{ kind: "push" }]);
			// Main's scope is never revoked wholesale.
			kv.put("approval-grant:push", { kind: "push", at: 1 });
			approvals.revokeScope(MAIN_SCOPE);
			expect(approvals.grants()).toMatchObject([{ kind: "push" }]);
		});
	});

	it("keeps repository approvals per scope: Main's (old key included) never cover an agent's push, nor one agent's another's", async () => {
		await scoped("agent-grants-ci", async (approvals, kv) => {
			kv.put("github-ci-approved:me/repo", { repo: "me/repo", workflows: "w1", trees: ["a"], at: 1 });
			expect(approvals.requestCiRepository("me/repo", review(["a"]), "1")).toBe("granted");
			expect(approvals.ciRepositories()).toMatchObject([{ repo: "me/repo" }]);
			expect(approvals.requestCiRepository("me/repo", review(["a"]), "11")).toBe("requested");
			const [asked] = approvals.pending();
			expect(asked).toMatchObject({ agentId: "a1", conversationId: "11" });
			// Main's pending review doesn't answer a2's, nor a1's a2's.
			expect(approvals.requestCiRepository("me/repo", review(["a"]), "21")).toBe("requested");
			expect(approvals.pending()).toHaveLength(2);
			approvals.decide(asked!.id, true);
			expect(approvals.requestCiRepository("me/repo", review(["a"]), "12")).toBe("granted");
			expect(approvals.requestCiRepository("me/repo", review(["a"]), "21")).toBe("pending");
			expect(approvals.ciRepositories("a1")).toMatchObject([{ repo: "me/repo" }]);
			expect(approvals.ciRepositories("a2")).toEqual([]);
			approvals.revokeCiRepository("me/repo", "a1");
			expect(approvals.ciRepositories("a1")).toEqual([]);
			expect(approvals.ciRepositories()).toMatchObject([{ repo: "me/repo" }]);
		});
	});

	it("parks an agent's unanswered approval (its unattended runs too) rather than act or deny; a helper's is denied", async () => {
		const waited = approvalTiming.waitMs;
		approvalTiming.waitMs = 0;
		try {
			await scoped("agent-grants-park", async (approvals, kv) => {
				expect(await approvals.ask("k1", "11", "Use slack: post_message", "{}", BACKGROUND_CONTEXT, { agentId: "a1" })).toBe("timed-out");
				expect(kv.get<Approval>("approval:k1")).toMatchObject({ parkedAt: expect.any(Number), agentId: "a1" });
				expect(approvals.pending().map((a) => a.id)).toEqual(["k1"]);
				expect(await approvals.ask("k2", "12", "Use slack: post_message", "{}", BACKGROUND_CONTEXT, { agentId: "a1" })).toBe("timed-out");
				expect(kv.get<Approval>("approval:k2")?.decision).toBe("denied");
			});
		} finally {
			approvalTiming.waitMs = waited;
		}
	});
});

describe("the Artifacts write window", () => {
	it("opens for the scope and machine of the approved push only: never another agent's, Main's, or another machine's", async () => {
		await runInDurableObject(env.STORAGE_PROBE.get(env.STORAGE_PROBE.idFromName("agent-push-window")), async (_instance, state) => {
			const owners: Record<string, string> = { "11": "a1", "21": "a2" };
			const approvals = new Approvals({ kv: state.storage.kv, unattended: () => false, announce: () => {}, agentOf: (id) => owners[id], machine: async () => "mac" });
			// a1 may always push: its push goes unasked, and opens a1's window on that machine.
			state.storage.kv.put("approval-grant:a1:push", { kind: "push", at: 1 });
			expect(await approvals.check(push, api(11, "w1"), BACKGROUND_CONTEXT)).toBeUndefined();
			expect(await approvals.pushRecentlyApproved("a1", "mac")).toBe(true);
			expect(await approvals.pushRecentlyApproved("a2", "mac")).toBe(false);
			expect(await approvals.pushRecentlyApproved(MAIN_SCOPE, "mac")).toBe(false);
			expect(await approvals.pushRecentlyApproved("a1", "cloud")).toBe(false);
			// A push a2's user approved, still running: a2's on that machine only.
			const asked = approvals.check(push, api(21, "w2"), BACKGROUND_CONTEXT);
			await new Promise((resolve) => setTimeout(resolve, 0));
			approvals.decide("w2", true);
			expect(await asked).toBeUndefined();
			state.storage.kv.delete("push-approved-until:a2:mac");
			expect(await approvals.pushRecentlyApproved("a2", "mac")).toBe(true);
			expect(await approvals.pushRecentlyApproved(MAIN_SCOPE, "mac")).toBe(false);
			expect(await approvals.pushRecentlyApproved("a2", "cloud")).toBe(false);
			// One from before scopes is Main's.
			state.storage.kv.put("push-approved-until", Date.now() + PUSH_WINDOW_MS);
			expect(await approvals.pushRecentlyApproved(MAIN_SCOPE, "mac")).toBe(true);
			expect(await approvals.pushRecentlyApproved("a1", "cloud")).toBe(false);
		});
	});
});

describe("in the AgentDO", () => {
	const faux = fauxProvider({ provider: "faux", models: [{ id: "chat" }] });
	beforeEach(() => {
		faux.setResponses([]);
		setAgentDepsFactory(() => {
			const models = createModels();
			models.setProvider(faux.provider);
			return {
				models,
				model: { provider: "faux", modelId: "chat" },
				jobModel: { provider: "faux", modelId: "chat" },
				mcpServers: [
					{ name: "gmail", url: "https://gmail.invalid/mcp" },
					{ name: "slack", url: "https://slack.invalid/mcp" },
				],
			};
		});
	});
	const inside = runInDurableObject as unknown as <T>(stub: DurableObjectStub, fn: (instance: any, state: DurableObjectState) => T | Promise<T>) => Promise<T>;
	async function call(stub: DurableObjectStub, path: string, method = "GET", body?: unknown) {
		const response = await stub.fetch(`https://agent${path}`, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
		return { status: response.status, body: (await response.json()) as any };
	}
	const make = async (stub: DurableObjectStub, extra: object = {}) => {
		const made = await call(stub, "/agents", "POST", { name: "Inbox manager", purpose: "Mail", model: { provider: "faux", modelId: "chat" }, extensions: ["web", "connectors"], ...extra });
		expect(made.status).toBe(201);
		return made.body as { id: string; conversationId: number };
	};
	const toolResults = (stub: DurableObjectStub, conversationId: number) =>
		inside(stub, async (instance) => {
			await instance.harness.waitForIdle(BACKGROUND_CONTEXT);
			const conversation = await instance.harness.conversation(conversationId, BACKGROUND_CONTEXT);
			const page = await conversation.entries({}, 100, undefined, BACKGROUND_CONTEXT);
			return (page.items as any[]).filter((e) => e.kind === "pi.tool-result").map((e) => JSON.stringify(e.model?.[0]?.content));
		});

	it("gives an agent only the connectors its record lists; Main and threads keep them all", async () => {
		const stub = env.AGENT.get(env.AGENT.idFromName("agent-approvals-connectors"));
		expect((await call(stub, "/agents")).body.connectors).toEqual(["gmail", "slack"]);
		const inbox = await make(stub, { connectors: ["gmail"] });
		const bare = await make(stub, { name: "No connectors" });
		const names = (conversationId: number) => inside(stub, (instance) => instance.mcpServersFor(conversationId).map((s: { name: string }) => s.name));
		expect(await names(inbox.conversationId)).toEqual(["gmail"]);
		expect(await names(bare.conversationId)).toEqual([]);
		expect(await names(1)).toEqual(["gmail", "slack"]);
		// The tool refuses another server outright (listing is no outward action, so nothing asks first).
		faux.setResponses([fauxAssistantMessage([fauxToolCall("mcp", { action: "list", server: "slack" })], { stopReason: "toolUse" }), fauxAssistantMessage("No.")]);
		const submitted = await call(stub, `/submit?conversation=${inbox.conversationId}`, "POST", { text: "list slack" });
		await call(stub, `/wait?submission=${submitted.body.submissionId}`);
		expect(await toolResults(stub, inbox.conversationId)).toEqual([expect.stringContaining("No connector named slack. Connectors: gmail.")]);
		// An edit narrows it at once: read live, nothing to re-apply.
		expect((await call(stub, `/agents/${inbox.id}`, "PATCH", { connectors: [] })).status).toBe(200);
		expect(await names(inbox.conversationId)).toEqual([]);
	});

	it("names the agent on its card, lists and revokes its grants in its settings, and drops them when it is deleted", async () => {
		const stub = env.AGENT.get(env.AGENT.idFromName("agent-approvals-routes"));
		const inbox = await make(stub, { connectors: ["gmail"] });
		await inside(stub, (_instance, state) => {
			state.storage.kv.put("approval:c1", { id: "c1", what: "Use gmail: send", detail: "{}", conversationId: String(inbox.conversationId), at: Date.now(), agentId: inbox.id, grant: { key: "mcp:gmail:send", label: "Use gmail: send" } } satisfies Approval);
		});
		expect(await inside(stub, (instance) => instance.pendingWithProposals())).toMatchObject([{ id: "c1", agent: { id: inbox.id, name: "Inbox manager", conversationId: inbox.conversationId } }]);
		expect((await call(stub, "/approvals/c1", "POST", { approve: true, always: true })).status).toBe(200);
		expect((await call(stub, `/agents/${inbox.id}/grants`)).body.grants).toMatchObject([{ kind: "mcp:gmail:send", label: "Use gmail: send" }]);
		// Main's list is Main's: unchanged.
		expect((await call(stub, "/approval-grants")).body.grants).toEqual([]);
		expect((await call(stub, "/agents/main/grants")).status).toBe(404);
		expect((await call(stub, "/agents/nobody/grants")).status).toBe(404);
		expect((await call(stub, `/agents/${inbox.id}/grants?kind=${encodeURIComponent("mcp:gmail:send")}`, "DELETE")).status).toBe(200);
		expect((await call(stub, `/agents/${inbox.id}/grants`)).body.grants).toEqual([]);
		// Its repository approvals are listed and revoked with them; Main's list never shows them.
		await inside(stub, (_instance, state) => state.storage.kv.put(`github-ci-approved:${inbox.id}:me/repo`, { repo: "me/repo", workflows: "w1", trees: ["a"], at: 1 }));
		expect((await call(stub, `/agents/${inbox.id}/grants`)).body.grants).toMatchObject([{ kind: "ci:me/repo", label: expect.stringContaining("me/repo") }]);
		expect((await call(stub, "/github-ci")).body.repositories).toEqual([]);
		expect((await call(stub, `/agents/${inbox.id}/grants?kind=${encodeURIComponent("ci:me/repo")}`, "DELETE")).status).toBe(200);
		expect((await call(stub, `/agents/${inbox.id}/grants`)).body.grants).toEqual([]);
		await inside(stub, (_instance, state) => state.storage.kv.put(`approval-grant:${inbox.id}:push`, { kind: "push", at: 1 }));
		expect((await call(stub, `/agents/${inbox.id}`, "DELETE")).status).toBe(200);
		expect(await inside(stub, (_instance, state) => [...state.storage.kv.list({ prefix: `approval-grant:${inbox.id}:` })])).toEqual([]);
	});

	it("scopes an agent's chat and its helpers to the agent, and Main's chats to Main", async () => {
		const stub = env.AGENT.get(env.AGENT.idFromName("agent-approvals-scope"));
		const inbox = await make(stub);
		await inside(stub, (_instance, state) => state.storage.kv.put("conversation-agent:9001", { agentId: inbox.id }));
		expect(await inside(stub, (instance) => [instance.approvals.scopeOf(String(inbox.conversationId)), instance.approvals.scopeOf("9001"), instance.approvals.scopeOf("1")])).toEqual([inbox.id, inbox.id, MAIN_SCOPE]);
		// The agent's chat parks an unanswered card; its helper's doesn't (its run is over by then).
		expect(await inside(stub, (instance) => [instance.parks(inbox.conversationId), instance.parks(9001)])).toEqual([true, false]);
	});

	it("opens GitHub's PR and comment tools to an agent whose record lists them, and to no thread", async () => {
		const stub = env.AGENT.get(env.AGENT.idFromName("agent-approvals-github"));
		// GitHub isn't set up in tests, so the form would refuse it: the records are written as an edit would leave them.
		const listing = (id: string, tools?: string[]) =>
			inside(stub, (instance) => {
				const record = instance.agents.get(id);
				instance.agents.update(id, { ...record, notes: undefined, extensions: ["github"], tools, connectors: record.connectors, thinkingLevel: record.thinkingLevel, pausedReason: record.pausedReason });
			});
		const coder = await make(stub, { name: "Coder" });
		const narrow = await make(stub, { name: "Narrow" });
		await listing(coder.id);
		await listing(narrow.id, ["github_pr"]);
		const plain = await make(stub, { name: "Plain" });
		const thread = (await call(stub, "/conversations", "POST", { kind: "thread" })).body.id as number;
		const has = (conversationId: number, tool: string) => inside(stub, (instance) => instance.agentHasTool(conversationId, "github", tool));
		expect(await has(coder.conversationId, "github_comment")).toBe(true);
		expect(await has(narrow.conversationId, "github_pr")).toBe(true);
		expect(await has(narrow.conversationId, "github_comment")).toBe(false);
		expect(await has(plain.conversationId, "github_pr")).toBe(false);
		expect(await has(thread, "github_pr")).toBe(false);
		// Paused or not, a deleted agent's chat never passes.
		await call(stub, `/agents/${coder.id}`, "DELETE");
		expect(await has(coder.conversationId, "github_comment")).toBe(false);
	});

	it("lists and revokes an agent's grants through the Worker, in the object that holds them", async () => {
		// The Worker reads `?agent=` as which object to ask: the agent's grants live in the user's own ("root").
		const stub = env.AGENT.get(env.AGENT.idFromName("root"));
		const inbox = await make(stub, { connectors: ["gmail"] });
		await inside(stub, (_instance, state) => state.storage.kv.put(`approval-grant:${inbox.id}:mcp:gmail:send`, { kind: "mcp:gmail:send", label: "Use gmail: send", at: 1 }));
		const through = async (path: string, method = "GET") => {
			const response = await worker.fetch(new Request(`https://pi.example${path}`, { method, headers: { authorization: "Bearer test-token" } }), { ...env, PI_TERM_TOKEN: "test-token" } as never);
			return { status: response.status, body: (await response.json()) as any };
		};
		// The app's own paths (public/app/state.js agentGrantsPath).
		expect((await through(agentGrantsPath(inbox.id))).body.grants).toMatchObject([{ kind: "mcp:gmail:send" }]);
		expect((await through(agentGrantsPath(inbox.id, "mcp:gmail:send"), "DELETE")).status).toBe(200);
		expect((await through(agentGrantsPath(inbox.id))).body.grants).toEqual([]);
		expect(await inside(stub, (_instance, state) => state.storage.kv.get(`approval-grant:${inbox.id}:mcp:gmail:send`))).toBeUndefined();
	});

	it("never lets an agent inherit Settings' run-without-approval for a connector tool; read-only ones still run unasked", async () => {
		const stub = env.AGENT.get(env.AGENT.idFromName("agent-approvals-exempt"));
		const inbox = await make(stub, { connectors: ["slack"] });
		const waited = approvalTiming.waitMs;
		approvalTiming.waitMs = 0;
		try {
			const checked = (conversationId: number, tool: string, taskId: string) =>
				inside(stub, async (instance, state) => {
					cacheTools(state.storage.kv, "slack", [{ name: "post_message" }, { name: "history", annotations: { readOnlyHint: true } }] as never);
					// The user chose in Settings: post_message runs without approval (for Main).
					setAskOverride(state.storage.kv, "slack", "post_message", false);
					const call = { name: "mcp", arguments: { action: "call", server: "slack", tool, arguments: {} } };
					return instance.approvals.check(call, api(conversationId, taskId), BACKGROUND_CONTEXT);
				});
			expect(await checked(1, "post_message", "e1")).toBeUndefined();
			expect((await checked(inbox.conversationId, "post_message", "e2"))?.block).toContain("still waits in the app");
			expect(await checked(inbox.conversationId, "history", "e3")).toBeUndefined();
			// Its own Always is what lets it run unasked, and a revoke takes that back.
			await inside(stub, (_instance, state) => state.storage.kv.put(`approval-grant:${inbox.id}:mcp:slack:post_message`, { kind: "mcp:slack:post_message", at: 1 }));
			expect(await checked(inbox.conversationId, "post_message", "e4")).toBeUndefined();
			expect((await call(stub, `/agents/${inbox.id}/grants?kind=${encodeURIComponent("mcp:slack:post_message")}`, "DELETE")).status).toBe(200);
			expect((await checked(inbox.conversationId, "post_message", "e5"))?.block).toContain("still waits in the app");
		} finally {
			approvalTiming.waitMs = waited;
		}
	});

	it("lends an Artifacts write only when every scope working on the machine has its own window there", async () => {
		type Lender = { artifactsRemote(runnerId: string, runnerToken: string, repo: string, scope: "read" | "write"): Promise<LentRemote> };
		const stub = env.AGENT.get(env.AGENT.idFromName("agent-approvals-lend"));
		const inbox = await make(stub);
		const lend = async () => (stub as unknown as Lender).artifactsRemote("mac", await mintRunnerToken(stub), "dumps", "write");
		const until = Date.now() + PUSH_WINDOW_MS;
		// Nothing runs on the Mac, so the write is Main's to have allowed: an agent's window lends it nothing.
		await inside(stub, (_instance, state) => state.storage.kv.put(`push-approved-until:${inbox.id}:mac`, until));
		expect(await lend()).toMatchObject({ status: 403 });
		// Main's on another machine neither.
		await inside(stub, (_instance, state) => state.storage.kv.put("push-approved-until:main:cloud", until));
		expect(await lend()).toMatchObject({ status: 403 });
		// Main's on the Mac: past the check (no binding in tests, so 503 from the next one).
		await inside(stub, (_instance, state) => state.storage.kv.put("push-approved-until:main:mac", until));
		expect(await lend()).toMatchObject({ status: 503 });
	});
});
