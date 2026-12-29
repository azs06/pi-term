import type { AssistantMessage } from "@earendil-works/pi-ai";
import { googleProvider } from "@earendil-works/pi-ai/providers/google";
import { afterEach, expect, it, vi } from "vitest";
import { compactorFrom, createAgentDeps, FALLBACK_MODEL, MODEL_CHOICES } from "../src/agent-do.ts";
import { withFlashPrice } from "../src/gemini-models.ts";
import { callFrom } from "../src/usage/ledger.ts";

const workerDeps = (env: object) => createAgentDeps(env as Parameters<typeof createAgentDeps>[0]);

afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

/** Midnight Pacific time on January 1, 2027, when Google doubles the price of Gemini 3.8 and 3.6 Flash. */
const NEW_YEAR = Date.parse("2027-01-01T00:00:00-08:00");
const at = (now: number) => vi.spyOn(Date, "now").mockReturnValue(now);

/** A Gemini SSE stream that answers `text`, as generativelanguage.googleapis.com sends it. */
function geminiStream(text: string, cached = 0): Response {
	const chunks = [
		{
			responseId: "resp_gem_1",
			candidates: [{ content: { role: "model", parts: [{ text }] }, finishReason: "STOP" }],
			usageMetadata: { promptTokenCount: 1000, cachedContentTokenCount: cached, candidatesTokenCount: 20, totalTokenCount: 1020 },
		},
	];
	const body = chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("");
	return new Response(body, { headers: { "content-type": "text/event-stream" } });
}

it("serves Google's Gemini models only with a non-blank GEMINI_API_KEY", () => {
	expect(workerDeps({}).models.getModel("google", "gemini-4-neon")).toBeUndefined();
	expect(workerDeps({ GEMINI_API_KEY: "   " }).models.getModel("google", "gemini-4-neon")).toBeUndefined();
	const deps = workerDeps({ GEMINI_API_KEY: "gem-test" });
	const flash = deps.models.getModel("google", "gemini-3.8-flash");
	expect(flash).toMatchObject({
		provider: "google",
		api: "google-generative-ai",
		baseUrl: "https://generativelanguage.googleapis.com/v1beta",
		input: ["text", "image"],
	});
	// Every curated picker choice and other bundled catalog models are registered under `google`.
	const choices = MODEL_CHOICES.filter((each) => each.provider === "google");
	expect(choices.map((each) => each.modelId)).toEqual(["gemini-4-neon", "gemini-helium", "gemini-3.8-flash"]);
	for (const choice of choices) expect(deps.models.getModel(choice.provider, choice.modelId), choice.modelId).toMatchObject({ provider: "google", api: "google-generative-ai" });
	expect(deps.models.getModel("google", "gemini-2.5-flash")).toMatchObject({ provider: "google" });
	// Helium sits alongside the catalog's own models in both listings.
	expect(deps.models.getModels("google").map((each) => each.id)).toEqual(expect.arrayContaining(["gemini-helium", "gemini-4-neon", "gemini-2.5-flash"]));
	expect(deps.models.getAllModels("google").map((each) => each.id)).toEqual(expect.arrayContaining(["gemini-helium", "gemini-4-neon", "gemini-2.5-flash"]));
	// Fallbacks, default model, jobs, and advisor stay unchanged.
	expect(deps.fallbacks).toEqual([FALLBACK_MODEL]);
	expect(deps.model).toEqual(FALLBACK_MODEL);
	expect(deps.jobModel).toEqual(FALLBACK_MODEL);
	expect(deps.advisorModel).toBeUndefined();
});

it("streams a reply with GEMINI_API_KEY, stamped `google`, which Usage bills", async () => {
	at(NEW_YEAR - 1);
	const fetcher = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => geminiStream("Hello from Gemini."));
	vi.stubGlobal("fetch", fetcher);
	const { models } = workerDeps({ GEMINI_API_KEY: "gem-test" });
	const model = models.getModel("google", "gemini-3.8-flash")!;
	const reply = (await models.streamSimple(model, { messages: [{ role: "user", content: "hi", timestamp: 1 }] }).result()) as AssistantMessage;
	expect(reply.errorMessage).toBeUndefined();
	expect(reply).toMatchObject({ provider: "google", model: "gemini-3.8-flash", stopReason: "stop", content: [{ type: "text", text: "Hello from Gemini." }] });
	const [url, init] = fetcher.mock.calls[0];
	expect(String(url)).toBe("https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash:streamGenerateContent?alt=sse");
	expect(new Headers(init?.headers).get("x-goog-api-key")).toBe("gem-test");
	// Billed at the Gemini API price, not counted as a relayed Mac login.
	const call = callFrom(reply, "chat", 0, (provider) => provider === "openai" || provider === "openai-codex");
	expect(call).toMatchObject({ model: "google/gemini-3.8-flash", input: 1000, output: 20, id: "resp_gem_1" });
	expect(call?.cost).toBeCloseTo((1000 * 0.75 + 20 * 3.75) / 1e6, 10);
	expect(call?.listCost).toBeUndefined();
});

it("bills Gemini 3.8 and 3.6 Flash at Google's new price from January 1, 2027, in an instance started before it too", async () => {
	vi.stubGlobal("fetch", vi.fn(async () => geminiStream("Hello from Gemini.", 600)));
	at(NEW_YEAR - 1);
	const { models } = workerDeps({ GEMINI_API_KEY: "gem-test" });
	const billed = async (id: string) => {
		const reply = (await models.streamSimple(models.getModel("google", id)!, { messages: [{ role: "user", content: "hi", timestamp: 1 }] }).result()) as AssistantMessage;
		const call = callFrom(reply, "chat", 0, () => false);
		expect(call).toMatchObject({ model: `google/${id}`, input: 400, cacheRead: 600, output: 20 });
		return call?.cost;
	};
	const others = () => models.getModels("google").filter((each) => !["gemini-3.8-flash", "gemini-3.6-flash"].includes(each.id)).map((each) => [each.id, each.cost]);
	const before = others();
	for (const id of ["gemini-3.8-flash", "gemini-3.6-flash"]) expect(await billed(id), id).toBeCloseTo((400 * 0.75 + 600 * 0.075 + 20 * 3.75) / 1e6, 10);
	at(NEW_YEAR);
	for (const id of ["gemini-3.8-flash", "gemini-3.6-flash"]) expect(await billed(id), id).toBeCloseTo((400 * 1.5 + 600 * 0.15 + 20 * 7.5) / 1e6, 10);
	expect(models.getAllModels("google").find((each) => each.id === "gemini-3.8-flash")?.cost.input).toBe(1.5);
	// Every other model keeps its price, Helium too.
	expect(others()).toEqual(before);
	expect(before.map(([id]) => id)).toContain("gemini-helium");
});

it("leaves Gemini Flash's price to the catalog once that has another", () => {
	at(NEW_YEAR);
	const provider = googleProvider();
	const later = { input: 1.25, output: 6, cacheRead: 0.125, cacheWrite: 0 };
	const newer = { ...provider, getModels: () => provider.getModels().map((each) => ({ ...each, cost: later })) };
	expect(withFlashPrice(newer).getModels().find((each) => each.id === "gemini-3.8-flash")?.cost).toEqual(later);
});

it("streams a reply with Gemini Helium under its own id, billed at Hydrogen's price", async () => {
	const fetcher = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => geminiStream("Hello from Helium."));
	vi.stubGlobal("fetch", fetcher);
	const { models } = workerDeps({ GEMINI_API_KEY: "gem-test" });
	const model = models.getModel("google", "gemini-helium")!;
	const reply = (await models.streamSimple(model, { messages: [{ role: "user", content: "hi", timestamp: 1 }] }).result()) as AssistantMessage;
	expect(reply.errorMessage).toBeUndefined();
	expect(reply).toMatchObject({ provider: "google", model: "gemini-helium", stopReason: "stop", content: [{ type: "text", text: "Hello from Helium." }] });
	const [url] = fetcher.mock.calls[0];
	expect(String(url)).toBe("https://generativelanguage.googleapis.com/v1beta/models/gemini-helium:streamGenerateContent?alt=sse");
	const call = callFrom(reply, "chat", 0, (provider) => provider === "openai" || provider === "openai-codex");
	expect(call).toMatchObject({ model: "google/gemini-helium", input: 1000, output: 20, id: "resp_gem_1" });
	expect(call?.cost).toBeCloseTo((1000 * 1.5 + 20 * 7.5) / 1e6, 10);
});

it("sends Gemini Helium the thinking level it was asked for, its lowest when none is", async () => {
	const fetcher = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => geminiStream("ok"));
	vi.stubGlobal("fetch", fetcher);
	const { models } = workerDeps({ GEMINI_API_KEY: "gem-test" });
	const model = models.getModel("google", "gemini-helium")!;
	const context = { messages: [{ role: "user" as const, content: "hi", timestamp: 1 }] };
	for (const reasoning of ["low", "high", "xhigh", undefined] as const) await models.completeSimple(model, context, { reasoning });
	const sent = fetcher.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).generationConfig.thinkingConfig);
	expect(sent).toEqual([{ includeThoughts: true, thinkingLevel: "LOW" }, { includeThoughts: true, thinkingLevel: "HIGH" }, { includeThoughts: true, thinkingLevel: "XHIGH" }, { thinkingLevel: "LOW" }]);
});

it("accepts COMPACTOR_MODEL=google/<id> when GEMINI_API_KEY is set and ignores it without the key", () => {
	const error = vi.spyOn(console, "error").mockImplementation(() => {});
	const withKey = workerDeps({ GEMINI_API_KEY: "gem-test", COMPACTOR_MODEL: "google/gemini-3.8-flash" });
	expect(compactorFrom({ COMPACTOR_MODEL: "google/gemini-3.8-flash" }, withKey.models)).toEqual({
		compactor: { provider: "google", modelId: "gemini-3.8-flash" },
		compactorReasoning: undefined,
		compactorSessionId: undefined,
	});
	const withoutKey = workerDeps({ COMPACTOR_MODEL: "google/gemini-3.8-flash" });
	expect(withoutKey.memory?.compactor).toEqual(FALLBACK_MODEL);
	expect(error).toHaveBeenCalledWith("COMPACTOR_MODEL google/gemini-3.8-flash is not a model this Worker can use; memory is summarized by deepseek/deepseek-flash");
	error.mockRestore();
});
