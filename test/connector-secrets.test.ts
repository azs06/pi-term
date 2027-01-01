import { env, runInDurableObject } from "cloudflare:test";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createAgentDeps, setAgentDepsFactory } from "../src/agent-do.ts";
import worker, { type Env } from "../src/index.ts";
import { Vault } from "../src/plugins/vault.ts";
import { registerWebhook, telegramApi } from "../src/telegram.ts";
import { CONNECTOR_SECRETS, PROVIDER_KEYS, providerKeyViews, removeProviderKey, sealingKey, setProviderKey, storedProviderKeys } from "../src/provider-keys.ts";

// Connectors' credentials set in Settings: the store the model providers' keys are in (src/provider-keys.ts).

const productionDeps = createAgentDeps;
const fromSecret = sealingKey.of;
const telegramFetch = telegramApi.fetch;
/** What Telegram's API was asked, in place of asking it. */
let asked: { url: string; body: any }[];
const inside = runInDurableObject as unknown as <T>(stub: DurableObjectStub, fn: (instance: any, state: DurableObjectState) => T | Promise<T>) => Promise<T>;
const agent = (name: string) => env.AGENT.get(env.AGENT.idFromName(name));
async function call(stub: DurableObjectStub, path: string, method = "GET", body?: unknown) {
	const response = await stub.fetch(`https://agent${path}`, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
	return { status: response.status, body: (await response.json()) as any };
}
/** The first answer of the object that started after the one that ended; the call that meets the ended one is made twice. */
const restarted = async (name: string) => {
	await new Promise((done) => setTimeout(done, 400));
	return call(agent(name), "/provider-keys").catch(() => call(agent(name), "/provider-keys"));
};
const one = (body: any, id: string) => body.providers.find((each: any) => each.id === id);
/** A key-value store in memory, for the store's own functions. */
const memory = () => {
	const held = new Map<string, unknown>();
	return { get: (key: string) => held.get(key), put: (key: string, value: unknown) => void held.set(key, value) } as unknown as SyncKvStorage;
};

/** The secrets each start of the agent saw. */
let seen: Record<string, string | undefined>[];
beforeEach(() => {
	seen = [];
	sealingKey.of = () => "a-test-sealing-key";
	asked = [];
	telegramApi.fetch = (async (url: string, init: RequestInit) => (asked.push({ url, body: JSON.parse(String(init.body)) }), new Response("{}"))) as unknown as typeof fetch;
	setAgentDepsFactory((given) => {
		seen.push(Object.fromEntries(CONNECTOR_SECRETS.map(({ env: name }) => [name, (given as unknown as Record<string, string | undefined>)[name]])));
		const faux = fauxProvider({ provider: "faux", models: [{ id: "chat" }] });
		const models = createModels();
		models.setProvider(faux.provider as never);
		return { models, model: { provider: "faux", modelId: "chat" }, approvals: false };
	});
});
afterEach(() => {
	sealingKey.of = fromSecret;
	telegramApi.fetch = telegramFetch;
	setAgentDepsFactory(productionDeps);
});

it("lists each under its group, apart from the model providers, with no id or secret's name twice", async () => {
	const { body } = await call(agent("connector-secrets-list"), "/provider-keys");
	expect(body.providers.filter((each: any) => each.group !== undefined).map((each: any) => each.id)).toEqual(CONNECTOR_SECRETS.map((each) => each.id));
	expect(one(body, "brave")).toEqual({ id: "brave", label: "Brave Search", group: "Web search", set: null });
	expect([...new Set(body.providers.map((each: any) => each.group))]).toEqual([undefined, "Telegram", "Web search", "Images"]);
	const all = [...PROVIDER_KEYS, ...CONNECTOR_SECRETS];
	expect(new Set(all.map((each) => each.id)).size).toBe(all.length);
	expect(new Set(all.map((each) => each.env)).size).toBe(all.length);
});

it("sets only what the list names, by its id, and only a value of its shape, never said back", async () => {
	const name = "connector-secrets-refuse";
	const stub = agent(name);
	// A secret's own name is no id, whether it is one of the list's or one that must never be set from a page.
	for (const id of ["BRAVE_API_KEY", "TELEGRAM_BOT_TOKEN", "PI_TERM_TOKEN", "CONNECTORS_KEY", "ACCESS_AUD", "GITHUB_APP_PRIVATE_KEY", "github-app", "__proto__", "constructor", ""]) {
		const refused = await call(stub, "/provider-keys", "PUT", { id, key: "a-made-up-value-0123456789" });
		expect(refused.status, id).toBe(400);
		expect(refused.body.error, id).not.toContain("a-made-up-value");
	}
	for (const body of [
		{ id: "brave", key: "short" },
		{ id: "brave", key: "two words are no key" },
		{ id: "telegram-chat", key: "not-a-chat-id-at-all" },
		{ id: "telegram-chat", key: "12345 678" },
		{ id: "telegram-webhook", key: "too-short" },
		{ id: "telegram-webhook", key: "has.a.dot.in.it.0123456789" },
	]) {
		const refused = await call(stub, "/provider-keys", "PUT", body);
		expect(refused.status, JSON.stringify(body)).toBe(400);
		expect(refused.body.error, JSON.stringify(body)).not.toContain(body.key);
	}
	expect(await inside(agent(name), (_instance, state) => state.storage.kv.get("provider-keys"))).toBeUndefined();
	sealingKey.of = () => undefined;
	const refused = await call(stub, "/provider-keys", "PUT", { id: "brave", key: "brave-test-0123456789abcd" });
	expect(refused.status).toBe(400);
	expect(refused.body.error).toContain("CONNECTORS_KEY");
});

it("keeps one sealed, replaces it and removes it, and each next start of the agent has what is then set", async () => {
	const name = "connector-secrets-set";
	expect(seen).toHaveLength(0);
	const saved = await call(agent(name), "/provider-keys", "PUT", { id: "brave", key: "  brave-test-0123456789abcd  " });
	expect(one(saved.body, "brave")).toEqual({ id: "brave", label: "Brave Search", group: "Web search", set: "settings", ends: "abcd" });
	expect(seen.at(-1)!.BRAVE_API_KEY ?? "").toBe("");
	// Nowhere in an answer, and not in storage as it is.
	expect(JSON.stringify(saved.body)).not.toContain("brave-test");
	expect(JSON.stringify(await inside(agent(name), (_instance, state) => state.storage.kv.get("provider-keys")))).not.toContain("brave-test");

	const after = await restarted(name);
	expect(JSON.stringify(after.body)).not.toContain("brave-test");
	expect(seen.at(-1)!.BRAVE_API_KEY).toBe("brave-test-0123456789abcd");
	expect(await inside(agent(name), (instance) => instance.env.BRAVE_API_KEY)).toBe("brave-test-0123456789abcd");
	// A model provider's key beside it is neither touched nor shown as a connector's.
	expect(one(after.body, "anthropic")).toEqual({ id: "anthropic", label: "Anthropic", set: null });

	expect(one((await call(agent(name), "/provider-keys", "PUT", { id: "brave", key: "brave-test-other-0123456789wxyz" })).body, "brave")).toMatchObject({ set: "settings", ends: "wxyz" });
	await restarted(name);
	expect(seen.at(-1)!.BRAVE_API_KEY).toBe("brave-test-other-0123456789wxyz");

	expect(one((await call(agent(name), "/provider-keys?id=brave", "DELETE")).body, "brave")).toMatchObject({ set: null });
	await restarted(name);
	expect(seen.at(-1)!.BRAVE_API_KEY ?? "").toBe("");
});

it("wins over the Worker's own secret while set, and gives way to it once removed", async () => {
	const kv = memory();
	const vault = new Vault("pi-term provider keys", "a-test-sealing-key");
	const secrets = { BRAVE_API_KEY: "brave-deployed-0123456789", IMAGES_OPENAI_API_KEY: "  " };
	const used = async () => ({ ...secrets, ...(await storedProviderKeys(kv, vault)) }).BRAVE_API_KEY;
	const view = async (id: string) => (await providerKeyViews(kv, vault, secrets)).find((each) => each.id === id);
	expect(await view("brave")).toEqual({ id: "brave", label: "Brave Search", group: "Web search", set: "secret" });
	// An empty one is not set.
	expect(await view("images-openai")).toMatchObject({ set: null });
	expect(await used()).toBe("brave-deployed-0123456789");

	await setProviderKey(kv, vault, "brave", "brave-settings-0123456789");
	expect(await view("brave")).toEqual({ id: "brave", label: "Brave Search", group: "Web search", set: "settings", ends: "6789" });
	expect(await used()).toBe("brave-settings-0123456789");

	expect(removeProviderKey(kv, "brave")).toBe(true);
	expect(await view("brave")).toMatchObject({ set: "secret" });
	expect(await used()).toBe("brave-deployed-0123456789");
	// What storage holds under a name the list doesn't have is never opened or laid over anything.
	const sealed = await vault.seal("PI_TERM_TOKEN", "a-planted-token-0123456789");
	kv.put("provider-keys", { PI_TERM_TOKEN: { sealed, ends: "6789", at: 1 }, nobody: { sealed, ends: "6789", at: 1 } });
	expect(await storedProviderKeys(kv, vault)).toEqual({});
});

it("says one that no longer opens can't be read, and doesn't use it", async () => {
	const name = "connector-secrets-unreadable";
	await call(agent(name), "/provider-keys", "PUT", { id: "images-openai", key: "sk-img-test-0123456789abcd" });
	// The sealing secret changed.
	sealingKey.of = () => "another-sealing-key";
	const after = await restarted(name);
	expect(one(after.body, "images-openai")).toEqual({ id: "images-openai", label: "OpenAI images", group: "Images", set: "settings", ends: "abcd", unreadable: true });
	expect(seen.at(-1)!.IMAGES_OPENAI_API_KEY ?? "").toBe("");
});

it("gives Telegram its bot and its webhook's secret from Settings, which the Worker's own secret then no longer opens", async () => {
	// The webhook is the user's own agent's.
	const name = "root";
	const update = { update_id: 76, message: null };
	const post = (secret: string | undefined, testEnv: Env) =>
		worker.fetch(new Request("https://agent/telegram/webhook", { method: "POST", headers: secret === undefined ? {} : { "x-telegram-bot-api-secret-token": secret }, body: JSON.stringify(update) }), testEnv);
	const bare = { ...env } as Env;
	const deployed = { ...env, TELEGRAM_WEBHOOK_SECRET: "the-deployed-webhook-secret" } as Env;
	// Nothing in Settings: the Worker's own secret, as before.
	expect((await post("a-webhook-secret-0123456789", bare)).status).toBe(503);
	expect((await post("the-deployed-webhook-secret", deployed)).status).toBe(200);
	expect(await inside(agent(name), (instance) => instance.telegram)).toBeUndefined();

	expect((await call(agent(name), "/provider-keys", "PUT", { id: "telegram-token", key: "123456:made-up-bot-token-0123456789" })).status).toBe(200);
	expect((await call(agent(name), "/provider-keys", "PUT", { id: "telegram-chat", key: "42" })).status).toBe(200);
	const saved = await call(agent(name), "/provider-keys", "PUT", { id: "telegram-webhook", key: "a-webhook-secret-0123456789" });
	expect(saved.body.providers.filter((each: any) => each.group === "Telegram").map((each: any) => each.set)).toEqual(["settings", "settings", "settings"]);
	expect(JSON.stringify(saved.body)).not.toMatch(/made-up-bot-token|a-webhook-secret/);

	await restarted(name);
	expect(await inside(agent(name), (instance) => instance.telegram?.chatId)).toBe("42");
	// Telegram was told of the webhook and its secret, at the install's own address, when that is known.
	const publicUrl = await inside(agent(name), (instance) => instance.env.PUBLIC_URL as string | undefined);
	if (publicUrl) expect(asked).toEqual([{ url: "https://api.telegram.org/bot123456:made-up-bot-token-0123456789/setWebhook", body: { url: new URL("/telegram/webhook", publicUrl).href, secret_token: "a-webhook-secret-0123456789" } }]);
	// A short value shows none of itself.
	expect(one((await call(agent(name), "/provider-keys")).body, "telegram-chat")).toEqual({ id: "telegram-chat", label: "Telegram chat ID", group: "Telegram", set: "settings" });
	expect((await post("a-webhook-secret-0123456789", bare)).status).toBe(200);
	expect((await post("a-webhook-secret-0123456780", bare)).status).toBe(401);
	expect((await post(undefined, bare)).status).toBe(503);
	// Set in Settings, it is the one: the Worker's own is refused, not tried as well.
	expect((await post("a-webhook-secret-0123456789", deployed)).status).toBe(200);
	expect((await post("the-deployed-webhook-secret", deployed)).status).toBe(401);

	// Removed: the Worker's own again.
	await call(agent(name), "/provider-keys?id=telegram-webhook", "DELETE");
	await restarted(name);
	expect((await post("a-webhook-secret-0123456789", deployed)).status).toBe(401);
	expect((await post("the-deployed-webhook-secret", deployed)).status).toBe(200);

	// Set again, then no longer readable (the sealing secret changed): nobody is let in, not even with the Worker's
	// own secret, which may be the one it replaced.
	await call(agent(name), "/provider-keys", "PUT", { id: "telegram-webhook", key: "a-webhook-secret-0123456789" });
	sealingKey.of = () => "another-sealing-key";
	const unreadable = await restarted(name);
	expect(one(unreadable.body, "telegram-webhook")).toMatchObject({ set: "settings", unreadable: true });
	const told = asked.length;
	expect((await post("the-deployed-webhook-secret", deployed)).status).toBe(401);
	expect((await post("a-webhook-secret-0123456789", deployed)).status).toBe(401);
	expect((await post("a-webhook-secret-0123456789", bare)).status).toBe(401);
	expect(asked).toHaveLength(told);
});

it("tells Telegram of the webhook once, again when the bot, the secret or the address changes, and keeps no value of them", async () => {
	const kv = memory();
	const bot = { token: "123456:made-up-bot-token-0123456789", secret: "a-webhook-secret-0123456789", publicUrl: "https://pi.example.com/" };
	expect(await registerWebhook(kv, bot)).toBe(true);
	expect(asked).toEqual([{ url: `https://api.telegram.org/bot${bot.token}/setWebhook`, body: { url: "https://pi.example.com/telegram/webhook", secret_token: bot.secret } }]);
	expect(JSON.stringify(kv.get("telegram-webhook-registered"))).not.toMatch(/made-up-bot-token|a-webhook-secret/);
	expect(await registerWebhook(kv, bot)).toBe(false);
	expect(asked).toHaveLength(1);
	expect(await registerWebhook(kv, { ...bot, secret: "another-webhook-secret-0123" })).toBe(true);
	expect(await registerWebhook(kv, { ...bot, token: "654321:another-made-up-token-0123" })).toBe(true);
	expect(asked).toHaveLength(3);
	// Nowhere Telegram can call, or no secret it takes: not asked.
	expect(await registerWebhook(kv, { ...bot, publicUrl: "http://localhost:8787" })).toBe(false);
	expect(await registerWebhook(kv, { ...bot, secret: "has a space" })).toBe(false);
	expect(asked).toHaveLength(3);
	// Refused or unreachable: not recorded, so tried again, and the token is in nothing it says.
	telegramApi.fetch = (async () => new Response("{}", { status: 401 })) as unknown as typeof fetch;
	await expect(registerWebhook(kv, bot)).rejects.toThrow("Telegram answered 401");
	telegramApi.fetch = (async (url: string) => Promise.reject(new Error(`fetch failed: ${url}`))) as unknown as typeof fetch;
	const failure = await registerWebhook(kv, bot).catch((error: Error) => error.message);
	expect(failure).toBe("Telegram could not be reached");
	telegramApi.fetch = (async (url: string) => (asked.push({ url, body: {} }), new Response("{}"))) as unknown as typeof fetch;
	expect(await registerWebhook(kv, bot)).toBe(true);
});

it("removes only what the list names and storage itself holds", async () => {
	const name = "connector-secrets-remove";
	await call(agent(name), "/provider-keys", "PUT", { id: "brave", key: "brave-test-0123456789abcd" });
	await restarted(name);
	const starts = seen.length;
	for (const id of ["constructor", "__proto__", "toString", "nobody", "BRAVE_API_KEY", ""]) {
		const answer = await call(agent(name), `/provider-keys?id=${id}`, "DELETE");
		expect(answer.status, id).toBe(200);
		expect(one(answer.body, "brave"), id).toMatchObject({ set: "settings" });
	}
	// None of them was a removal: the agent did not start again.
	await new Promise((done) => setTimeout(done, 500));
	expect((await call(agent(name), "/provider-keys")).status).toBe(200);
	expect(seen).toHaveLength(starts);
	const kv = memory();
	const vault = new Vault("pi-term provider keys", "a-test-sealing-key");
	await setProviderKey(kv, vault, "brave", "brave-test-0123456789abcd");
	for (const id of ["constructor", "__proto__", "nobody"]) expect(removeProviderKey(kv, id), id).toBe(false);
	expect(removeProviderKey(kv, "brave")).toBe(true);
	expect(removeProviderKey(kv, "brave")).toBe(false);
});

it("is not for a page of another origin, and is in no backup", async () => {
	const testEnv = { ...env, PI_TERM_TOKEN: "t" } as Env;
	for (const method of ["GET", "PUT", "DELETE"]) {
		const other = await worker.fetch(
			new Request("https://pi.test/provider-keys?agent=connector-secrets-origin&id=brave", { method, headers: { authorization: "Bearer t", origin: "https://evil.example" }, ...(method === "PUT" && { body: JSON.stringify({ id: "brave", key: "brave-test-0123456789abcd" }) }) }),
			testEnv,
		);
		expect(other.status, method).toBe(403);
	}
	expect(one((await call(agent("connector-secrets-origin"), "/provider-keys")).body, "brave")).toMatchObject({ set: null });
	// One key-value entry holds them all, and a backup leaves it out whole.
	const { kept } = await import("../src/backup/export.ts");
	expect(kept("provider-keys", { brave: {}, "telegram-token": {} })).toBeUndefined();
});
