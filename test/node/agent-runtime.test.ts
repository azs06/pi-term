import { fork } from "node:child_process";
import { once } from "node:events";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { expect, it } from "vitest";
import { digest } from "../../src/runtime/digest.ts";
import { toolBatch } from "../../src/runtime/protocol.ts";
import type { AssistantMessage, Provider } from "@earendil-works/pi-ai";
import { claudeProvider } from "../../src/claude-models.ts";
import { RuntimeScheduler } from "../../scripts/runtime-scheduler.ts";
import { RuntimeRounds } from "../../scripts/runtime-rounds.ts";
import { runtimeServer } from "../../scripts/agent-runtime.ts";
import { remoteGeneration } from "../../src/runtime/client.ts";
import { ATTEMPT_HEADER, EXPIRES_HEADER, LEASE_MS, frame, frames, MAX_FRAME, MEDIA, MODEL, PATH, SCHEDULE_PATH, SUMMARY_CHARS, SUMMARY_PATH } from "../../src/runtime/protocol.ts";

const token = "runtime-test".repeat(4);
function headers(id = crypto.randomUUID(), expires = Date.now() + LEASE_MS) {
	return { Authorization: "Bearer " + token, "content-type": MEDIA, [ATTEMPT_HEADER]: id, [EXPIRES_HEADER]: String(expires) };
}
const origin = "https://runtime.invalid";
const request = { messages: [{ role: "user" as const, content: "How is it going? 🌱", timestamp: 1 }] };

async function fixture(provider?: Provider, path = PATH) {
	const fake = fauxProvider({ provider: "anthropic", models: [{ id: MODEL }] });
	const model = (provider ?? fake.provider).getModels().find((item) => item.id === MODEL)!;
	const server = runtimeServer(token, "node-only", provider ?? fake.provider);
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("No local port");
	const url = "http://127.0.0.1:" + address.port + path;
	const runtime = { origin, token, fetch: (async (input, init) => {
		expect(input).toBe(origin + path);
		expect(init?.redirect).toBe("manual");
		return fetch(url, init);
	}) as typeof fetch };
	return { runtime, fake, model, url, close: () => { server.close(); server.closeAllConnections(); } };
}

it("streams through a real HTTP server, with only the server's provider credential", async () => {
	const { fake, model, runtime, close } = await fixture();
	try {
		let seen;
		fake.setResponses([(context, options) => {
			seen = { context, options };
			return fauxAssistantMessage([fauxToolCall("remind", { action: "list" })], { stopReason: "toolUse" });
		}]);
		const events = remoteGeneration(runtime, model, request, { sessionId: "one", apiKey: "never-forward", headers: { private: "never-forward" }, maxTokens: 100 });
		const partials = [];
		for await (const event of events) partials.push(event);
		expect(partials.length).toBeGreaterThan(0);
		expect(await events.result()).toMatchObject({ model: MODEL, stopReason: "toolUse", content: [{ name: "remind", arguments: { action: "list" } }] });
		expect(seen).toMatchObject({ context: request, options: { sessionId: "one", apiKey: "node-only", maxTokens: 100 } });
		expect(JSON.stringify(seen)).not.toContain("never-forward");
	} finally {
		close();
	}
});

it("rejects a bad token and a truncated upload before generation", async () => {
	const { fake, model, runtime, url, close } = await fixture();
	try {
		expect((await remoteGeneration({ ...runtime, token: token + "X" }, model, request, {}).result()).stopReason).toBe("error");
		const result = await fetch(url, { method: "POST", headers: headers(), body: frame({ count: 2, options: {} }) });
		expect(result.status).toBe(400);
		expect(fake.state.callCount).toBe(0);
	} finally {
		close();
	}
});

it("does not treat a dropped stream as a completed tool call or resend it", async () => {
	const model = fauxProvider({ provider: "anthropic", models: [{ id: MODEL }] }).provider.getModels()[0];
	const message = { ...fauxAssistantMessage([fauxToolCall("remind", {})]), provider: model.provider, api: model.api, model: MODEL };
	let calls = 0;
	const runtime = { origin, token, fetch: (async (_url, init) => {
		calls++;
		return new Response(frame({ attempt: new Headers(init?.headers).get(ATTEMPT_HEADER), type: "partial", message }), { headers: { "content-type": MEDIA } });
	}) as typeof fetch };
	expect(await remoteGeneration(runtime, model, request, {}).result()).toMatchObject({ stopReason: "error", content: [] });
	const controller = new AbortController();
	controller.abort();
	expect((await remoteGeneration(runtime, model, request, { signal: controller.signal }).result()).stopReason).toBe("aborted");
	expect(calls).toBe(1);
});

it("bounds frames and handles fragmented UTF-8 and unfinished lines", async () => {
	const bytes = frame("🌱");
	const read = async (...parts: Uint8Array[]) => {
		async function* stream() { yield* parts; }
		const rows = [];
		for await (const row of frames(stream(), MAX_FRAME * 2)) rows.push(row);
		return rows;
	};
	expect(await read(bytes.slice(0, 2), bytes.slice(2), bytes)).toEqual(["🌱", "🌱"]);
	await expect(read(bytes.slice(0, -1))).rejects.toThrow("Incomplete");
	await expect(read(new Uint8Array(MAX_FRAME), bytes)).rejects.toThrow("too large");
});

it("sends large transcripts as bounded messages and rejects an oversized upload without generation", async () => {
	const { fake, model, runtime, close } = await fixture();
	try {
		const row = { role: "user" as const, content: "X".repeat(512 * 1024), timestamp: 1 };
		let received = 0;
		fake.setResponses([(context) => {
			received = context.messages.length;
			return fauxAssistantMessage("ok");
		}]);
		expect((await remoteGeneration(runtime, model, { messages: Array.from({ length: 40 }, () => ({ ...row })) }, {}).result()).stopReason).toBe("stop");
		expect(received).toBe(40);
		expect((await remoteGeneration(runtime, model, { messages: Array.from({ length: 65 }, () => ({ ...row })) }, {}).result()).stopReason).toBe("error");
		expect(fake.state.callCount).toBe(1);
	} finally {
		close();
	}
});

it("cancels the provider when the Worker disconnects during generation", async () => {
	const { fake, model, runtime, close } = await fixture();
	const started = Promise.withResolvers<void>();
	const ended = Promise.withResolvers<void>();
	const abort = new AbortController();
	try {
		fake.setResponses([async (_, options) => {
			started.resolve();
			options!.signal!.addEventListener("abort", () => ended.resolve(), { once: true });
			await ended.promise;
			return fauxAssistantMessage("late");
		}]);
		const events = remoteGeneration(runtime, model, request, { signal: abort.signal });
		await started.promise;
		abort.abort();
		expect((await events.result()).stopReason).toBe("aborted");
		await ended.promise;
	} finally {
		ended.resolve();
		close();
	}
});

it("uses the Sonnet adapter and preserves Main's cache breakpoints and tool definitions over HTTP", async () => {
	const provider = claudeProvider();
	const payloads: unknown[] = [];
	const capture = (async (_url: unknown, init: RequestInit) => {
		payloads.push(JSON.parse(String(init.body)));
		return new Response(JSON.stringify({ type: "error", error: { type: "api_error", message: "test refusal" } }), { status: 400 });
	}) as typeof fetch;
	const { runtime, model, close } = await fixture({
		...provider,
		streamSimple: (target, context, options) => provider.streamSimple(target, context, { ...options, fetch: capture, maxRetries: 0 }),
	});
	try {
		const tool = { name: "zoom", description: "open a line", parameters: { type: "object", properties: {} } };
		const context = { messages: [
			{ role: "system", content: "", sections: { memory: "You are pi-term." }, toolsAdded: [tool], timestamp: 1 },
			{ role: "user", content: ["<chat>\n0+4|old\n", "4+1|new\n</chat>", "hi"].map((text) => ({ type: "text", text })), timestamp: 2 },
		] };
		const options = { sessionId: "compare", reasoning: "high" as const, maxTokens: 3000 };
		await provider.streamSimple(model, context as never, { ...options, apiKey: "node-only", fetch: capture, maxRetries: 0 }).result();
		const response = await remoteGeneration(runtime, model, context as never, options).result();
		expect(response.stopReason).toBe("error");
		expect(response.errorMessage).toContain("test refusal");
		expect(payloads).toHaveLength(2);
		expect(payloads[1]).toEqual(payloads[0]);
		expect(JSON.stringify(payloads[1]).match(/cache_control/g)).toHaveLength(4);
	} finally {
		close();
	}
});

it("streams a summary prompt larger than one frame without changing the text or returning partials", async () => {
	const { runtime, fake, model, close } = await fixture(undefined, SUMMARY_PATH);
	try {
		const text = "x".repeat(SUMMARY_CHARS - 1) + "🌱" + "\n".repeat(MAX_FRAME / 2);
		const system = { role: "system" as const, content: "summarize", timestamp: 1 };
		const user = { role: "user" as const, content: [{ type: "text" as const, text }], timestamp: 1 };
		let received;
		fake.setResponses([(context) => {
			received = context.messages;
			return fauxAssistantMessage("Summary.");
		}]);
		const stream = remoteGeneration(runtime, model, { messages: [system, user] }, { cacheRetention: "none" }, "summary");
		const progress = [];
		for await (const event of stream) progress.push(event);
		expect(progress).toHaveLength(0);
		expect((await stream.result()).stopReason).toBe("stop");
		expect(received).toEqual([system, user]);
	} finally {
		close();
	}
});

it("never summarizes an incomplete transcript", async () => {
	const { url, fake, close } = await fixture(undefined, SUMMARY_PATH);
	try {
		const header = { system: { role: "system", content: "summarize", timestamp: 1 }, chars: 100, timestamp: 1, options: {} };
		const response = await fetch(url, { method: "POST", headers: headers(), body: frame(header) });
		expect(response.status).toBe(400);
		expect(fake.state.callCount).toBe(0);
	} finally {
		close();
	}
});

it("assembles large tool text and screenshots in order, preserving small surrounding blocks", async () => {
	const { runtime, fake, model, close } = await fixture();
	try {
		const data = "A".repeat(MAX_FRAME + 4);
		const text = "x".repeat(SUMMARY_CHARS - 1) + "🌱" + "\n".repeat(MAX_FRAME / 2);
		const content = [{ type: "text" as const, text }, { type: "image" as const, mimeType: "image/png", data }, { type: "text" as const, text: "after" }];
		const result = { role: "toolResult" as const, toolName: "screen", toolCallId: "call", content, isError: false, timestamp: 2 };
		const user = { role: "user" as const, content, timestamp: 1 };
		let received;
		fake.setResponses([(context) => {
			received = context.messages;
			return fauxAssistantMessage("Done.");
		}]);
		expect((await remoteGeneration(runtime, model, { messages: [user, result] }, {}).result()).stopReason).toBe("stop");
		expect(received).toEqual([user, result]);
	} finally {
		close();
	}
});

it("rejects truncated, substituted and surplus block chunks before provider dispatch", async () => {
	const { url, fake, close } = await fixture();
	try {
		const record = { blocks: { role: "user", content: [{ type: "image", data: 3, mimeType: "image/png" }] }, plain: false };
		for (const tail of [[], ["aa"], [request.messages[0]], ["aaa", "more"]]) {
			const body = [{ count: 1, options: {} }, record, ...tail].map((row) => JSON.stringify(row) + "\n").join("");
			expect((await fetch(url, { method: "POST", headers: headers(), body })).status).toBe(400);
		}
		expect(fake.state.callCount).toBe(0);
	} finally {
		close();
	}
});

it("refuses an expired or replayed attempt without starting another provider call", async () => {
	const { fake, url, close } = await fixture();
	try {
		fake.setResponses([fauxAssistantMessage("once")]);
		const body = [{ count: 1, options: {} }, request.messages[0]].map((row) => JSON.stringify(row) + "\n").join("");
		const id = crypto.randomUUID();
		const post = (expires?: number) => fetch(url, { method: "POST", headers: headers(id, expires), body });
		expect((await post(Date.now() - 1)).status).toBe(400);
		const first = await post();
		expect(first.status).toBe(200);
		expect((await first.text()).trim().split("\n").every((line) => JSON.parse(line).attempt === id)).toBe(true);
		expect((await post()).status).toBe(409);
		expect(fake.state.callCount).toBe(1);
	} finally {
		close();
	}
});

it.each(["partial", "tools", "final"])("drops a stale %s even when it proposes a tool call", async (type) => {
	const fake = fauxProvider({ provider: "anthropic", models: [{ id: MODEL }] });
	const model = fake.provider.getModels()[0]!;
	const message = { ...fauxAssistantMessage([fauxToolCall("remind", {})], { stopReason: "toolUse" }), api: model.api, provider: model.provider, model: MODEL };
	const stream = remoteGeneration({ token, origin, fetch: (async () =>
		new Response(frame({ attempt: crypto.randomUUID(), type, message }), { headers: { "content-type": MEDIA } })) as typeof fetch }, model, request, {});
	const progress = [];
	for await (const event of stream) progress.push(event);
	expect(progress).toEqual([]);
	expect(await stream.result()).toMatchObject({ stopReason: "error", content: [] });
});

const batch = (ids: string[]) => fauxAssistantMessage(ids.map((id) => fauxToolCall("remind", { action: "list", id }, { id })), { stopReason: "toolUse" });
const receipt = (id: string, denied = false) => ({
	role: "toolResult" as const, toolName: "remind", toolCallId: id, timestamp: 3, isError: denied,
	content: [{ type: "text" as const, text: denied ? "Denied by user." : "OK" }],
});
const step = (turn: number, head = 0) => ({ turn, first: 4, head, cutoff: 5 + 4 * turn });
function resume(turn: number, message: AssistantMessage, ...errors: boolean[]) {
	const assistant = 2 + turn * 4;
	return { ...step(turn), receipt: {
		assistant, generation: assistant, proposal: digest(toolBatch(message)),
		results: errors.map((error, i) => ({ task: assistant + i + 1, entry: assistant + i + 1, error })),
	} };
}
const options = { sessionId: "multi-step" };

it.each(["task", "entry"] as const)("rejects reuse of a committed %s within a batch on a fresh replica", async (key) => {
	const proposal = batch(["a", "b"]);
	const round = resume(1, proposal, false, false);
	round.receipt.results[1][key] = round.receipt.results[0][key];
	const messages = [...request.messages, proposal, receipt("a"), receipt("b")];
	await expect(new RuntimeRounds().advance(round, "fresh", messages, new AbortController().signal,
		async () => fauxAssistantMessage("Unexpected."))).rejects.toThrow("Invalid tool outcome");
});

it("yields two batches and waits for a matching receipt for each call, including denied tools", async () => {
	const { fake, model, runtime, close } = await fixture();
	try {
		fake.setResponses([batch(["a", "b"]), batch(["c"]), fauxAssistantMessage("Done.")]);
		const first = await remoteGeneration({ ...runtime, round: step(0) }, model, request, options).result();
		expect(first.stopReason).toBe("toolUse");
		const start = [...request.messages, first];
		const next = { ...runtime, round: resume(1, first, false, true) };
		for (const tail of [[], [receipt("a")], [receipt("a"), receipt("a")], [receipt("b"), receipt("a")],
			[receipt("a"), { ...receipt("b"), details: { reason: "missing_result" } }]]) {
			expect((await remoteGeneration(next, model, { messages: [...start, ...tail] }, options).result()).stopReason).toBe("error");
		}
		const swapped = { messages: [...request.messages, batch(["x"]), receipt("x")] };
		expect((await remoteGeneration(next, model, swapped, options).result()).stopReason).toBe("error");
		expect(fake.state.callCount).toBe(1);
		const messages = [...start, receipt("a"), receipt("b", true), { role: "user" as const, content: "and then stop", timestamp: 4 }];
		const second = await remoteGeneration(next, model, { messages }, options).result();
		expect(second.stopReason).toBe("toolUse");
		const done = await remoteGeneration({ ...runtime, round: resume(2, second, false) }, model, { messages: [...messages, second, receipt("c")] }, options).result();
		expect(done.stopReason).toBe("stop");
		expect(fake.state.callCount).toBe(3);
	} finally {
		close();
	}
});

it("resumes on a fresh runtime server from committed results and rejects an incomplete cold resume", async () => {
	const initial = await fixture();
	let first;
	try {
		initial.fake.setResponses([batch(["x"])]);
		first = await remoteGeneration({ ...initial.runtime, round: step(0) }, initial.model, request, options).result();
	} finally {
		initial.close();
	}
	const { runtime, model, fake, close } = await fixture();
	try {
		fake.setResponses([fauxAssistantMessage("Recovered.")]);
		const next = { ...runtime, round: resume(1, first, false) };
		expect((await remoteGeneration(next, model, request, options).result()).stopReason).toBe("error");
		const messages = [...request.messages, first, receipt("x")];
		const changed = batch(["x"]);
		const call = changed.content[0];
		if (call.type !== "toolCall") throw new Error("Expected a tool");
		call.arguments = { action: "delete" };
		for (const input of [
			{ round: step(1), messages },
			{ round: next.round, messages: [...request.messages, changed, receipt("x")] },
			{ round: resume(1, first, true), messages },
			{ round: { ...next.round, cutoff: next.round.receipt.assistant }, messages },
		]) {
			expect((await remoteGeneration({ ...runtime, round: input.round }, model, { messages: input.messages }, options).result()).stopReason).toBe("error");
		}
		expect(fake.state.callCount).toBe(0);
		expect((await remoteGeneration(next, model, { messages }, options).result()).stopReason).toBe("stop");
		expect(fake.state.callCount).toBe(1);
	} finally {
		close();
	}
});

it("uses a new compaction head when the whole preceding batch was summarized", async () => {
	const { runtime, model, fake, close } = await fixture();
	try {
		fake.setResponses([batch(["a"]), fauxAssistantMessage("After compaction.")]);
		await remoteGeneration({ ...runtime, round: step(0) }, model, request, options).result();
		const reply = await remoteGeneration({ ...runtime, round: step(1, 8) }, model, request, options).result();
		expect(reply.stopReason).toBe("stop");
		expect(fake.state.callCount).toBe(2);
	} finally {
		close();
	}
});

it("never turns duplicate calls or an interrupted batch into tool execution", async () => {
	const { fake, model, runtime, close } = await fixture();
	try {
		fake.setResponses([batch(["a", "a"]), { ...batch(["x"]), stopReason: "length" }, { ...batch(["y"]), stopReason: "stop" }]);
		for (let i = 0; i < 3; i++) {
			const result = await remoteGeneration(runtime, model, request, options).result();
			expect(result).toMatchObject({ stopReason: "error", content: [], errorMessage: expect.stringContaining("No tools ran") });
		}
	} finally {
		close();
	}
});

it("isolates sessions and fences a disconnected provider that finishes after its replacement", async () => {
	const loop = new RuntimeRounds();
	const first = new AbortController();
	const current = new AbortController();
	const late = Promise.withResolvers<ReturnType<typeof batch>>();
	const old = loop.advance(step(0), "A", request.messages, first.signal, () => late.promise);
	let dispatched = 0;
	const generate = async () => {
		dispatched++;
		return batch(["b"]);
	};
	await expect(loop.advance(step(0), "A", request.messages, current.signal, generate)).rejects.toThrow("already generating");
	expect(dispatched).toBe(0);
	await loop.advance(step(0), "B", request.messages, current.signal, generate);
	first.abort();
	const replacement = await loop.advance(step(0), "A", request.messages, current.signal, generate);
	late.resolve(batch(["late"]));
	await expect(old).rejects.toThrow();
	const messages = [...request.messages, replacement.message, receipt("b")];
	const next = await loop.advance(resume(1, replacement.message, false), "A", messages, current.signal, async () => fauxAssistantMessage("Finished."));
	expect(next.type).toBe("final");
	expect(dispatched).toBe(2);
});

it("never accepts a tool proposal marked as an ordinary final answer", async () => {
	const fake = fauxProvider({ provider: "anthropic", models: [{ id: MODEL }] });
	const model = fake.provider.getModels()[0]!;
	const message = { ...batch(["a"]), api: model.api, provider: model.provider, model: MODEL };
	const runtime = { token, origin, fetch: (async (_, init) => {
		const attempt = new Headers(init?.headers).get(ATTEMPT_HEADER);
		return new Response(frame({ attempt, type: "final", message }), { headers: { "content-type": MEDIA } });
	}) as typeof fetch };
	expect(await remoteGeneration(runtime, model, request, {}).result()).toMatchObject({ stopReason: "error", content: [] });
});

it("schedules the next call from durable progress and rejects duplicate receipts without running a model", async () => {
	const { url, close, fake } = await fixture(undefined, SCHEDULE_PATH);
	try {
		const first = { task: 11, entry: 22 };
		const second = { task: 12, entry: 21 };
		const post = (settled: typeof first[], id: string) => fetch(url, {
			method: "POST", headers: headers(id),
			body: frame({ generation: 10, assistant: 20, calls: ["a", "b"], settled }),
		});
		const id = crypto.randomUUID();
		expect(await (await post([first], id)).json()).toEqual({ attempt: id, type: "dispatch", call: "b" });
		expect((await post([first], id)).status).toBe(409);
		expect((await post([first, first], crypto.randomUUID())).status).toBe(400);
		expect(await (await post([first, second], crypto.randomUUID())).json()).toMatchObject({ type: "finish" });
		expect(fake.state.callCount).toBe(0);
	} finally {
		close();
	}
});

it("queues model steps in order, drops aborted waiters and releases capacity on failure", async () => {
	const scheduler = new RuntimeScheduler(1);
	const release = Promise.withResolvers<void>();
	const signal = new AbortController().signal;
	const cancel = new AbortController();
	const started: number[] = [];
	const run = (n: number, stop = signal) => scheduler.run(stop, async () => {
		started.push(n);
		if (n === 1) await release.promise;
		if (n === 3) throw new Error("provider failure");
	});
	const pending = Promise.allSettled([run(1), run(2, cancel.signal), run(3), run(4)]);
	cancel.abort();
	expect(started).toEqual([1]);
	release.resolve();
	expect((await pending).map((item) => item.status)).toEqual(["fulfilled", "rejected", "rejected", "fulfilled"]);
	expect(started).toEqual([1, 3, 4]);
});

it("allows a continuation's first assistant as its proposal on a new replica, never an earlier one", async () => {
	const proposal = batch(["a"]);
	const round = resume(1, proposal, false);
	const messages = [...request.messages, proposal, receipt("a")];
	const run = (first: number) => new RuntimeRounds().advance({ ...round, first }, "continued", messages,
		new AbortController().signal, async () => fauxAssistantMessage("Done."));
	await expect(run(round.receipt.assistant + 1)).rejects.toThrow("Invalid tool receipt");
	await expect(run(round.receipt.assistant)).resolves.toMatchObject({ type: "final" });
});

it("plans initial dispatch and backs off retries only while there is a queue", async () => {
	const scheduler = new RuntimeScheduler(1);
	const signal = new AbortController().signal;
	const constraints = { serial: [] as string[], retryBaseMs: 2000 };
	const proposal = batch(["a", "b"]);
	const release = Promise.withResolvers<void>();
	const active = scheduler.run(signal, () => release.promise);
	const waiting = scheduler.run(signal, async () => {});
	expect(scheduler.plan(proposal, constraints)).toEqual({ execution: "sequential", retryBaseMs: 4000 });
	release.resolve();
	await Promise.all([active, waiting]);
	expect(scheduler.plan(proposal, constraints)).toEqual({ execution: "parallel", retryBaseMs: 2000 });
	expect(scheduler.plan(proposal, { ...constraints, serial: ["remind"] }).execution).toBe("sequential");
});

it("rejects a schedule that skips serialization or shortens the host backoff", async () => {
	const { model, close } = await fixture();
	try {
		for (const plan of [{ execution: "parallel", retryBaseMs: 2000 }, { execution: "sequential", retryBaseMs: 0 }, undefined]) {
			const runtime = { origin, token, constraints: { serial: ["remind"], retryBaseMs: 2000 },
				fetch: (async (_url, init) => new Response(frame({
					attempt: new Headers(init?.headers).get(ATTEMPT_HEADER), type: "tools", message: { ...batch(["a"]), model: MODEL, provider: model.provider, api: model.api }, plan,
				}), { headers: { "Content-Type": MEDIA } })) as typeof fetch };
			expect(await remoteGeneration(runtime, model, request, options).result()).toMatchObject({ stopReason: "error", content: [] });
		}
	} finally {
		close();
	}
});

it("resumes a continuation on a second Node process after losing the proposing process", async () => {
	const model = fauxProvider({ api: "replica-test", provider: "anthropic", models: [{ id: MODEL }] }).provider.getModels()[0];
	const launch = (role: string) => fork("test/node/runtime-replica.ts", [role], { execArgv: [] });
	const a = launch("first");
	const b = launch("second");
	try {
		const [[portA], [portB]] = await Promise.all([once(a, "message"), once(b, "message")]);
		const connect = (port: number) => ({
			origin, token, constraints: { serial: ["remind"], retryBaseMs: 2000 },
			fetch: (async (_url, init) => fetch("http://127.0.0.1:" + port + PATH, init)) as typeof fetch,
		});
		const proposal = await remoteGeneration(connect(portA), model, request, options).result();
		expect(proposal.stopReason).toBe("toolUse");
		const exited = once(a, "exit");
		a.disconnect();
		await exited;
		const round = resume(1, proposal, false);
		round.first = round.receipt.assistant;
		const next = { ...connect(portB), round };
		const messages = [...request.messages, proposal, receipt("a")];
		expect((await remoteGeneration({ ...next, round: step(1) }, model, { messages }, options).result()).stopReason).toBe("error");
		expect(await remoteGeneration(next, model, { messages }, options).result()).toMatchObject({
			stopReason: "stop", content: [{ text: "Recovered on another replica." }],
		});
	} finally {
		if (a.connected) a.disconnect();
		if (b.connected) b.disconnect();
	}
});
