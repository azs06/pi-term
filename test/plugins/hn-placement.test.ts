import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { AgentDoc, type ConversationId, ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { beforeEach, describe, expect, it } from "vitest";
import { setAgentDepsFactory } from "../../src/agent-do.ts";
import { SCOUT_REFUSES } from "../../src/agents/agents.ts";
import type { ServerToClient } from "../../src/clients.ts";
// @ts-expect-error plain JS module shared with the browser
import { emptyState, extensionLabel, MAIN_CONVERSATION, reduce, threadPlugins } from "../../public/app/state.js";

// Where Hacker News, this build's own integration (the default registry, no test plugin), is offered: to an agent that
// names it, and to a thread once the user turns it on there; never to Main, temporary chats or coding sessions.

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

const turn = (stub: DurableObjectStub, id: number, on: boolean | string) => call(stub, `/conversations/${id}`, "PATCH", { plugins: { hn: on } });

describe("Hacker News, where it is offered", () => {
	it("to an agent that names it, by its name in the form; not to Main, a new thread, a temporary chat or a coding session", { timeout: 60_000 }, async () => {
		const stub = agent("hn-offered");
		expect((await call(stub, "/agents")).body.offered).toContain("hn");
		const made = await call(stub, "/agents", "POST", { name: "Scout", avatar: "🔭", purpose: "Read HN for me", model: { provider: "faux", modelId: "chat" }, extensions: ["web", "hn"] });
		expect(made.status).toBe(201);
		expect(hnTools(await toolsOffered(stub, made.body.conversationId))).toEqual(["hn_top", "hn_item", "hn_search"]);

		const thread = (await call(stub, "/conversations", "POST", { kind: "thread" })).body.id as number;
		const temp = (await call(stub, "/conversations", "POST", { kind: "temp" })).body.id as number;
		const session = await newSession(stub);
		for (const conversation of [undefined, thread, temp, session]) {
			const offered = await toolsOffered(stub, conversation);
			expect(offered).toContain("web_fetch");
			expect(hnTools(offered)).toEqual([]);
		}
		expect(sent).toEqual([]);
	});

	it("to a new thread once turned on there, beside the web, held as a scout from then on, and gone again once off, the thread still held", { timeout: 60_000 }, async () => {
		const stub = agent("hn-thread");
		const thread = (await call(stub, "/conversations", "POST", { kind: "thread" })).body.id as number;
		const before = await selected(stub, thread);
		const toolsBefore = await toolsOffered(stub, thread);

		const on = await turn(stub, thread, true);
		expect(on.status).toBe(200);
		const after = await selected(stub, thread);
		// What reaches the machine or private data is set aside while it is on (files and shell, Claude Code, GitHub...).
		expect(before).toEqual(expect.arrayContaining(["coding-tools", "machine", "claude-code", "files", "apps"]));
		expect(after).not.toContain("apps");
		expect(after.filter((name) => name !== "hn")).toEqual(before.filter((name) => !SCOUT_REFUSES.includes(name)));
		const offeredOn = await toolsOffered(stub, thread);
		expect(toolsBefore).toEqual(expect.arrayContaining(["bash", "read", "share_file", "claude_code"]));
		for (const tool of ["bash", "read", "share_file", "claude_code"]) expect(offeredOn).not.toContain(tool);
		expect(after.indexOf("hn")).toBeGreaterThan(after.indexOf("web"));
		expect(hnTools(await toolsOffered(stub, thread))).toEqual(["hn_top", "hn_item", "hn_search"]);
		// Turned on twice is on once; another thread is untouched.
		expect((await turn(stub, thread, true)).status).toBe(200);
		expect((await selected(stub, thread)).filter((name) => name === "hn")).toEqual(["hn"]);
		const other = (await call(stub, "/conversations", "POST", { kind: "thread" })).body.id as number;
		expect(hnTools(await toolsOffered(stub, other))).toEqual([]);

		// The thread's model reads the front page through it.
		let result = "";
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("hn_top", { limit: 1 })], { stopReason: "toolUse" }),
			(context) => {
				result = JSON.stringify((context.messages as { role: string; content?: unknown }[]).findLast((m) => m.role === "toolResult")?.content ?? "");
				return fauxAssistantMessage("done");
			},
		]);
		titler.setResponses([fauxAssistantMessage("HN")]);
		const submitted = await call(stub, `/submit?conversation=${thread}`, "POST", { text: "what's on HN?" });
		await call(stub, `/wait?submission=${submitted.body.submissionId}`);
		expect(sent).toEqual(["https://hacker-news.firebaseio.com/v0/topstories.json", "https://hacker-news.firebaseio.com/v0/item/1.json"]);
		expect(result).toContain('<plugin_data source=\\"hn\\">');
		expect(result).toContain("[1] Y Combinator");

		// Off, it is gone, and the thread stays held: posts it read are in its history.
		expect((await turn(stub, thread, false)).status).toBe(200);
		expect(await selected(stub, thread)).toEqual(before.filter((name) => !SCOUT_REFUSES.includes(name)));
		expect(hnTools(await toolsOffered(stub, thread))).toEqual([]);
		for (const tool of ["bash", "read", "share_file", "claude_code"]) expect(await toolsOffered(stub, thread)).not.toContain(tool);
		// It may be turned on again there, having talked: it was held already.
		expect((await turn(stub, thread, true)).status).toBe(200);
	});

	it("is refused in a thread that has talked already, which may hold what a search could carry out", { timeout: 60_000 }, async () => {
		const stub = agent("hn-used");
		const thread = (await call(stub, "/conversations", "POST", { kind: "thread" })).body.id as number;
		faux.setResponses([fauxAssistantMessage("hello")]);
		titler.setResponses([fauxAssistantMessage("Hi")]);
		const submitted = await call(stub, `/submit?conversation=${thread}`, "POST", { text: "read ~/notes/private.md" });
		await call(stub, `/wait?submission=${submitted.body.submissionId}`);
		const before = await selected(stub, thread);
		expect((await turn(stub, thread, true)).body.error).toMatch(/in a new chat only/);
		expect(await selected(stub, thread)).toEqual(before);
		expect(await inside(stub, (instance) => instance.sharesUserMd(thread))).toBe(true);
		// Turning one off that isn't on changes nothing either.
		expect((await turn(stub, thread, false)).status).toBe(200);
		expect(await selected(stub, thread)).toEqual(before);
	});

	it("keeps a saved name this build doesn't have (a binding missing for now) through on and off", { timeout: 60_000 }, async () => {
		const stub = agent("hn-ghost");
		const thread = (await call(stub, "/conversations", "POST", { kind: "thread" })).body.id as number;
		// A thread made where, say, GitHub was set up: its saved list names an extension this build hasn't installed.
		await inside(stub, async (instance) => {
			const conversation = await instance.harness.conversation(thread, BACKGROUND_CONTEXT);
			const saved = ((await instance.harness.snapshot(AgentDoc, thread as ConversationId, BACKGROUND_CONTEXT)) as { extensions: string[] }).extensions;
			await conversation.configure({ extensions: [...saved, "ghost"].map((name) => ({ name })) }, BACKGROUND_CONTEXT);
		});
		const before = await selected(stub, thread);
		expect(before).toContain("ghost");

		expect((await turn(stub, thread, true)).status).toBe(200);
		const on = await selected(stub, thread);
		expect(on).toContain("ghost");
		expect(on.filter((name) => name !== "hn")).toEqual(before.filter((name) => !SCOUT_REFUSES.includes(name)));
		expect((await turn(stub, thread, false)).status).toBe(200);
		expect(await selected(stub, thread)).toEqual(before.filter((name) => !SCOUT_REFUSES.includes(name)));
	});

	it("is refused for Main, a temporary chat, a coding session and an agent's chat, and for an id or value it doesn't know", { timeout: 60_000 }, async () => {
		const stub = agent("hn-refused");
		const thread = (await call(stub, "/conversations", "POST", { kind: "thread" })).body.id as number;
		const temp = (await call(stub, "/conversations", "POST", { kind: "temp" })).body.id as number;
		const session = await newSession(stub);
		const made = await call(stub, "/agents", "POST", { name: "Scout", avatar: "🔭", purpose: "Read HN for me", model: { provider: "faux", modelId: "chat" }, extensions: ["web"] });

		expect((await turn(stub, ROOT_CONVERSATION_ID as unknown as number, true)).status).toBe(404);
		expect((await turn(stub, temp, true)).body.error).toMatch(/in a thread only/);
		expect((await turn(stub, session, true)).body.error).toMatch(/in a thread only/);
		expect((await turn(stub, made.body.conversationId, true)).body.error).toMatch(/agent .*'s chat: change it at \/agents\//);
		expect((await call(stub, `/conversations/${thread}`, "PATCH", { plugins: { nope: true } })).body.error).toMatch(/unknown integration nope/);
		expect((await turn(stub, thread, "yes")).body.error).toMatch(/must be true or false/);
		expect((await call(stub, `/conversations/${thread}`, "PATCH", { plugins: ["hn"], title: "Kept" })).body.error).toMatch(/plugins must be an object/);
		// Refused, it changed nothing: not the tools, nor the title sent with it.
		for (const conversation of [undefined, thread, temp, session, made.body.conversationId]) expect(hnTools(await toolsOffered(stub, conversation))).toEqual([]);
		expect((await call(stub, "/conversations")).body.conversations.find((chat: { id: number }) => chat.id === thread).title).not.toBe("Kept");
	});

	it("is listed in every snapshot a client gets, and a thread's switch reaches the client showing it as its agent changing", { timeout: 60_000 }, async () => {
		const stub = agent("hn-client");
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
		// X needs a sign-in first, so it isn't ready; Reddit, draft only, needs none.
		expect(snapshot.plugins).toEqual([
			{ id: "hn", label: "Hacker News", ready: true },
			{ id: "x", label: "X", ready: false },
			{ id: "reddit", label: "Reddit", ready: true },
		]);
		expect((await turn(stub, thread, true)).status).toBe(200);
		await until((message) => message.type === "events" && message.events.some((event) => event.type === "agent_changed" && (event.agent.extensions as string[] | undefined)?.includes("hn") === true));
		socket.close();
	});
});

describe("the + menu's integrations", () => {
	const snapshot = (conversationId: number, extensions: string[]) => ({ type: "snapshot", conversationId, snapshot: { entries: [], agent: { extensions } }, plugins: [{ id: "hn", label: "Hacker News" }] });

	it("are a thread's only, each checked while its agent has it", () => {
		const state = emptyState();
		reduce(state, { type: "opened", conversationId: 7, kind: "thread", title: "" });
		reduce(state, snapshot(7, ["coding-tools", "web"]));
		expect(threadPlugins(state)).toEqual([{ id: "hn", label: "Hacker News", on: false }]);
		reduce(state, { type: "events", conversationId: 7, events: [{ type: "agent_changed", agent: { extensions: ["coding-tools", "web", "hn"] } }] });
		expect(threadPlugins(state)).toEqual([{ id: "hn", label: "Hacker News", on: true }]);
		for (const kind of ["temp", "agent", "session"]) {
			reduce(state, { type: "opened", conversationId: 8, kind, title: "" });
			reduce(state, snapshot(8, ["web"]));
			expect(threadPlugins(state)).toEqual([]);
		}
		reduce(state, { type: "opened", conversationId: MAIN_CONVERSATION, kind: "main", title: "" });
		reduce(state, snapshot(MAIN_CONVERSATION, ["web"]));
		expect(threadPlugins(state)).toEqual([]);
	});

	it("leave out one not set up, unless it is on there (to turn it off)", () => {
		const state = emptyState();
		const unready = (extensions: string[]) => ({ type: "snapshot", conversationId: 7, snapshot: { entries: [], agent: { extensions } }, plugins: [{ id: "x", label: "X", ready: false }] });
		reduce(state, { type: "opened", conversationId: 7, kind: "thread", title: "" });
		reduce(state, unready(["web"]));
		expect(threadPlugins(state)).toEqual([]);
		reduce(state, unready(["web", "x"]));
		expect(threadPlugins(state)).toEqual([{ id: "x", label: "X", on: true }]);
	});

	it("name an agent's chip as the snapshot does", () => {
		reduce(emptyState(), snapshot(7, []));
		expect(extensionLabel("hn")).toBe("Hacker News");
		expect(extensionLabel("web")).toBe("Web");
	});
});
