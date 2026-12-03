import { env } from "cloudflare:workers";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { beforeEach, expect, it } from "vitest";
import { openRunnerSocket, waitForRunner } from "./helpers.ts";
import { setAgentDepsFactory } from "../src/agent-do.ts";
import type { FromRunner, ModelFrame, RunnerHello } from "../src/runner/protocol.ts";

const faux = fauxProvider({ provider: "faux", models: [{ id: "base" }] });
const CODEX = { provider: "openai-codex", modelId: "gpt-6-sol" };

beforeEach(() => {
	setAgentDepsFactory(() => {
		const models = createModels();
		models.setProvider(faux.provider);
		return { models, model: { provider: "faux", modelId: "base" } };
	});
});

function codexMessage(text: string) {
	return {
		...fauxAssistantMessage(text),
		api: "openai-codex-responses",
		provider: "openai-codex",
		model: "gpt-6-sol",
	};
}

async function connectRelay(stub: DurableObjectStub, onModel: (frame: ModelFrame, send: (frame: FromRunner) => void) => void) {
	const socket = await openRunnerSocket(stub);
	const send = (frame: FromRunner) => socket.send(JSON.stringify(frame));
	socket.addEventListener("message", (event) => {
		const frame = JSON.parse(event.data as string);
		if (frame.type === "model") onModel(frame, send);
	});
	const hello: RunnerHello = {
		type: "hello",
		runnerId: "mac",
		hostname: "test-mac",
		platform: "darwin",
		home: "/Users/test",
		version: "test",
		models: ["openai-codex/gpt-6-sol"],
	};
	send(hello);
	await waitForRunner(stub, hello.hostname);
}

async function post(stub: DurableObjectStub, path: string, body: unknown) {
	return (await (await stub.fetch(`https://agent${path}`, { method: "POST", body: JSON.stringify(body) })).json()) as any;
}

it("streams a Codex answer through the runner and keeps the transcript native", async () => {
	const stub = env.AGENT.get(env.AGENT.idFromName("relay-ok"));
	const frames: ModelFrame[] = [];
	await connectRelay(stub, (frame, send) => {
		frames.push(frame);
		const empty = { ...codexMessage(""), content: [] };
		const event = (e: Record<string, unknown>) => send({ type: "model-event", id: frame.id, event: e });
		event({ type: "start", partial: empty });
		event({ type: "text_start", contentIndex: 0, partial: { ...empty, content: [{ type: "text", text: "" }] } });
		event({ type: "text_delta", contentIndex: 0, delta: "Hello from " });
		event({ type: "text_delta", contentIndex: 0, delta: "Codex" });
		event({ type: "text_end", contentIndex: 0, content: "Hello from Codex", partial: codexMessage("Hello from Codex") });
		event({ type: "done", reason: "stop", message: codexMessage("Hello from Codex") });
		send({ type: "result", id: frame.id, ok: true, value: null });
	});

	const configured = await post(stub, "/configure", { model: CODEX });
	expect(configured.model).toEqual(CODEX);
	const { submissionId } = await post(stub, "/submit", { text: "hi" });
	const settled = (await (await stub.fetch(`https://agent/wait?submission=${submissionId}`)).json()) as any;
	expect(settled.status).toBe("done");

	expect(frames).toHaveLength(1);
	expect(frames[0]).toMatchObject({ provider: "openai-codex", modelId: "gpt-6-sol" });
	expect(frames[0].options).not.toHaveProperty("signal");
	expect(JSON.stringify(frames[0].messages)).toContain("hi");

	const messages = (await (await stub.fetch("https://agent/context")).json()) as any[];
	expect(messages.at(-1)).toMatchObject({ role: "assistant", provider: "openai-codex", model: "gpt-6-sol" });
	expect(JSON.stringify(messages.at(-1).content)).toContain("Hello from Codex");
});

it("fails a Codex request cleanly when no runner relays it", async () => {
	const stub = env.AGENT.get(env.AGENT.idFromName("relay-offline"));
	await post(stub, "/configure", { model: CODEX });
	const { submissionId } = await post(stub, "/submit", { text: "hi" });
	const settled = (await (await stub.fetch(`https://agent/wait?submission=${submissionId}`)).json()) as any;
	expect(settled).toMatchObject({ status: "unanswered", reason: "model_error" });
	expect(settled.detail).toContain("Mac may be asleep");
});

it("never relays through a Mac the user restricted, though it is connected and lists the model", async () => {
	const stub = env.AGENT.get(env.AGENT.idFromName("relay-restricted"));
	const frames: ModelFrame[] = [];
	await connectRelay(stub, (frame) => frames.push(frame));
	const restricted = await stub.fetch("https://agent/runner-tokens", { method: "PATCH", body: JSON.stringify({ runnerId: "mac", preset: "restricted" }) });
	expect(restricted.status).toBe(200);
	await post(stub, "/configure", { model: CODEX });
	const { submissionId } = await post(stub, "/submit", { text: "hi" });
	const settled = (await (await stub.fetch(`https://agent/wait?submission=${submissionId}`)).json()) as any;
	expect(settled).toMatchObject({ status: "unanswered", reason: "model_error" });
	expect(frames).toEqual([]);
});

/** Deps with Claude and DeepSeek fakes as the ordered fallbacks; returns their handles. */
function withFallbacks() {
	const claude = fauxProvider({ provider: "anthropic", models: [{ id: "claude-sonnet-5-5" }] });
	const deepseek = fauxProvider({ provider: "deepseek", models: [{ id: "deepseek-flash" }] });
	setAgentDepsFactory(() => {
		const models = createModels();
		models.setProvider(faux.provider);
		models.setProvider(claude.provider);
		models.setProvider(deepseek.provider);
		return {
			models,
			model: { provider: "faux", modelId: "base" },
			fallbacks: [
				{ provider: "anthropic", modelId: "claude-sonnet-5-5" },
				{ provider: "deepseek", modelId: "deepseek-flash" },
			],
		};
	});
	return { claude, deepseek };
}

/** Ask once on the Codex model and return the settled submission and the last assistant message. */
async function askCodex(stub: DurableObjectStub) {
	await post(stub, "/configure", { model: CODEX });
	const { submissionId } = await post(stub, "/submit", { text: "hi" });
	const settled = (await (await stub.fetch(`https://agent/wait?submission=${submissionId}`)).json()) as any;
	const messages = (await (await stub.fetch("https://agent/context")).json()) as { role: string; provider?: string; content: unknown }[];
	return { settled, reply: messages.findLast((m) => m.role === "assistant") };
}

it("answers with Claude while no runner relays the chosen model", async () => {
	const { claude } = withFallbacks();
	claude.setResponses([fauxAssistantMessage("Claude, while the Mac sleeps")]);
	const { settled, reply } = await askCodex(env.AGENT.get(env.AGENT.idFromName("relay-fallback-claude")));
	expect(settled.status).toBe("done");
	expect(reply?.provider).toBe("anthropic");
	expect(JSON.stringify(reply?.content)).toContain("Claude, while the Mac sleeps");
	// The answer says it stood in, for which model, and why: kept in the transcript the app reads.
	const stamp = { requested: "openai-codex/gpt-6-sol", reasons: [expect.stringContaining("no connected runner relays it")], why: [{ model: "openai-codex/gpt-6-sol", code: "no-relay" }] };
	expect((reply as { fallback?: unknown }).fallback).toEqual(stamp);
});

it("moves on to DeepSeek when Claude fails before answering (e.g. out of credit)", async () => {
	const { claude, deepseek } = withFallbacks();
	claude.setResponses([fauxAssistantMessage([], { stopReason: "error", errorMessage: "credit balance is too low" })]);
	deepseek.setResponses([fauxAssistantMessage("DeepSeek, last in line")]);
	const { settled, reply } = await askCodex(env.AGENT.get(env.AGENT.idFromName("relay-fallback-deepseek")));
	expect(settled.status).toBe("done");
	expect(reply?.provider).toBe("deepseek");
	expect((reply as { fallback?: { reasons: string[] } }).fallback?.reasons).toEqual([expect.stringContaining("no connected runner relays it"), "anthropic/claude-sonnet-5-5: credit balance is too low"]);
});

it("falls back when the relayed model fails before answering, but not after part of the answer", async () => {
	const { claude } = withFallbacks();
	claude.setResponses([fauxAssistantMessage("Claude took over")]);
	const early = env.AGENT.get(env.AGENT.idFromName("relay-fails-early"));
	await connectRelay(early, (frame, send) => {
		send({ type: "model-event", id: frame.id, event: { type: "error", reason: "error", error: { ...codexMessage(""), stopReason: "error", errorMessage: "usage limit reached" } } });
		send({ type: "result", id: frame.id, ok: true, value: null });
	});
	const tookOver = (await askCodex(early)).reply as { provider?: string; fallback?: { reasons: string[] } };
	expect(tookOver.provider).toBe("anthropic");
	expect(tookOver.fallback?.reasons).toEqual(["openai-codex/gpt-6-sol: usage limit reached"]);

	const late = env.AGENT.get(env.AGENT.idFromName("relay-fails-late"));
	await connectRelay(late, (frame, send) => {
		const empty = { ...codexMessage(""), content: [] };
		const event = (e: Record<string, unknown>) => send({ type: "model-event", id: frame.id, event: e });
		event({ type: "start", partial: empty });
		event({ type: "text_start", contentIndex: 0, partial: { ...empty, content: [{ type: "text", text: "" }] } });
		event({ type: "text_delta", contentIndex: 0, delta: "Half an ans" });
		event({ type: "error", reason: "error", error: { ...codexMessage("Half an ans"), stopReason: "error", errorMessage: "connection reset" } });
		send({ type: "result", id: frame.id, ok: true, value: null });
	});
	const { settled } = await askCodex(late);
	expect(settled).toMatchObject({ status: "unanswered", reason: "model_error" });
	expect(settled.detail).toContain("connection reset");
});
