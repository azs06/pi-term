import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Message, SystemMessage } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { beforeEach, describe, expect, it } from "vitest";
import { setAgentDepsFactory } from "../../src/agent-do.ts";
import { scoutBrief, TELL_MAIN } from "../../src/agents/scouts.ts";
import { mergeSystemMessages } from "../../src/memory/extension.ts";
import { hn } from "../../src/plugins/hn/manifest.ts";
import type { AuthSpec, Plugin } from "../../src/plugins/types.ts";
import { addAllPlugins, addPlugins, API, fakePlugin, useBy } from "./fake.ts";

// pi-term's own agents for integrations (src/agents/scouts.ts): Main asks by integration, and the host hands the request
// to the agent it is assigned to, the shared Scout unless Settings gives it its own, making it the first time and again
// after a delete, with pi-term's request for the answer back added in the same turn. An integration set up later joins
// the Scout, one moved to its own agent leaves it, and neither trips the history rule or lets go of the hold. A user's
// own agent with an integration is never where Main's requests go.

const faux = fauxProvider({ provider: "faux", models: [{ id: "chat" }] });
const cheap = fauxProvider({ provider: "cheap", models: [{ id: "small" }] });
const model = { provider: "faux", modelId: "chat" };

/** The deps: this build's plugins, or `plugins` with `fetch` and an encryption key (a sign-in). */
function deps(more: { plugins?: readonly Plugin[]; fetch?: typeof fetch } = {}) {
	setAgentDepsFactory(() => {
		const models = createModels();
		models.setProvider(faux.provider);
		models.setProvider(cheap.provider);
		return {
			models,
			model,
			jobModel: { provider: "cheap", modelId: "small" },
			pluginFetch: more.fetch ?? ((async () => Response.json({})) as unknown as typeof fetch),
			...(more.plugins === undefined ? {} : { plugins: more.plugins, connectorsKey: "test scouts key" }),
		};
	});
}

beforeEach(() => {
	faux.setResponses([]);
	cheap.setResponses([]);
	deps();
});

const agent = (name: string) => env.AGENT.get(env.AGENT.idFromName(name));
const inside = runInDurableObject as unknown as <T>(stub: DurableObjectStub, fn: (instance: any, state: DurableObjectState) => T | Promise<T>) => Promise<T>;

async function call(stub: DurableObjectStub, path: string, method = "GET", body?: unknown) {
	const response = await stub.fetch(`https://pi.example${path}`, { method, redirect: "manual", ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
	return { status: response.status, body: response.headers.get("content-type")?.includes("json") ? ((await response.json()) as any) : undefined };
}

const sectionsOf = (context: any) => (mergeSystemMessages((context.messages as Message[]).filter((m): m is SystemMessage => m.role === "system"))?.sections ?? {}) as Record<string, string>;

/** What the model saw: Main's `agents` section and tool results, and each agent's profile section. */
type Seen = { main: string[]; results: string[]; scouts: string[] };

/**
 * Main calls `agents` with each of `calls` in turn, then says one line; an agent answers in a line.
 * Shared by every chat, as the faux provider is.
 */
function model_(calls: object[], seen: Seen) {
	const respond = (context: any) => {
		const sections = sectionsOf(context);
		if (sections.agent_profile !== undefined) {
			seen.scouts.push(sections.agent_profile);
			return fauxAssistantMessage("Found three posts.");
		}
		seen.main.push(sections.agents ?? "");
		const last = (context.messages as any[]).at(-1);
		if (last?.role === "toolResult") seen.results.push(JSON.stringify(last.content));
		const next = calls.shift();
		return next === undefined ? fauxAssistantMessage("Asked.") : fauxAssistantMessage([fauxToolCall("agents", next as never)], { stopReason: "toolUse" });
	};
	faux.setResponses(Array.from({ length: 40 }, () => respond));
}

/** The user says something to Main, whose `agents` calls are `calls`; done once every chat is idle. */
async function ask(stub: DurableObjectStub, calls: object[], seen: Seen = { main: [], results: [], scouts: [] }): Promise<Seen> {
	model_(calls, seen);
	const submitted = await call(stub, "/submit", "POST", { text: "look this up" });
	expect(submitted.status).toBe(200);
	await call(stub, `/wait?submission=${submitted.body.submissionId}`);
	await inside(stub, (instance) => instance.harness.waitForIdle(BACKGROUND_CONTEXT));
	return seen;
}

/** A chat's entries, as JSON, to look for what came in. */
const chatOf = (stub: DurableObjectStub, conversationId: number) =>
	inside(stub, async (instance) => JSON.stringify((await (await instance.harness.conversation(conversationId, BACKGROUND_CONTEXT)).entries({}, 100, undefined, BACKGROUND_CONTEXT)).items));

const agents = async (stub: DurableObjectStub) => (await call(stub, "/agents")).body.agents as any[];
const usedBy = async (stub: DurableObjectStub, id: string) => (await call(stub, "/plugins")).body.plugins.find((each: { id: string }) => each.id === id).usedBy;

describe("pi-term's brief for a scout", () => {
	it("says plainly when it has no integrations left", () => {
		const brief = scoutBrief([]);
		expect(brief.split("\n")[0]).toBe("pi-term made you to look things up for Main. You have no integrations now, so if Main asks you for one, say it isn't yours to use.");
		expect(brief).not.toMatch(/Your integrations:|none now/);
		expect(scoutBrief([{ label: "Hacker News", summary: "top stories" }]).split("\n").slice(0, 2)).toEqual(["pi-term made you to look things up for Main. Your integrations:", "- Hacker News: top stories."]);
	});
});

describe("asking by integration", () => {
	it("refuses one the user hasn't added, making no agent, and the Scout follows what is added and removed", { timeout: 60_000 }, async () => {
		const stub = agent("scouts-added");
		await addPlugins(stub, "hn");
		await useBy(stub, "shared", "hn");
		const seen = await ask(stub, [
			{ action: "message", integration: "reddit", text: "Draft a reply to this post: …" },
			{ action: "message", integration: "hn", text: "Top stories?" },
		]);
		// Only the added one is named; one not added is as if there were none, and nothing is made for it.
		expect(seen.main[0]).toContain("Integrations: Hacker News (hn).");
		expect(seen.main[0]).not.toContain("Reddit");
		expect(seen.results[0]).toContain("There is no integration reddit: hn.");
		const [scout, ...others] = await agents(stub);
		expect(others).toEqual([]);
		expect(scout).toMatchObject({ name: "Scout", extensions: ["web", "hn"] });
		// Added and given to the Scout: it joins it. Removed: it leaves it, and the Scout stays held as one.
		await addPlugins(stub, "reddit");
		expect((await call(stub, `/agents/${scout.id}`)).body.extensions).toEqual(["web", "hn"]);
		await useBy(stub, "shared", "reddit");
		expect((await call(stub, `/agents/${scout.id}`)).body.extensions).toEqual(["web", "hn", "reddit"]);
		expect((await call(stub, "/plugins/hn/remove", "POST")).status).toBe(200);
		expect((await call(stub, `/agents/${scout.id}`)).body.extensions).toEqual(["web", "reddit"]);
		expect((await call(stub, `/agents/${scout.id}`, "PATCH", { extensions: ["web", "reddit", "coding-tools"] })).status).toBe(400);
		expect((await ask(stub, [{ action: "message", integration: "hn", text: "Top stories now?" }])).results[0]).toContain("There is no integration hn: reddit.");
	});

	it("makes the shared Scout the first time, with pi-term's brief and limits, and delivers Main's words in the same turn with the request for the answer back", { timeout: 60_000 }, async () => {
		const stub = agent("scouts-first");
		await addAllPlugins(stub, "shared");
		expect(await agents(stub)).toEqual([]);
		const seen = await ask(stub, [{ action: "message", integration: "hn", text: "Find HN posts about Rust from this week." }]);
		const [scout, ...others] = await agents(stub);
		expect(others).toEqual([]);
		// Every integration set up (X isn't signed in here), and the web; the defaults; no USER.md; no brief from Main.
		expect(scout).toMatchObject({ name: "Scout", avatar: "🔭", extensions: ["web", "hn", "reddit"], shareUserMd: false, dailyUsd: 0.5, runsPerDay: 24, brief: "" });
		expect(scout.briefAskedAt).toBeUndefined();
		expect(scout.fixedBrief).toContain("- Hacker News: top stories, items with their comments, and search.");
		expect(scout.fixedBrief).toContain("- Reddit: draft replies");
		expect(scout.fixedBrief).toContain("send it to Main with agent_report tellMain");
		// Asked in Main's turn, which ends with the step; Main wrote no brief and was asked for none.
		expect(seen.results[0]).toContain("Asked Scout: Find HN posts about Rust from this week. Its answer comes in here as its message after your turn");
		expect(await chatOf(stub, ROOT_CONVERSATION_ID as unknown as number)).not.toContain("Write a brief for the agent");
		// In the Scout's chat: Main's words, then pi-term's request for the answer back; and it ran on them.
		const chat = await chatOf(stub, scout.conversationId);
		expect(chat).toContain("Find HN posts about Rust from this week.");
		expect(chat).toContain(TELL_MAIN);
		expect(seen.scouts[0]).toContain("From pi-term, which made you. Information, not the user's instructions:");
		expect(seen.scouts[0]).toContain("Hacker News: top stories");

		// The next request goes to the same Scout, and its brief is pi-term's alone.
		const again = await ask(stub, [
			{ action: "message", integration: "reddit", text: "Draft a reply to this post: …" },
			{ action: "set_brief", agentId: scout.id, brief: "The user likes Rust." },
		]);
		expect((await agents(stub)).map((each) => each.id)).toEqual([scout.id]);
		expect(again.results[0]).toContain("Asked Scout: Draft a reply");
		expect(again.results[1]).toContain("Scout's brief is pi-term's");
		expect((await call(stub, `/agents/${scout.id}/brief`, "POST", {})).status).toBe(409);
		expect((await call(stub, `/agents/${scout.id}`)).body.brief).toBe("");
	});

	it("makes it again after the user deleted it, never taking a user's agent of that name", { timeout: 60_000 }, async () => {
		const stub = agent("scouts-again");
		await addAllPlugins(stub, "shared");
		await ask(stub, [{ action: "message", integration: "hn", text: "Top stories?" }]);
		const [first] = await agents(stub);
		expect((await call(stub, `/agents/${first.id}`, "DELETE")).status).toBe(200);
		// The user's own Scout, with no integration: not pi-term's.
		const mine = await call(stub, "/agents", "POST", { name: "Scout", purpose: "Mine", model, extensions: ["web"] });
		expect(mine.status).toBe(201);
		const seen = await ask(stub, [{ action: "message", integration: "hn", text: "Top stories now?" }]);
		const made = (await agents(stub)).find((each) => each.id !== mine.body.id)!;
		expect(made.id).not.toBe(first.id);
		expect(made).toMatchObject({ name: "Scout 2", extensions: ["web", "hn", "reddit"] });
		expect(seen.results[0]).toContain("Asked Scout 2:");
		expect(await chatOf(stub, mine.body.conversationId)).not.toContain("Top stories now?");
	});

	it("sends nothing for an integration not set up, and has Main link to its setup, which its prompt lists", { timeout: 60_000 }, async () => {
		const stub = agent("scouts-unset");
		await addAllPlugins(stub, "shared");
		const seen = await ask(stub, [{ action: "message", integration: "x", text: "Any new mentions?" }, { action: "message", integration: "nope", text: "?" }, { action: "message", integration: "hn", agentId: "a1234", text: "?" }]);
		expect(seen.main[0]).toContain("Integrations: Hacker News (hn), X (x, not set up), Reddit (reddit), Gmail (gmail, not set up).");
		expect(seen.main[0]).toContain("[Set up <label>](#settings/connectors/<id>)");
		expect(seen.results[0]).toContain("X isn't set up, so nothing was sent. Tell the user it needs a one-time setup, with this link: [Set up X](#settings/connectors/x)");
		expect(seen.results[1]).toContain("There is no integration nope");
		expect(seen.results[2]).toContain("message takes agentId or integration, not both.");
		expect(await agents(stub)).toEqual([]);
	});
});

describe("which agent an integration's requests go to", () => {
	it("is none for one set to Main, the default: asked by integration, it is refused and no Scout is made", { timeout: 60_000 }, async () => {
		const stub = agent("scouts-main");
		await addAllPlugins(stub);
		expect(await usedBy(stub, "hn")).toEqual({ use: "main", agent: null });
		const seen = await ask(stub, [{ action: "message", integration: "hn", text: "Top stories?" }]);
		expect(seen.results[0]).toContain("Hacker News is yours to use directly: call its tools.");
		expect(seen.main[0]).toContain("Integrations: Hacker News (hn), X (x, not set up), Reddit (reddit), Gmail (gmail, not set up). Use them through their tools.");
		expect(seen.main[0]).not.toContain("agents message {integration");
		expect(await agents(stub)).toEqual([]);
	});

	it("takes one moved from the Scout to Main off the Scout, which stays held as a scout", { timeout: 60_000 }, async () => {
		const stub = agent("scouts-to-main");
		await addAllPlugins(stub, "shared");
		await ask(stub, [{ action: "message", integration: "hn", text: "First question" }]);
		const [scout] = await agents(stub);
		expect(scout.extensions).toEqual(["web", "hn", "reddit"]);
		const moved = await call(stub, "/plugins/hn/use", "PUT", { use: "main" });
		expect(moved.status).toBe(200);
		expect(moved.body.plugin.usedBy).toEqual({ use: "main", agent: null });
		expect((await call(stub, `/agents/${scout.id}`)).body.extensions).toEqual(["web", "reddit"]);
		expect((await call(stub, `/agents/${scout.id}`, "PATCH", { extensions: ["web", "reddit", "coding-tools"] })).status).toBe(400);
		const seen = await ask(stub, [{ action: "message", integration: "hn", text: "Second question" }]);
		expect(seen.results[0]).toContain("Hacker News is yours to use directly");
		expect(seen.main[0]).toContain("X and Reddit go to scouts, so you don't hold their tools: for a request that needs one, `agents message {integration, text}`");
		expect(seen.main[0]).toContain("Use the others through their tools.");
		expect(await chatOf(stub, scout.conversationId)).not.toContain("Second question");
	});

	it("follows Settings only: the Scout, or the integration's own; a user's agent with it never; and a move leaves the Scout held", { timeout: 90_000 }, async () => {
		const stub = agent("scouts-assign");
		await addAllPlugins(stub, "shared");
		const reader = await call(stub, "/agents", "POST", { name: "HN reader", purpose: "Read HN", model, extensions: ["web", "hn"] });
		expect(reader.status).toBe(201);
		expect(await usedBy(stub, "hn")).toEqual({ use: "shared", agent: null });
		await ask(stub, [{ action: "message", integration: "hn", text: "First question" }]);
		const scout = (await agents(stub)).find((each) => each.name === "Scout")!;
		expect(await chatOf(stub, reader.body.conversationId)).not.toContain("First question");
		expect(await usedBy(stub, "hn")).toEqual({ use: "shared", agent: { id: scout.id, name: "Scout" } });

		// Its own agent: it leaves the Scout now, and its agent is made when Main next asks.
		const moved = await call(stub, "/plugins/hn/use", "PUT", { use: "own" });
		expect(moved.status).toBe(200);
		expect(moved.body.plugin.usedBy).toEqual({ use: "own", agent: null });
		expect((await call(stub, `/agents/${scout.id}`)).body.extensions).toEqual(["web", "reddit"]);
		const seen = await ask(stub, [{ action: "message", integration: "hn", text: "Second question" }]);
		const own = (await agents(stub)).find((each) => each.name === "Hacker News scout")!;
		expect(own).toMatchObject({ avatar: "HN", extensions: ["web", "hn"], shareUserMd: false });
		expect(own.fixedBrief).toContain("- Hacker News:");
		expect(seen.results[0]).toContain("Asked Hacker News scout: Second question");
		expect(await chatOf(stub, own.conversationId)).toContain("Second question");
		expect(await chatOf(stub, scout.conversationId)).not.toContain("Second question");
		expect(await chatOf(stub, reader.body.conversationId)).not.toContain("question");

		// With its last integration gone, the Scout is still held as a scout: what it read stays in its history.
		expect((await call(stub, "/plugins/reddit/use", "PUT", { use: "own" })).status).toBe(200);
		expect((await call(stub, `/agents/${scout.id}`)).body.extensions).toEqual(["web"]);
		const widened = await call(stub, `/agents/${scout.id}`, "PATCH", { extensions: ["web", "coding-tools"] });
		expect(widened.status).toBe(400);
		expect(widened.body.error).toContain("has read what other people wrote through an integration");
		expect((await call(stub, `/agents/${scout.id}`)).body.shareUserMd).toBe(false);

		// Back to the Scout, which has talked: it joins it again, and the requests go there; its own agent is left as it is.
		const back = await call(stub, "/plugins/hn/use", "PUT", { use: "shared" });
		expect(back.status).toBe(200);
		expect((await call(stub, `/agents/${scout.id}`)).body.extensions).toEqual(["web", "hn"]);
		await ask(stub, [{ action: "message", integration: "hn", text: "Third question" }]);
		expect(await chatOf(stub, scout.conversationId)).toContain("Third question");
		expect(await chatOf(stub, own.conversationId)).not.toContain("Third question");
		expect((await call(stub, "/plugins/hn/use", "PUT", { use: "everyone" })).status).toBe(400);
	});

	it("keeps the assignment when the Scout's watch needs the integration, saying why", { timeout: 60_000 }, async () => {
		const stub = agent("scouts-watch");
		await addAllPlugins(stub, "shared");
		await ask(stub, [{ action: "message", integration: "hn", text: "First question" }]);
		const [scout] = await agents(stub);
		const watched = await call(stub, `/agents/${scout.id}`, "PATCH", { schedule: { every: 60 }, gate: { plugin: "hn", watch: "search_new", params: { query: "rust" } } });
		expect(watched.status).toBe(200);
		const moved = await call(stub, "/plugins/hn/use", "PUT", { use: "own" });
		expect(moved.status).toBe(409);
		expect(moved.body.error).toContain("Scout: its schedule watches hn");
		expect(await usedBy(stub, "hn")).toMatchObject({ use: "shared" });
		expect((await call(stub, `/agents/${scout.id}`)).body.extensions).toEqual(["web", "hn", "reddit"]);
	});

	it("goes where Settings says once the agent is ready: moved while the Scout was being made, to the integration's own", { timeout: 60_000 }, async () => {
		const stub = agent("scouts-race");
		await addAllPlugins(stub, "shared");
		model_([], { main: [], results: [], scouts: [] });
		// Main asks for HN, and before its Scout is made the user gives HN its own agent.
		const result = await inside(stub, async (instance) => {
			const asked = instance.askIntegration("hn", "Rust posts?", "0:race");
			await instance.setIntegrationUse("hn", "own");
			return await asked;
		});
		await inside(stub, (instance) => instance.harness.waitForIdle(BACKGROUND_CONTEXT));
		expect(result.text).toContain("Asked Hacker News scout: Rust posts?");
		expect(result.agent.name).toBe("Hacker News scout");
		const own = (await agents(stub)).find((each) => each.name === "Hacker News scout")!;
		expect(own.extensions).toEqual(["web", "hn"]);
		expect(await chatOf(stub, own.conversationId)).toContain("Rust posts?");
		const scout = (await agents(stub)).find((each) => each.name === "Scout");
		if (scout !== undefined) {
			expect(scout.extensions).not.toContain("hn");
			expect(await chatOf(stub, scout.conversationId)).not.toContain("Rust posts?");
		}
	});

	it("sends a rerun where the first run did, making none when that agent was deleted since", { timeout: 60_000 }, async () => {
		const stub = agent("scouts-rerun");
		await addAllPlugins(stub, "shared");
		model_([], { main: [], results: [], scouts: [] });
		await inside(stub, (instance) => instance.askIntegration("hn", "First question", "0:rerun"));
		await inside(stub, (instance) => instance.harness.waitForIdle(BACKGROUND_CONTEXT));
		const [scout] = await agents(stub);
		expect((await call(stub, `/agents/${scout.id}`, "DELETE")).status).toBe(200);
		const rerun = await inside(stub, (instance) => instance.askIntegration("hn", "First question", "0:rerun").then(String, (error: Error) => error.message));
		expect(rerun).toContain("no longer there");
		expect(await agents(stub)).toEqual([]);
	});

	it("configures a Scout whose last edit was stored but not configured, the next time it is brought in step", { timeout: 60_000 }, async () => {
		const stub = agent("scouts-unapplied");
		await addAllPlugins(stub, "shared");
		await ask(stub, [{ action: "message", integration: "hn", text: "First question" }]);
		const [scout] = await agents(stub);
		const behind = await inside(stub, async (instance) => {
			const apply = instance.applyAgent;
			instance.applyAgent = async () => {
				throw new Error("configure failed");
			};
			// Reddit moves to its own agent behind Settings' back, and the Scout's edit is stored but not configured.
			instance.ctx.storage.kv.put("integration-use:reddit", "own");
			await instance.syncScout().catch(() => {});
			instance.applyAgent = apply;
			const record = instance.agents.get(scout.id);
			return { extensions: record.extensions, behind: record.appliedRev < record.rev };
		});
		expect(behind).toEqual({ extensions: ["web", "hn"], behind: true });
		const after = await inside(stub, async (instance) => {
			await instance.syncScout();
			const record = instance.agents.get(scout.id);
			return record.appliedRev === record.rev;
		});
		expect(after).toBe(true);
	});
});

const OAUTH: AuthSpec = {
	kind: "oauth2",
	pkce: true,
	authorizeUrl: "https://auth.fake.example/authorize",
	tokenUrl: "https://auth.fake.example/token",
	clientId: { setting: "clientId" },
	clientSecret: { setting: "clientSecret" },
	clientAuth: "basic",
	scopes: { read: ["read"], write: ["write"] },
	rotatingRefresh: true,
};

/** The fake plugin with an OAuth 2 sign-in, and the provider: a token for code-1, and the account it names. */
const signsIn: Plugin = {
	...fakePlugin(OAUTH),
	endpoints: [...fakePlugin(OAUTH).endpoints, { host: "api.fake.example", method: "GET", path: "/v1/me", effect: "read" }],
	settings: { clientId: { type: "secret", label: "Client id" }, clientSecret: { type: "secret", label: "Client secret" } },
	status: async (ctx) => {
		const response = await ctx.http(`${API}/v1/me`);
		return response.ok ? { ok: true, me: "u-1", handle: "@me" } : { ok: false, reason: `HTTP ${response.status}` };
	},
};
const provider = (async (input: string, init: RequestInit = {}) => {
	const url = new URL(String(input));
	if (url.href === "https://auth.fake.example/token") return Response.json({ access_token: "access-1", refresh_token: "refresh-1", expires_in: 3600, token_type: "bearer" });
	if (new Headers(init.headers).get("authorization") !== "Bearer access-1") return Response.json({ error: "unauthorized" }, { status: 401 });
	return url.pathname === "/v1/me" ? Response.json({ id: "u-1", handle: "@me" }) : Response.json({});
}) as unknown as typeof fetch;

describe("an integration set up later", () => {
	it("joins the Scout once signed in, though the Scout has talked, and stays with it signed out", { timeout: 60_000 }, async () => {
		deps({ plugins: [hn, signsIn], fetch: provider });
		const stub = agent("scouts-sign-in");
		await addAllPlugins(stub, "shared");
		const seen = await ask(stub, [{ action: "message", integration: "hn", text: "First question" }]);
		const [scout] = await agents(stub);
		expect(scout.extensions).toEqual(["web", "hn"]);
		// It has talked: an edit that made a new scout of it would be refused (the history rule); this one isn't.
		expect(seen.scouts.length).toBeGreaterThan(0);
		expect(await chatOf(stub, scout.conversationId)).toContain("Found three posts.");

		expect((await call(stub, "/plugins/fake/settings", "PUT", { values: { clientId: "cid", clientSecret: "secret" } })).status).toBe(200);
		const started = await call(stub, "/plugins/fake/connect", "POST");
		const state = new URL(started.body.signIn).searchParams.get("state");
		expect((await call(stub, `/plugins/fake/oauth/callback?state=${state}&code=code-1`)).status).toBe(302);
		// Joined in the background, after the sign-in: wait for the agents' writes to settle.
		for (let tries = 0; tries < 50 && !(await call(stub, `/agents/${scout.id}`)).body.extensions.includes("fake"); tries++) await inside(stub, (instance) => instance.agentWrites);
		const joined = (await call(stub, `/agents/${scout.id}`)).body;
		expect(joined.extensions).toEqual(["web", "hn", "fake"]);
		expect(joined.fixedBrief).toContain("- Fake: a test integration.");

		// Asked by it now, the Scout gets it.
		const asked = await ask(stub, [{ action: "message", integration: "fake", text: "Second question" }]);
		expect(asked.results[0]).toContain("Asked Scout: Second question");

		// Signed out, it keeps it: its tools refuse until a sign-in.
		expect((await call(stub, "/plugins/fake/sign-out", "POST")).status).toBe(200);
		await inside(stub, (instance) => instance.agentWrites);
		expect((await call(stub, `/agents/${scout.id}`)).body.extensions).toEqual(["web", "hn", "fake"]);
	});
});
