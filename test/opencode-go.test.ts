import type { AssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, expect, it, vi } from "vitest";
import { COMPACTOR_SESSION_ID, compactorFrom, createAgentDeps, FALLBACK_MODEL, GO_FALLBACK_MODEL, JOB_MODEL, MODEL_CHOICES } from "../src/agent-do.ts";
import { callFrom } from "../src/usage/ledger.ts";

const workerDeps = (env: object) => createAgentDeps(env as Parameters<typeof createAgentDeps>[0]);

afterEach(() => vi.unstubAllGlobals());

/** A Chat Completions stream that answers `text`, as OpenCode Go sends it for its DeepSeek and GLM models. */
function completionsStream(text: string, model: string): Response {
	const chunk = (delta: object, rest: object = {}) => ({ id: "chatcmpl_1", object: "chat.completion.chunk", created: 1, model, choices: [{ index: 0, delta, finish_reason: null }], ...rest });
	const chunks = [
		chunk({ role: "assistant", content: text }),
		{ ...chunk({}), choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
		{ ...chunk({}), choices: [], usage: { prompt_tokens: 1000, completion_tokens: 20, total_tokens: 1020 } },
	];
	const body = `${chunks.map((each) => `data: ${JSON.stringify(each)}\n\n`).join("")}data: [DONE]\n\n`;
	return new Response(body, { headers: { "content-type": "text/event-stream" } });
}

it("serves OpenCode Go's models only with OPENCODE_API_KEY, each of the picker's among them", () => {
	const go = MODEL_CHOICES.filter((each) => each.provider === "opencode-go");
	expect(go.map((each) => each.modelId)).toEqual(["deepseek-v4-pro", "deepseek-v4.1-flash", "glm-5.3", "glm-5.3-flash", "gemini-4-argon"]);
	for (const choice of go) expect(workerDeps({}).models.getModel(choice.provider, choice.modelId), choice.modelId).toBeUndefined();
	const { models } = workerDeps({ OPENCODE_API_KEY: "go-test" });
	for (const choice of go) {
		const expectedBase = choice.modelId === "gemini-4-argon" ? "https://opencode.ai/inference/go/google/v1beta" : "https://opencode.ai/inference/go/openai/v1";
		expect(models.getModel(choice.provider, choice.modelId), choice.modelId).toMatchObject({ provider: "opencode-go", baseUrl: expectedBase });
	}
});

it("answers a relayed model that can't with Go's Flash before DeepSeek's own, once the key is set", () => {
	expect(workerDeps({}).fallbacks).toEqual([FALLBACK_MODEL]);
	expect(workerDeps({ OPENCODE_API_KEY: "go-test" })).toMatchObject({ fallbacks: [GO_FALLBACK_MODEL, FALLBACK_MODEL], jobModel: GO_FALLBACK_MODEL });
	const both = workerDeps({ OPENCODE_API_KEY: "go-test", ANTHROPIC_API_KEY: "sk-ant-test" });
	expect(both.fallbacks).toEqual([{ provider: "anthropic", modelId: "claude-sonnet-5-6" }, GO_FALLBACK_MODEL, FALLBACK_MODEL]);
	expect(both.jobModel).toEqual(JOB_MODEL);
});

it("starts a new chat or agent on a model the Worker's own keys answer, never a relayed one", () => {
	expect(workerDeps({}).model).toEqual(FALLBACK_MODEL);
	expect(workerDeps({ OPENCODE_API_KEY: "go-test" }).model).toEqual(GO_FALLBACK_MODEL);
	expect(workerDeps({ OPENCODE_API_KEY: "go-test", ANTHROPIC_API_KEY: "sk-ant-test" }).model).toEqual({ provider: "anthropic", modelId: "claude-sonnet-5-6" });
});

it("keeps memory's compactor on DeepSeek's own key while it is set, and on Go's Flash with a session id without it", () => {
	const error = vi.spyOn(console, "error").mockImplementation(() => {});
	const flash = { provider: "deepseek", modelId: "deepseek-flash" };
	const glm = { provider: "opencode-go", modelId: "glm-5.3-flash" };
	const cases: [env: Record<string, string>, compactor: object, session: string | undefined][] = [
		[{ OPENCODE_API_KEY: "go-test", DEEPSEEK_API_KEY: "sk-deepseek" }, flash, undefined],
		[{ OPENCODE_API_KEY: "go-test" }, GO_FALLBACK_MODEL, COMPACTOR_SESSION_ID],
		// A blank secret is no key.
		[{ OPENCODE_API_KEY: "go-test", DEEPSEEK_API_KEY: "   " }, GO_FALLBACK_MODEL, COMPACTOR_SESSION_ID],
		[{ OPENCODE_API_KEY: "   " }, flash, undefined],
		// Neither key: nothing better to use than DeepSeek's.
		[{}, flash, undefined],
		// COMPACTOR_MODEL still wins, and a Go model it names gets the session id too...
		[{ OPENCODE_API_KEY: "go-test", DEEPSEEK_API_KEY: "sk-deepseek", COMPACTOR_MODEL: "opencode-go/glm-5.3-flash" }, glm, COMPACTOR_SESSION_ID],
		[{ OPENCODE_API_KEY: "go-test", DEEPSEEK_API_KEY: "sk-deepseek", COMPACTOR_MODEL: "deepseek/deepseek-flash" }, flash, undefined],
		// ...unless it can't be served: DeepSeek without its key would stall every turn, as Go without its key would.
		[{ OPENCODE_API_KEY: "go-test", COMPACTOR_MODEL: "deepseek/deepseek-flash" }, GO_FALLBACK_MODEL, COMPACTOR_SESSION_ID],
		[{ OPENCODE_API_KEY: "go-test", COMPACTOR_MODEL: "opencode-go/no-such-model" }, GO_FALLBACK_MODEL, COMPACTOR_SESSION_ID],
		[{ DEEPSEEK_API_KEY: "sk-deepseek", COMPACTOR_MODEL: "opencode-go/glm-5.3-flash" }, flash, undefined],
	];
	for (const [env, compactor, session] of cases) {
		const deps = workerDeps(env);
		expect(compactorFrom(env, deps.models), JSON.stringify(env)).toEqual({ compactor, compactorReasoning: undefined, compactorSessionId: session });
		expect(deps.memory, JSON.stringify(env)).toEqual({ compactorFallbacks: expect.any(Array), compactor, compactorReasoning: undefined, compactorSessionId: session });
	}
	expect(error).toHaveBeenCalledTimes(2 * 3);
	expect(error).toHaveBeenCalledWith("COMPACTOR_MODEL deepseek/deepseek-flash is not a model this Worker can use; memory is summarized by opencode-go/deepseek-v4.1-flash");
});

it("summarizes on Go's Flash with the compactor's session id, thinking by default and at high on the last try, keeping only the text", async () => {
	const bodies: Record<string, unknown>[] = [];
	const fetcher = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
		bodies.push(JSON.parse(String(init?.body)));
		const chunk = (delta: object) => ({ id: "chatcmpl_1", object: "chat.completion.chunk", created: 1, model: "deepseek-v4.1-flash", choices: [{ index: 0, delta, finish_reason: null }] });
		const chunks = [
			chunk({ role: "assistant", reasoning_content: "The user wants a short line." }),
			chunk({ content: "user: asks for a short line" }),
			{ ...chunk({}), choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
		];
		return new Response(`${chunks.map((each) => `data: ${JSON.stringify(each)}\n\n`).join("")}data: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
	});
	vi.stubGlobal("fetch", fetcher);
	const { models } = workerDeps({ OPENCODE_API_KEY: "go-test" });
	const model = models.getModel(GO_FALLBACK_MODEL.provider, GO_FALLBACK_MODEL.modelId)!;
	const context = { systemPrompt: "Summarize.", messages: [{ role: "user" as const, content: "hi", timestamp: 1 }] };
	for (const reasoning of [undefined, "high" as const]) {
		const reply = await models.completeSimple(model, context, { reasoning, sessionId: "pi-term-memory-abc" });
		expect(reply.errorMessage).toBeUndefined();
		expect(reply.content.filter((block) => block.type === "text")).toEqual([{ type: "text", text: "user: asks for a short line" }]);
	}
	for (const [, init] of fetcher.mock.calls) expect(new Headers(init?.headers).get("x-opencode-session")).toBe("pi-term-memory-abc");
	// No way to turn Go's Flash's thinking off: nothing is sent, and DeepSeek's default applies.
	expect(bodies[0]).not.toHaveProperty("thinking");
	expect(bodies[1]).toMatchObject({ thinking: { type: "enabled" } });
});

it("streams a reply with the key and the conversation's session id, stamped `opencode-go`, which Usage counts", async () => {
	const fetcher = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => completionsStream("Hello from Go.", "glm-5.3-flash"));
	vi.stubGlobal("fetch", fetcher);
	const { models } = workerDeps({ OPENCODE_API_KEY: "go-test" });
	const model = models.getModel("opencode-go", "glm-5.3-flash")!;
	const reply = (await models.streamSimple(model, { messages: [{ role: "user", content: "hi", timestamp: 1 }] }, { sessionId: "session-7" }).result()) as AssistantMessage;
	expect(reply.errorMessage).toBeUndefined();
	expect(reply).toMatchObject({ provider: "opencode-go", model: "glm-5.3-flash", stopReason: "stop", content: [{ type: "text", text: "Hello from Go." }] });
	const [url, init] = fetcher.mock.calls[0];
	expect(String(url)).toBe("https://opencode.ai/inference/go/openai/v1/chat/completions");
	const headers = new Headers(init?.headers);
	expect(headers.get("authorization")).toBe("Bearer go-test");
	// Go refuses its models to a request without one.
	expect(headers.get("x-opencode-session")).toBe("session-7");
	// Who is calling, as the pi coding agent says beside the session: PiTerm's own name, under pi-ai's user agent.
	expect(headers.get("x-opencode-client")).toBe("pi-term");
	expect(headers.get("user-agent")).toMatch(/^pi(\/[\d.]+)? \(/);
	const call = callFrom(reply, "agent", 0, (provider) => provider === "openai" || provider === "openai-codex");
	expect(call).toMatchObject({ model: "opencode-go/glm-5.3-flash", input: 1000, output: 20 });
	expect(call?.cost).toBeCloseTo((1000 * 0.15 + 20 * 0.5) / 1e6, 10);
});

it("streams OpenCode Go's Gemini model over google-generative-ai with session and client headers", async () => {
	const body = `data: ${JSON.stringify({
		responseId: "resp_go_gem",
		candidates: [{ content: { role: "model", parts: [{ text: "Hello from Go Gemini." }] }, finishReason: "STOP" }],
		usageMetadata: { promptTokenCount: 500, candidatesTokenCount: 10, totalTokenCount: 510 },
	})}\n\n`;
	const fetcher = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response(body, { headers: { "content-type": "text/event-stream" } }));
	vi.stubGlobal("fetch", fetcher);
	const { models } = workerDeps({ OPENCODE_API_KEY: "go-test" });
	const model = models.getModel("opencode-go", "gemini-4-argon")!;
	const reply = (await models.streamSimple(model, { messages: [{ role: "user", content: "hi", timestamp: 1 }] }, { sessionId: "session-9" }).result()) as AssistantMessage;
	expect(reply.errorMessage).toBeUndefined();
	expect(reply).toMatchObject({ provider: "opencode-go", model: "gemini-4-argon", stopReason: "stop", content: [{ type: "text", text: "Hello from Go Gemini." }] });
	const [url, init] = fetcher.mock.calls[0];
	expect(String(url)).toBe("https://opencode.ai/inference/go/google/v1beta/models/gemini-4-argon:streamGenerateContent?alt=sse");
	const headers = new Headers(init?.headers);
	expect(headers.get("x-goog-api-key")).toBe("go-test");
	expect(headers.get("x-opencode-session")).toBe("session-9");
	expect(headers.get("x-opencode-client")).toBe("pi-term");
});
