import { getSupportedThinkingLevels, type ThinkingLevel } from "@earendil-works/pi-ai";
import { expect, it, vi } from "vitest";
import { compactorFrom, createAgentDeps, FALLBACK_MODEL, MODEL_CHOICES } from "../src/agent-do.ts";

const workerDeps = (env: object) => createAgentDeps(env as Parameters<typeof createAgentDeps>[0]);

it("serves Mistral 5 Flash and Nano only with a non-blank MISTRAL_API_KEY", () => {
	expect(workerDeps({}).models.getModel("mistral", "mistral-5-flash")).toBeUndefined();
	expect(workerDeps({ MISTRAL_API_KEY: "   " }).models.getModel("mistral", "mistral-5-nano")).toBeUndefined();
	const deps = workerDeps({ MISTRAL_API_KEY: "mis-test" });
	const choices = MODEL_CHOICES.filter((each) => each.provider === "mistral");
	expect(choices.map((each) => each.modelId)).toEqual(["mistral-5-flash", "mistral-5-nano"]);
	for (const choice of choices) {
		expect(deps.models.getModel(choice.provider, choice.modelId), choice.modelId).toMatchObject({ provider: "mistral" });
	}
	expect(deps.models.getModel("mistral", "mistral-5-flash")).toMatchObject({
		id: "mistral-5-flash",
		contextWindow: 1_000_000,
		maxTokens: 256_000,
		cost: { input: 0.21, output: 0.6, cacheRead: 0.025, cacheWrite: 0 },
	});
	expect(deps.models.getModel("mistral", "mistral-5-nano")).toMatchObject({
		id: "mistral-5-nano",
		contextWindow: 1_000_000,
		maxTokens: 256_000,
		cost: { input: 0.105, output: 0.3, cacheRead: 0.0125, cacheWrite: 0 },
	});
	expect(deps.fallbacks).toEqual([FALLBACK_MODEL]);
	expect(deps.model).toEqual(FALLBACK_MODEL);
	expect(deps.jobModel).toEqual(FALLBACK_MODEL);
});

it("accepts COMPACTOR_MODEL=mistral/<id> when MISTRAL_API_KEY is set and ignores it without the key", () => {
	const error = vi.spyOn(console, "error").mockImplementation(() => {});
	const withKey = workerDeps({ MISTRAL_API_KEY: "mis-test", COMPACTOR_MODEL: "mistral/mistral-5-nano" });
	expect(compactorFrom({ COMPACTOR_MODEL: "mistral/mistral-5-nano" }, withKey.models)).toEqual({
		compactor: { provider: "mistral", modelId: "mistral-5-nano" },
		compactorReasoning: undefined,
		compactorSessionId: undefined,
	});
	const withoutKey = workerDeps({ COMPACTOR_MODEL: "mistral/mistral-5-nano" });
	expect(withoutKey.memory?.compactor).toEqual(FALLBACK_MODEL);
	expect(error).toHaveBeenCalledWith("COMPACTOR_MODEL mistral/mistral-5-nano is not a model this Worker can use; memory is summarized by deepseek/deepseek-flash");
	error.mockRestore();
});

it.each([
	["mistral-5-flash", { input: 0.21, cacheRead: 0.025, output: 0.6 }],
	["mistral-5-nano", { input: 0.105, cacheRead: 0.0125, output: 0.3 }],
])("counts %s's cached input at its own price", async (modelId, price) => {
	const usage = { prompt_tokens: 3_000_000, completion_tokens: 1_000_000, total_tokens: 4_000_000, prompt_tokens_details: { cached_tokens: 2_000_000 } };
	const chunk = { id: "1", choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }], usage };
	vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`));
	const { models } = workerDeps({ MISTRAL_API_KEY: "mis-test" });
	const answer = await models.completeSimple(models.getModel("mistral", modelId)!, { messages: [{ role: "user", content: "hi", timestamp: 0 }] }, { apiKey: "mis-test" });
	expect(answer.stopReason).toBe("stop");
	expect(answer.usage).toMatchObject({ input: 1_000_000, cacheRead: 2_000_000 });
	expect(answer.usage.cost.cacheRead).toBeCloseTo(2 * price.cacheRead, 10);
	expect(answer.usage.cost.total).toBeCloseTo(price.input + 2 * price.cacheRead + price.output, 10);
	vi.restoreAllMocks();
});

it.each(["mistral-5-flash", "mistral-5-nano"])("offers %s low, high and max, and sends nothing Mistral 5 doesn't take", async (modelId) => {
	const { models } = workerDeps({ MISTRAL_API_KEY: "mis-test" });
	const model = models.getModel("mistral", modelId)!;
	expect(getSupportedThinkingLevels(model)).toEqual(["low", "high", "max"]);

	const sent = async (reasoning?: ThinkingLevel) => {
		const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("refused", { status: 400 }));
		await models.completeSimple(model, { messages: [{ role: "user", content: "hi", timestamp: 0 }] }, { apiKey: "mis-test", reasoning });
		const body = JSON.parse(fetch.mock.calls[0]![1]!.body as string) as Record<string, unknown>;
		vi.restoreAllMocks();
		expect(body).not.toHaveProperty("prompt_mode");
		return body.reasoning_effort;
	};
	// Unset and "off" reach pi-ai as no level at all: the API's own default answers.
	expect(await sent()).toBeUndefined();
	expect(await sent("low")).toBe("low");
	expect(await sent("high")).toBe("high");
	expect(await sent("max")).toBe("max");
	// Levels saved under another model, or before these had their own.
	expect(await sent("minimal")).toBe("low");
	expect(await sent("medium")).toBe("high");
	expect(await sent("xhigh")).toBe("max");
});
