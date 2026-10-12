import { createModels } from "@earendil-works/pi-ai/models";
import { deepseekProvider } from "@earendil-works/pi-ai/providers/deepseek";
import { afterEach, expect, it, vi } from "vitest";
import { compactorFrom } from "../src/agent-do.ts";
import { claudeProvider } from "../src/claude-models.ts";

/** The registry createAgentDeps builds: DeepSeek always, Claude only with ANTHROPIC_API_KEY. */
function registry(claude: boolean) {
	const models = createModels({ authContext: { env: async () => undefined, fileExists: async () => false } });
	models.setProvider(deepseekProvider());
	if (claude) models.setProvider(claudeProvider());
	return models;
}

afterEach(() => vi.restoreAllMocks());

it("keeps DeepSeek Flash without reasoning when nothing is set", () => {
	expect(compactorFrom({}, registry(true))).toEqual({ compactor: { provider: "deepseek", modelId: "deepseek-flash" }, compactorReasoning: undefined });
});

it("uses the model and reasoning the vars name", () => {
	expect(compactorFrom({ COMPACTOR_MODEL: "anthropic/claude-haiku-5-5", COMPACTOR_REASONING: "medium" }, registry(true))).toEqual({
		compactor: { provider: "anthropic", modelId: "claude-haiku-5-5" },
		compactorReasoning: "medium",
	});
	expect(compactorFrom({ COMPACTOR_REASONING: "high" }, registry(false)).compactorReasoning).toBe("high");
	expect(compactorFrom({ COMPACTOR_REASONING: "off" }, registry(false)).compactorReasoning).toBeUndefined();
});

it("keeps the default for a model the Worker can't serve, and a level that doesn't exist, saying so", () => {
	const error = vi.spyOn(console, "error").mockImplementation(() => {});
	const flash = { provider: "deepseek", modelId: "deepseek-flash" };
	// Claude without ANTHROPIC_API_KEY: the compactor would fail every node and retry forever.
	expect(compactorFrom({ COMPACTOR_MODEL: "anthropic/claude-haiku-5-5" }, registry(false)).compactor).toEqual(flash);
	expect(compactorFrom({ COMPACTOR_MODEL: "deepseek/no-such-model" }, registry(true)).compactor).toEqual(flash);
	expect(compactorFrom({ COMPACTOR_MODEL: "claude-haiku-5-5" }, registry(true)).compactor).toEqual(flash);
	expect(compactorFrom({ COMPACTOR_REASONING: "lots" }, registry(true)).compactorReasoning).toBeUndefined();
	expect(error).toHaveBeenCalledTimes(4);
});
