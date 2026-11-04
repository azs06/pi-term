import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ConversationId } from "@earendil-works/pi-durable";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { beforeEach, describe, expect, it } from "vitest";
import { setAgentDepsFactory } from "../src/agent-do.ts";
import { GOOGLE_SERVERS, googleScope, isGoogleEndpoint } from "../src/mcp/google.ts";
import { authorizeUrl, discover, exchangeCode, manualClient, renew, SignInUnsupported, withScope } from "../src/mcp/oauth.ts";

const KEY = "test connectors key";
const API = "https://www.googleapis.com/auth";
const json = (body: unknown, status = 200) => Response.json(body, { status });

describe("Google's MCP servers", () => {
	const main = fauxProvider({ provider: "faux", models: [{ id: "tools" }] });
	const BASE = ((env as { PUBLIC_URL?: string }).PUBLIC_URL ?? "https://pi.example").replace(/\/$/, "");
	let seen: { url: string; method: string; body: string }[];
	let issued: number;

	const tools: Record<string, unknown[]> = {
		gmailmcp: [
			{ name: "search_threads", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } },
			{ name: "create_draft", inputSchema: { type: "object" }, annotations: { readOnlyHint: false } },
			{ name: "trash_thread", inputSchema: { type: "object" }, annotations: { readOnlyHint: false, destructiveHint: true } },
		],
		calendarmcp: [{ name: "list_events", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } }],
	};

	/** What Google answers, as seen from outside: servers that take initialize and tools/list with no token at all, metadata for the path, one issuer. */
	const web = (async (input: string, init: RequestInit = {}) => {
		const url = new URL(input);
		const body = init.body === undefined ? "" : String(init.body);
		seen.push({ url: input, method: init.method ?? "GET", body });
		const product = url.hostname.split(".")[0];
		if (url.hostname.endsWith("mcp.googleapis.com") && url.pathname === "/mcp/v1") {
			const message = JSON.parse(body);
			if (message.id === undefined) return new Response(null, { status: 202 });
			const answer = (result: unknown) => json({ jsonrpc: "2.0", id: message.id, result });
			if (message.method === "initialize") return answer({ protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "StatelessServer" } });
			if (message.method === "tools/list") return answer({ tools: tools[product] });
			return answer({});
		}
		if (url.pathname === "/.well-known/oauth-protected-resource/mcp/v1" && url.hostname.endsWith("mcp.googleapis.com")) {
			return json({ resource: `https://${url.hostname}/mcp/v1`, authorization_servers: ["https://accounts.google.com/"], scopes_supported: ["https://mail.google.com/", `${API}/gmail.readonly`, `${API}/calendar`] });
		}
		if (input === "https://accounts.google.com/.well-known/oauth-authorization-server") {
			return json({
				issuer: "https://accounts.google.com",
				authorization_endpoint: "https://accounts.google.com/o/oauth2/v2/auth",
				token_endpoint: "https://oauth2.googleapis.com/token",
				revocation_endpoint: "https://oauth2.googleapis.com/revoke",
				code_challenge_methods_supported: ["plain", "S256"],
			});
		}
		if (input === "https://oauth2.googleapis.com/token") {
			const form = new URLSearchParams(body);
			if (form.get("client_secret") !== "g-secret" || form.get("code") === "bad") return json({ error: "invalid_client" }, 401);
			return json({ access_token: `g-access-${++issued}`, refresh_token: "g-refresh", expires_in: 3599, token_type: "Bearer" });
		}
		if (input === "https://oauth2.googleapis.com/revoke") return new Response(null, { status: 200 });
		// Another service, with an authorization server of its own.
		if (input === "https://mcp.example/x") return json({ jsonrpc: "2.0", id: JSON.parse(body).id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "x" }, tools: [] } });
		if (input === "https://mcp.example/.well-known/oauth-protected-resource/x") return json({ resource: "https://mcp.example/x", authorization_servers: ["https://auth.example"] });
		if (input === "https://auth.example/.well-known/oauth-authorization-server") {
			return json({ issuer: "https://auth.example", authorization_endpoint: "https://auth.example/authorize", token_endpoint: "https://auth.example/token", code_challenge_methods_supported: ["S256"] });
		}
		return new Response("not found", { status: 404 });
	}) as unknown as typeof fetch;

	beforeEach(() => {
		seen = [];
		issued = 0;
		setAgentDepsFactory(() => {
			const models = createModels();
			models.setProvider(main.provider);
			return { models, model: { provider: "faux", modelId: "tools" }, mcpServers: [], mcpFetch: web, connectorsKey: KEY };
		});
	});

	const call = async (stub: DurableObjectStub, path: string, init?: RequestInit) => {
		const response = await stub.fetch(`https://pi.example${path}`, { redirect: "manual", ...init });
		return { status: response.status, location: response.headers.get("location"), body: response.headers.get("content-type")?.includes("json") ? ((await response.json()) as any) : undefined };
	};
	const post = (body: unknown): RequestInit => ({ method: "POST", body: JSON.stringify(body) });
	const client = { clientId: "g-client.apps.googleusercontent.com", clientSecret: "g-secret" };
	const stateOf = (page: string) => new URL(page).searchParams.get("state")!;

	it("signs in with the user's own client: offline access, consent, no resource, read-oriented scopes", async () => {
		const stub = env.AGENT.get(env.AGENT.idFromName("google-gmail"));
		const started = await call(stub, "/connectors", post({ name: "gmail", url: "https://gmailmcp.googleapis.com/mcp/v1", oauth: client }));
		expect(started.status).toBe(200);
		const page = new URL(started.body.signIn);
		expect(page.origin + page.pathname).toBe("https://accounts.google.com/o/oauth2/v2/auth");
		const params = Object.fromEntries(page.searchParams);
		expect(params).toMatchObject({
			response_type: "code",
			client_id: client.clientId,
			redirect_uri: `${BASE}/connector-callback`,
			code_challenge_method: "S256",
			access_type: "offline",
			prompt: "consent",
			scope: `${API}/gmail.readonly ${API}/gmail.compose`,
		});
		expect(params).not.toHaveProperty("resource");
		// Nothing was registered, and the server's advertised scopes (full mail access among them) were not asked for.
		expect(seen.some((s) => s.url.includes("register"))).toBe(false);
		expect(params.scope).not.toContain("mail.google.com");
		// Not added until the sign-in comes back.
		expect((await call(stub, "/connectors")).body.servers).toEqual([]);

		const back = await call(stub, `/connector-callback?state=${page.searchParams.get("state")}&code=g-code`);
		expect(back.location).toBe(`${BASE}/?connector=gmail`);
		const exchange = new URLSearchParams(seen.find((s) => s.url === "https://oauth2.googleapis.com/token")!.body);
		expect(Object.fromEntries(exchange)).toMatchObject({ grant_type: "authorization_code", client_id: client.clientId, client_secret: "g-secret", code: "g-code" });
		expect(exchange.has("resource")).toBe(false);

		const [gmail] = (await call(stub, "/connectors")).body.servers;
		expect(gmail).toMatchObject({ name: "gmail", credential: "oauth", signInNeeded: false });
		// Reading runs unasked; drafting, and anything else that changes mail, waits for approval.
		const ask = Object.fromEntries(gmail.tools.map((t: { name: string; ask: boolean }) => [t.name, t.ask]));
		expect(ask).toEqual({ search_threads: false, create_draft: true, trash_thread: true });
		// Trashing needs a scope pi-term doesn't ask for: shown unavailable, and refused before any card.
		expect(gmail.tools.filter((t: { unavailable?: boolean }) => t.unavailable).map((t: { name: string }) => t.name)).toEqual(["trash_thread"]);
		// The client secret, like the tokens, is stored sealed.
		await runInDurableObject(stub, async (_instance, state) => {
			expect(JSON.stringify(state.storage.kv.get("connectors"))).not.toMatch(/g-secret|g-access|g-refresh|g-client/);
			expect(JSON.stringify(state.storage.kv.get("connector-sign-ins"))).not.toMatch(/g-secret|g-client/);
		});
	});

	it("refuses Google's tools its scopes don't cover before any approval, also when set to run unasked", async () => {
		const stub = env.AGENT.get(env.AGENT.idFromName("google-refuse"));
		const started = await call(stub, "/connectors", post({ name: "gmail", url: GOOGLE_SERVERS[0].url, oauth: client }));
		await call(stub, `/connector-callback?state=${stateOf(started.body.signIn)}&code=g-code`);
		expect((await call(stub, "/connectors/gmail/tools/trash_thread", { method: "PUT", body: JSON.stringify({ ask: false }) })).status).toBe(200);
		const decide = (tool: string) =>
			(runInDurableObject as unknown as (stub: DurableObjectStub, fn: (instance: any) => Promise<{ block: string } | undefined>) => Promise<{ block: string } | undefined>)(stub, (instance) => instance.approvals.check({ name: "mcp", arguments: { action: "call", server: "gmail", tool, arguments: {} } }, { conversationId: 0 as ConversationId, taskId: 1 }, BACKGROUND_CONTEXT));
		expect((await decide("trash_thread"))?.block).toContain("trash_thread isn't available");
		expect(await decide("search_threads")).toBeUndefined();
		const calls = seen.filter((s) => s.url.startsWith("https://gmailmcp.") && s.body.includes("tools/call"));
		expect(calls).toEqual([]);
	});

	it("doesn't revoke a sign-in another connector shares, and says so", async () => {
		const stub = env.AGENT.get(env.AGENT.idFromName("google-shared-sign-out"));
		const started = await call(stub, "/connectors", post({ name: "gmail", url: GOOGLE_SERVERS[0].url, oauth: client, also: [{ name: "calendar", url: GOOGLE_SERVERS[1].url }] }));
		const first = await call(stub, `/connector-callback?state=${stateOf(started.body.signIn)}&code=g-code`);
		await call(stub, `/connector-callback?state=${new URL(first.location!).searchParams.get("state")}&code=g-code`);
		const revokes = () => seen.filter((s) => s.url === "https://oauth2.googleapis.com/revoke").length;
		const gmail = await call(stub, "/connectors/gmail/sign-out", { method: "POST" });
		expect(gmail.body).toMatchObject({ revoked: false, sharedWith: ["calendar"], server: { signedOut: true } });
		expect(revokes()).toBe(0);
		// The last one signed in with that client is revoked as before.
		const calendar = await call(stub, "/connectors/calendar/sign-out", { method: "POST" });
		expect(calendar.body).toMatchObject({ revoked: true });
		expect(calendar.body.sharedWith).toBeUndefined();
		expect(revokes()).toBeGreaterThan(0);
	});

	it("signs out and in again with the client it kept, without asking for it again", async () => {
		const stub = env.AGENT.get(env.AGENT.idFromName("google-resignin"));
		const started = await call(stub, "/connectors", post({ name: "gmail", url: "https://gmailmcp.googleapis.com/mcp/v1", oauth: client }));
		await call(stub, `/connector-callback?state=${stateOf(started.body.signIn)}&code=g-code`);
		const out = await call(stub, "/connectors/gmail/sign-out", { method: "POST" });
		expect(out.body).toMatchObject({ revoked: true, server: { signedOut: true } });
		const again = await call(stub, "/connectors/gmail/sign-in", { method: "POST" });
		const page = new URL(again.body.signIn);
		expect(page.searchParams.get("client_id")).toBe(client.clientId);
		expect(page.searchParams.get("access_type")).toBe("offline");
		expect(page.searchParams.get("scope")).toBe(`${API}/gmail.readonly ${API}/gmail.compose`);
		const back = await call(stub, `/connector-callback?state=${page.searchParams.get("state")}&code=g-code`);
		expect(back.location).toBe(`${BASE}/?connector=gmail`);
		expect((await call(stub, "/connectors")).body.servers[0]).toMatchObject({ name: "gmail", signedOut: false });
		// The token request carried the secret again, from the stored client.
		const last = [...seen].reverse().find((s) => s.url === "https://oauth2.googleapis.com/token")!;
		expect(new URLSearchParams(last.body).get("client_secret")).toBe("g-secret");
	});

	it("goes on to the next server's sign-in with the same client, and adds each", async () => {
		const stub = env.AGENT.get(env.AGENT.idFromName("google-chain"));
		const started = await call(stub, "/connectors", post({ name: "gmail", url: GOOGLE_SERVERS[0].url, oauth: client, also: [{ name: "calendar", url: GOOGLE_SERVERS[1].url }] }));
		expect(started.status).toBe(200);
		const first = await call(stub, `/connector-callback?state=${stateOf(started.body.signIn)}&code=g-code`);
		// Straight to Google's page for the calendar, not back to the app.
		const next = new URL(first.location!);
		expect(next.origin + next.pathname).toBe("https://accounts.google.com/o/oauth2/v2/auth");
		expect(next.searchParams.get("client_id")).toBe(client.clientId);
		expect(next.searchParams.get("scope")).toBe(googleScope(GOOGLE_SERVERS[1].url));
		expect(next.searchParams.has("resource")).toBe(false);
		const last = await call(stub, `/connector-callback?state=${next.searchParams.get("state")}&code=g-code`);
		expect(last.location).toBe(`${BASE}/?connector=calendar`);
		const servers = (await call(stub, "/connectors")).body.servers;
		expect(servers.map((s: { name: string }) => s.name)).toEqual(["gmail", "calendar"]);
		expect(servers[1].tools).toMatchObject([{ name: "list_events", ask: false }]);
	});

	it("stops the chain and says so when one of the sign-ins fails", async () => {
		const stub = env.AGENT.get(env.AGENT.idFromName("google-chain-stop"));
		const started = await call(stub, "/connectors", post({ name: "gmail", url: GOOGLE_SERVERS[0].url, oauth: client, also: [{ name: "calendar", url: GOOGLE_SERVERS[1].url }] }));
		const back = await call(stub, `/connector-callback?state=${stateOf(started.body.signIn)}&code=bad`);
		expect(new URL(back.location!).searchParams.get("connector-error")).toContain("invalid_client");
		expect((await call(stub, "/connectors")).body.servers).toEqual([]);
	});

	it("says which servers were not added when the chain stops partway", async () => {
		const stub = env.AGENT.get(env.AGENT.idFromName("google-chain-cancel"));
		const also = [GOOGLE_SERVERS[1], GOOGLE_SERVERS[2]].map(({ name, url }) => ({ name, url }));
		const started = await call(stub, "/connectors", post({ name: "gmail", url: GOOGLE_SERVERS[0].url, oauth: client, also }));
		const second = await call(stub, `/connector-callback?state=${stateOf(started.body.signIn)}&code=g-code`);
		// Cancelled at Google on the second: the third is named as not added, the first stays.
		const cancelled = await call(stub, `/connector-callback?state=${new URL(second.location!).searchParams.get("state")}&error=access_denied`);
		const message = new URL(cancelled.location!).searchParams.get("connector-error")!;
		expect(message).toContain("access_denied");
		expect(message).toContain("Not added: drive");
		expect((await call(stub, "/connectors")).body.servers.map((s: { name: string }) => s.name)).toEqual(["gmail"]);
		// A failed first sign-in names every other one.
		const again = await call(stub, "/connectors", post({ name: "calendar", url: GOOGLE_SERVERS[1].url, oauth: client, also: [{ name: "drive", url: GOOGLE_SERVERS[2].url }] }));
		const failed = await call(stub, `/connector-callback?state=${stateOf(again.body.signIn)}&code=bad`);
		expect(new URL(failed.location!).searchParams.get("connector-error")).toContain("Not added: drive");
	});

	it("doesn't send the client's secret to another authorization server in the chain", async () => {
		const stub = env.AGENT.get(env.AGENT.idFromName("google-chain-issuer"));
		const started = await call(stub, "/connectors", post({ name: "gmail", url: GOOGLE_SERVERS[0].url, oauth: client, also: [{ name: "other", url: "https://mcp.example/x" }] }));
		const back = await call(stub, `/connector-callback?state=${stateOf(started.body.signIn)}&code=g-code`);
		const message = new URL(back.location!).searchParams.get("connector-error")!;
		expect(message).toContain("gmail is connected, but other could not be");
		expect(message).toContain("different authorization server");
		expect(seen.some((s) => s.url.startsWith("https://auth.example/") && s.url.includes("token"))).toBe(false);
		expect((await call(stub, "/connectors")).body.servers.map((s: { name: string }) => s.name)).toEqual(["gmail"]);
	});

	it("won't add a Google server plainly, since it would never sign in, and takes its URL with a trailing slash", async () => {
		const stub = env.AGENT.get(env.AGENT.idFromName("google-plain"));
		const plain = await call(stub, "/connectors", post({ name: "gmail", url: GOOGLE_SERVERS[0].url }));
		expect(plain.status).toBe(400);
		expect(plain.body.error).toContain("OAuth client");
		expect((await call(stub, "/connectors")).body.servers).toEqual([]);
		const slash = await call(stub, "/connectors", post({ name: "gmail", url: `${GOOGLE_SERVERS[0].url}/`, oauth: client }));
		expect(slash.status).toBe(200);
		expect(new URL(slash.body.signIn).searchParams.get("scope")).toBe(googleScope(GOOGLE_SERVERS[0].url));
		expect((await call(stub, "/connectors", post({ name: "x", url: "https://mcp.example/x", also: [] }))).status).toBe(400);
	});

	it("lists the Google servers and the redirect URI for the form", async () => {
		const stub = env.AGENT.get(env.AGENT.idFromName("google-list"));
		const { body } = await call(stub, "/connectors");
		expect(body.redirectUri).toBe(`${BASE}/connector-callback`);
		expect(body.google.filter((g: { default: boolean }) => g.default).map((g: { name: string }) => g.name)).toEqual(["gmail", "calendar", "drive"]);
		expect(body.google[0]).toMatchObject({ name: "gmail", url: "https://gmailmcp.googleapis.com/mcp/v1" });
	});

	it("refuses a bad client, a token beside it, and a clash of names", async () => {
		const stub = env.AGENT.get(env.AGENT.idFromName("google-validate"));
		const url = GOOGLE_SERVERS[0].url;
		expect((await call(stub, "/connectors", post({ name: "gmail", url, oauth: { clientId: " " } }))).status).toBe(400);
		expect((await call(stub, "/connectors", post({ name: "gmail", url, oauth: "x" }))).status).toBe(400);
		expect((await call(stub, "/connectors", post({ name: "gmail", url, token: "t", oauth: client }))).status).toBe(400);
		const clash = await call(stub, "/connectors", post({ name: "gmail", url, oauth: client, also: [{ name: "gmail", url: GOOGLE_SERVERS[1].url }] }));
		expect(clash.status).toBe(400);
		expect(clash.body.error).toContain("already exists");
		// Google's scopes are pi-term's own; one scope can't go to several servers.
		expect((await call(stub, "/connectors", post({ name: "gmail", url, oauth: { ...client, scope: "https://mail.google.com/" } }))).status).toBe(400);
		expect((await call(stub, "/connectors", post({ name: "x", url: "https://mcp.example/x", oauth: { clientId: "c", scope: "read" }, also: [{ name: "y", url: "https://mcp.example/y" }] }))).status).toBe(400);
		expect(seen.some((s) => s.url.startsWith("https://accounts.google.com"))).toBe(false);
	});

	it("refuses a Google server it has no scopes for, rather than asking for everything", async () => {
		const stub = env.AGENT.get(env.AGENT.idFromName("google-unknown"));
		const refused = await call(stub, "/connectors", post({ name: "slides", url: "https://slidesmcp.googleapis.com/mcp/v1", oauth: client }));
		expect(refused.status).toBe(502);
		expect(refused.body.error).toContain("doesn't know which Google permissions");
		const plan = await discover("https://gmailmcp.googleapis.com/mcp/v1", null, web);
		expect(plan.scope).toBeUndefined();
		expect(() => withScope(plan, "https://slidesmcp.googleapis.com/mcp/v1")).toThrow(SignInUnsupported);
		expect(withScope(plan, "https://slidesmcp.googleapis.com/mcp/v1", `${API}/drive.readonly`).scope).toBe(`${API}/drive.readonly`);
	});

	it("leaves other servers' sign-in as it was: resource everywhere, no Google parameters", async () => {
		const other = { resource: "https://mcp.example/x", authorizationEndpoint: "https://auth.example/authorize", tokenEndpoint: "https://auth.example/token", scope: "read" };
		const page = new URL(await authorizeUrl(other, manualClient({ clientId: "c" }), "https://pi.example/cb", "s", "v"));
		expect(page.searchParams.get("resource")).toBe("https://mcp.example/x");
		expect(page.searchParams.has("access_type")).toBe(false);
		expect(page.searchParams.has("prompt")).toBe(false);
		expect(withScope(other, "https://mcp.example/x").scope).toBe("read");

		const bodies: string[] = [];
		const fetcher = (async (_input: string, init: RequestInit) => {
			bodies.push(String(init.body));
			return json({ access_token: "a", refresh_token: "r", expires_in: 60 });
		}) as unknown as typeof fetch;
		const secret = await exchangeCode(other, manualClient({ clientId: "c", clientSecret: "s" }), "code", "verifier", "https://pi.example/cb", fetcher);
		await renew(secret, fetcher);
		expect(bodies.map((b) => new URLSearchParams(b).get("resource"))).toEqual(["https://mcp.example/x", "https://mcp.example/x"]);
		expect(new URLSearchParams(bodies[0]).get("client_secret")).toBe("s");
	});

	it("renews Google's tokens without a resource, with the client's secret", async () => {
		const bodies: string[] = [];
		const fetcher = (async (_input: string, init: RequestInit) => {
			bodies.push(String(init.body));
			return json({ access_token: "a2", expires_in: 3599 });
		}) as unknown as typeof fetch;
		const renewed = await renew(
			{ kind: "oauth", access: "a1", refresh: "g-refresh", clientId: "c", clientSecret: "g-secret", tokenEndpoint: "https://oauth2.googleapis.com/token", resource: "https://gmailmcp.googleapis.com/mcp/v1" },
			fetcher,
		);
		expect(Object.fromEntries(new URLSearchParams(bodies[0]))).toEqual({ grant_type: "refresh_token", refresh_token: "g-refresh", client_id: "c", client_secret: "g-secret" });
		// Google sends no new refresh token on a refresh: the old one stays.
		expect(renewed).toMatchObject({ access: "a2", refresh: "g-refresh" });
	});

	it("knows Google's endpoints only by their https host", () => {
		expect(isGoogleEndpoint("https://accounts.google.com/o/oauth2/v2/auth")).toBe(true);
		expect(isGoogleEndpoint("https://oauth2.googleapis.com/token")).toBe(true);
		expect(isGoogleEndpoint("http://accounts.google.com/o")).toBe(false);
		expect(isGoogleEndpoint("https://accounts.google.com.evil.example/o")).toBe(false);
		expect(isGoogleEndpoint("https://evil.example/accounts.google.com")).toBe(false);
	});
});

describe("a server with no registration and a client of the user's", () => {
	it("says how to go on when there is no client, and signs in with one when given", async () => {
		const web = (async (input: string, init: RequestInit = {}) => {
			if (input === "https://mcp.example/x") return new Response("no", { status: 401, headers: { "www-authenticate": 'Bearer resource_metadata="https://mcp.example/.well-known/oauth-protected-resource/x"' } });
			if (input === "https://mcp.example/.well-known/oauth-protected-resource/x") return json({ resource: "https://mcp.example/x", authorization_servers: ["https://auth.example"], scopes_supported: ["read", "write"] });
			if (input === "https://auth.example/.well-known/oauth-authorization-server") {
				return json({ issuer: "https://auth.example", authorization_endpoint: "https://auth.example/authorize", token_endpoint: "https://auth.example/token", code_challenge_methods_supported: ["S256"] });
			}
			void init;
			return new Response("not found", { status: 404 });
		}) as unknown as typeof fetch;
		setAgentDepsFactory(() => {
			const models = createModels();
			const faux = fauxProvider({ provider: "faux", models: [{ id: "tools" }] });
			models.setProvider(faux.provider);
			return { models, model: { provider: "faux", modelId: "tools" }, mcpServers: [], mcpFetch: web, connectorsKey: KEY };
		});
		const stub = env.AGENT.get(env.AGENT.idFromName("manual-client"));
		const send = async (body: unknown) => {
			const response = await stub.fetch("https://pi.example/connectors", { method: "POST", body: JSON.stringify(body) });
			return { status: response.status, body: (await response.json()) as any };
		};
		const without = await send({ name: "x", url: "https://mcp.example/x" });
		expect(without.status).toBe(502);
		expect(without.body.error).toContain("client ID and secret");
		const given = await send({ name: "x", url: "https://mcp.example/x", oauth: { clientId: "mine", clientSecret: "s3" } });
		expect(given.status).toBe(200);
		const page = new URL(given.body.signIn);
		expect(Object.fromEntries(page.searchParams)).toMatchObject({ client_id: "mine", resource: "https://mcp.example/x", scope: "read write" });
		expect(page.searchParams.has("access_type")).toBe(false);
	});
});
