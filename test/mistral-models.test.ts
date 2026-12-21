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
		cost: { input: 0.21, output: 0.6 },
	});
	expect(deps.models.getModel("mistral", "mistral-5-nano")).toMatchObject({
		id: "mistral-5-nano",
		contextWindow: 1_000_000,
		maxTokens: 256_000,
		cost: { input: 0.105, output: 0.3 },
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
