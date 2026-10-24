import { env, exports } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { beforeEach, describe, expect, it } from "vitest";
import { setAgentDepsFactory } from "../../src/agent-do.ts";
import { PluginGrants } from "../../src/plugins/grants.ts";
import type { AuthSpec, Plugin } from "../../src/plugins/types.ts";
import { addPlugins, API, fakePlugin } from "./fake.ts";

// Settings → Connectors (built in): connecting an API key, signing in with OAuth 2 and out again, tokens renewed one at a time
// (a lost rotation asks for a sign-in), the grant's generation, the account `status` names (`{me}`), settings and
// tools, and which plugins agents are offered.

const KEY = "test plugins key";
const BASE = ((env as { PUBLIC_URL?: string }).PUBLIC_URL ?? "https://pi.example").replace(/\/$/, "");
const faux = fauxProvider({ provider: "faux", models: [{ id: "chat" }] });

const OAUTH: AuthSpec = {
	kind: "oauth2",
	pkce: true,
	authorizeUrl: "https://auth.fake.example/authorize",
	tokenUrl: "https://auth.fake.example/token",
	revokeUrl: "https://auth.fake.example/revoke",
	clientId: { setting: "clientId" },
	clientSecret: { setting: "clientSecret" },
	clientAuth: "basic",
	scopes: { read: ["read", "offline"], write: ["write"] },
	rotatingRefresh: true,
};

const KEYED: AuthSpec = { kind: "api-key", fields: { key: { setting: "apiKey" } }, apply: (headers, secrets) => headers.set("x-api-key", secrets.key!) };

/** The fake plugin with a sign-in, its settings, a `/v1/me` read, and a `status` that names the account. */
function signingIn(auth: AuthSpec): Plugin {
	const base = fakePlugin(auth);
	return {
		...base,
		endpoints: [...base.endpoints, { host: "api.fake.example", method: "GET", path: "/v1/me", effect: "read" }],
		settings: {
			...(auth.kind === "oauth2" ? { clientId: { type: "secret", label: "Client id" }, clientSecret: { type: "secret", label: "Client secret" } } : { apiKey: { type: "secret", label: "API key" } }),
			writes: { type: "boolean", label: "Allow posting (each post still asks)", default: false },
			max: { type: "number", label: "Most items", default: 10 },
			mode: { type: "enum", label: "Mode", options: ["new", "top"], default: "new" },
			owns: { type: "boolean", label: "Made the app", ask: "Did you make the app with {handle}?", default: false },
		},
		status: async (ctx) => {
			const response = await ctx.http(`${API}/v1/me`);
			if (!response.ok) return { ok: false, reason: `HTTP ${response.status}` };
			const me = (await response.json()) as { id: string; handle: string };
			return { ok: true, me: me.id, handle: me.handle, sunset: "2027-03" };
		},
	};
}

/** The provider: its token, revocation and API endpoints, and what each was sent. */
const server = {
	seen: [] as { url: string; method: string; headers: Headers; body?: string }[],
	/** Access tokens the API takes. */
	accepted: new Set<string>(),
	/** The refresh token the token endpoint takes now (one use each: it rotates). */
	refresh: "",
	issued: 0,
	/** The token endpoint fails (not a refusal) while set. */
	down: false,
	/** The account `/v1/me` names. */
	me: "u-42",
	reset() {
		this.seen = [];
		this.accepted = new Set();
		this.refresh = "";
		this.issued = 0;
		this.down = false;
		this.me = "u-42";
	},
	issue() {
		const access = `access-${++this.issued}`;
		this.refresh = `refresh-${this.issued}`;
		this.accepted.add(access);
		return Response.json({ access_token: access, refresh_token: this.refresh, expires_in: 3600, token_type: "bearer" });
	},
	fetch: (async (input: string, init: RequestInit = {}) => {
		const url = new URL(String(input));
		const headers = new Headers(init.headers);
		const body = typeof init.body === "string" ? init.body : undefined;
		server.seen.push({ url: url.href, method: init.method ?? "GET", headers, ...(body === undefined ? {} : { body }) });
		if (url.href === "https://auth.fake.example/token") {
			if (server.down) return new Response("busy", { status: 503 });
			// The client's secret, as X checks it: a wrong one is the client refused.
			if (headers.get("authorization") === `Basic ${btoa("cid:wrong")}`) return Response.json({ error: "unauthorized_client", error_description: "Missing valid authorization header" }, { status: 401 });
			const form = new URLSearchParams(body);
			if (form.get("grant_type") === "authorization_code" && form.get("code") === "code-1") return server.issue();
			if (form.get("grant_type") === "refresh_token" && form.get("refresh_token") === server.refresh) return server.issue();
			return Response.json({ error: "invalid_grant" }, { status: 400 });
		}
		if (url.href === "https://auth.fake.example/revoke") return new Response(null, { status: 200 });
		const signedIn = server.accepted.has(headers.get("authorization")?.replace(/^Bearer /, "") ?? "") || headers.get("x-api-key") === "good-key";
		if (!signedIn) return Response.json({ error: "unauthorized" }, { status: 401 });
		if (url.pathname === "/v1/me") return Response.json({ id: server.me, handle: server.me === "u-42" ? "@me" : "@other" });
		return Response.json({ id: url.pathname, text: "for you" });
	}) as unknown as typeof fetch,
};

let plugin: Plugin = signingIn(OAUTH);
let connectorsKey: string | undefined = KEY;

beforeEach(() => {
	server.reset();
	plugin = signingIn(OAUTH);
	connectorsKey = KEY;
	setAgentDepsFactory(() => {
		const models = createModels();
		models.setProvider(faux.provider);
		return { models, model: { provider: "faux", modelId: "chat" }, plugins: [plugin], pluginFetch: server.fetch, connectorsKey };
	});
});

const agent = (name: string) => env.AGENT.get(env.AGENT.idFromName(name));
const inside = runInDurableObject as unknown as <T>(stub: DurableObjectStub, fn: (instance: any, state: DurableObjectState) => T | Promise<T>) => Promise<T>;

async function call(stub: DurableObjectStub, path: string, method = "GET", body?: unknown) {
	const response = await stub.fetch(`https://pi.example${path}`, { method, redirect: "manual", ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
	return { status: response.status, location: response.headers.get("location"), body: response.headers.get("content-type")?.includes("json") ? ((await response.json()) as any) : undefined };
}

const view = async (stub: DurableObjectStub) => (await call(stub, "/plugins")).body.plugins.find((each: { id: string }) => each.id === "fake");
const grant = (stub: DurableObjectStub) => inside(stub, (_instance, state) => state.storage.kv.get<{ generation: number; connected: boolean }>("plugin:fake:grant"));

/** Run the plugin's tools in conversation 5, as the agent would, all at once. */
function runAll(stub: DurableObjectStub, calls: readonly (readonly [string, Record<string, unknown>])[]) {
	return inside(stub, (instance) =>
		Promise.all(
			calls.map(async ([name, args]) => {
				const tool = instance.plugins.extensions()[0].tools.find((each: { name: string }) => each.name === name);
				const result = await tool.execute(args, { conversationId: 5 }, BACKGROUND_CONTEXT);
				return { isError: result.isError === true, text: (result.content ?? []).map((block: { text?: string }) => block.text ?? "").join("") };
			}),
		),
	);
}

const run = async (stub: DurableObjectStub, name: string, args: Record<string, unknown>) => (await runAll(stub, [[name, args]]))[0]!;

/** Sign in from Settings, through the provider's page and back: where the browser was sent back to. */
async function signIn(stub: DurableObjectStub, code = "code-1") {
	const started = await call(stub, "/plugins/fake/connect", "POST");
	expect(started.status).toBe(200);
	const state = new URL(started.body.signIn).searchParams.get("state");
	return { page: new URL(started.body.signIn), back: await call(stub, `/plugins/fake/oauth/callback?state=${state}&code=${code}`), state };
}

describe("Settings → Connectors (built in), OAuth 2", () => {
	it("signs in with PKCE and the read scopes, checks the account, offers it to agents, and signs out", { timeout: 60_000 }, async () => {
		const stub = agent("plugins-oauth");
		await addPlugins(stub, "fake");
		const before = await view(stub);
		expect(before).toMatchObject({ auth: "oauth2", supported: true, ready: false, connected: false, account: null });
		expect(before.settings.map((field: { key: string }) => field.key)).toEqual(["clientId", "clientSecret", "writes", "max", "mode", "owns"]);
		expect(before.settings.find((field: { key: string }) => field.key === "clientId")).toMatchObject({ type: "secret", set: false, signIn: true });
		expect(before.settings.find((field: { key: string }) => field.key === "max")).toMatchObject({ value: 10 });
		expect(before.tools.find((tool: { name: string }) => tool.name === "fake_post")).toMatchObject({ effect: "write", setting: "ask", choices: ["ask", "off"] });
		// Not set up: not offered to a new agent.
		const agents = await call(stub, "/agents");
		expect(agents.body.offered).not.toContain("fake");
		expect(agents.body.plugins).toEqual([{ id: "fake", label: "Fake" }]);

		// No client id yet: nowhere to sign in.
		expect((await call(stub, "/plugins/fake/connect", "POST")).body.error).toMatch(/no client id/);
		const saved = await call(stub, "/plugins/fake/settings", "PUT", { values: { clientId: "cid", clientSecret: "csecret", max: 20 } });
		expect(saved.status).toBe(200);
		expect(saved.body.plugin.settings.find((field: { key: string }) => field.key === "clientSecret")).toEqual({ key: "clientSecret", type: "secret", label: "Client secret", set: true, signIn: true });
		expect(saved.body.plugin.settings.find((field: { key: string }) => field.key === "max").value).toBe(20);
		// Sealed: the storage never holds the secret.
		expect(await inside(stub, (_instance, state) => JSON.stringify([...state.storage.kv.list({ prefix: "plugin:" })]))).not.toContain("csecret");
		expect((await call(stub, "/plugins/fake/settings", "PUT", { values: { mode: "old" } })).body.error).toMatch(/one of new, top/);
		expect((await call(stub, "/plugins/fake/settings", "PUT", { values: { nope: 1 } })).body.error).toMatch(/no setting nope/);

		const { page, back, state } = await signIn(stub);
		expect(page.origin + page.pathname).toBe("https://auth.fake.example/authorize");
		expect(Object.fromEntries(page.searchParams)).toMatchObject({ response_type: "code", client_id: "cid", redirect_uri: `${BASE}/plugins/fake/oauth/callback`, scope: "read offline", code_challenge_method: "S256" });
		expect(back.location).toBe(`${BASE}/?plugin=fake`);
		const exchange = server.seen.find((each) => each.url === "https://auth.fake.example/token")!;
		expect(exchange.headers.get("authorization")).toBe(`Basic ${btoa("cid:csecret")}`);
		expect(new URLSearchParams(exchange.body).get("code_verifier")).toBeTruthy();
		// The state is good once.
		expect(new URL((await call(stub, `/plugins/fake/oauth/callback?state=${state}&code=code-1`)).location!).searchParams.get("plugin-error")).toMatch(/expired or was already used/);

		const after = await view(stub);
		expect(after).toMatchObject({ ready: true, connected: true, signInNeeded: false, account: { id: "u-42", handle: "@me" }, problem: { sunset: "2027-03" } });
		expect(await grant(stub)).toMatchObject({ generation: 1, connected: true });
		expect((await call(stub, "/agents")).body.offered).toContain("fake");
		// The tokens are sealed too.
		expect(await inside(stub, (_instance, state) => JSON.stringify([...state.storage.kv.list({ prefix: "plugin" })]))).not.toContain("access-1");
		// Signed in, its client's secret stays as it is, by its setting or by signing in again.
		expect((await call(stub, "/plugins/fake/settings", "PUT", { values: { clientSecret: "other" } })).status).toBe(409);
		expect((await call(stub, "/plugins/fake/connect", "POST", { values: { clientSecret: "other" } })).status).toBe(409);

		// `{me}` is the account `status` named: its own inbox, and nobody else's.
		const own = await run(stub, "fake_fetch", { url: `${API}/v1/users/u-42/inbox` });
		expect(own.isError).toBe(false);
		expect(server.seen.at(-1)!.headers.get("authorization")).toBe("Bearer access-1");
		expect((await run(stub, "fake_fetch", { url: `${API}/v1/users/u-7/inbox` })).text).toMatch(/not one of Fake's declared endpoints/);

		// Signed out: forgotten first, then revoked; the generation moves on, and it isn't offered anew.
		const out = await call(stub, "/plugins/fake/sign-out", "POST");
		expect(out.body).toMatchObject({ revoked: true, plugin: { connected: false, ready: false, account: null } });
		expect(server.seen.filter((each) => each.url === "https://auth.fake.example/revoke").map((each) => new URLSearchParams(each.body).get("token"))).toEqual(["refresh-1", "access-1"]);
		expect(await grant(stub)).toMatchObject({ generation: 2, connected: false });
		expect(await inside(stub, (_instance, state) => state.storage.kv.get("plugin:fake:secret"))).toBeUndefined();
		expect((await call(stub, "/agents")).body.offered).not.toContain("fake");
		expect((await run(stub, "fake_items", { ids: ["1"] })).text).toMatch(/isn't connected/);
	});

	it("asks a setting's question once signed in, of that account: another account's sign-in asks it again", { timeout: 60_000 }, async () => {
		const stub = agent("plugins-oauth-ask");
		await call(stub, "/plugins/fake/settings", "PUT", { values: { clientId: "cid", clientSecret: "csecret" } });
		const owns = async () => (await view(stub)).settings.find((field: { key: string }) => field.key === "owns");
		expect(await owns()).toMatchObject({ value: false, chosen: false, ask: "Did you make the app with {handle}?", answered: false });
		await signIn(stub);
		expect(await owns()).toMatchObject({ answered: false });
		await call(stub, "/plugins/fake/settings", "PUT", { values: { owns: true } });
		expect(await owns()).toMatchObject({ value: true, chosen: true, answered: true });
		// The same account again: still answered.
		await call(stub, "/plugins/fake/sign-out", "POST");
		expect(await owns()).toMatchObject({ value: true, answered: false });
		await signIn(stub);
		expect(await owns()).toMatchObject({ value: true, answered: true });
		// Another account: back to its default, and asked again.
		await call(stub, "/plugins/fake/sign-out", "POST");
		server.me = "u-7";
		await signIn(stub);
		expect(await owns()).toMatchObject({ value: false, chosen: false, answered: false });
		expect((await view(stub)).account).toMatchObject({ id: "u-7" });
		// Check finding yet another account signed in asks it again too; finding the same one keeps the answer.
		await call(stub, "/plugins/fake/settings", "PUT", { values: { owns: true } });
		await call(stub, "/plugins/fake/check", "POST");
		expect(await owns()).toMatchObject({ value: true, answered: true });
		server.me = "u-9";
		await call(stub, "/plugins/fake/check", "POST");
		expect(await owns()).toMatchObject({ value: false, chosen: false, answered: false });
		expect((await view(stub)).account).toMatchObject({ id: "u-9" });
		// The same account through another app (other keys pasted): the answer was about the app before, so asked again.
		await call(stub, "/plugins/fake/settings", "PUT", { values: { owns: true } });
		await call(stub, "/plugins/fake/sign-out", "POST");
		await call(stub, "/plugins/fake/settings", "PUT", { values: { clientId: "cid", clientSecret: "csecret" } });
		await signIn(stub);
		expect(await owns()).toMatchObject({ value: true, answered: true });
		await call(stub, "/plugins/fake/sign-out", "POST");
		await call(stub, "/plugins/fake/settings", "PUT", { values: { clientId: "cid-2" } });
		await signIn(stub);
		expect(await owns()).toMatchObject({ value: false, chosen: false, answered: false });
	});

	it("refuses a sign-in that comes back after the app's keys were changed, rather than keep it under the new ones", { timeout: 60_000 }, async () => {
		const stub = agent("plugins-oauth-keys-changed");
		await call(stub, "/plugins/fake/settings", "PUT", { values: { clientId: "cid", clientSecret: "csecret" } });
		const before = (await grant(stub))?.generation ?? 0;
		const started = await call(stub, "/plugins/fake/connect", "POST");
		const state = new URL(started.body.signIn).searchParams.get("state");
		expect((await call(stub, "/plugins/fake/settings", "PUT", { values: { clientSecret: "csecret-2" } })).status).toBe(200);
		const back = new URL((await call(stub, `/plugins/fake/oauth/callback?state=${state}&code=code-1`)).location!);
		expect(back.searchParams.get("plugin-error")).toMatch(/keys were changed meanwhile/);
		expect(await view(stub)).toMatchObject({ connected: false });
		expect((await grant(stub))?.generation ?? 0).toBe(before);
		// Started again with the keys now, it is kept.
		expect(new URL((await signIn(stub)).back.location!).searchParams.get("plugin-error")).toBeNull();
		expect(await view(stub)).toMatchObject({ connected: true });
	});

	it("asks for the write scopes once writing is on, and says a sign-in is needed for them", { timeout: 60_000 }, async () => {
		const stub = agent("plugins-oauth-writes");
		await call(stub, "/plugins/fake/settings", "PUT", { values: { clientId: "cid", clientSecret: "csecret" } });
		await signIn(stub);
		expect((await view(stub)).writesNeedSignIn).toBe(false);
		await call(stub, "/plugins/fake/settings", "PUT", { values: { writes: true } });
		expect((await view(stub)).writesNeedSignIn).toBe(true);
		const { page } = await signIn(stub);
		expect(page.searchParams.get("scope")).toBe("read offline write");
		expect((await view(stub)).writesNeedSignIn).toBe(false);
		// Each sign-in is a new generation.
		expect(await grant(stub)).toMatchObject({ generation: 2 });
	});

	it("renews a refused token one caller at a time, and a lost rotation asks for a sign-in on the next 401", { timeout: 60_000 }, async () => {
		const stub = agent("plugins-oauth-renew");
		await addPlugins(stub, "fake");
		await call(stub, "/plugins/fake/settings", "PUT", { values: { clientId: "cid", clientSecret: "csecret" } });
		await signIn(stub);
		// The server stops taking access-1: the 401 renews it (refresh-1 spent, refresh-2 kept), and the next call works.
		server.accepted.delete("access-1");
		const [first, second] = await runAll(stub, [
			["fake_fetch", { url: `${API}/v1/items/1` }],
			["fake_fetch", { url: `${API}/v1/items/2` }],
		]);
		expect([first.text, second.text].every((text) => text.includes('"status":401'))).toBe(true);
		const refreshes = () => server.seen.filter((each) => each.url === "https://auth.fake.example/token" && new URLSearchParams(each.body).get("grant_type") === "refresh_token");
		expect(refreshes()).toHaveLength(1);
		expect((await run(stub, "fake_fetch", { url: `${API}/v1/items/1` })).text).toContain('"status":200');
		expect(server.seen.at(-1)!.headers.get("authorization")).toBe("Bearer access-2");
		expect((await view(stub)).signInNeeded).toBe(false);

		// The token endpoint fails after the provider spent refresh-2 (the new one never arrives): on the next 401, a
		// server that rotates refresh tokens can't be renewed from here, so it asks for a sign-in.
		server.accepted.delete("access-2");
		server.down = true;
		expect((await run(stub, "fake_fetch", { url: `${API}/v1/items/1` })).text).toContain('"status":401');
		expect((await view(stub)).signInNeeded).toBe(true);
		// Signing in again mends it.
		server.down = false;
		await signIn(stub);
		expect(await view(stub)).toMatchObject({ signInNeeded: false, connected: true });
		expect(await grant(stub)).toMatchObject({ generation: 2 });
	});

	it("goes back to Settings with why, when the provider refuses or the account doesn't check out", { timeout: 60_000 }, async () => {
		const stub = agent("plugins-oauth-refused");
		await call(stub, "/plugins/fake/settings", "PUT", { values: { clientId: "cid", clientSecret: "csecret" } });
		const started = await call(stub, "/plugins/fake/connect", "POST");
		const state = new URL(started.body.signIn).searchParams.get("state");
		const denied = new URL((await call(stub, `/plugins/fake/oauth/callback?state=${state}&error=access_denied`)).location!);
		// Cancelled on the provider's page: said so, as no fault.
		expect(Object.fromEntries(denied.searchParams)).toEqual({ plugin: "fake", "plugin-result": "cancelled", "plugin-error": "Sign-in was not completed (access_denied)." });
		const pending = new URL((await call(stub, "/plugins/fake/connect", "POST")).body.signIn).searchParams.get("state");
		const failed = new URL((await call(stub, `/plugins/fake/oauth/callback?state=${pending}&error=server_error`)).location!);
		expect(failed.searchParams.get("plugin-result")).toBeNull();
		// A code the provider won't swap.
		const again = await signIn(stub, "code-wrong");
		expect(new URL(again.back.location!).searchParams.get("plugin-error")).toMatch(/invalid_grant/);
		expect(new URL(again.back.location!).searchParams.get("plugin-result")).toBeNull();
		// A Client Secret the provider won't take: said as such, to paste it again.
		await call(stub, "/plugins/fake/settings", "PUT", { values: { clientSecret: "wrong" } });
		const refusedClient = new URL((await signIn(stub)).back.location!);
		expect(Object.fromEntries(refusedClient.searchParams)).toMatchObject({ "plugin-result": "invalid-client" });
		await call(stub, "/plugins/fake/settings", "PUT", { values: { clientSecret: "csecret" } });
		expect(await view(stub)).toMatchObject({ connected: false });
		expect((await grant(stub))?.generation ?? 0).toBe(0);
		// A state from another plugin's path is refused.
		const other = await call(stub, "/plugins/fake/connect", "POST");
		const otherState = new URL(other.body.signIn).searchParams.get("state");
		expect((await call(stub, `/plugins/hn/oauth/callback?state=${otherState}&code=code-1`)).location).toContain("plugin-error=");
	});

	it("knows no {me} while checking a sign-in: the account kept before is someone else's", { timeout: 60_000 }, async () => {
		const base = signingIn(OAUTH);
		// A status that reads the kept account's inbox: the new sign-in may be another account.
		plugin = { ...base, status: async (ctx) => ({ ok: (await ctx.http(`${API}/v1/users/u-42/inbox`)).ok, me: "u-42" }) };
		const stub = agent("plugins-oauth-me");
		await call(stub, "/plugins/fake/settings", "PUT", { values: { clientId: "cid", clientSecret: "csecret" } });
		await inside(stub, (_instance, state) => state.storage.kv.put("plugin:fake:grant", { generation: 0, connected: true, account: { id: "u-42" } }));
		const { back } = await signIn(stub);
		expect(new URL(back.location!).searchParams.get("plugin-error")).toMatch(/not one of Fake's declared endpoints/);
		expect(server.seen.some((each) => each.url.includes("/v1/users/"))).toBe(false);
	});
});

describe("Settings → Connectors (built in), adding and removing", () => {
	it("adds none until the user does, and removing one signs it out and takes it off every agent, keeping its settings and keys", { timeout: 60_000 }, async () => {
		const stub = agent("plugins-added");
		expect(await view(stub)).toMatchObject({ added: false, connected: false });
		expect((await call(stub, "/agents")).body).toMatchObject({ plugins: [] });
		// Its app's keys and settings may be set before it is added; nothing is offered until it is.
		await call(stub, "/plugins/fake/settings", "PUT", { values: { clientId: "cid", clientSecret: "csecret", max: 20 } });
		await signIn(stub);
		expect(await view(stub)).toMatchObject({ added: false, connected: true, ready: true });
		expect((await call(stub, "/agents")).body.offered).not.toContain("fake");

		const added = await call(stub, "/plugins/fake/add", "POST");
		expect(added.body.plugin).toMatchObject({ added: true, connected: true });
		expect((await call(stub, "/agents")).body).toMatchObject({ plugins: [{ id: "fake", label: "Fake" }] });
		expect((await call(stub, "/agents")).body.offered).toContain("fake");
		const made = (await call(stub, "/agents", "POST", { name: "Reader", purpose: "Read Fake", model: { provider: "faux", modelId: "chat" }, extensions: ["web", "fake"] })).body;
		expect(made.extensions).toEqual(["web", "fake"]);

		// Removed: signed out as Sign out does, off the agent, and offered to none.
		const removed = await call(stub, "/plugins/fake/remove", "POST");
		expect(removed.status).toBe(200);
		expect(removed.body).toMatchObject({ revoked: true, plugin: { added: false, connected: false } });
		expect(await grant(stub)).toMatchObject({ connected: false });
		expect((await call(stub, `/agents/${made.id}`)).body.extensions).toEqual(["web"]);
		const tools = await inside(stub, async (instance) => ((await (await instance.harness.conversation(made.conversationId, BACKGROUND_CONTEXT)).agent(BACKGROUND_CONTEXT)).tools as { name: string }[]).map((tool) => tool.name));
		expect(tools.filter((name: string) => name.startsWith("fake_"))).toEqual([]);
		expect((await call(stub, "/agents")).body).toMatchObject({ plugins: [] });
		expect((await call(stub, "/agents")).body.offered).not.toContain("fake");
		// Its settings and the app's keys stay, for adding it again.
		const kept = await view(stub);
		expect(kept.settings.find((field: { key: string }) => field.key === "clientSecret")).toMatchObject({ set: true });
		expect(kept.settings.find((field: { key: string }) => field.key === "max")).toMatchObject({ value: 20 });
		expect((await call(stub, "/plugins/fake/add", "POST")).body.plugin).toMatchObject({ added: true, connected: false });
		expect((await call(stub, "/plugins/nope/add", "POST")).status).toBe(404);
	});

	it("takes it off an agent being made as it is removed", { timeout: 60_000 }, async () => {
		const stub = agent("plugins-removed-making");
		await call(stub, "/plugins/fake/settings", "PUT", { values: { clientId: "cid", clientSecret: "csecret" } });
		await signIn(stub);
		await addPlugins(stub, "fake");
		const extensions = await inside(stub, async (instance) => {
			// The agent's conversation is being made (its tools checked, fake among them) when Remove comes.
			let reached!: () => void;
			let release!: () => void;
			const making = new Promise<void>((resolve) => (reached = resolve));
			const held = new Promise<void>((resolve) => (release = resolve));
			const create = instance.harness.createConversation.bind(instance.harness);
			instance.harness.createConversation = async (...args: unknown[]) => {
				reached();
				await held;
				return await create(...args);
			};
			const made = instance.createAgent({ name: "Reader", purpose: "Read Fake", model: { provider: "faux", modelId: "chat" }, extensions: ["web", "fake"] });
			await making;
			instance.plugins.setAdded("fake", false);
			const removing = instance.integrationAdded(instance.plugins.plugin("fake"), false);
			release();
			await removing;
			return instance.agents.live((await made).id).extensions;
		});
		expect(extensions).toEqual(["web"]);
	});
});

describe("Settings → Connectors (built in), an API key", () => {
	it("connects a key once its plugin takes it, offers it to agents then, and forgets it on sign-out", { timeout: 60_000 }, async () => {
		plugin = signingIn(KEYED);
		const stub = agent("plugins-key");
		await addPlugins(stub, "fake");
		// Not set up: not offered to an agent.
		expect((await call(stub, "/agents")).body.offered).not.toContain("fake");
		expect((await call(stub, "/plugins/fake/connect", "POST")).body.error).toMatch(/API key isn't set/);
		const refused = await call(stub, "/plugins/fake/connect", "POST", { values: { apiKey: "bad-key" } });
		expect(refused).toMatchObject({ status: 502, body: { error: "Fake refused it: HTTP 401" } });
		expect(await view(stub)).toMatchObject({ connected: false, ready: false });
		// Checked before it is kept: a refused key is never stored.
		expect((await view(stub)).settings.find((field: { key: string }) => field.key === "apiKey").set).toBe(false);
		expect(await inside(stub, (_instance, state) => state.storage.kv.get("plugin:fake:secrets"))).toBeUndefined();
		const connected = await call(stub, "/plugins/fake/connect", "POST", { values: { apiKey: "good-key" } });
		expect(connected.body.plugin).toMatchObject({ connected: true, ready: true, account: { id: "u-42", handle: "@me" } });
		expect(await grant(stub)).toMatchObject({ generation: 1 });
		// Connected, its key can't be swapped under the grant, by Connect or by its setting: disconnect first.
		expect(await call(stub, "/plugins/fake/connect", "POST", { values: { apiKey: "bad-key" } })).toMatchObject({ status: 409, body: { error: expect.stringMatching(/disconnect it first/) } });
		expect((await call(stub, "/plugins/fake/settings", "PUT", { values: { apiKey: "bad-key" } })).status).toBe(409);
		expect((await call(stub, "/plugins/fake/connect", "POST", null)).status).toBe(409);
		expect((await call(stub, "/agents")).body.offered).toContain("fake");
		expect((await run(stub, "fake_items", { ids: ["7"] })).isError).toBe(false);
		expect(server.seen.at(-1)!.headers.get("x-api-key")).toBe("good-key");
		// Checked again from Settings: the same account, the same generation.
		expect((await call(stub, "/plugins/fake/check", "POST")).body.plugin).toMatchObject({ account: { id: "u-42" } });
		expect(await grant(stub)).toMatchObject({ generation: 1 });

		const out = await call(stub, "/plugins/fake/sign-out", "POST");
		expect(out.body.plugin).toMatchObject({ connected: false });
		expect(out.body.plugin.settings.find((field: { key: string }) => field.key === "apiKey").set).toBe(false);
		expect(await grant(stub)).toMatchObject({ generation: 2 });
	});
});

describe("Settings → Connectors (built in), tools and the rest", () => {
	it("sets how each tool may run, tighter only for a write, and lists a plugin that needs nothing as ready", { timeout: 60_000 }, async () => {
		plugin = fakePlugin({ kind: "none" });
		const stub = agent("plugins-tools");
		await addPlugins(stub, "fake");
		expect(await view(stub)).toMatchObject({ auth: "none", ready: true, settings: [], missing: [] });
		expect((await call(stub, "/plugins/fake/tools/fake_post", "PUT", { setting: "auto" })).body.error).toMatch(/always asks/);
		expect((await call(stub, "/plugins/fake/tools/fake_post", "PUT", { setting: "off" })).body.plugin.tools.find((tool: { name: string }) => tool.name === "fake_post").setting).toBe("off");
		expect((await call(stub, "/plugins/fake/tools/fake_items", "PUT", { setting: "ask" })).body.plugin.tools.find((tool: { name: string }) => tool.name === "fake_items").setting).toBe("ask");
		expect((await call(stub, "/plugins/fake/tools/fake_items", "PUT", { setting: "sometimes" })).status).toBe(400);
		expect((await call(stub, "/plugins/fake/tools/other_tool", "PUT", { setting: "off" })).status).toBe(404);
		expect((await call(stub, "/plugins/fake/connect", "POST")).body.error).toMatch(/needs no sign-in/);
		expect((await call(stub, "/plugins/nope")).status).toBe(404);
		expect((await call(stub, "/agents")).body.offered).toContain("fake");
	});

	it("shows what a plugin that needs no sign-in says of its access (a sunset, why it can't do more), still offering it", { timeout: 60_000 }, async () => {
		let asked = 0;
		plugin = fakePlugin(
			{ kind: "none" },
			{
				status: async () => {
					asked++;
					return { ok: false, reason: "Draft only: no API access", sunset: "March 2027 (no new requests after 2026-10-31; apps without approval cut off from 2027-01-12)" };
				},
			},
		);
		const stub = agent("plugins-open-status");
		await addPlugins(stub, "fake");
		// Adding it showed it once already.
		asked = 0;
		expect(await view(stub)).toMatchObject({ auth: "none", ready: true, connected: false, problem: { reason: "Draft only: no API access", sunset: "March 2027 (no new requests after 2026-10-31; apps without approval cut off from 2027-01-12)" } });
		// Asked again each time Settings shows it, a change too, never through a sign-in.
		expect((await call(stub, "/plugins/fake/tools/fake_items", "PUT", { setting: "ask" })).body.plugin.problem.sunset).toMatch(/^March 2027/);
		expect(asked).toBe(2);
		expect(server.seen).toEqual([]);
		expect((await call(stub, "/plugins/fake/check", "POST")).status).toBe(409);
		expect((await call(stub, "/agents")).body.offered).toContain("fake");
		// One with nothing to say shows nothing.
		plugin = fakePlugin({ kind: "none" }, { status: async () => ({ ok: true }) });
		expect((await view(agent("plugins-open-status-ok"))).problem).toBeNull();
	});

	it("refuses a sign-in it doesn't have (OAuth 1.0a), and secrets without CONNECTORS_KEY", { timeout: 60_000 }, async () => {
		plugin = signingIn({ kind: "oauth1", consumerKey: { env: "FAKE_CK" }, consumerSecret: { env: "FAKE_CS" }, token: { env: "FAKE_T" }, tokenSecret: { env: "FAKE_TS" } });
		const stub = agent("plugins-oauth1");
		expect(await view(stub)).toMatchObject({ auth: "oauth1", supported: false, ready: false });
		expect((await call(stub, "/plugins/fake/connect", "POST")).body.error).toMatch(/oauth1, which isn't supported yet/);

		plugin = signingIn(KEYED);
		connectorsKey = undefined;
		const keyless = agent("plugins-keyless");
		expect((await call(keyless, "/plugins")).body.canStoreSecrets).toBe(false);
		expect((await call(keyless, "/plugins/fake/settings", "PUT", { values: { apiKey: "good-key" } })).status).toBe(409);
		expect((await call(keyless, "/plugins/fake/connect", "POST", { values: { apiKey: "good-key" } })).body.error).toMatch(/CONNECTORS_KEY/);
	});
});

describe("the sign-in store", () => {
	it("keeps tokens sealed per plugin, saves a sign-in only onto the grant it began from, and uses a token past a refused renewal only until it expires", async () => {
		const stub = env.STORAGE_PROBE.get(env.STORAGE_PROBE.idFromName("plugin-grants"));
		await runInDurableObject(stub, async (_instance, state) => {
			let now = 1_000_000;
			const kv = state.storage.kv;
			const fake = signingIn(OAUTH);
			const grants = new PluginGrants({ kv, keyMaterial: KEY, fetch: server.fetch, env: () => undefined, now: () => now });
			await grants.setSecrets(fake, { clientId: "cid", clientSecret: "csecret" });
			const page = new URL(await grants.startSignIn(fake, "https://pi.example/plugins/fake/oauth/callback", false));
			const pending = (await grants.takeSignIn(page.searchParams.get("state")!))!;
			expect(pending).toMatchObject({ plugin: "fake", generation: 0, writes: false });
			// Signed out meanwhile (another generation): not saved.
			await grants.signOut(fake);
			await expect(grants.saveSignIn(fake, pending, { access: "a", refresh: "r", expiresAt: now + 3_600_000 }, undefined)).rejects.toThrow(/signed in or out meanwhile/);
			await grants.saveSignIn(fake, { ...pending, generation: 1 }, { access: "a", refresh: "r", expiresAt: now + 3_600_000, obtainedAt: now }, { id: "u-1" });
			expect(grants.record(fake)).toMatchObject({ generation: 2, connected: true, account: { id: "u-1" } });
			expect(grants.me(fake)).toBe("u-1");
			// Another plugin's id can't open it.
			expect(await new PluginGrants({ kv, keyMaterial: KEY, fetch: server.fetch, env: () => undefined }).accessToken({ ...fake, id: "other" })).toBeUndefined();
			// A refusal: sign in again; the token in hand is used until it expires, and none after.
			server.refresh = "not-r";
			await grants.unauthorized(fake, "a");
			expect(grants.record(fake).signInNeeded).toBe(true);
			expect(await grants.accessToken(fake)).toBe("a");
			now += 3_600_001;
			expect(await grants.accessToken(fake)).toBeUndefined();
			// A check begun under another sign-in is dropped; an account found changed is a new grant.
			grants.checked(fake, 1, { id: "u-9" }, undefined);
			expect(grants.record(fake)).toMatchObject({ generation: 2, account: { id: "u-1" } });
			grants.checked(fake, 2, { id: "u-2" }, undefined);
			expect(grants.record(fake)).toMatchObject({ generation: 3, account: { id: "u-2" } });

			// An API key's check finishing after a disconnect doesn't connect it again, nor keep the key.
			const keyed = { ...signingIn(KEYED), id: "keyed" };
			const started = grants.record(keyed).generation;
			await grants.signOut(keyed);
			await expect(grants.connect(keyed, started, { apiKey: "good-key" }, { id: "u-42" })).rejects.toThrow(/connected or disconnected meanwhile/);
			expect(grants.record(keyed)).toMatchObject({ connected: false });
			expect(grants.secretsSet(keyed)).toEqual([]);
			await grants.connect(keyed, grants.record(keyed).generation, { apiKey: "good-key" }, { id: "u-42" });
			expect(grants.record(keyed)).toMatchObject({ connected: true, generation: 2 });
			expect(await grants.secret(keyed, { setting: "apiKey" })).toBe("good-key");
		});
	});
});

describe("a write held to its sign-in", () => {
	/** The approvals waiting, once there are `n`. */
	async function pending(stub: DurableObjectStub, n: number) {
		let list: { id: string; what: string; detail: string; plugin?: string; binding?: string }[] = [];
		for (let i = 0; i < 100 && list.length !== n; i++) {
			list = (await call(stub, "/approvals")).body.pending;
			if (list.length !== n) await new Promise((resolve) => setTimeout(resolve, 20));
		}
		return list;
	}

	it("names the account on its card and posts once approved; a sign-out drops a card still waiting, and nothing is sent", { timeout: 60_000 }, async () => {
		const stub = agent("plugins-write-bound");
		await addPlugins(stub, "fake");
		await call(stub, "/plugins/fake/settings", "PUT", { values: { clientId: "cid", clientSecret: "csecret", writes: true } });
		await signIn(stub);
		const made = (await call(stub, "/agents", "POST", { name: "Scout", avatar: "🔭", purpose: "Post for me", model: { provider: "faux", modelId: "chat" }, extensions: ["fake"] })).body;
		const results: string[] = [];
		const answered = (context: { messages: unknown[] }) => {
			results.push(JSON.stringify((context.messages as { role: string; content?: unknown }[]).findLast((m) => m.role === "toolResult")?.content ?? ""));
			return fauxAssistantMessage("done");
		};
		faux.setResponses([fauxAssistantMessage([fauxToolCall("fake_post", { text: "first" })], { stopReason: "toolUse" }), answered, fauxAssistantMessage([fauxToolCall("fake_post", { text: "second" })], { stopReason: "toolUse" }), answered]);
		const posts = () => server.seen.filter((each) => each.method === "POST" && each.url === `${API}/v1/posts`);

		const first = await call(stub, `/submit?conversation=${made.conversationId}`, "POST", { text: "post it" });
		const [card] = await pending(stub, 1);
		expect(card).toMatchObject({ what: "Post to Fake", detail: "As @me on Fake\n\ntext: first", plugin: "fake", binding: "1:u-42" });
		await call(stub, `/approvals/${card!.id}`, "POST", { approve: true });
		await call(stub, `/wait?submission=${first.body.submissionId}`);
		// Approved under this sign-in, and sent under it: the tool found its approval by its task.
		expect(posts()).toHaveLength(1);
		expect(posts()[0]!.headers.get("authorization")).toBe("Bearer access-1");
		expect(results[0]).toContain("Sent: POST /v1/posts");

		const second = await call(stub, `/submit?conversation=${made.conversationId}`, "POST", { text: "and again" });
		expect(await pending(stub, 1)).toHaveLength(1);
		await call(stub, "/plugins/fake/sign-out", "POST");
		expect(await pending(stub, 0)).toEqual([]);
		await call(stub, `/wait?submission=${second.body.submissionId}`);
		expect(results[1]).toMatch(/denied/);
		expect(posts()).toHaveLength(1);
	});

	it("is dropped, still waiting, when the integration is removed, as a sign-out drops it", { timeout: 60_000 }, async () => {
		const stub = agent("plugins-write-removed");
		await addPlugins(stub, "fake");
		await call(stub, "/plugins/fake/settings", "PUT", { values: { clientId: "cid", clientSecret: "csecret", writes: true } });
		await signIn(stub);
		const made = (await call(stub, "/agents", "POST", { name: "Scout", avatar: "🔭", purpose: "Post for me", model: { provider: "faux", modelId: "chat" }, extensions: ["fake"] })).body;
		let result = "";
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("fake_post", { text: "first" })], { stopReason: "toolUse" }),
			(context: { messages: unknown[] }) => {
				result = JSON.stringify((context.messages as { role: string; content?: unknown }[]).findLast((m) => m.role === "toolResult")?.content ?? "");
				return fauxAssistantMessage("done");
			},
		]);
		const submitted = await call(stub, `/submit?conversation=${made.conversationId}`, "POST", { text: "post it" });
		expect(await pending(stub, 1)).toHaveLength(1);
		expect((await call(stub, "/plugins/fake/remove", "POST")).status).toBe(200);
		expect(await pending(stub, 0)).toEqual([]);
		await call(stub, `/wait?submission=${submitted.body.submissionId}`);
		expect(result).toMatch(/denied/);
		expect(server.seen.filter((each) => each.method === "POST" && each.url === `${API}/v1/posts`)).toEqual([]);
	});

	it("drops a read's card with it when an integration with no sign-in is removed", { timeout: 60_000 }, async () => {
		plugin = fakePlugin({ kind: "none" });
		const stub = agent("plugins-read-removed");
		await addPlugins(stub, "fake");
		expect((await call(stub, "/plugins/fake/tools/fake_items", "PUT", { setting: "ask" })).status).toBe(200);
		const made = (await call(stub, "/agents", "POST", { name: "Reader", purpose: "Read Fake", model: { provider: "faux", modelId: "chat" }, extensions: ["fake"] })).body;
		let result = "";
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("fake_items", { ids: ["1"] })], { stopReason: "toolUse" }),
			(context: { messages: unknown[] }) => {
				result = JSON.stringify((context.messages as { role: string; content?: unknown }[]).findLast((m) => m.role === "toolResult")?.content ?? "");
				return fauxAssistantMessage("done");
			},
		]);
		const submitted = await call(stub, `/submit?conversation=${made.conversationId}`, "POST", { text: "read it" });
		expect(await pending(stub, 1)).toHaveLength(1);
		expect((await call(stub, "/plugins/fake/remove", "POST")).status).toBe(200);
		expect(await pending(stub, 0)).toEqual([]);
		await call(stub, `/wait?submission=${submitted.body.submissionId}`);
		expect(result).toMatch(/denied/);
		expect(server.seen.filter((each) => each.url.startsWith(`${API}/v1/items`))).toEqual([]);
	});
});

describe("the Worker", () => {
	it("keeps /plugins behind the token, but lets a sign-in come back without it", async () => {
		for (const path of ["/plugins", "/plugins/hn/settings", "/plugins/hn/tools/hn_top"]) expect((await exports.default.fetch(`https://agent${path}`)).status).toBe(401);
		// Only the callback's exact path: anything near it still needs the token.
		expect((await exports.default.fetch("https://agent/plugins/hn/oauth/callback/x")).status).toBe(401);
		expect((await exports.default.fetch("https://agent/plugins/hn/oauth/callback?state=made-up&code=x", { method: "POST" })).status).toBe(401);
		const back = await exports.default.fetch("https://agent/plugins/hn/oauth/callback?state=made-up&code=x", { redirect: "manual" });
		expect(back.status).toBe(302);
		expect(new URL(back.headers.get("location")!).searchParams.get("plugin-error")).toContain("expired");
	});
});
