import type { Api, Model, Provider } from "@earendil-works/pi-ai";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";

/**
 * Claude models with the user's Anthropic API key (the Worker secret ANTHROPIC_API_KEY), from pi-ai's catalog. A model
 * newer than the catalog gets an entry here until pi-ai lists it; there is none now (Haiku 5.5's went with pi-ai 1.7).
 */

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
 * pi-ai's Anthropic provider. A model named in `outputLimits` writes at
 * most what its function gives for the model's prices, in tokens (thinking and answer together): the advisor's
 * (src/advisor/extension.ts `advisorMaxTokens`), whose one reply is how it keeps to its spend.
 */
export function claudeProvider(outputLimits: Readonly<Record<string, (cost: Model<Api>["cost"]) => number>> = {}): Provider<Api> {
	const base = anthropicProvider() as unknown as Provider<Api>;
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
		getModels: () => base.getModels().map(limited),
		stream: (model, context, options) => base.stream(model, context, withSettledView(options)),
		streamSimple: (model, context, options) => base.streamSimple(model, context, withSettledView(options)),
	};
}
