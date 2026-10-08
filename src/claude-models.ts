import type { Api, Model, Provider } from "@earendil-works/pi-ai";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { ANTHROPIC_MODELS } from "@earendil-works/pi-ai/providers/anthropic.models";

/**
 * Claude models with the user's Anthropic API key (the Worker secret ANTHROPIC_API_KEY), plus models newer than the
 * bundled pi-ai catalog. Drop an entry here once pi-ai lists it.
 */

/**
 * Claude Haiku 5.5 (released 2026-10-07), from docs/models/haiku-5-5: adaptive thinking steered by effort (default
 * medium), no sampling parameters, 1M context, 128K output. Prices are the tier for prompts up to 100K tokens; prompts
 * over that cost five times as much, which pi-term's requests stay well under. Mid-conversation effort and system
 * messages are not documented for it, so they stay off.
 */
const HAIKU_5_5: Model<Api> = {
	...ANTHROPIC_MODELS["claude-sonnet-5-5"],
	id: "claude-haiku-5-5",
	name: "Claude Haiku 5.5",
	cost: { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 },
	thinkingLevelMap: { off: null, minimal: null, low: "low", medium: "medium", high: "high", xhigh: null, max: null },
	compat: { forceAdaptiveThinking: true, supportsTemperature: false, supportsStrictTools: true },
} as Model<Api>;

/** pi-ai's Anthropic provider, with the models its catalog doesn't have yet. */
export function claudeProvider(): Provider<Api> {
	const base = anthropicProvider() as unknown as Provider<Api>;
	const extra = [HAIKU_5_5].filter((model) => !base.getModels().some((known) => known.id === model.id));
	return {
		id: base.id,
		name: base.name,
		baseUrl: base.baseUrl,
		headers: base.headers,
		auth: base.auth,
		getModels: () => [...base.getModels(), ...extra],
		stream: (model, context, options) => base.stream(model, context, options),
		streamSimple: (model, context, options) => base.streamSimple(model, context, options),
	};
}
