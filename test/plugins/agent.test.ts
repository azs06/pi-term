import { abortAllDurableObjects, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { AgentDoc, type ConversationId, defineTool, ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { Type } from "typebox";
import { beforeEach, describe, expect, it } from "vitest";
import { setAgentDepsFactory } from "../../src/agent-do.ts";
import { type Approval, Approvals, grantFor, outwardCall } from "../../src/approvals/approvals.ts";
import { codemodeExtension, scriptText, UNTRUSTED_NOTE } from "../../src/codemode/extension.ts";
import type { PluginCall } from "../../src/plugins/types.ts";
import { addPlugins, API, fakePlugin, useBy } from "./fake.ts";

// Integrations in the Durable Object: offered to an agent that names one, and to no other chat; their writes ask, with
// a card the host builds; a read set to ask first asks, and a tool turned off is refused.

const faux = fauxProvider({ provider: "faux", models: [{ id: "chat" }] });
const titler = fauxProvider({ provider: "titler", models: [{ id: "haiku" }] });
let sent: { url: string; method: string; body?: string }[] = [];

beforeEach(() => {
	faux.setResponses([]);
	titler.setResponses([]);
	sent = [];
	setAgentDepsFactory(() => {
		const models = createModels();
		models.setProvider(faux.provider);
		models.setProvider(titler.provider);
		return {
			models,
			model: { provider: "faux", modelId: "chat" },
			jobModel: { provider: "titler", modelId: "haiku" },
			plugins: [fakePlugin({ kind: "none" })],
			pluginFetch: (async (url: string, init: RequestInit) => {
				sent.push({ url: String(url), method: init.method ?? "GET", ...(typeof init.body === "string" ? { body: init.body } : {}) });
				return init.method === "POST" ? new Response("{}", { status: 201 }) : Response.json({ id: "1", text: "a story" });
			}) as unknown as typeof fetch,
		};
	});
});

const agent = (name: string) => env.AGENT.get(env.AGENT.idFromName(name));
const inside = runInDurableObject as unknown as <T>(stub: DurableObjectStub, fn: (instance: any, state: DurableObjectState) => T | Promise<T>) => Promise<T>;

async function call(stub: DurableObjectStub, path: string, method = "GET", body?: unknown) {
	const response = await stub.fetch(`https://agent${path}`, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
	return { status: response.status, body: (await response.json()) as any };
}

const selected = (stub: DurableObjectStub, conversationId: number) => inside(stub, async (instance) => ((await instance.harness.snapshot(AgentDoc, conversationId as ConversationId, BACKGROUND_CONTEXT)) as { extensions?: string[] }).extensions ?? []);

/** The tools a conversation's agent is offered (undefined: the main chat). */
const toolsOffered = (stub: DurableObjectStub, conversation: number = ROOT_CONVERSATION_ID as unknown as number) =>
	inside(stub, async (instance) => ((await (await instance.harness.conversation(conversation, BACKGROUND_CONTEXT)).agent(BACKGROUND_CONTEXT)).tools as { name: string }[]).map((tool) => tool.name));

const scout = { name: "Scout", avatar: "🔭", purpose: "Watch Fake for me", model: { provider: "faux", modelId: "chat" } };

describe("where integrations are offered", () => {
	it("to an agent that names one, after the built-in extensions, and kept across a restart; to Main only while it is Main's, never to threads or temporary chats", { timeout: 60_000 }, async () => {
		let stub = agent("plugins-offered");
		// Not added in Settings: not offered, and an agent can't be given it.
		expect((await call(stub, "/agents")).body.offered).not.toContain("fake");
		expect((await call(stub, "/agents", "POST", { ...scout, extensions: ["web", "fake"] })).status).toBe(400);
		await addPlugins(stub, "fake");
		// Given to a scout, so Main doesn't hold it either (test/plugins/routing.test.ts has Main's own).
		await useBy(stub, "shared", "fake");
		const listed = await call(stub, "/agents");
		expect(listed.body.offered.at(-1)).toBe("fake");
		const made = await call(stub, "/agents", "POST", { ...scout, extensions: ["web", "fake"], tools: ["web_search", "fake_items"] });
		expect(made.status).toBe(201);
		expect(await selected(stub, made.body.conversationId)).toContain("fake");
		expect(await toolsOffered(stub, made.body.conversationId)).toEqual(expect.arrayContaining(["web_search", "fake_items"]));
		expect(await toolsOffered(stub, made.body.conversationId)).not.toContain("fake_post");

		// Each has its own tools (web_fetch among them), and none of the integration's.
		const thread = (await call(stub, "/conversations", "POST", { kind: "thread" })).body.id as number;
		const temp = (await call(stub, "/conversations", "POST", { kind: "temp" })).body.id as number;
		for (const conversation of [undefined, thread, temp]) {
			const offered = await toolsOffered(stub, conversation);
			expect(offered).toContain("web_fetch");
			expect(offered.filter((name) => name.startsWith("fake_"))).toEqual([]);
		}
		expect(await selected(stub, thread)).toEqual(expect.arrayContaining(["web"]));
		expect(await selected(stub, thread)).not.toContain("fake");

		// A restart checks each agent's extensions against what this build knows: an integration's id is one of them.
		await abortAllDurableObjects();
		stub = agent("plugins-offered");
		expect((await call(stub, `/agents/${made.body.id}`)).body.extensions).toEqual(["web", "fake"]);
		expect(await selected(stub, made.body.conversationId)).toContain("fake");
	});

	it("refuses an integration this build doesn't have", async () => {
		const stub = agent("plugins-unknown");
		expect((await call(stub, "/agents", "POST", { ...scout, extensions: ["nope"] })).body.error).toMatch(/unknown extension nope/);
	});
});

describe("an agent's integration writes", () => {
	it("ask first, with every argument on the host's card and no Always for a public post, then run once approved", { timeout: 60_000 }, async () => {
		const stub = agent("plugins-write");
		await addPlugins(stub, "fake");
		const made = (await call(stub, "/agents", "POST", { ...scout, extensions: ["fake"] })).body;
		const text = `A long reply ${"w".repeat(2_000)} with a link http://x.example`;
		let result = "";
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("fake_post", { text })], { stopReason: "toolUse" }),
			(context) => {
				result = JSON.stringify((context.messages as { role: string; content?: unknown }[]).findLast((m) => m.role === "toolResult")?.content ?? "");
				return fauxAssistantMessage("done");
			},
		]);
		const submitted = await call(stub, `/submit?conversation=${made.conversationId}`, "POST", { text: "post it" });
		let pending: Approval[] = [];
		for (let i = 0; i < 100 && pending.length === 0; i++) {
			pending = (await call(stub, "/approvals")).body.pending;
			if (pending.length === 0) await new Promise((resolve) => setTimeout(resolve, 20));
		}
		expect(pending).toHaveLength(1);
		expect(pending[0]).toMatchObject({ what: "Post to Fake", detail: `text: ${text}\n\nHas a link: $0.20`, agentId: made.id });
		expect(pending[0]!.grant).toBeUndefined();
		expect(sent).toEqual([]);
		expect((await call(stub, `/approvals/${pending[0]!.id}`, "POST", { approve: true })).status).toBe(200);
		await call(stub, `/wait?submission=${submitted.body.submissionId}`);
		expect(sent).toEqual([{ url: `${API}/v1/posts`, method: "POST", body: JSON.stringify({ text }) }]);
		expect(result).toContain("posted: 201");
	});
});

describe("approvals of integration tools", () => {
	const lookup = (calls: Record<string, PluginCall>) => (name: string) => calls[name];
	const card = (args: Record<string, unknown>) => ({ what: "Post to Fake", detail: JSON.stringify(args) });
	const calls = {
		fake_post: { plugin: "fake", effect: "write", setting: "ask", card },
		fake_like: { plugin: "fake", effect: "write", setting: "ask", card, grant: { key: "plugin:fake:fake_like", label: "Use Fake: fake_like" } },
		fake_items: { plugin: "fake", effect: "read", setting: "auto", card },
		fake_slow: { plugin: "fake", effect: "read", setting: "ask", card },
		fake_gone: { plugin: "fake", effect: "read", setting: "off", card },
	} satisfies Record<string, PluginCall>;
	const outward = (name: string, args: Record<string, string> = { text: "hi" }) => outwardCall({ name, arguments: args }, undefined, undefined, undefined, undefined, lookup(calls));

	it("asks for every write and a read set to ask first, refuses one turned off, and lets other reads run", () => {
		const text = "x".repeat(5_000);
		expect(outward("fake_post", { text })).toEqual({ what: "Post to Fake", detail: JSON.stringify({ text }), plugin: "fake" });
		expect(outward("fake_items")).toBeUndefined();
		expect(outward("fake_slow")).toMatchObject({ what: "Post to Fake" });
		expect(outward("fake_gone")).toMatchObject({ refuse: "fake_gone is turned off in Settings." });
		// Codemode refuses what has a `what`: one turned off has one too.
		expect(outward("fake_gone")?.what).toBeDefined();
		expect(outward("other_tool")).toBeUndefined();
	});

	it("lets an agent be always allowed only a tool its plugin says may be, and Main none", () => {
		expect(grantFor({ name: "fake_like", arguments: {} }, outward("fake_like")!, "agent-1")).toEqual({ key: "plugin:fake:fake_like", label: "Use Fake: fake_like" });
		expect(grantFor({ name: "fake_like", arguments: {} }, outward("fake_like")!, "main")).toBeUndefined();
		expect(grantFor({ name: "fake_post", arguments: {} }, outward("fake_post")!, "agent-1")).toBeUndefined();
	});

	it("blocks a call to a tool turned off, and a write in a scheduled job, without asking", async () => {
		const stub = env.STORAGE_PROBE.get(env.STORAGE_PROBE.idFromName("plugins-approvals-check"));
		await runInDurableObject(stub, async (_instance, state) => {
			const announced: unknown[] = [];
			const approvals = new Approvals({ kv: state.storage.kv, unattended: (id) => Number(id) === 7, announce: (pending) => void announced.push(pending), plugin: lookup(calls) });
			const api = (id: number) => ({ conversationId: id as ConversationId, taskId: 1 });
			expect(await approvals.check({ name: "fake_gone", arguments: {} }, api(1), BACKGROUND_CONTEXT)).toEqual({ block: "fake_gone is turned off in Settings." });
			expect((await approvals.check({ name: "fake_post", arguments: { text: "hi" } }, api(7), BACKGROUND_CONTEXT))?.block).toMatch(/Post to Fake needs the user's approval, and a scheduled job can't ask/);
			expect(await approvals.check({ name: "fake_items", arguments: {} }, api(1), BACKGROUND_CONTEXT)).toBeUndefined();
			expect(announced).toEqual([]);
		});
	});

	it("names integrations among what asks, in the approvals prompt", async () => {
		const stub = env.STORAGE_PROBE.get(env.STORAGE_PROBE.idFromName("plugins-approvals-prompt"));
		await runInDurableObject(stub, async (_instance, state) => {
			const section = new Approvals({ kv: state.storage.kv, unattended: () => false, announce: () => {} }).extension().sections![0]!;
			expect(await section.render({} as never, BACKGROUND_CONTEXT)).toContain("posts and replies through integrations");
		});
	});
});

describe("codemode", () => {
	it("declares an integration's read only while it runs unasked, and says its text is other people's", async () => {
		const read = defineTool({ name: "fake_items", description: "Read items.", parameters: Type.Object({ ids: Type.Array(Type.String()) }), execute: async () => ({ content: [{ type: "text", text: "" }] }) });
		const described = (pluginRead?: (name: string) => boolean) => codemodeExtension({ loader: env.LOADER!, tools: [read], outward: () => undefined, ...(pluginRead === undefined ? {} : { pluginRead }) }).tools![0]!.description;
		expect(described((name) => name === "fake_items")).toContain("fake_items");
		expect(described((name) => name === "other")).not.toContain("fake_items");
		expect(described()).not.toContain("fake_items");
		expect(scriptText({ ok: true, value: "x", logs: [] }, [{ name: "fake_items", on: "", status: "ok" }], (name) => name === "fake_items")).toContain(UNTRUSTED_NOTE);
	});
});
