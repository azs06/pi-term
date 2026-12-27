import { once } from "node:events";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { expect, it } from "vitest";
import type { Provider } from "@earendil-works/pi-ai";
import { claudeProvider } from "../../src/claude-models.ts";
import { runtimeServer } from "../../scripts/agent-runtime.ts";
import { remoteGeneration } from "../../src/runtime/client.ts";
import { ATTEMPT_HEADER, EXPIRES_HEADER, LEASE_MS, frame, frames, MAX_FRAME, MEDIA, MODEL, PATH, SUMMARY_CHARS, SUMMARY_PATH } from "../../src/runtime/protocol.ts";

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

it.each(["partial", "final"])("drops a stale %s even when it proposes a tool call", async (type) => {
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
