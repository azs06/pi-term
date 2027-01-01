import { env, runInDurableObject } from "cloudflare:test";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createAgentDeps, setAgentDepsFactory } from "../src/agent-do.ts";
import worker, { type Env } from "../src/index.ts";
import { PROVIDER_KEYS, sealingKey } from "../src/provider-keys.ts";

// Model providers' API keys set in Settings (src/provider-keys.ts).

const productionDeps = createAgentDeps;
const fromSecret = sealingKey.of;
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

/** The keys each start of the agent saw, by agent name. */
let seen: Record<string, string | undefined>[];
beforeEach(() => {
	seen = [];
	sealingKey.of = () => "a-test-sealing-key";
	setAgentDepsFactory((given) => {
		seen.push(Object.fromEntries(PROVIDER_KEYS.map(({ env: name }) => [name, (given as unknown as Record<string, string | undefined>)[name]])));
		const faux = fauxProvider({ provider: "faux", models: [{ id: "chat" }] });
		const models = createModels();
		models.setProvider(faux.provider as never);
		return { models, model: { provider: "faux", modelId: "chat" }, approvals: false };
	});
});
afterEach(() => {
	sealingKey.of = fromSecret;
	setAgentDepsFactory(productionDeps);
});

it("keeps a key set in Settings sealed, and the agent's next start finds it as if it were the Worker's secret", async () => {
	const name = "provider-keys-set";
	const stub = agent(name);
	const before = await call(stub, "/provider-keys");
	expect(before.body.canStore).toBe(true);
	expect(before.body.providers.filter((each: any) => each.group === undefined).map((each: any) => each.id)).toEqual(PROVIDER_KEYS.map((each) => each.id));
	expect(before.body.providers.find((each: any) => each.id === "anthropic")).toEqual({ id: "anthropic", label: "Anthropic", set: null });
	expect(seen.at(-1)!.ANTHROPIC_API_KEY ?? "").toBe("");

	const saved = await call(stub, "/provider-keys", "PUT", { id: "anthropic", key: "  sk-ant-test-0123456789abcd  " });
	expect(saved.body).toMatchObject({ pending: true });
	// Whoever looks before the agent has started again is told the change waits.
	expect((await call(stub, "/provider-keys")).body.pending).toBe(true);
	expect(saved.body.providers.find((each: any) => each.id === "anthropic")).toEqual({ id: "anthropic", label: "Anthropic", set: "settings", ends: "abcd" });
	// Nowhere in an answer, and not in storage as it is.
	expect(JSON.stringify(saved.body)).not.toContain("sk-ant-test");
	expect(JSON.stringify(await inside(agent(name), (_instance, state) => state.storage.kv.get("provider-keys")))).not.toContain("sk-ant-test");

	// Until the agent starts again it says the change waits; once it has, no longer.
	const after = await restarted(name);
	expect(after.body.pending).toBe(false);
	expect(after.body.providers.find((each: any) => each.id === "anthropic")).toMatchObject({ set: "settings", ends: "abcd" });
	expect(seen.at(-1)!.ANTHROPIC_API_KEY).toBe("sk-ant-test-0123456789abcd");
	expect(await inside(agent(name), (instance) => instance.env.ANTHROPIC_API_KEY)).toBe("sk-ant-test-0123456789abcd");

	// Removed: the Worker's own secret, here none, is what the next start has.
	expect((await call(agent(name), "/provider-keys?id=anthropic", "DELETE")).body).toMatchObject({ pending: true });
	const removed = await restarted(name);
	expect(removed.body.providers.find((each: any) => each.id === "anthropic")).toMatchObject({ set: null });
	expect(seen.at(-1)!.ANTHROPIC_API_KEY ?? "").toBe("");
});

it("refuses what isn't a key, a provider it doesn't know, and keeping one with no sealing secret", async () => {
	const stub = agent("provider-keys-refuse");
	for (const body of [{ id: "anthropic", key: "" }, { id: "anthropic", key: "two words" }, { id: "anthropic", key: "x".repeat(401) }, { id: "anthropic", key: "sk-short" }, { id: "nobody", key: "sk-1234" }]) {
		expect((await call(stub, "/provider-keys", "PUT", body)).status, JSON.stringify(body)).toBe(400);
	}
	// A body that isn't JSON is never said back: it may be the key.
	const raw = await stub.fetch("https://agent/provider-keys", { method: "PUT", body: "sk-ant-secret-raw-0123456789" });
	expect(raw.status).toBe(400);
	expect(await raw.text()).not.toContain("sk-ant");
	sealingKey.of = () => undefined;
	expect((await call(stub, "/provider-keys")).body.canStore).toBe(false);
	const refused = await call(stub, "/provider-keys", "PUT", { id: "anthropic", key: "sk-ant-test-0123" });
	expect(refused.status).toBe(400);
	expect(refused.body.error).toContain("CONNECTORS_KEY");
	expect((await call(stub, "/provider-keys?id=anthropic", "DELETE")).body).toMatchObject({ pending: false });
});

it("says a key that no longer opens can't be read, and doesn't use it", async () => {
	const name = "provider-keys-unreadable";
	await call(agent(name), "/provider-keys", "PUT", { id: "anthropic", key: "sk-ant-test-0123456789abcd" });
	// The sealing secret changed.
	sealingKey.of = () => "another-sealing-key";
	const after = await restarted(name);
	expect(after.body.providers.find((each: any) => each.id === "anthropic")).toEqual({ id: "anthropic", label: "Anthropic", set: "settings", ends: "abcd", unreadable: true });
	expect(seen.at(-1)!.ANTHROPIC_API_KEY ?? "").toBe("");
});

it("is not for a page of another origin, and is in no backup", async () => {
	const testEnv = { ...env, PI_TERM_TOKEN: "t" } as Env;
	for (const method of ["GET", "PUT", "DELETE"]) {
		const other = await worker.fetch(new Request("https://pi.test/provider-keys?agent=provider-keys-origin&id=anthropic", { method, headers: { authorization: "Bearer t", origin: "https://evil.example" }, ...(method === "PUT" && { body: "{}" }) }), testEnv);
		expect(other.status, method).toBe(403);
	}
	const { kept } = await import("../src/backup/export.ts");
	expect(kept("provider-keys", { anthropic: {} })).toBeUndefined();
});
