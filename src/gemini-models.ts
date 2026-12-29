import type { SimpleStreamOptions } from "@earendil-works/pi-ai";
import { clampThinkingLevel } from "@earendil-works/pi-ai/models";
import { googleProvider } from "@earendil-works/pi-ai/providers/google";

/**
 * Google's provider with Gemini Helium. The bundled pi-ai catalog lists Hydrogen but not yet Helium, so Helium is
 * carried with Hydrogen's metadata until the catalog includes it itself.
 */
export function googleWithHelium(): ReturnType<typeof googleProvider> {
	const provider = googleProvider();
	const models = provider.getModels();
	if (models.some((each) => each.id === "gemini-helium")) return provider;
	const hydrogen = models.find((each) => each.id === "gemini-4-hydrogen");
	if (!hydrogen) {
		console.error("Gemini Helium: the bundled pi-ai catalog no longer lists gemini-4-hydrogen, so Helium is not offered");
		return provider;
	}
	// Helium's price and limits match Hydrogen's (Google's docs: $1.50 in / $7.50 out per million tokens, 1M context,
	// 64K output, text and image input, thinking low through xhigh).
	const helium = {
		...hydrogen,
		id: "gemini-helium",
		name: "Gemini Helium",
		cost: { input: 1.5, output: 7.5, cacheRead: 0.075, cacheWrite: 0 },
	};
	return {
		...provider,
		streamSimple: (model, context, options) => provider.streamSimple(model, context, model.id === helium.id ? withLevel(helium, options) : options),
		getModels: () => [...provider.getModels(), helium],
		getAllModels: () => [...(provider.getAllModels?.() ?? provider.getModels()), helium],
	};
}

/**
 * pi-ai tells the models that take a thinking level from those that take a token budget by the version in the id, and
 * Helium's has none: whatever level a chat was set to, it was sent a budget. Unset is its lowest, as for Hydrogen.
 */
function withLevel(helium: Parameters<typeof clampThinkingLevel>[0], options: SimpleStreamOptions | undefined): SimpleStreamOptions {
	const thinkingLevel = clampThinkingLevel(helium, options?.reasoning ?? "off").toUpperCase();
	return {
		...options,
		onPayload: async (payload, model) => {
			const params = ((await options?.onPayload?.(payload, model)) ?? payload) as { config?: object };
			return { ...params, config: { ...params.config, thinkingConfig: { ...(options?.reasoning !== undefined && { includeThoughts: true }), thinkingLevel } } };
		},
	};
}

/**
 * Gemini 3.8 Flash and 3.6 Flash cost twice as much from January 1, 2027 (Google's price page, read 2026-12-24): per
 * million tokens $1.50 in, $7.50 out and $0.15 cached, from $0.75, $3.75 and $0.075. Google names the day only: taken as
 * midnight Pacific time, when its daily limits reset.
 */
const FLASH_IDS: ReadonlySet<string> = new Set(["gemini-3.8-flash", "gemini-3.6-flash"]);
const FLASH_INPUT_2026 = 0.75;
const FLASH_COST_2027 = { input: 1.5, output: 7.5, cacheRead: 0.15, cacheWrite: 0 };
const FLASH_2027_AT = Date.UTC(2027, 0, 1, 8);

/**
 * Google's provider with that price from that day on, also in an instance that was running before it. Only in place of
 * the old price, which the bundled pi-ai catalog has: once a newer catalog has another, the catalog's holds.
 */
export function withFlashPrice(provider: ReturnType<typeof googleProvider>): ReturnType<typeof googleProvider> {
	const priced = <T extends { readonly id: string; readonly cost: { readonly input: number } }>(models: readonly T[]): readonly T[] =>
		Date.now() < FLASH_2027_AT ? models : models.map((each) => (FLASH_IDS.has(each.id) && each.cost.input === FLASH_INPUT_2026 ? { ...each, cost: FLASH_COST_2027 } : each));
	return {
		...provider,
		getModels: () => priced(provider.getModels()),
		getAllModels: () => priced(provider.getAllModels?.() ?? provider.getModels()),
	};
}
