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
	expect(go.map((each) => each.modelId)).toEqual(["deepseek-v4-pro", "deepseek-v4.1-flash", "glm-5.3", "glm-5.3-flash"]);
	for (const choice of go) expect(workerDeps({}).models.getModel(choice.provider, choice.modelId), choice.modelId).toBeUndefined();
	const { models } = workerDeps({ OPENCODE_API_KEY: "go-test" });
	for (const choice of go) expect(models.getModel(choice.provider, choice.modelId), choice.modelId).toMatchObject({ provider: "opencode-go", baseUrl: "https://opencode.ai/zen/go/v1" });
});

it("answers a relayed model that can't with Go's Flash before DeepSeek's own, once the key is set", () => {
	expect(workerDeps({}).fallbacks).toEqual([FALLBACK_MODEL]);
	expect(workerDeps({ OPENCODE_API_KEY: "go-test" })).toMatchObject({ fallbacks: [GO_FALLBACK_MODEL, FALLBACK_MODEL], jobModel: GO_FALLBACK_MODEL });
	const both = workerDeps({ OPENCODE_API_KEY: "go-test", ANTHROPIC_API_KEY: "sk-ant-test" });
	expect(both.fallbacks).toEqual([{ provider: "anthropic", modelId: "claude-sonnet-5-5" }, GO_FALLBACK_MODEL, FALLBACK_MODEL]);
	expect(both.jobModel).toEqual(JOB_MODEL);
});

it("keeps memory's compactor on DeepSeek's own key while it is set, and on Go's Flash with a session id without it", () => {
	const flash = { provider: "deepseek", modelId: "deepseek-flash" };
	const both = { OPENCODE_API_KEY: "go-test", DEEPSEEK_API_KEY: "sk-deepseek" };
	expect(compactorFrom(both, workerDeps(both).models)).toEqual({ compactor: flash, compactorReasoning: undefined, compactorSessionId: undefined });
	const go = { OPENCODE_API_KEY: "go-test", DEEPSEEK_API_KEY: undefined };
	expect(compactorFrom(go, workerDeps(go).models)).toEqual({ compactor: GO_FALLBACK_MODEL, compactorReasoning: undefined, compactorSessionId: COMPACTOR_SESSION_ID });
	expect(workerDeps(go).memory).toMatchObject({ compactor: GO_FALLBACK_MODEL, compactorSessionId: COMPACTOR_SESSION_ID });
	// Neither key: nothing better to use than DeepSeek's.
	expect(compactorFrom({}, workerDeps({}).models).compactor).toEqual(flash);
	// COMPACTOR_MODEL still wins, and a Go model it names gets the session id too.
	expect(compactorFrom({ ...go, COMPACTOR_MODEL: "deepseek/deepseek-flash" }, workerDeps(go).models)).toMatchObject({ compactor: flash, compactorSessionId: undefined });
	expect(compactorFrom({ ...both, COMPACTOR_MODEL: "opencode-go/glm-5.3-flash" }, workerDeps(both).models)).toMatchObject({
		compactor: { provider: "opencode-go", modelId: "glm-5.3-flash" },
		compactorSessionId: COMPACTOR_SESSION_ID,
	});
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
	expect(String(url)).toBe("https://opencode.ai/zen/go/v1/chat/completions");
	const headers = new Headers(init?.headers);
	expect(headers.get("authorization")).toBe("Bearer go-test");
	// Go refuses its models to a request without one.
	expect(headers.get("x-opencode-session")).toBe("session-7");
	// Who is calling, as the pi coding agent says beside the session: PiTerm's own name, under pi-ai's user agent.
	expect(headers.get("x-opencode-client")).toBe("pi-term");
	expect(headers.get("user-agent")).toMatch(/^pi \(/);
	const call = callFrom(reply, "agent", 0, (provider) => provider === "openai" || provider === "openai-codex");
	expect(call).toMatchObject({ model: "opencode-go/glm-5.3-flash", input: 1000, output: 20 });
	expect(call?.cost).toBeCloseTo((1000 * 0.15 + 20 * 0.5) / 1e6, 10);
});
