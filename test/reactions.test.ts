import { env } from "cloudflare:workers";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { EntryRecord } from "@earendil-works/pi-durable";
import { beforeEach, expect, it } from "vitest";
import { setAgentDepsFactory } from "../src/agent-do.ts";
import type { ServerToClient } from "../src/clients.ts";
import { entryToMessages } from "../src/memory/log.ts";
import { REACTION_KIND, REACTIONS } from "../src/reactions.ts";
// @ts-expect-error plain JS module shared with the browser
import { addReaction, emptyState, REACTIONS as APP_REACTIONS, reduce, transcript } from "../public/app/state.js";

const faux = fauxProvider({ provider: "faux", models: [{ id: "chat" }], tokensPerSecond: 1000 });

beforeEach(() => {
	setAgentDepsFactory(() => {
		const models = createModels();
		models.setProvider(faux.provider);
		return { models, model: { provider: "faux", modelId: "chat" } };
	});
});

async function openClient(stub: DurableObjectStub) {
	const response = await stub.fetch("https://agent/client", { headers: { upgrade: "websocket" } });
	const socket = response.webSocket!;
	socket.accept();
	const received: ServerToClient[] = [];
	const waiters: { match: (m: ServerToClient) => boolean; resolve: (m: ServerToClient) => void }[] = [];
	socket.addEventListener("message", (event) => {
		const message = JSON.parse(event.data as string) as ServerToClient;
		received.push(message);
		for (const waiter of [...waiters]) {
			if (waiter.match(message)) {
				waiters.splice(waiters.indexOf(waiter), 1);
				waiter.resolve(message);
			}
		}
	});
	const next = (match: (m: ServerToClient) => boolean) =>
		new Promise<ServerToClient>((resolve) => {
			const seen = received.find(match);
			if (seen) resolve(seen);
			else waiters.push({ match, resolve });
		});
	return { received, next, send: (message: unknown) => socket.send(JSON.stringify(message)) };
}

const hasEvent = (type: string) => (m: ServerToClient) => m.type === "events" && m.events.some((e) => e.type === type);
const appended = (kind: string) => (m: ServerToClient) =>
	m.type === "events" && m.events.some((e) => (e.type === "entry_appended" || e.type === "message_end") && (e as { entry?: EntryRecord }).entry?.kind === kind);
type Item = { kind: string; id: string | number; entry?: number; text?: string; reactions?: { emoji: string; user: boolean; agent: boolean }[] };

it("offers the same reactions in the app as the server accepts", () => {
	expect(APP_REACTIONS).toEqual(REACTIONS);
});

it("puts the user's reaction on the reply, takes it back, and refuses others, without starting a run", async () => {
	faux.setResponses([fauxAssistantMessage("Done: the report is filed.")]);
	const stub = env.AGENT.get(env.AGENT.idFromName("reactions-user"));
	const client = await openClient(stub);
	await client.next((m) => m.type === "snapshot");
	client.send({ type: "submit", text: "file the report", requestId: "s1" });
	await client.next(hasEvent("run_end"));
	const state = () => client.received.reduce((s, message) => reduce(s, message), emptyState());
	const reply = (transcript(state()) as Item[]).find((item) => item.kind === "assistant")!;
	const user = (transcript(state()) as Item[]).find((item) => item.kind === "user")!;
	expect(reply.entry).toEqual(expect.any(Number));

	client.send({ type: "react", entry: reply.entry, emoji: "🎉", on: true, key: "k1", requestId: "k1" });
	await client.next((m) => m.type === "ack" && m.requestId === "k1");
	await client.next(appended(REACTION_KIND));
	expect((transcript(state()) as Item[]).find((item) => item.id === reply.id)?.reactions).toEqual([{ emoji: "🎉", user: true, agent: false }]);
	// A resend (on reconnect) is the same reaction, not a second one.
	client.send({ type: "react", entry: reply.entry, emoji: "🎉", on: true, key: "k1", requestId: "k1" });
	await client.next((m) => m.type === "ack" && m.requestId === "k1" && client.received.filter((r) => r.type === "ack" && r.requestId === "k1").length === 2);

	client.send({ type: "react", entry: user.id, emoji: "👍", on: true, requestId: "bad-target" });
	expect(await client.next((m) => m.type === "error" && m.requestId === "bad-target")).toMatchObject({ message: "only the agent's replies take reactions" });
	client.send({ type: "react", entry: reply.entry, emoji: "🍕", on: true, requestId: "bad-emoji" });
	expect(await client.next((m) => m.type === "error" && m.requestId === "bad-emoji")).toMatchObject({ message: "not one of the reactions" });

	client.send({ type: "react", entry: reply.entry, emoji: "🎉", on: false, key: "k2", requestId: "k2" });
	await client.next((m) => m.type === "ack" && m.requestId === "k2");
	await new Promise((resolve) => setTimeout(resolve, 50));
	const after = state();
	expect((transcript(after) as Item[]).find((item) => item.id === reply.id)?.reactions).toBeUndefined();
	expect(after.entries.filter((e: EntryRecord) => e.kind === REACTION_KIND)).toHaveLength(2);
	expect(after.entries.filter((e: EntryRecord) => e.kind === "pi.user")).toHaveLength(1);
	expect(after.busy).toBe(false);
});

it("shows the agent's reaction on the user's message, not as a tool call", async () => {
	faux.setResponses([
		fauxAssistantMessage([fauxToolCall("react", { emoji: "🙏" })], { stopReason: "toolUse" }),
		fauxAssistantMessage("You're welcome."),
	]);
	const stub = env.AGENT.get(env.AGENT.idFromName("reactions-agent"));
	const client = await openClient(stub);
	await client.next((m) => m.type === "snapshot");
	client.send({ type: "submit", text: "thanks!" });
	await client.next(hasEvent("run_end"));
	const items = transcript(client.received.reduce((s, message) => reduce(s, message), emptyState())) as Item[];
	expect(items.map((item) => item.kind)).toEqual(["user", "assistant"]);
	expect(items[0].reactions).toEqual([{ emoji: "🙏", user: false, agent: true }]);
});

it("lets the agent react by memory id only to a message the user sent", async () => {
	faux.setResponses([
		fauxAssistantMessage("Done: the report is filed."),
		fauxAssistantMessage([fauxToolCall("react", { emoji: "👀", id: 2 }), fauxToolCall("react", { emoji: "✅", id: 0 })], { stopReason: "toolUse" }),
		fauxAssistantMessage("Noted."),
	]);
	const stub = env.AGENT.get(env.AGENT.idFromName("reactions-agent-id"));
	const client = await openClient(stub);
	await client.next((m) => m.type === "snapshot");
	client.send({ type: "submit", text: "file the report" });
	await client.next(hasEvent("run_end"));
	const state = () => client.received.reduce((s, message) => reduce(s, message), emptyState());
	const reply = (transcript(state()) as Item[]).find((item) => item.kind === "assistant")!;
	// Memory: 0 the user's message, 1 the reply, 2 the user's reaction to it (a `user` line, but no message of theirs).
	client.send({ type: "react", entry: reply.entry, emoji: "🎉", on: true, key: "k", requestId: "k" });
	await client.next(appended(REACTION_KIND));
	client.send({ type: "submit", text: "thanks" });
	await client.next((m) => hasEvent("run_end")(m) && client.received.filter(hasEvent("run_end")).length === 2);
	// By call: the two run at once, and whichever settles first is stored first.
	const messages = state().entries.flatMap((e: EntryRecord) => e.model ?? []) as { role: string; content: { type: string; id: string; arguments: { id?: number } }[]; toolCallId?: string; isError?: boolean }[];
	const reacted = (id: number) => messages.flatMap((m) => (m.role === "assistant" ? m.content : [])).find((block) => block.type === "toolCall" && block.arguments.id === id)?.id;
	const failed = (id: number) => messages.find((m) => m.role === "toolResult" && m.toolCallId === reacted(id))?.isError;
	expect([failed(2), failed(0)]).toEqual([true, false]);
	expect((transcript(state()) as Item[]).find((item) => item.kind === "user")?.reactions).toEqual([{ emoji: "✅", user: false, agent: true }]);
});

it("drops a forgotten reaction, whose emoji is erased, instead of showing its text", () => {
	const state = emptyState();
	state.entries = [
		{ id: 1, kind: "pi.assistant", model: [{ role: "assistant", content: [{ type: "text", text: "Hello." }] }] },
		{ id: 2, kind: REACTION_KIND, data: { entry: 1, emoji: "(forgotten at the user's request)", on: true, at: 0, excerpt: "(forgotten at the user's request)" } },
	];
	expect((transcript(state) as Item[])[0].reactions).toBeUndefined();
	expect(entryToMessages(state.entries[1] as EntryRecord)).toEqual([]);
});

it("shows the user's reaction at once, until the server records it", () => {
	const state = emptyState();
	state.entries = [
		{ id: 1, kind: "pi.user", model: [{ role: "user", content: "hi" }] },
		{ id: 2, kind: "pi.assistant", model: [{ role: "assistant", content: [{ type: "text", text: "Hello." }] }] },
	];
	const message = addReaction(state, 2, "❤️", true);
	expect(message).toMatchObject({ type: "react", entry: 2, emoji: "❤️", on: true, requestId: message.key });
	expect((transcript(state) as Item[])[1].reactions).toEqual([{ emoji: "❤️", user: true, agent: false }]);
	const data = { entry: 2, emoji: "❤️", on: true, at: 0, excerpt: "Hello.", key: message.key };
	reduce(state, { type: "events", events: [{ type: "entry_appended", entry: { id: 3, kind: REACTION_KIND, data } }] });
	expect(state.pendingReactions).toEqual([]);
	expect((transcript(state) as Item[])[1].reactions).toEqual([{ emoji: "❤️", user: true, agent: false }]);
});

it("logs the user's reaction in memory as their feedback", () => {
	const entry = (data: object) => ({ id: 5, kind: REACTION_KIND, data }) as unknown as EntryRecord;
	expect(entryToMessages(entry({ entry: 4, emoji: "👍", on: true, at: 0, excerpt: "Done: the report is filed." }))).toEqual([
		{ kind: "user", text: '(reacted 👍 to your reply "Done: the report is filed."; a reaction, not a request)' },
	]);
	expect(entryToMessages(entry({ entry: 4, emoji: "👍", on: false, at: 0, excerpt: "Done." }))).toEqual([
		{ kind: "user", text: '(took back their 👍 reaction to your reply "Done."; a reaction, not a request)' },
	]);
});
