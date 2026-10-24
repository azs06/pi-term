import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { AgentDoc, type ConversationId, ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { beforeEach, describe, expect, it } from "vitest";
import { setAgentDepsFactory } from "../../src/agent-do.ts";
import type { ServerToClient } from "../../src/clients.ts";
// @ts-expect-error plain JS module shared with the browser
import { emptyState, extensionLabel, reduce } from "../../public/app/state.js";
import { addPlugins } from "./fake.ts";

// Where Hacker News, this build's own integration (the default registry, no test plugin), is offered: to an agent that
// names it, and to Main while Settings leaves it to Main; never to threads, temporary chats or coding sessions, and a
// thread can't be given it.

const faux = fauxProvider({ provider: "faux", models: [{ id: "chat" }] });
const titler = fauxProvider({ provider: "titler", models: [{ id: "haiku" }] });
let sent: string[] = [];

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
			pluginFetch: (async (url: string) => {
				sent.push(String(url));
				if (String(url).endsWith("/topstories.json")) return Response.json([1]);
				return Response.json({ id: 1, type: "story", by: "pg", time: 1160418111, title: "Y Combinator", url: "http://ycombinator.com", score: 57, descendants: 15 });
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

const toolsOffered = (stub: DurableObjectStub, conversation: number = ROOT_CONVERSATION_ID as unknown as number) =>
	inside(stub, async (instance) => ((await (await instance.harness.conversation(conversation, BACKGROUND_CONTEXT)).agent(BACKGROUND_CONTEXT)).tools as { name: string }[]).map((tool) => tool.name));

/** A coding session's conversation, as a project's Start makes one (its tools a session's), without its project. */
const newSession = (stub: DurableObjectStub) =>
	inside(stub, async (instance) => (await instance.conversations.createSession((model: unknown, thinkingLevel?: string) => instance.agentFor({ model, thinkingLevel, session: true }), () => {})).id as number);

const hnTools = (names: string[]) => names.filter((name) => name.startsWith("hn_"));

describe("Hacker News, where it is offered", () => {
	it("to an agent that names it, by its name in the form, and to Main; not to a new thread, a temporary chat or a coding session", { timeout: 60_000 }, async () => {
		const stub = agent("hn-offered");
		await addPlugins(stub, "hn");
		expect((await call(stub, "/agents")).body.offered).toContain("hn");
		const made = await call(stub, "/agents", "POST", { name: "Scout", avatar: "🔭", purpose: "Read HN for me", model: { provider: "faux", modelId: "chat" }, extensions: ["web", "hn"] });
		expect(made.status).toBe(201);
		expect(hnTools(await toolsOffered(stub, made.body.conversationId))).toEqual(["hn_top", "hn_item", "hn_search"]);

		const thread = (await call(stub, "/conversations", "POST", { kind: "thread" })).body.id as number;
		const temp = (await call(stub, "/conversations", "POST", { kind: "temp" })).body.id as number;
		const session = await newSession(stub);
		expect(hnTools(await toolsOffered(stub))).toEqual(["hn_top", "hn_item", "hn_search"]);
		for (const conversation of [thread, temp, session]) {
			const offered = await toolsOffered(stub, conversation);
			expect(offered).toContain("web_fetch");
			expect(hnTools(offered)).toEqual([]);
		}
		expect(sent).toEqual([]);
	});

	it("is read through by the agent's model, framed as other people's words", { timeout: 60_000 }, async () => {
		const stub = agent("hn-read");
		await addPlugins(stub, "hn");
		const made = await call(stub, "/agents", "POST", { name: "Scout", avatar: "🔭", purpose: "Read HN for me", model: { provider: "faux", modelId: "chat" }, extensions: ["web", "hn"] });
		let result = "";
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("hn_top", { limit: 1 })], { stopReason: "toolUse" }),
			(context) => {
				result = JSON.stringify((context.messages as { role: string; content?: unknown }[]).findLast((m) => m.role === "toolResult")?.content ?? "");
				return fauxAssistantMessage("done");
			},
		]);
		const submitted = await call(stub, `/submit?conversation=${made.body.conversationId}`, "POST", { text: "what's on HN?" });
		await call(stub, `/wait?submission=${submitted.body.submissionId}`);
		expect(sent).toEqual(["https://hacker-news.firebaseio.com/v0/topstories.json", "https://hacker-news.firebaseio.com/v0/item/1.json"]);
		expect(result).toContain('<plugin_data source=\\"hn\\">');
		expect(result).toContain("[1] Y Combinator");
	});

	it("can't be turned on in a thread: there is no switch for it, and a PATCH naming it changes nothing", { timeout: 60_000 }, async () => {
		const stub = agent("hn-thread");
		const thread = (await call(stub, "/conversations", "POST", { kind: "thread" })).body.id as number;
		const before = await selected(stub, thread);
		expect((await call(stub, `/conversations/${thread}`, "PATCH", { plugins: { hn: true } })).status).toBe(200);
		expect(await selected(stub, thread)).toEqual(before);
		expect(hnTools(await toolsOffered(stub, thread))).toEqual([]);
	});

	it("is named in every snapshot a client gets, for an agent's chip", { timeout: 60_000 }, async () => {
		const stub = agent("hn-client");
		await addPlugins(stub, "hn");
		const thread = (await call(stub, "/conversations", "POST", { kind: "thread" })).body.id as number;
		const response = await stub.fetch(`https://agent/client?c=${thread}`, { headers: { upgrade: "websocket" } });
		const socket = response.webSocket!;
		socket.accept();
		const received: ServerToClient[] = [];
		socket.addEventListener("message", (event) => void received.push(JSON.parse(event.data as string) as ServerToClient));
		const until = async (match: (message: ServerToClient) => boolean) => {
			for (let i = 0; i < 200; i++) {
				const found = received.find(match);
				if (found) return found;
				await new Promise((resolve) => setTimeout(resolve, 20));
			}
			throw new Error("never came");
		};
		const snapshot = (await until((message) => message.type === "snapshot" && message.conversationId === thread)) as Extract<ServerToClient, { type: "snapshot" }>;
		// The ones the user added: X and Reddit, not added here, aren't named.
		expect(snapshot.plugins).toEqual([{ id: "hn", label: "Hacker News" }]);
		socket.close();
	});
});

describe("an integration's name in the app", () => {
	it("names an agent's chip as the snapshot does", () => {
		const state = emptyState();
		reduce(state, { type: "opened", conversationId: 7, kind: "agent", title: "Scout" });
		reduce(state, { type: "snapshot", conversationId: 7, snapshot: { entries: [], agent: { extensions: ["web", "hn"] } }, plugins: [{ id: "hn", label: "Hacker News" }] });
		expect(extensionLabel("hn")).toBe("Hacker News");
		expect(extensionLabel("web")).toBe("Web");
	});
});
