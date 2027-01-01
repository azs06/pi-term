/**
 * Model providers' API keys entered in Settings, so an install needs no `wrangler secret put` to get its first model.
 * Kept sealed (src/plugins/vault.ts, under the CONNECTORS_KEY secret), opened once as the agent starts, and laid over
 * the Worker's own secrets of the same names: everything that reads `env.ANTHROPIC_API_KEY` then finds the key
 * whichever way it was set. A key set here wins over the Worker secret; removed, the secret is used again.
 *
 * A change takes effect at the agent's next start, which the route asks for once nothing is running.
 *
 * The same store keeps the other credentials an owner would else set with `wrangler secret put` (`CONNECTOR_SECRETS`):
 * one key-value entry, one vault, and one list of what may be set. A request names an entry of that list by its id,
 * never the name of a secret.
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

/** `group`: what Settings → Connectors lists it under. `shape`: what its value looks like, when not an API key's. */
type Settable = { readonly id: string; readonly env: string; readonly label: string; readonly group?: string; readonly shape?: RegExp };

/** The connectors' credentials that can be set in Settings: each a single value, read from the Worker's secrets where it is used. */
export const CONNECTOR_SECRETS: readonly Settable[] = [
	{ id: "telegram-token", env: "TELEGRAM_BOT_TOKEN", label: "Telegram bot token", group: "Telegram" },
	// Not a secret, but the bot hears nobody without it: the id of the user's own chat with it.
	{ id: "telegram-chat", env: "TELEGRAM_CHAT_ID", label: "Telegram chat ID", group: "Telegram", shape: /^-?\d{1,20}$/ },
	// What Telegram takes as a webhook's secret_token, and long enough to be one.
	{ id: "telegram-webhook", env: "TELEGRAM_WEBHOOK_SECRET", label: "Telegram webhook secret", group: "Telegram", shape: /^[A-Za-z0-9_-]{16,256}$/ },
	{ id: "brave", env: "BRAVE_API_KEY", label: "Brave Search", group: "Web search" },
	{ id: "images-openai", env: "IMAGES_OPENAI_API_KEY", label: "OpenAI images", group: "Images" },
	{ id: "images-gemini", env: "IMAGES_GEMINI_API_KEY", label: "Gemini images", group: "Images" },
	{ id: "images-openrouter", env: "IMAGES_OPENROUTER_API_KEY", label: "OpenRouter images", group: "Images" },
];

/** Everything that may be set here. Nothing else is ever stored, opened, or laid over the Worker's secrets. */
const SETTABLE: readonly Settable[] = [...PROVIDER_KEYS, ...CONNECTOR_SECRETS];
type Stored = { readonly sealed: Sealed; /** Its last four characters, to tell one key from another without opening it. None for a short value, of which they would be most. */ readonly ends?: string; readonly at: number };

const KEY = "provider-keys";
const MAX_KEY_CHARS = 400;
/** Shorter is no key, and its last four characters would be most of it. */
const MIN_KEY_CHARS = 16;
/** A value of another shape (a chat's id) may be shorter: under this, none of it is shown. */
const MIN_ENDS_CHARS = 12;

/** Where the sealing key comes from: the CONNECTORS_KEY secret. A test, which can't give the object a secret, supplies its own. */
export const sealingKey = { of: (env: { readonly CONNECTORS_KEY?: string }): string | undefined => env.CONNECTORS_KEY };
export const providerVault = (env: { readonly CONNECTORS_KEY?: string }) => new Vault("pi-term provider keys", sealingKey.of(env));
const provider = (id: string) => SETTABLE.find((each) => each.id === id);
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

/**
 * One of them as it is now kept: undefined when none is set in Settings, null when one is but no longer opens. For a
 * credential others are let in by, where falling back to the Worker's own secret would let a replaced one in again.
 */
export async function storedProviderKey(kv: SyncKvStorage, vault: Vault, id: string): Promise<string | null | undefined> {
	const known = provider(id);
	const held = stored(kv);
	if (known === undefined || !Object.hasOwn(held, id)) return undefined;
	const opened = await vault.open(known.env, held[id]!.sealed).catch(() => undefined);
	return typeof opened === "string" && opened !== "" ? opened : null;
}

export type ProviderKeyView = { readonly id: string; readonly label: string; /** A connector's credential: the group it is listed under. A model provider's key has none. */ readonly group?: string; /** Where its key is set: in Settings, as a Worker secret, or nowhere. */ readonly set: "settings" | "secret" | null; readonly ends?: string; /** Set here, but it no longer opens (the CONNECTORS_KEY secret changed or is gone): it isn't used until set again. */ readonly unreadable?: boolean };

/** What Settings shows: never a key, only where each is set and how one set here ends. `secrets`: the Worker's own, before any of these. */
export async function providerKeyViews(kv: SyncKvStorage, vault: Vault, secrets: Readonly<Record<string, unknown>>): Promise<ProviderKeyView[]> {
	const held = stored(kv);
	const opens = await storedProviderKeys(kv, vault);
	return SETTABLE.map(({ id, env, label, group }) => {
		const here = held[id];
		if (here !== undefined) return { id, label, ...(group !== undefined && { group }), set: "settings" as const, ...(here.ends !== undefined && { ends: here.ends }), ...(opens[env] === undefined && { unreadable: true }) };
		return { id, label, ...(group !== undefined && { group }), set: typeof secrets[env] === "string" && (secrets[env] as string).trim() !== "" ? ("secret" as const) : null };
	});
}

export async function setProviderKey(kv: SyncKvStorage, vault: Vault, id: string, key: string, now = Date.now()): Promise<void> {
	const known = provider(id);
	if (known === undefined) throw new Error("No such provider.");
	const value = key.trim();
	// Never said back: what was given may be a key pasted into the wrong field.
	if (known.shape !== undefined && !known.shape.test(value)) throw new Error(`That doesn't look like a ${known.label}.`);
	if (known.shape === undefined && (value.length < MIN_KEY_CHARS || value.length > MAX_KEY_CHARS || /\s/.test(value))) throw new Error("That doesn't look like an API key.");
	if (!vault.canSeal) throw new Error("Keys can be kept here once the CONNECTORS_KEY secret is set.");
	// Sealed before the others are read: a change made while this waited isn't undone.
	const sealed = await vault.seal(known.env, value);
	kv.put(KEY, { ...stored(kv), [id]: { sealed, ...(value.length >= MIN_ENDS_CHARS && { ends: value.slice(-4) }), at: now } satisfies Stored });
}

/** Returns whether there was one to remove. */
export function removeProviderKey(kv: SyncKvStorage, id: string): boolean {
	const held = stored(kv);
	// Only what the list names and this holds itself: "constructor" is neither.
	if (provider(id) === undefined || !Object.hasOwn(held, id)) return false;
	const { [id]: _gone, ...rest } = held;
	kv.put(KEY, rest);
	return true;
}
