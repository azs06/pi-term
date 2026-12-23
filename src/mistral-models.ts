import { mistralProvider } from "@earendil-works/pi-ai/providers/mistral";

const MISTRAL_5_FLASH_ID = "mistral-5-flash";
const MISTRAL_5_NANO_ID = "mistral-5-nano";

/**
 * Both take `reasoning_effort` low, high (their default) or max, per their model cards: not Mistral Large 4's
 * low/medium/high. pi-ai clamps a level they don't take, so a chat saved on "medium" is sent "high".
 */
const MISTRAL_5_THINKING = { off: null, minimal: null, low: "low", medium: null, high: "high", xhigh: null, max: "max" } as const;

/**
 * Mistral's provider with Mistral 5 Flash and Mistral 5 Nano. If the bundled pi-ai catalog already includes them,
 * they are kept as-is; otherwise they are added alongside the catalog's own models with Mistral's documented pricing
 * and limits (input/cached input/output of $0.21/$0.025/$0.60 and $0.105/$0.0125/$0.30 per million tokens, with no
 * charge for writing the cache; 1M context, 256K output).
 */
export function mistralWithV5(): ReturnType<typeof mistralProvider> {
	const provider = mistralProvider();
	const models = provider.getModels();
	const base = models.find((each) => each.id === "mistral-large-latest");
	if (!base) {
		console.error("Mistral 5 Flash/Nano: the bundled pi-ai catalog no longer lists mistral-large-latest, so they are not offered");
		return provider;
	}
	const extra: (typeof base)[] = [];
	if (!models.some((each) => each.id === MISTRAL_5_FLASH_ID)) {
		extra.push({
			...base,
			id: MISTRAL_5_FLASH_ID,
			name: "Mistral 5 Flash",
			contextWindow: 1_000_000,
			maxTokens: 256_000,
			thinkingLevelMap: MISTRAL_5_THINKING,
			cost: { input: 0.21, output: 0.6, cacheRead: 0.025, cacheWrite: 0 },
		});
	}
	if (!models.some((each) => each.id === MISTRAL_5_NANO_ID)) {
		extra.push({
			...base,
			id: MISTRAL_5_NANO_ID,
			name: "Mistral 5 Nano",
			contextWindow: 1_000_000,
			maxTokens: 256_000,
			thinkingLevelMap: MISTRAL_5_THINKING,
			cost: { input: 0.105, output: 0.3, cacheRead: 0.0125, cacheWrite: 0 },
		});
	}
	if (extra.length === 0) return provider;
	return {
		...provider,
		getModels: () => [...provider.getModels(), ...extra],
		getAllModels: () => [...(provider.getAllModels?.() ?? provider.getModels()), ...extra],
	};
}
