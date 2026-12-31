import { calculateCost, getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import { expect, it } from "vitest";
import { cacheSettledView, claudeProvider } from "../../src/claude-models.ts";

const marker = { type: "ephemeral" };

/** A payload as pi-ai builds it: breakpoints on the system prompt, the last tool and the last message. */
function payload(view: string[], extra: { cache_control?: object }[] = []) {
	return {
		system: [{ type: "text", text: "prompt", cache_control: marker }],
		tools: [{ name: "a" }, { name: "b", cache_control: marker }],
		messages: [{ role: "user", content: [...view.map((text) => ({ type: "text", text })), { type: "text", text: "hi", cache_control: marker }, ...extra] }],
	};
}

it("leaves a view that has not folded yet, other first messages, and requests with no breakpoint to spare", () => {
	expect(cacheSettledView(payload(["<chat>\n0+1|only\n</chat>"]))).toBeUndefined();
	expect(cacheSettledView(payload(["just a question", "more"]))).toBeUndefined();
	expect(cacheSettledView(payload(["<chat>\n0+4|old\n", "4+1|new\n</chat>"], [{ cache_control: marker }]))).toBeUndefined();
	const uncached = payload(["<chat>\n0+4|old\n", "4+1|new\n</chat>"]);
	delete (uncached.system[0] as { cache_control?: object }).cache_control;
	expect(cacheSettledView(uncached)).toBeUndefined();
});

it("puts it where Anthropic gets it: the request pi-ai builds for a folded view", async () => {
	const provider = claudeProvider();
	const model = provider.getModels().find((m) => m.id === "claude-sonnet-5-6")!;
	let body: { system: unknown[]; tools: unknown[]; messages: { content: { text?: string; cache_control?: object }[] }[] } | undefined;
	const fetch = (async (_url: string, init: RequestInit) => {
		body = JSON.parse(String(init.body));
		return new Response(JSON.stringify({ type: "error", error: { type: "api_error", message: "stop" } }), { status: 400 });
	}) as unknown as typeof globalThis.fetch;
	const tool = { name: "zoom", description: "open a line", parameters: { type: "object", properties: {} } };
	const context = {
		messages: [
			{ role: "system", content: "", sections: { memory: "You are pi-term." }, toolsAdded: [tool], timestamp: 1 },
			{ role: "user", content: [{ type: "text", text: "<chat>\n0+4|old\n" }, { type: "text", text: "4+1|new\n</chat>" }, { type: "text", text: "hi" }], timestamp: 2 },
		],
	};
	const stream = provider.streamSimple(model, context as never, { apiKey: "test-key", fetch, maxRetries: 0 } as never);
	for await (const _event of stream as AsyncIterable<unknown>) {
		// Runs until the refused request ends the stream.
	}
	expect(body).toBeDefined();
	const [settled, rest, hi] = body!.messages[0].content;
	expect(settled.text).toBe("<chat>\n0+4|old\n");
	expect(settled.cache_control).toBeDefined();
	expect(rest.cache_control).toBeUndefined();
	expect(hi.cache_control).toBeDefined();
	expect(JSON.stringify(body).match(/cache_control/g)).toHaveLength(4);
});

it("keeps pi-term's own Haiku 5.5 in place of pi-ai's: thinking as before, priced by the prompt's size", async () => {
	const provider = claudeProvider();
	const entries = provider.getModels().filter((m) => m.id === "claude-haiku-5-5");
	expect(entries).toHaveLength(1);
	const [model] = entries;
	expect(model.cost).toEqual({ input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125, tiers: [{ inputTokensAbove: 100_000, input: 0.5, output: 2.5, cacheRead: 0.05, cacheWrite: 0.625 }] });
	const usage = (input: number) => ({ input, output: 1_000_000, cacheRead: 0, cacheWrite: 0, totalTokens: input + 1_000_000, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } });
	expect(calculateCost(model, usage(100_000)).output).toBeCloseTo(0.5);
	expect(calculateCost(model, usage(100_001)).output).toBeCloseTo(2.5);
	expect(model.thinkingLevelMap).toEqual({ off: null, minimal: null, low: "low", medium: "medium", high: "high", xhigh: null, max: null });
	// What Anthropic is sent: nothing about thinking for "off" (the model thinks at its default), and high for xhigh.
	const sent = async (reasoning: string | undefined) => {
		let body: { thinking?: unknown; output_config?: { effort?: string } } | undefined;
		const fetch = (async (_url: string, init: RequestInit) => {
			body = JSON.parse(String(init.body));
			return new Response(JSON.stringify({ type: "error", error: { type: "api_error", message: "stop" } }), { status: 400 });
		}) as unknown as typeof globalThis.fetch;
		const context = { messages: [{ role: "user", content: [{ type: "text", text: "hi" }], timestamp: 1 }] };
		const stream = provider.streamSimple(model, context as never, { apiKey: "test-key", fetch, maxRetries: 0, ...(reasoning === undefined ? {} : { reasoning }) } as never);
		for await (const _event of stream as AsyncIterable<unknown>) {
			// Runs until the refused request ends the stream.
		}
		return { thinking: body!.thinking, effort: body!.output_config?.effort };
	};
	expect(await sent(undefined)).toEqual({ thinking: undefined, effort: undefined });
	expect(await sent("xhigh")).toMatchObject({ thinking: { type: "adaptive" }, effort: "high" });
	expect(await sent("low")).toMatchObject({ thinking: { type: "adaptive" }, effort: "low" });
});

it("exposes Claude Sonnet 5.6 and Opus 5.6 with their pricing, limits, and outputLimits", () => {
	const provider = claudeProvider({ "claude-opus-5-6": () => 16_000 });
	const sonnet = provider.getModels().find((m) => m.id === "claude-sonnet-5-6");
	const opus = provider.getModels().find((m) => m.id === "claude-opus-5-6");
	expect(sonnet).toMatchObject({
		id: "claude-sonnet-5-6",
		name: "Claude Sonnet 5.6",
		contextWindow: 1_000_000,
		maxTokens: 128_000,
		cost: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
	});
	expect(opus).toMatchObject({
		id: "claude-opus-5-6",
		name: "Claude Opus 5.6",
		contextWindow: 1_000_000,
		maxTokens: 16_000,
		cost: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
	});
});

it("sends adaptive thinking and effort levels for Claude Sonnet 5.6 and Opus 5.6, matching 5.5", async () => {
	const provider = claudeProvider();
	const models = provider.getModels();
	for (const [id56, id55] of [
		["claude-sonnet-5-6", "claude-sonnet-5-5"],
		["claude-opus-5-6", "claude-opus-5-5"],
	] as const) {
		const model = models.find((m) => m.id === id56)!;
		const prev = models.find((m) => m.id === id55)!;
		expect(getSupportedThinkingLevels(model)).toEqual(getSupportedThinkingLevels(prev));
		const sent = async (target: typeof model, reasoning: string | undefined) => {
			let body: { thinking?: unknown; messages?: { role?: string; output_config?: { effort?: string } }[] } | undefined;
			const fetch = (async (_url: string, init: RequestInit) => {
				body = JSON.parse(String(init.body));
				return new Response(JSON.stringify({ type: "error", error: { type: "api_error", message: "stop" } }), { status: 400 });
			}) as unknown as typeof globalThis.fetch;
			const context = { messages: [{ role: "user", content: [{ type: "text", text: "hi" }], timestamp: 1 }] };
			const stream = provider.streamSimple(target, context as never, { apiKey: "test-key", fetch, maxRetries: 0, ...(reasoning === undefined ? {} : { reasoning }) } as never);
			for await (const _event of stream as AsyncIterable<unknown>) {
				// Runs until the refused request ends the stream.
			}
			const effort = body!.messages?.findLast((m) => m.role === "system")?.output_config?.effort;
			return { thinking: body!.thinking, effort };
		};
		expect(await sent(model, undefined)).toEqual(await sent(prev, undefined));
		expect(await sent(model, "low")).toMatchObject({ thinking: { type: "adaptive" }, effort: "low" });
		expect(await sent(model, "xhigh")).toMatchObject({ thinking: { type: "adaptive" }, effort: "xhigh" });
		expect(await sent(model, "max")).toMatchObject({ thinking: { type: "adaptive" }, effort: "max" });
	}
});
