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

it("adds a breakpoint after the view's settled lines", () => {
	const request = payload(["<chat>\n0+4|old\n", "4+1|new\n</chat>"]);
	expect(cacheSettledView(request)).toBe(request);
	const [settled, rest] = request.messages[0].content as { cache_control?: object }[];
	expect(settled.cache_control).toEqual(marker);
	expect(rest.cache_control).toBeUndefined();
});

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
	const model = provider.getModels().find((m) => m.id === "claude-sonnet-5-5")!;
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
