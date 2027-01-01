/**
 * Model providers' API keys entered in Settings, so an install needs no `wrangler secret put` to get its first model.
 * Kept sealed (src/plugins/vault.ts, under the CONNECTORS_KEY secret), opened once as the agent starts, and laid over
 * the Worker's own secrets of the same names: everything that reads `env.ANTHROPIC_API_KEY` then finds the key
 * whichever way it was set. A key set here wins over the Worker secret; removed, the secret is used again.
 *
 * A change takes effect at the agent's next start, which the route asks for once nothing is running.
 */

import { type Sealed, Vault } from "./plugins/vault.ts";

export const PROVIDER_KEYS = [
	{ id: "anthropic", env: "ANTHROPIC_API_KEY", label: "Anthropic" },
	{ id: "openai", env: "OPENAI_API_KEY", label: "OpenAI" },
	{ id: "google", env: "GEMINI_API_KEY", label: "Google Gemini" },
	{ id: "deepseek", env: "DEEPSEEK_API_KEY", label: "DeepSeek" },
	{ id: "mistral", env: "MISTRAL_API_KEY", label: "Mistral" },
	{ id: "opencode-go", env: "OPENCODE_API_KEY", label: "OpenCode Go" },
] as const;

export type ProviderKeyId = (typeof PROVIDER_KEYS)[number]["id"];
type Stored = { readonly sealed: Sealed; /** Its last four characters, to tell one key from another without opening it. */ readonly ends: string; readonly at: number };

const KEY = "provider-keys";
const MAX_KEY_CHARS = 400;
/** Shorter is no key, and its last four characters would be most of it. */
const MIN_KEY_CHARS = 16;

/** Where the sealing key comes from: the CONNECTORS_KEY secret. A test, which can't give the object a secret, supplies its own. */
export const sealingKey = { of: (env: { readonly CONNECTORS_KEY?: string }): string | undefined => env.CONNECTORS_KEY };
export const providerVault = (env: { readonly CONNECTORS_KEY?: string }) => new Vault("pi-term provider keys", sealingKey.of(env));
const provider = (id: string) => PROVIDER_KEYS.find((each) => each.id === id);
const stored = (kv: SyncKvStorage) => kv.get<Record<string, Stored>>(KEY) ?? {};

/** What is kept, as one string: differs from the one an agent started with once a key was set or removed since. */
export const providerKeysStamp = (kv: SyncKvStorage): string => JSON.stringify(stored(kv));

/** The keys set in Settings, by the name of the Worker secret each stands for. One that no longer opens is left out. */
export async function storedProviderKeys(kv: SyncKvStorage, vault: Vault): Promise<Record<string, string>> {
	const keys: Record<string, string> = {};
	for (const [id, each] of Object.entries(stored(kv))) {
		const known = provider(id);
		const opened = known === undefined ? undefined : await vault.open(known.env, each.sealed);
		if (known !== undefined && typeof opened === "string" && opened !== "") keys[known.env] = opened;
	}
	return keys;
}

export type ProviderKeyView = { readonly id: string; readonly label: string; /** Where its key is set: in Settings, as a Worker secret, or nowhere. */ readonly set: "settings" | "secret" | null; readonly ends?: string; /** Set here, but it no longer opens (the CONNECTORS_KEY secret changed or is gone): it isn't used until set again. */ readonly unreadable?: boolean };

/** What Settings shows: never a key, only where each is set and how one set here ends. `secrets`: the Worker's own, before any of these. */
export async function providerKeyViews(kv: SyncKvStorage, vault: Vault, secrets: Readonly<Record<string, unknown>>): Promise<ProviderKeyView[]> {
	const held = stored(kv);
	const opens = await storedProviderKeys(kv, vault);
	return PROVIDER_KEYS.map(({ id, env, label }) => {
		const here = held[id];
		if (here !== undefined) return { id, label, set: "settings" as const, ends: here.ends, ...(opens[env] === undefined && { unreadable: true }) };
		return { id, label, set: typeof secrets[env] === "string" && (secrets[env] as string).trim() !== "" ? ("secret" as const) : null };
	});
}

export async function setProviderKey(kv: SyncKvStorage, vault: Vault, id: string, key: string, now = Date.now()): Promise<void> {
	const known = provider(id);
	if (known === undefined) throw new Error("No such provider.");
	const value = key.trim();
	if (value.length < MIN_KEY_CHARS || value.length > MAX_KEY_CHARS || /\s/.test(value)) throw new Error("That doesn't look like an API key.");
	if (!vault.canSeal) throw new Error("Keys can be kept here once the CONNECTORS_KEY secret is set.");
	// Sealed before the others are read: a change made while this waited isn't undone.
	const sealed = await vault.seal(known.env, value);
	kv.put(KEY, { ...stored(kv), [id]: { sealed, ends: value.slice(-4), at: now } satisfies Stored });
}

/** Returns whether there was one to remove. */
export function removeProviderKey(kv: SyncKvStorage, id: string): boolean {
	const { [id]: gone, ...rest } = stored(kv);
	if (gone === undefined) return false;
	kv.put(KEY, rest);
	return true;
}
