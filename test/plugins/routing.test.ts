import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { AssistantMessage, Message, SystemMessage } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { beforeEach, describe, expect, it } from "vitest";
import { setAgentDepsFactory } from "../../src/agent-do.ts";
import { agentsExtension, integrationsText } from "../../src/agents/extension.ts";
import { mergeSystemMessages } from "../../src/memory/extension.ts";
import { addAllPlugins, addPlugins, useBy } from "./fake.ts";

// Main holds each integration the user added and left to Main (Settings' Used by, the default); one given to a scout it
// asks for by name (test/plugins/scouts.test.ts). Dedicated agents have those they name. Threads, temporary chats and
// coding sessions never have one, and can't reach agents at all. Main's prompt names each added one with whether it is
// set up (this build's registry: Hacker News and Reddit need no sign-in, X isn't signed in here); it can still propose an
// agent of its own with one, for the user's card.

const faux = fauxProvider({ provider: "faux", models: [{ id: "chat" }] });
const cheap = fauxProvider({ provider: "cheap", models: [{ id: "small" }] });

beforeEach(() => {
	faux.setResponses([]);
	cheap.setResponses([]);
	setAgentDepsFactory(() => {
		const models = createModels();
		models.setProvider(faux.provider);
		models.setProvider(cheap.provider);
		return { models, model: { provider: "faux", modelId: "chat" }, jobModel: { provider: "cheap", modelId: "small" }, pluginFetch: (async () => Response.json({})) as unknown as typeof fetch };
	});
});

const agent = (name: string) => env.AGENT.get(env.AGENT.idFromName(name));
const inside = runInDurableObject as unknown as <T>(stub: DurableObjectStub, fn: (instance: any, state: DurableObjectState) => T | Promise<T>) => Promise<T>;

async function call(stub: DurableObjectStub, path: string, method = "GET", body?: unknown) {
	const response = await stub.fetch(`https://agent${path}`, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
	return { status: response.status, body: (await response.json()) as any };
}

async function ask(stub: DurableObjectStub, text: string) {
	const submitted = await call(stub, "/submit", "POST", { text });
	expect(submitted.status).toBe(200);
	await call(stub, `/wait?submission=${submitted.body.submissionId}`);
	await inside(stub, (instance) => instance.harness.waitForIdle(BACKGROUND_CONTEXT));
}

const toolsOffered = (stub: DurableObjectStub, conversation: number = ROOT_CONVERSATION_ID as unknown as number) =>
	inside(stub, async (instance) => ((await (await instance.harness.conversation(conversation, BACKGROUND_CONTEXT)).agent(BACKGROUND_CONTEXT)).tools as { name: string }[]).map((tool) => tool.name));

const newSession = (stub: DurableObjectStub) =>
	inside(stub, async (instance) => (await instance.conversations.createSession((model: unknown, thinkingLevel?: string) => instance.agentFor({ model, thinkingLevel, session: true }), () => {})).id as number);

const sectionsOf = (context: any) => (mergeSystemMessages((context.messages as Message[]).filter((m): m is SystemMessage => m.role === "system"))?.sections ?? {}) as Record<string, string>;
const lastToolResult = (context: any) => JSON.stringify((context.messages as any[]).findLast((m) => m.role === "toolResult")?.content);

/** Main calls `agents` with each of `calls`, one a turn; the tool results and Main's `agents` section are collected. */
function mainCalls(calls: object[], results: string[], sections: string[] = []) {
	const steps: (() => AssistantMessage)[] = calls.map((args) => () => fauxAssistantMessage([fauxToolCall("agents", args as never)], { stopReason: "toolUse" }));
	const respond = (context: any) => {
		sections.push(sectionsOf(context).agents ?? "");
		if ((context.messages as any[]).at(-1)?.role === "toolResult") {
			results.push(lastToolResult(context));
			return fauxAssistantMessage("Done.");
		}
		return (steps.shift() ?? (() => fauxAssistantMessage("?")))();
	};
	faux.setResponses(Array.from({ length: calls.length * 2 + 2 }, () => respond));
}

const integrationTools = (names: string[]) => names.filter((name) => name.startsWith("hn_") || name.startsWith("x_"));

describe("integrations, where they are", () => {
	it("in Main while added and used by Main (the default), never in a thread, a temporary chat or a coding session, none of which but Main can reach an agent", { timeout: 60_000 }, async () => {
		const stub = agent("routing-placement");
		const before = await toolsOffered(stub);
		expect(integrationTools(before)).toEqual([]);
		await addAllPlugins(stub);
		const thread = (await call(stub, "/conversations", "POST", { kind: "thread" })).body.id as number;
		const temp = (await call(stub, "/conversations", "POST", { kind: "temp" })).body.id as number;
		const session = await newSession(stub);
		const main = await toolsOffered(stub);
		expect(integrationTools(main)).toEqual(expect.arrayContaining(["hn_top", "hn_search", "x_search", "x_mentions"]));
		expect(main).toContain("agents");
		// Right after where the web is, as an agent's come; everything else as it was.
		expect(main.filter((name) => !integrationTools([name]).length && !name.startsWith("reddit_") && !name.startsWith("gmail_"))).toEqual(before);
		expect(main.indexOf("hn_top")).toBeGreaterThan(main.indexOf("web_fetch"));
		for (const conversation of [thread, temp, session]) {
			const offered = await toolsOffered(stub, conversation);
			expect(offered).toContain("web_fetch");
			expect(integrationTools(offered)).toEqual([]);
			expect(offered).not.toContain("agents");
			expect(offered).not.toContain("message_agent");
		}
		// No switch turns one on in a thread.
		expect((await call(stub, `/conversations/${thread}`, "PATCH", { plugins: { hn: true } })).status).toBe(200);
		expect(integrationTools(await toolsOffered(stub, thread))).toEqual([]);

		// Given to a scout, it leaves Main's list; removed, so does the other; back to Main, or added again, it returns.
		await useBy(stub, "shared", "hn");
		expect(integrationTools(await toolsOffered(stub)).filter((name) => name.startsWith("hn_"))).toEqual([]);
		expect((await call(stub, "/plugins/x/remove", "POST")).status).toBe(200);
		expect(integrationTools(await toolsOffered(stub))).toEqual([]);
		await useBy(stub, "main", "hn");
		await addPlugins(stub, "x");
		expect(integrationTools(await toolsOffered(stub))).toEqual(expect.arrayContaining(["hn_top", "x_search"]));
	});
});

describe("Main and integrations", () => {
	it("names every integration in Main's prompt with whether it is set up, and how to link to a setup; nothing when there are none", () => {
		expect(integrationsText([])).toBeUndefined();
		const text = integrationsText([
			{ id: "hn", label: "Hacker News", ready: true, scout: true },
			{ id: "x", label: "X", ready: false, scout: true },
		])!;
		expect(text).toContain("Integrations: Hacker News (hn), X (x, not set up). They go to scouts, so you don't hold their tools:");
		expect(text).toContain("`agents message {integration, text}`");
		// Main's own: used through their tools, with no word of asking anyone.
		const own = integrationsText([
			{ id: "hn", label: "Hacker News", ready: true },
			{ id: "x", label: "X", ready: false },
		])!;
		expect(own).toContain("Integrations: Hacker News (hn), X (x, not set up). Use them through their tools. For one not set up");
		expect(own).not.toContain("agents message");
		// Some of each: those given to a scout are named.
		const mixed = integrationsText([
			{ id: "hn", label: "Hacker News", ready: true },
			{ id: "x", label: "X", ready: true, scout: true },
		])!;
		expect(mixed).toContain("X goes to a scout, so you don't hold its tools: for a request that needs one, `agents message {integration, text}`");
		expect(mixed).toContain("Use the other through its tools.");
		expect(text).toContain("For one not set up, say it needs the user's one-time setup, with its link as [Set up <label>](#settings/connectors/<id>).");
		// One line, in every turn of Main's.
		expect(text).not.toContain("\n");
		// No more proposing an agent for one: pi-term keeps it.
		expect(text).not.toContain("propose_agent");
	});

	it("has Main add at most a line to an integration's answer, which shows as a card, and relay any other agent's message as before", () => {
		const section = (integrations: { id: string; label: string; ready: boolean; scout?: true }[]) =>
			agentsExtension({ isRoot: () => true, integrations: () => integrations } as never).sections![0].render({ conversationId: 0 } as never, BACKGROUND_CONTEXT) as string;
		// An agent's message that answers no integration request (its own report, say): Main tells the user what matters,
		// which is also what a notification of its answer carries.
		const plain = section([]);
		expect(plain).toContain("Answer it with `agents message` only when it needs an answer, and tell the user what matters to them.");
		expect(plain).not.toMatch(/don't repeat|card above your reply/);
		// The answer to Main's own ask by integration: the card shows it all.
		expect(section([{ id: "hn", label: "Hacker News", ready: true, scout: true }])).toContain(
			"its answer comes in here as its message after your turn, which the user sees in full as a card above your reply: don't repeat or summarize that answer",
		);
	});

	it("tells Main which are set up, lets it propose an agent of its own with just an integration, and refuses one mixed with what a scout can't have, saying why", { timeout: 60_000 }, async () => {
		const stub = agent("routing-propose");
		await addAllPlugins(stub);
		const results: string[] = [];
		const sections: string[] = [];
		const brief = "Wants a morning read of HN on Rust and databases.";
		mainCalls(
			[
				{ action: "propose_agent", name: "HN scout", avatar: "H", purpose: "Read Hacker News for me", extensions: ["hn", "web"], brief },
				{ action: "propose_agent", name: "HN coder", purpose: "Read HN and try what it finds", extensions: ["hn", "coding-tools"], brief },
				{ action: "propose_agent", name: "X scout", purpose: "Read my mentions", extensions: ["x"], brief },
			],
			results,
			sections,
		);
		await ask(stub, "what's on Hacker News about Rust?");
		// Each, with whether it is set up: X isn't signed in here.
		expect(sections[0]).toContain("Integrations: Hacker News (hn), X (x, not set up), Reddit (reddit), Gmail (gmail, not set up).");
		expect(results[0]).toContain("Proposed the agent HN scout.");
		const [card] = (await inside(stub, (instance) => instance.pendingWithProposals() as any[])).filter((each) => each.kind === "agent");
		expect(card.agent).toMatchObject({ name: "HN scout", extensions: ["hn", "web"], shareUserMd: false, brief });

		await ask(stub, "and one that can code");
		expect(results[1]).toContain("hn reads what other people write and sends searches out, so an agent with it can't also have coding-tools");
		expect(results[1]).toContain("give that work to another agent");
		await ask(stub, "and my X mentions");
		expect(results[2]).toContain("x isn't set up on this deployment");
	});

	it("lists which agent has which integration", { timeout: 60_000 }, async () => {
		const stub = agent("routing-list");
		await addAllPlugins(stub);
		const made = await call(stub, "/agents", "POST", { name: "HN scout", avatar: "H", purpose: "Read Hacker News for me", model: { provider: "faux", modelId: "chat" }, extensions: ["web", "hn"] });
		expect(made.status).toBe(201);
		const results: string[] = [];
		mainCalls([{ action: "list" }], results);
		await ask(stub, "who reads HN?");
		expect(results[0]).toContain("tools web; integrations hn (Hacker News);");
	});
});
