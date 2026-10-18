import { env } from "cloudflare:workers";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { beforeEach, expect, it } from "vitest";
import { setAgentDepsFactory } from "../src/agent-do.ts";
import type { ServerToClient } from "../src/clients.ts";
import type { FromRunner } from "../src/runner/protocol.ts";
// @ts-expect-error plain JS module shared with the browser
import { answerPath, emptyState, reduce, transcript } from "../public/app/state.js";
import { openRunnerSocket } from "./helpers.ts";

const faux = fauxProvider({ provider: "faux", models: [{ id: "chat" }], tokensPerSecond: 60 });

beforeEach(() => {
	setAgentDepsFactory(() => {
		const models = createModels();
		models.setProvider(faux.provider);
		return { models, model: { provider: "faux", modelId: "chat" } };
	});
});

/** A client socket that records every message and can wait for one matching a predicate. */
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
	return { socket, received, next, send: (message: unknown) => socket.send(JSON.stringify(message)) };
}

const hasEvent = (type: string) => (m: ServerToClient) => m.type === "events" && m.events.some((e) => e.type === type);

it("streams a run to a connected client, and a late joiner gets it in its snapshot", async () => {
	faux.setResponses([fauxAssistantMessage(`Hello there, streamed. ${"More words arrive in pieces. ".repeat(8)}`)]);
	const stub = env.AGENT.get(env.AGENT.idFromName("clients"));
	const client = await openClient(stub);

	const first = await client.next((m) => m.type === "snapshot");
	expect(first.type === "snapshot" && first.snapshot.entries).toEqual([]);
	expect(first.type === "snapshot" && first.runners).toEqual([]);

	client.send({ type: "submit", text: "hi", requestId: "c1" });
	const ack = await client.next((m) => m.type === "ack");
	expect(ack).toMatchObject({ type: "ack", requestId: "c1", submissionId: expect.any(Number) });
	await client.next(hasEvent("run_end"));

	const types = client.received.flatMap((m) => (m.type === "events" ? m.events.map((e) => e.type) : []));
	expect(types).toContain("run_start");
	expect(types).toContain("message_update"); // streamed deltas, not just the final message
	expect(types).toContain("message_end");

	const late = await openClient(stub);
	const snapshot = await late.next((m) => m.type === "snapshot");
	const kinds = snapshot.type === "snapshot" ? snapshot.snapshot.entries.map((e) => e.kind) : [];
	expect(kinds).toContain("pi.user");
	expect(kinds).toContain("pi.assistant");
	expect(JSON.stringify(snapshot)).toContain("Hello there, streamed.");
});

it("reports bad requests as errors without dropping the socket", async () => {
	const stub = env.AGENT.get(env.AGENT.idFromName("clients-errors"));
	const client = await openClient(stub);
	await client.next((m) => m.type === "snapshot");
	client.send({ type: "submit", text: "   ", requestId: "empty" });
	expect(await client.next((m) => m.type === "error")).toMatchObject({ requestId: "empty", message: "empty message" });
	client.socket.send("{not json");
	expect(await client.next((m) => m.type === "error" && m.message === "malformed message")).toBeTruthy();
});

it("rebuilds the same transcript from live events as from a late joiner's snapshot", async () => {
	faux.setResponses([
		fauxAssistantMessage([fauxToolCall("bash", { command: "echo from-mac" })], { stopReason: "toolUse" }),
		fauxAssistantMessage(`The Mac said hi. ${"Streaming text. ".repeat(6)}`),
	]);
	const stub = env.AGENT.get(env.AGENT.idFromName("clients-replay"));
	const runner = await openRunnerSocket(stub);
	const send = (frame: FromRunner) => runner.send(JSON.stringify(frame));
	runner.addEventListener("message", (event) => {
		const frame = JSON.parse(event.data as string);
		if (frame.type !== "call") return;
		send({ type: "output", id: frame.id, text: "from-mac\n" });
		send({ type: "result", id: frame.id, ok: true, value: { exitCode: 0 } });
	});
	send({ type: "hello", runnerId: "mac", hostname: "test-mac", platform: "darwin", home: "/Users/test", version: "test" });

	const client = await openClient(stub);
	await client.next((m) => m.type === "snapshot");
	client.send({ type: "submit", text: "say hi from the mac" });
	await client.next(hasEvent("run_end"));

	const streamed = client.received.reduce((state, message) => reduce(state, message), emptyState());
	expect(streamed.busy).toBe(false);
	expect(streamed.live).toBeNull();
	const late = await openClient(stub);
	const fromSnapshot = reduce(emptyState(), await late.next((m) => m.type === "snapshot"));

	const items = transcript(streamed);
	expect(items).toEqual(transcript(fromSnapshot));
	expect(items.map((item: { kind: string }) => item.kind)).toEqual(["user", "tool", "assistant"]);
	expect(items[1]).toMatchObject({ name: "bash", args: { command: "echo from-mac" }, status: "done", isError: false });
	expect(items[1].result).toContain("from-mac");
	expect(items[2].text).toContain("The Mac said hi.");
	expect(fromSnapshot.runners).toEqual([
		{ runnerId: "mac", hostname: "test-mac", online: true, models: [], primary: true, state: "online", restricted: false, lastSeenAt: expect.any(Number) },
	]);
});

it("answers a status request with current runner status", async () => {
	const stub = env.AGENT.get(env.AGENT.idFromName("clients-status"));
	const client = await openClient(stub);
	await client.next((m) => m.type === "snapshot");
	client.send({ type: "status" });
	expect(await client.next((m) => m.type === "runners")).toMatchObject({ type: "runners", runners: [] });
});

const CHOICES = [
	{ value: "openai/gpt-6.1-sol", label: "GPT-6.1 Sol", viaMac: true, fallbacks: ["Claude Sonnet 5.5", "DeepSeek V4.1 Flash"] },
	{ value: "anthropic/claude-sonnet-5-5", label: "Claude Sonnet 5.5", viaMac: false },
];

it("says which model answered where that changes, and why a fallback stood in", () => {
	const reply = (id: number, provider: string, model: string, extra: object = {}) => ({
		id,
		kind: "pi.assistant",
		model: [{ role: "assistant", provider, model, content: [{ type: "text", text: `from ${model}` }], stopReason: "stop", ...extra }],
	});
	const asleep = { fallback: { requested: "openai/gpt-6.1-sol", reasons: ["openai/gpt-6.1-sol: OpenAI (via your Mac) is unavailable: no connected runner relays it (the Mac may be asleep)"] } };
	const failed = { fallback: { requested: "openai/gpt-6.1-sol", reasons: ["openai/gpt-6.1-sol: usage limit reached"] } };
	const shown = (entries: object[]) =>
		transcript({ ...emptyState(), choices: CHOICES, entries } as never).map((item: { kind: string; text?: string }) => (item.kind === "divider" ? item.text : item.kind));

	// The first answer after a reload says so too when it was a fallback; a deliberate switch is named without a reason.
	expect(shown([reply(1, "anthropic", "claude-sonnet-5-5", asleep), reply(2, "anthropic", "claude-sonnet-5-5", asleep), reply(3, "openai", "gpt-6.1-sol")])).toEqual([
		"Claude Sonnet 5.5 answered for GPT-6.1 Sol: the Mac was asleep or not relaying it",
		"assistant",
		"assistant",
		"Now answering: GPT-6.1 Sol",
		"assistant",
	]);
	expect(shown([reply(1, "openai", "gpt-6.1-sol"), reply(2, "anthropic", "claude-sonnet-5-5", failed), reply(3, "anthropic", "claude-sonnet-5-5")])).toEqual([
		"assistant",
		"Claude Sonnet 5.5 answered for GPT-6.1 Sol: it failed: usage limit reached",
		"assistant",
		"Now answering: Claude Sonnet 5.5",
		"assistant",
	]);
	// An error answered nothing: it moves no marker.
	const error = { id: 2, kind: "pi.assistant", model: [{ role: "assistant", provider: "openai", model: "gpt-6.1-sol", content: [], stopReason: "error", errorMessage: "boom" }] };
	expect(shown([reply(1, "anthropic", "claude-sonnet-5-5"), error, reply(3, "anthropic", "claude-sonnet-5-5")])).toEqual(["assistant", "error", "assistant"]);
});

it("predicts who answers next: the Mac, or a fallback while the Mac is asleep or isn't relaying the model", () => {
	const state = (runners: object[], model = { provider: "openai", modelId: "gpt-6.1-sol" }) => ({ ...emptyState(), choices: CHOICES, agent: { model }, runners }) as never;
	const mac = (online: boolean, models: string[]) => ({ runnerId: "mac", hostname: "m", online, models });
	expect(answerPath(state([mac(true, ["openai/gpt-6.1-sol"])]))).toEqual({ kind: "mac", label: "GPT-6.1 Sol" });
	expect(answerPath(state([]))).toEqual({ kind: "fallback", label: "GPT-6.1 Sol", standIn: "Claude Sonnet 5.5", why: "your Mac is asleep", state: "Mac asleep" });
	expect(answerPath(state([mac(true, [])]))).toMatchObject({ kind: "fallback", why: expect.stringContaining("isn't relaying it"), state: "not on Mac" });
	// The cloud machine never stands in for the Mac.
	expect(answerPath(state([{ runnerId: "cloud", hostname: "c", online: true, models: ["openai/gpt-6.1-sol"] }]))).toMatchObject({ kind: "fallback" });
	expect(answerPath(state([], { provider: "anthropic", modelId: "claude-sonnet-5-5" }))).toEqual({ kind: "direct", label: "Claude Sonnet 5.5" });
	// A relayed model off the picker's list (pt's /model takes any): known by its provider, or by the Mac listing it.
	expect(answerPath(state([], { provider: "openai", modelId: "gpt-5" }))).toMatchObject({ kind: "fallback", standIn: "Claude Sonnet 5.5" });
	expect(answerPath(state([mac(true, ["openai-codex/gpt-6-sol"])], { provider: "openai-codex", modelId: "gpt-6-sol" }))).toEqual({ kind: "mac", label: "gpt-6-sol" });
});

it("offers the short model list this deployment can serve, keeping the current model selectable", async () => {
	const deepseek = fauxProvider({ provider: "deepseek", models: [{ id: "deepseek-flash" }, { id: "deepseek-v4-pro" }, { id: "deepseek-other" }] });
	setAgentDepsFactory(() => {
		const models = createModels();
		models.setProvider(faux.provider);
		models.setProvider(deepseek.provider);
		return { models, model: { provider: "faux", modelId: "tools" } };
	});
	const stub = env.AGENT.get(env.AGENT.idFromName("clients-choices"));
	const client = await openClient(stub);
	const snapshot = (await client.next((m) => m.type === "snapshot")) as Extract<ServerToClient, { type: "snapshot" }>;
	// The short list only, never every model a provider lists; no Anthropic key here, so no Claude.
	expect(snapshot.choices).toEqual([
		{ value: "openai/gpt-6.1-sol", label: "GPT-6.1 Sol", viaMac: true, fallbacks: ["DeepSeek V4.1 Flash"] },
		{ value: "openai/gpt-6-luna", label: "GPT-6 Luna", viaMac: true, fallbacks: ["DeepSeek V4.1 Flash"] },
		{ value: "deepseek/deepseek-v4-pro", label: "DeepSeek V4 Pro", viaMac: false },
		{ value: "deepseek/deepseek-flash", label: "DeepSeek V4.1 Flash", viaMac: false },
	]);
	const state = reduce(emptyState(), snapshot);
	expect(state.choices).toHaveLength(4);
});

it("submits photos with a message, and refuses ones that aren't photos", async () => {
	let seen: unknown;
	faux.setResponses([
		(context) => {
			seen = (context.messages as { role: string; content: unknown }[]).findLast((m) => m.role === "user")?.content;
			return fauxAssistantMessage("A cat.");
		},
	]);
	const stub = env.AGENT.get(env.AGENT.idFromName("clients-photos"));
	const client = await openClient(stub);
	await client.next((m) => m.type === "snapshot");
	client.send({ type: "submit", text: "", requestId: "bad", images: [{ data: "aGk=", mimeType: "text/html" }] });
	expect(await client.next((m) => m.type === "error" && m.requestId === "bad")).toMatchObject({ message: expect.stringContaining("JPEG") });

	client.send({ type: "submit", text: "what is this?", requestId: "p1", images: [{ data: "aGVsbG8=", mimeType: "image/png" }] });
	await client.next((m) => m.type === "ack" && m.requestId === "p1");
	await client.next(hasEvent("run_end"));
	expect(JSON.stringify(seen)).toContain('"type":"image"');
	const items = transcript(reduce(emptyState(), (await openClient(stub).then((c) => c.next((m) => m.type === "snapshot"))) as never));
	expect(items.find((item: { kind: string }) => item.kind === "user")).toMatchObject({ text: "what is this?", images: ["data:image/png;base64,aGVsbG8="] });
});
