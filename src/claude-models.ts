import type { Api, Model, Provider } from "@earendil-works/pi-ai";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { ANTHROPIC_MODELS } from "@earendil-works/pi-ai/providers/anthropic.models";

/**
 * Claude models with the user's Anthropic API key (the Worker secret ANTHROPIC_API_KEY), plus pi-term's own entries: for
 * a model newer than the bundled pi-ai catalog, and for one whose catalog entry would change how pi-term's requests go.
 */

/**
 * Claude Haiku 5.5 (released 2026-10-07), from docs/models/haiku-5-5: adaptive thinking steered by effort (default
 * medium), no sampling parameters, 1M context, 128K output. Prices are the tier for prompts up to 100K tokens; prompts
 * over that cost five times as much, which pi-term's requests stay well under. Its docs list mid-conversation effort and
 * system messages too; they stay off here, untried. pi-ai sends no thinking block for "off" (so Haiku thinks at its
 * default, medium) and sends effort high for xhigh and max.
 *
 * pi-ai 1.7 lists the model with another entry: "off" turns thinking off, xhigh and max are sent as such, and prompts
 * over 100K tokens are priced at their tier. This entry stays in its place (the user's choice, 2026-12-03), so the jobs
 * model and the photo describer answer as they did; taking the catalog's is deleting this one.
 */
const HAIKU_5_5: Model<Api> = {
	...ANTHROPIC_MODELS["claude-sonnet-5-5"],
	id: "claude-haiku-5-5",
	name: "Claude Haiku 5.5",
	cost: { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 },
	thinkingLevelMap: { off: null, minimal: null, low: "low", medium: "medium", high: "high", xhigh: null, max: null },
	compat: { forceAdaptiveThinking: true, supportsTemperature: false, supportsStrictTools: true },
} as Model<Api>;

/**
 * Claude Sonnet 5.6 and Claude Opus 5.6 (released 2026-12-21): same pricing, 1M context, 128K max output, always-on
 * adaptive thinking, and effort levels (low–max) as 5.5, newer than the bundled pi-ai 1.7 catalog.
 */
const SONNET_5_6: Model<Api> = {
	...ANTHROPIC_MODELS["claude-sonnet-5-5"],
	id: "claude-sonnet-5-6",
	name: "Claude Sonnet 5.6",
} as Model<Api>;

const OPUS_5_6: Model<Api> = {
	...ANTHROPIC_MODELS["claude-opus-5-5"],
	id: "claude-opus-5-6",
	name: "Claude Opus 5.6",
} as Model<Api>;

type CacheControl = Record<string, unknown>;
type Block = { type?: string; text?: string; cache_control?: CacheControl };
type Payload = { system?: Block[]; tools?: Block[]; messages?: { role?: string; content?: unknown }[] };

/**
 * One more cache breakpoint, after the memory view's settled lines (memory.ts `runView` sends them as the first block
 * of the first message). pi-ai sets breakpoints on the system prompt, the last tool and the last message only, and
 * Anthropic caches nothing between them: since the view changes every turn, each turn wrote all of it to the cache
 * again. The settled block stays the same until the view next folds, so turns in between read it. Anthropic allows
 * four breakpoints; with none to spare this does nothing. Returns undefined when it changes nothing.
 */
export function cacheSettledView(payload: unknown): unknown {
	const { system, tools, messages } = payload as Payload;
	const marker = system?.find((block) => block.cache_control)?.cache_control;
	const first = messages?.[0];
	if (marker === undefined || first?.role !== "user" || !Array.isArray(first.content) || first.content.length < 2) return undefined;
	const settled = first.content[0] as Block;
	// A view that has not folded yet is one block, ending the chat: nothing in it is settled.
	if (settled.type !== "text" || !settled.text?.startsWith("<chat>\n") || settled.text.endsWith("</chat>") || settled.cache_control) return undefined;
	const blocks = [...(system ?? []), ...(tools ?? []), ...(messages ?? []).flatMap((message) => (Array.isArray(message.content) ? (message.content as Block[]) : []))];
	if (blocks.filter((block) => block.cache_control).length >= 4) return undefined;
	settled.cache_control = marker;
	return payload;
}

/** `options` with the settled view's breakpoint added to the payload, after any change of the caller's. */
function withSettledView<T extends { onPayload?: (payload: unknown, model: Model<Api>) => unknown }>(options: T | undefined): T {
	return {
		...(options as T),
		onPayload: async (payload: unknown, model: Model<Api>) => {
			const changed = await options?.onPayload?.(payload, model);
			return cacheSettledView(changed ?? payload) ?? changed;
		},
	};
}

/**
 * pi-ai's Anthropic provider, with the models its catalog doesn't have yet. A model named in `outputLimits` writes at
 * most what its function gives for the model's prices, in tokens (thinking and answer together): the advisor's
 * (src/advisor/extension.ts `advisorMaxTokens`), whose one reply is how it keeps to its spend.
 */
export function claudeProvider(outputLimits: Readonly<Record<string, (cost: Model<Api>["cost"]) => number>> = {}): Provider<Api> {
	const base = anthropicProvider() as unknown as Provider<Api>;
	const own = [HAIKU_5_5, SONNET_5_6, OPUS_5_6];
	const limited = (model: Model<Api>): Model<Api> => {
		const limit = outputLimits[model.id];
		return limit === undefined ? model : { ...model, maxTokens: Math.min(model.maxTokens, limit(model.cost)) };
	};
	return {
		id: base.id,
		name: base.name,
		baseUrl: base.baseUrl,
		headers: base.headers,
		auth: base.auth,
		// pi-term's entry for a model goes in place of the catalog's.
		getModels: () => [...base.getModels().filter((model) => !own.some((mine) => mine.id === model.id)), ...own].map(limited),
		stream: (model, context, options) => base.stream(model, context, withSettledView(options)),
		streamSimple: (model, context, options) => base.streamSimple(model, context, withSettledView(options)),
	};
}
