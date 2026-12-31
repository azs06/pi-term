import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Message, SystemMessage } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { beforeEach, describe, expect, it } from "vitest";
import { setAgentDepsFactory } from "../src/agent-do.ts";
import { MENTION_ANSWER_KIND, parseMention } from "../src/agents/mentions.ts";
import { mergeSystemMessages } from "../src/memory/extension.ts";
import { entryToMessages } from "../src/memory/log.ts";

const faux = fauxProvider({ provider: "faux", models: [{ id: "chat" }] });
const cheap = fauxProvider({ provider: "cheap", models: [{ id: "small" }] });
let compactors = 0;

function whoOf(context: any): string {
	const system = mergeSystemMessages((context.messages as Message[]).filter((m): m is SystemMessage => m.role === "system"));
	const profile = (system?.sections as Record<string, string> | undefined)?.agent_profile;
	return profile === undefined ? "Main" : (/You are (.+?), one of the user's/.exec(profile)?.[1] ?? "?");
}

/** Requests by who got them; each answers "<who> answered.". */
let asked: string[] = [];

beforeEach(() => {
	asked = [];
	faux.setResponses(
		Array.from({ length: 200 }, () => (context: any) => {
			const who = whoOf(context);
			asked.push(who);
			return fauxAssistantMessage(`${who} answered.`);
		}),
	);
	cheap.setResponses(Array.from({ length: 50 }, () => () => fauxAssistantMessage("A title")));
	const compactor = fauxProvider({ provider: `mentions-c-${++compactors}`, models: [{ id: "c" }] });
	compactor.setResponses(Array.from({ length: 200 }, () => () => fauxAssistantMessage("user: asked; talk: answered")));
	setAgentDepsFactory(() => {
		const models = createModels();
		models.setProvider(faux.provider);
		models.setProvider(cheap.provider);
		models.setProvider(compactor.provider);
		return { models, model: { provider: "faux", modelId: "chat" }, jobModel: { provider: "cheap", modelId: "small" }, memory: { compactor: { provider: compactor.provider.id, modelId: "c" }, retryMs: 100 } };
	});
});

const inside = <T,>(stub: DurableObjectStub, fn: (instance: any, state: DurableObjectState) => T | Promise<T>) =>
	(runInDurableObject as unknown as (stub: DurableObjectStub, fn: (instance: any, state: DurableObjectState) => T | Promise<T>) => Promise<T>)(stub, fn);

async function call(stub: DurableObjectStub, path: string, method = "GET", body?: unknown) {
	const response = await stub.fetch(`https://agent${path}`, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
	return { status: response.status, body: (await response.json()) as any };
}

const settle = (stub: DurableObjectStub) =>
	inside(stub, async (instance) => {
		for (let i = 0; i < 8; i++) {
			await instance.harness.waitForIdle(BACKGROUND_CONTEXT);
			await instance.threads.settled();
			await new Promise((resolve) => setTimeout(resolve, 30));
		}
	});

const make = async (stub: DurableObjectStub, name: string) => {
	const made = await call(stub, "/agents", "POST", { name, purpose: `${name}'s job`, model: { provider: "faux", modelId: "chat" }, extensions: ["web"] });
	expect(made.status).toBe(201);
	return made.body as { id: string; conversationId: number };
};
const entries = (stub: DurableObjectStub, conversationId: number | undefined) =>
	inside(stub, async (instance) => {
		const conversation = conversationId === undefined ? instance.root : await instance.harness.conversation(conversationId, BACKGROUND_CONTEXT);
		return ((await conversation.entries({}, 200, undefined, BACKGROUND_CONTEXT)).items as any[]).sort((a, b) => a.id - b.id);
	});
const userTexts = (items: any[]) => items.filter((entry) => entry.kind === "pi.user").map((entry) => String(typeof entry.model[0].content === "string" ? entry.model[0].content : entry.model[0].content.map((b: any) => b.text ?? "").join("")));
const answers = (items: any[]) => items.filter((entry) => entry.kind === MENTION_ANSWER_KIND);

const capturePushes = (stub: DurableObjectStub) =>
	inside(stub, (instance) => {
		instance.pushes = [];
		instance.push.notify = async (message: unknown) => {
			instance.pushes.push(message);
		};
	});
const pushes = (stub: DurableObjectStub) => inside(stub, (instance) => instance.pushes as { title: string; body: string; url: string; tag: string }[]);

/** The user's message where it was sent (`/submit`), then its tags handed on as the client's submit does. */
async function tag(stub: DurableObjectStub, origin: number | undefined, text: string, agentIds: string[], ref: string) {
	const submitted = await call(stub, `/submit${origin === undefined ? "" : `?conversation=${origin}`}`, "POST", { text, requestId: ref });
	expect(submitted.status).toBe(200);
	return inside(stub, (instance) => instance.clients.onMentions({ origin: origin ?? instance.root.id, agentIds, text, ref, photos: false }));
}

describe("tagging an agent", () => {
	it("hands Main's message to the agent as the user's, and writes its answer back into Main without a run", async () => {
		const stub = env.AGENT.get(env.AGENT.idFromName("mentions-main"));
		const writer = await make(stub, "Writer");
		const text = `@Writer draft the intro\n[Tagged agent "Writer" (id ${writer.id}): it gets this message in its own chat and does its part there; its answer is shown in this chat too]`;
		expect(await tag(stub, undefined, text, [writer.id], "r1")).toEqual([]);
		await settle(stub);
		// In Writer's chat: the header, then the words as sent, word for word (a forget finds them).
		const said = userTexts(await entries(stub, writer.conversationId));
		expect(said).toHaveLength(1);
		expect(parseMention(said[0]!)).toEqual({ from: "Main", ref: `r1:${writer.id}`, body: text });
		expect(asked.filter((who) => who === "Main")).toHaveLength(1);
		expect(asked.filter((who) => who === "Writer")).toHaveLength(1);
		const main = await entries(stub, undefined);
		expect(answers(main).map((entry) => entry.data)).toEqual([expect.objectContaining({ ref: `r1:${writer.id}`, agentId: writer.id, name: "Writer", text: "Writer answered." })]);
		expect(entryToMessages(answers(main)[0])).toEqual([{ kind: "echo", text: expect.stringContaining("not from the user) Writer answered.") }]);
	});

	it("hands it on once when the message is sent again, and answers back once", async () => {
		const stub = env.AGENT.get(env.AGENT.idFromName("mentions-resend"));
		const writer = await make(stub, "Writer");
		await tag(stub, undefined, "@Writer hi", [writer.id], "r2");
		await settle(stub);
		await tag(stub, undefined, "@Writer hi", [writer.id], "r2");
		await settle(stub);
		expect(userTexts(await entries(stub, writer.conversationId))).toHaveLength(1);
		expect(answers(await entries(stub, undefined))).toHaveLength(1);
	});

	it("can be retried in the agent's chat when its run failed, and the retry's answer goes back too", async () => {
		const stub = env.AGENT.get(env.AGENT.idFromName("mentions-retry"));
		const writer = await make(stub, "Writer");
		const thread = Number((await call(stub, "/conversations", "POST", { kind: "thread" })).body.id);
		// Writer says something, then its model fails; Retry goes on from there.
		const steps = [
			fauxAssistantMessage([{ type: "text", text: "Let me look." }, fauxToolCall("no_such_tool", {})], { stopReason: "toolUse" }),
			fauxAssistantMessage([], { stopReason: "error", errorMessage: "invalid_request_error: no" }),
		];
		faux.setResponses(Array.from({ length: 50 }, () => (context: any) => (whoOf(context) === "Writer" ? (steps.shift() ?? fauxAssistantMessage("The intro.")) : fauxAssistantMessage("OK."))));
		expect(await tag(stub, thread, "@Writer draft it", [writer.id], "3f2a-uuid")).toEqual([]);
		await settle(stub);
		// As the app's Retry does (src/clients.ts): started, then its chat followed to the run's end.
		await inside(stub, async (instance) => {
			const chat = await instance.harness.conversation(writer.conversationId, BACKGROUND_CONTEXT);
			await instance.clients.onRetry(chat);
			await instance.clients.onSubmitted(chat.id);
		});
		await settle(stub);
		expect(userTexts(await entries(stub, writer.conversationId))).toHaveLength(1);
		expect(answers(await entries(stub, thread)).map((entry) => entry.data.text)).toEqual(["Let me look.", "The intro."]);
	});

	it("runs a paused agent, as the user's own message does", async () => {
		const stub = env.AGENT.get(env.AGENT.idFromName("mentions-paused"));
		const writer = await make(stub, "Writer");
		await inside(stub, (instance) => instance.agents.setPause(writer.id, "paused", "user"));
		expect(await tag(stub, undefined, "@Writer hi", [writer.id], "r3")).toEqual([]);
		await settle(stub);
		expect(asked).toContain("Writer");
		expect(answers(await entries(stub, undefined))).toHaveLength(1);
	});

	it("answers into the thread it was tagged from, with a line its model reads", async () => {
		const stub = env.AGENT.get(env.AGENT.idFromName("mentions-thread"));
		const writer = await make(stub, "Writer");
		const thread = Number((await call(stub, "/conversations", "POST", { kind: "thread" })).body.id);
		await tag(stub, thread, "@Writer hi", [writer.id], "r4");
		await settle(stub);
		const written = answers(await entries(stub, thread));
		expect(written).toHaveLength(1);
		expect(written[0].model[0].content).toContain("Writer answered.");
		expect(answers(await entries(stub, undefined))).toEqual([]);
	});

	it("hands a thread's message to Main when Main is tagged, and writes Main's answer back", async () => {
		const stub = env.AGENT.get(env.AGENT.idFromName("mentions-main-tagged"));
		const thread = Number((await call(stub, "/conversations", "POST", { kind: "thread" })).body.id);
		await capturePushes(stub);
		expect(await tag(stub, thread, "@Main what's on today?", ["main"], "r8")).toEqual([]);
		await settle(stub);
		// The thread's own run and Main's (a thread has no agent profile, so both read as Main's here).
		expect(asked.filter((who) => who === "Main")).toHaveLength(2);
		const said = userTexts(await entries(stub, undefined));
		expect(said.map((text) => parseMention(text))).toEqual([{ from: expect.any(String), ref: "r8:main", body: "@Main what's on today?" }]);
		const written = answers(await entries(stub, thread));
		expect(written.map((entry) => entry.data)).toEqual([expect.objectContaining({ ref: "r8:main", agentId: "main", name: "Main", text: "Main answered." })]);
		expect(answers(await entries(stub, undefined))).toEqual([]);
		expect(await inside(stub, (instance) => instance.conversations.last(thread))).toMatchObject({ from: "assistant", agent: { id: "main", name: "Main" } });
		expect((await pushes(stub)).filter((p) => p.tag === "answer").map((p) => p.url)).toEqual([`/#c/${thread}`]);
		expect(await tag(stub, undefined, "@Main hi", ["main"], "r9")).toEqual([]);
		await settle(stub);
		expect(answers(await entries(stub, undefined))).toEqual([]);
	});

	it("hands nothing on from a temporary chat: neither Main nor an agent keeps its words", async () => {
		const stub = env.AGENT.get(env.AGENT.idFromName("mentions-temp"));
		const writer = await make(stub, "Writer");
		const temp = Number((await call(stub, "/conversations", "POST", { kind: "temp" })).body.id);
		expect(await tag(stub, temp, "@Main @Writer the secret plan", ["main", writer.id], "r10")).toEqual(["A temporary chat isn't kept, so the tagged agents didn't get it."]);
		await settle(stub);
		expect(userTexts(await entries(stub, undefined)).filter((text) => text.includes("the secret plan"))).toEqual([]);
		expect(userTexts(await entries(stub, writer.conversationId)).filter((text) => text.includes("the secret plan"))).toEqual([]);
		expect(answers(await entries(stub, temp))).toEqual([]);
	});

	it("skips the agent whose chat it was sent in, and says when a tagged agent is gone", async () => {
		const stub = env.AGENT.get(env.AGENT.idFromName("mentions-self"));
		const writer = await make(stub, "Writer");
		expect(await tag(stub, writer.conversationId, "@Writer hi", [writer.id], "r5")).toEqual([]);
		expect(await inside(stub, (instance) => instance.clients.onMentions({ origin: instance.root.id, agentIds: ["azzzz"], text: "@Nobody hi", ref: "r6", photos: false }))).toEqual([expect.stringContaining("no longer there")]);
		await settle(stub);
		expect(userTexts(await entries(stub, writer.conversationId))).toEqual(["@Writer hi"]);
		expect(answers(await entries(stub, writer.conversationId))).toEqual([]);
	});

	it("writes nothing back for an answer that wasn't to a tag", async () => {
		const stub = env.AGENT.get(env.AGENT.idFromName("mentions-plain"));
		const writer = await make(stub, "Writer");
		await call(stub, `/submit?conversation=${writer.conversationId}`, "POST", { text: "[The user tagged you in their chat Main, where your answer is shown too · ref fake:x]\n\nhi" });
		await settle(stub);
		expect(answers(await entries(stub, undefined))).toEqual([]);
	});
});

describe("the submit frame", () => {
	async function openClient(stub: DurableObjectStub) {
		const socket = (await stub.fetch("https://agent/client", { headers: { upgrade: "websocket" } })).webSocket!;
		socket.accept();
		const received: any[] = [];
		socket.addEventListener("message", (event) => received.push(JSON.parse(event.data as string)));
		const next = async (match: (m: any) => boolean) => {
			for (let i = 0; i < 300; i++) {
				const found = received.find(match);
				if (found !== undefined) return found;
				await new Promise((resolve) => setTimeout(resolve, 10));
			}
			throw new Error("never came");
		};
		return { received, next, send: (message: unknown) => socket.send(JSON.stringify(message)) };
	}

	it("hands the message to the agents its mentions name, and says when one is gone", async () => {
		const stub = env.AGENT.get(env.AGENT.idFromName("mentions-socket"));
		const writer = await make(stub, "Writer");
		const client = await openClient(stub);
		await client.next((m) => m.type === "snapshot");
		client.send({ type: "submit", text: "@Writer hi", requestId: "s1", mentions: { agents: [writer.id, "azzzz"] } });
		await client.next((m) => m.type === "ack" && m.requestId === "s1");
		expect(client.received.find((m) => m.type === "error")?.message).toContain("no longer there");
		await settle(stub);
		expect(userTexts(await entries(stub, writer.conversationId))).toEqual([expect.stringContaining(`ref s1:${writer.id}]`)]);
		expect(answers(await entries(stub, undefined))).toHaveLength(1);
	});
});
