import { createModels } from "@earendil-works/pi-ai/models";
import { deepseekProvider } from "@earendil-works/pi-ai/providers/deepseek";
import { afterEach, expect, it, vi } from "vitest";
import { compactorFallbacks, compactorFrom, createAgentDeps } from "../src/agent-do.ts";
import { claudeProvider } from "../src/claude-models.ts";

/** The registry createAgentDeps builds: DeepSeek always, Claude only with ANTHROPIC_API_KEY. */
function registry(claude: boolean) {
	const models = createModels({ authContext: { env: async () => undefined, fileExists: async () => false } });
	models.setProvider(deepseekProvider());
	if (claude) models.setProvider(claudeProvider());
	return models;
}

afterEach(() => vi.restoreAllMocks());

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

it("stands in for the compactor with the models whose keys are set, the fast ones first, never itself", () => {
	const names = (env: Record<string, string>) => createAgentDeps(env as unknown as Parameters<typeof createAgentDeps>[0]).memory?.compactorFallbacks?.map((each) => `${each.provider}/${each.modelId}`);
	const all = { DEEPSEEK_API_KEY: "d", MISTRAL_API_KEY: "m", GEMINI_API_KEY: "g", OPENCODE_API_KEY: "o" };
	expect(names(all)).toEqual(["mistral/mistral-5-flash", "google/gemini-3.8-flash", "opencode-go/deepseek-v4.1-flash"]);
	expect(names({ ...all, COMPACTOR_MODEL: "mistral/mistral-5-flash" })).toEqual(["deepseek/deepseek-flash", "google/gemini-3.8-flash", "opencode-go/deepseek-v4.1-flash"]);
	expect(names({ DEEPSEEK_API_KEY: "d", GEMINI_API_KEY: "g" })).toEqual(["google/gemini-3.8-flash"]);
	expect(names({ DEEPSEEK_API_KEY: "d" })).toEqual([]);
	expect(compactorFallbacks({}, registry(false), { provider: "mistral", modelId: "mistral-5-flash" })).toEqual([]); // DeepSeek without its key
});
