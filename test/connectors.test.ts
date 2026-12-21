import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { beforeEach, describe, expect, it } from "vitest";
import { setAgentDepsFactory } from "../src/agent-do.ts";
import { serverProblem } from "../src/mcp/client.ts";
import { cacheTools, mcpDestructive, mcpSkipsApproval, setAskOverride } from "../src/mcp/extension.ts";
import { bearerChallenge, challengeOf, coversServer, discover, SignInUnsupported } from "../src/mcp/oauth.ts";
import { Connectors } from "../src/mcp/store.ts";

const KEY = "test connectors key";

describe("the connector store", () => {
	it("keeps a credential encrypted and bound to its server's name", async () => {
		const stub = env.AGENT.get(env.AGENT.idFromName("connector-store"));
		await runInDurableObject(stub, async (_instance, state) => {
			const store = new Connectors(state.storage.kv, KEY);
			await store.add("cal", "https://mcp.example/cal", { kind: "token", token: "secret-123" });
			expect(JSON.stringify(state.storage.kv.get("connectors"))).not.toContain("secret-123");
			expect(await store.secret("cal")).toEqual({ kind: "token", token: "secret-123" });
			expect(await new Connectors(state.storage.kv, "another key").secret("cal")).toBeUndefined();
			const [stored] = store.list();
			state.storage.kv.put("connectors", [stored, { ...stored, name: "mail" }]);
			expect(await store.secret("mail")).toBeUndefined();
			await store.setSecret("cal", { kind: "token", token: "secret-456" });
			expect(await store.secret("cal")).toEqual({ kind: "token", token: "secret-456" });
			expect(store.get("cal")?.revision).toBe(2);
			// Renewed tokens are saved only onto the revision they were renewed from, and only while there is a credential.
			expect(await store.setSecret("cal", { kind: "token", token: "late" }, { revision: 1 })).toBe(false);
			expect(await store.setSecret("cal", { kind: "token", token: "secret-456" }, { revision: 2 })).toBe(true);
			expect(store.get("cal")?.revision).toBe(2);
			store.clearSecret("cal");
			expect(store.get("cal")).toMatchObject({ revision: 3, credential: "token" });
			expect(await store.setSecret("cal", { kind: "token", token: "late" }, { revision: 3 })).toBe(false);
			await store.setSecret("cal", { kind: "token", token: "secret-456" });
			await expect(store.add("cal", "https://x.example", undefined)).rejects.toThrow("already exists");
			// An add waiting on encryption doesn't write back a list read before a change made meanwhile.
			await store.add("other", "https://other.example/mcp", { kind: "token", token: "t-other" });
			const adding = store.add("third", "https://third.example/mcp", { kind: "token", token: "t-third" });
			store.clearSecret("other");
			await adding;
			expect(store.get("other")?.secret).toBeUndefined();
			expect(store.get("third")?.secret).toBeDefined();
			store.remove("other");
			store.remove("third");
			expect(store.remove("cal")).toBe(true);
			expect(store.get("cal")).toBeUndefined();
			const keyless = new Connectors(state.storage.kv, undefined);
			expect(keyless.canStoreSecrets).toBe(false);
			await expect(keyless.add("x", "https://x.example", { kind: "token", token: "t" })).rejects.toThrow("CONNECTORS_KEY");
			await keyless.add("open", "https://open.example/mcp", undefined);
			expect(keyless.get("open")?.secret).toBeUndefined();
		});
	});

	it("checks names and URLs", () => {
		expect(serverProblem("cal", "https://mcp.example/cal")).toBeUndefined();
		expect(serverProblem("Cal", "https://mcp.example/cal")).toContain("lower-case");
		expect(serverProblem("cal", "http://mcp.example/cal")).toContain("https://");
		expect(serverProblem("cal", "https://me:pw@mcp.example/cal")).toContain("token");
		expect(serverProblem("cal", "not a url")).toContain("not valid");
	});

	it("lets the user's choice override a server's read-only hint", async () => {
		const stub = env.AGENT.get(env.AGENT.idFromName("connector-ask"));
		await runInDurableObject(stub, (_instance, state) => {
			const kv = state.storage.kv;
			kv.put("mcp-tools:cal", [
				{ name: "list_events", readOnly: true },
				{ name: "add_event", readOnly: false },
			]);
			expect(mcpSkipsApproval(kv, "cal", "list_events")).toBe(true);
			expect(mcpSkipsApproval(kv, "cal", "add_event")).toBe(false);
			setAskOverride(kv, "cal", "list_events", true);
			setAskOverride(kv, "cal", "add_event", false);
			expect(mcpSkipsApproval(kv, "cal", "list_events")).toBe(false);
			expect(mcpSkipsApproval(kv, "cal", "add_event")).toBe(true);
			setAskOverride(kv, "cal", "list_events", undefined);
			expect(mcpSkipsApproval(kv, "cal", "list_events")).toBe(true);
		});
	});

	it("keeps which tools the server marks destructive, by its explicit word only", async () => {
		const stub = env.AGENT.get(env.AGENT.idFromName("connector-destructive"));
		await runInDurableObject(stub, (_instance, state) => {
			const kv = state.storage.kv;
			const cached = cacheTools(kv, "chat", [
				{ name: "delete_message", annotations: { destructiveHint: true } },
				{ name: "post_message", annotations: { destructiveHint: false } },
				{ name: "edit_message" },
				// The hint means nothing on a read-only tool.
				{ name: "history", annotations: { readOnlyHint: true, destructiveHint: true } },
			] as never);
			expect(cached.map((tool) => tool.destructive === true)).toEqual([true, false, false, false]);
			expect(mcpDestructive(kv, "chat", "delete_message")).toBe(true);
			for (const tool of ["post_message", "edit_message", "history", "unknown"]) expect(mcpDestructive(kv, "chat", tool), tool).toBe(false);
			expect(mcpDestructive(kv, "never-listed", "delete_message")).toBe(false);
		});
	});
});

describe("Settings → Connectors", () => {
	const main = fauxProvider({ provider: "faux", models: [{ id: "tools" }] });
	let calls: { url: string; method: string; params: any; auth: string | null }[];
	let key: string | undefined;

	/** A fake calendar server that wants `Bearer secret-123`, and an open one in MCP_SERVERS. */
	const server = (async (url: string, init: RequestInit) => {
		const message = JSON.parse(String(init.body));
		const auth = new Headers(init.headers).get("authorization");
		calls.push({ url, method: message.method, params: message.params, auth });
		if (url.includes("/cal") && auth !== "Bearer secret-123") return new Response("unauthorized", { status: 401 });
		if (message.id === undefined) return new Response(null, { status: 202 });
		const answer = (result: unknown) => Response.json({ jsonrpc: "2.0", id: message.id, result });
		if (message.method === "initialize") return answer({ protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fake" } });
		if (message.method === "tools/list")
			return answer({
				tools: [
					{ name: "list_events", description: "List events", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } },
					{ name: "add_event", description: "Add an event", inputSchema: { type: "object" } },
				],
			});
		if (message.method === "tools/call") return answer({ content: [{ type: "text", text: "Dentist, Tuesday 10:00" }] });
		return answer({});
	}) as unknown as typeof fetch;

	beforeEach(() => {
		calls = [];
		key = KEY;
		setAgentDepsFactory(() => {
			const models = createModels();
			models.setProvider(main.provider);
			return { models, model: { provider: "faux", modelId: "tools" }, mcpServers: [{ name: "mail", url: "https://mcp.example/mail" }], mcpFetch: server, connectorsKey: key };
		});
	});

	const call = async (stub: DurableObjectStub, path: string, init?: RequestInit) => {
		const response = await stub.fetch(`https://agent${path}`, init);
		return { status: response.status, body: (await response.json()) as any };
	};
	const post = (body: unknown): RequestInit => ({ method: "POST", body: JSON.stringify(body) });
	const inside = runInDurableObject as unknown as <T>(stub: DurableObjectStub, fn: (instance: any) => T | Promise<T>) => Promise<T>;

	it("names the agents on a connector before removing it, and detaches or replaces them by the user's choice only", async () => {
		const stub = env.AGENT.get(env.AGENT.idFromName("connectors-dependents"));
		const add = (name: string) => call(stub, "/connectors", post({ name, url: "https://mcp.example/cal", token: "secret-123" }));
		expect((await add("factory-read")).status).toBe(201);
		expect((await add("factory")).status).toBe(201);
		const make = async (name: string, connectors: string[], extra: object = {}) => {
			const made = await call(stub, "/agents", post({ name, purpose: "Run the factory", model: { provider: "faux", modelId: "tools" }, extensions: ["connectors"], connectors, ...extra }));
			expect(made.status).toBe(201);
			return made.body.id as string;
		};
		const manager = await make("Manager", ["factory-read", "mail"]);
		const growth = await make("Growth", ["factory-read", "factory"], { brief: "Read campaigns through factory-read before drafting." });
		const ricky = await make("Ricky", ["mail"]);
		const connectors = async (id: string) => (await call(stub, `/agents/${id}`)).body.connectors as string[];

		// Who it would change, and whose words name it.
		const deps = (await call(stub, "/connectors/factory-read/agents")).body;
		expect(deps.agents.map((a: any) => a.name)).toEqual(["Manager", "Growth"]);
		expect(deps.agents.every((a: any) => a.uses)).toBe(true);
		expect(deps.references).toEqual([{ id: growth, name: "Growth", in: ["brief"] }]);
		expect(deps.access).toBeUndefined();

		// Refused until the user says what becomes of them: nothing is removed, nobody changed.
		const refused = await call(stub, "/connectors/factory-read", { method: "DELETE" });
		expect(refused.status).toBe(409);
		expect(refused.body.error).toContain("Manager, Growth");
		expect(refused.body.agents).toHaveLength(2);
		expect(await connectors(manager)).toEqual(["factory-read", "mail"]);
		expect((await call(stub, "/connectors/factory-read", { method: "DELETE" }), (await call(stub, "/connectors")).body.servers.map((s: any) => s.name))).toContain("factory-read");
		// A replacement must be another connector that is there, and is never guessed.
		expect((await call(stub, "/connectors/factory-read?agents=replace", { method: "DELETE" })).status).toBe(400);
		expect((await call(stub, "/connectors/factory-read?agents=replace&with=nope", { method: "DELETE" })).status).toBe(400);
		expect((await call(stub, "/connectors/factory-read?agents=replace&with=factory-read", { method: "DELETE" })).status).toBe(400);
		expect((await call(stub, "/connectors/factory-read?agents=maybe", { method: "DELETE" })).status).toBe(400);

		// What a replacement changes is shown first: a tool that would stop asking is called out, and looking applies nothing.
		await call(stub, "/connectors/factory/tools/add_event", { method: "PUT", body: JSON.stringify({ ask: false }) });
		const compared = (await call(stub, "/connectors/factory-read/agents?with=factory")).body.access;
		expect(compared).toEqual({ lost: [], gained: [], approval: [{ name: "add_event", askBefore: true, askAfter: false }] });
		expect((await call(stub, "/connectors/factory-read/agents?with=nope")).status).toBe(404);
		expect(await connectors(growth)).toEqual(["factory-read", "factory"]);

		// "Always allow" for its tools, an agent's and Main's, goes with it.
		await inside(stub, (instance: any) => {
			instance.approvals.allowGrant("mcp:factory-read:add_event", "Use factory-read: add_event", manager);
			instance.approvals.allowGrant("mcp:factory-read:add_event", "Use factory-read: add_event");
			instance.approvals.allowGrant("mcp:factory:add_event", "Use factory: add_event", manager);
		});
		const removed = await call(stub, "/connectors/factory-read?agents=replace&with=factory", { method: "DELETE" });
		expect(removed.body).toEqual({ removed: true, agents: [{ id: manager, name: "Manager" }, { id: growth, name: "Growth" }], replacedWith: "factory" });
		// Moved once each (Growth had both), and nobody else touched.
		expect(await connectors(manager)).toEqual(["factory", "mail"]);
		expect(await connectors(growth)).toEqual(["factory"]);
		expect(await connectors(ricky)).toEqual(["mail"]);
		const grants = await inside(stub, (instance: any) => [...instance.approvals.grants(manager), ...instance.approvals.grants()].map((g: any) => g.kind));
		expect(grants).toEqual(["mcp:factory:add_event"]);
		// Growth's brief still names it: flagged for review, not rewritten.
		const shown = (await call(stub, `/agents/${growth}`)).body;
		expect(shown.connectorMentions).toEqual([{ name: "factory-read", in: ["brief"] }]);
		expect(shown.brief).toContain("factory-read");
		expect((await call(stub, `/agents/${manager}`)).body.connectorMentions).toBeUndefined();

		// Detach: taken off, and a new server under the old name is not given back to anyone.
		expect((await call(stub, "/connectors/factory?agents=detach", { method: "DELETE" })).body).toMatchObject({ removed: true, agents: [{ name: "Manager" }, { name: "Growth" }] });
		expect(await connectors(manager)).toEqual(["mail"]);
		expect(await connectors(growth)).toEqual([]);
		expect((await add("factory")).status).toBe(201);
		expect(await connectors(manager)).toEqual(["mail"]);
		expect(await connectors(growth)).toEqual([]);
		const servers = await inside(stub, (instance: any) => instance.mcpServersFor(instance.agents.live(growth).conversationId).map((s: any) => s.name));
		expect(servers).toEqual([]);
		// With no agent on it, it is removed as before.
		expect((await call(stub, "/connectors/factory", { method: "DELETE" })).body).toEqual({ removed: true });
	});

	it("marks a name left on an agent whose connector is gone as unavailable, drops it on an edit, and never hands it to a server that takes the name", async () => {
		const stub = env.AGENT.get(env.AGENT.idFromName("connectors-stale"));
		const made = await call(stub, "/agents", post({ name: "Manager", purpose: "Run the factory", model: { provider: "faux", modelId: "tools" }, extensions: ["connectors"], connectors: ["mail"] }));
		const id = made.body.id as string;
		// As a record from before removals detached, or one whose server went from MCP_SERVERS: the name is still on it.
		await inside(stub, (instance: any) => instance.agents.replaceConnector("mail", "factory-read"));
		let shown = (await call(stub, `/agents/${id}`)).body;
		expect(shown.connectors).toEqual(["factory-read"]);
		expect(shown.unavailableConnectors).toEqual(["factory-read"]);
		expect(await inside(stub, (instance: any) => instance.mcpServersFor(instance.agents.live(id).conversationId))).toEqual([]);
		// The form sends its whole list back: the gone name doesn't block the edit, and isn't kept.
		const edited = await call(stub, `/agents/${id}`, { method: "PATCH", body: JSON.stringify({ connectors: ["factory-read", "mail"] }) });
		expect(edited.status).toBe(200);
		shown = (await call(stub, `/agents/${id}`)).body;
		expect(shown.connectors).toEqual(["mail"]);
		expect(shown.unavailableConnectors).toBeUndefined();
		// A name it never had and nothing has is still refused.
		expect((await call(stub, `/agents/${id}`, { method: "PATCH", body: JSON.stringify({ connectors: ["nope"] }) })).status).toBe(400);
		// Left on the record again, then a new server takes the name: the agent is off it, not on the new server.
		await inside(stub, (instance: any) => instance.agents.replaceConnector("mail", "factory-read"));
		expect((await call(stub, "/connectors", post({ name: "factory-read", url: "https://mcp.example/cal", token: "secret-123" }))).status).toBe(201);
		shown = (await call(stub, `/agents/${id}`)).body;
		expect(shown.connectors).toEqual([]);
		expect(shown.unavailableConnectors).toBeUndefined();
	});

	it("adds a server once it answers, never shows its token, and removes it", async () => {
		const stub = env.AGENT.get(env.AGENT.idFromName("connectors-routes"));
		let listed = await call(stub, "/connectors");
		expect(listed.body).toMatchObject({ enabled: true, canStoreTokens: true, servers: [{ name: "mail", source: "config", tools: null }] });

		const refused = await call(stub, "/connectors", post({ name: "cal", url: "https://mcp.example/cal", token: "wrong" }));
		expect(refused.status).toBe(502);
		expect(refused.body.error).toBe("the server refused this token (HTTP 401)");
		expect((await call(stub, "/connectors", post({ name: "mail", url: "https://mcp.example/other" }))).status).toBe(409);
		expect((await call(stub, "/connectors", post({ name: "cal", url: "http://mcp.example/cal" }))).status).toBe(400);

		const added = await call(stub, "/connectors", post({ name: "cal", url: "https://mcp.example/cal", token: "secret-123" }));
		expect(added.status).toBe(201);
		expect(added.body.server).toMatchObject({
			name: "cal",
			source: "settings",
			hasToken: true,
			tools: [
				{ name: "list_events", readOnly: true, ask: false },
				{ name: "add_event", readOnly: false, ask: true },
			],
		});
		listed = await call(stub, "/connectors");
		expect(JSON.stringify(listed.body)).not.toContain("secret-123");
		expect(listed.body.servers.map((s: { name: string }) => s.name)).toEqual(["mail", "cal"]);

		const chosen = await call(stub, "/connectors/cal/tools/add_event", { method: "PUT", body: JSON.stringify({ ask: false }) });
		expect(chosen.body.server.tools[1]).toMatchObject({ name: "add_event", ask: false, chosen: true });
		expect((await call(stub, "/connectors/cal/tools/add_event", { method: "PUT", body: JSON.stringify({ ask: "no" }) })).status).toBe(400);

		expect((await call(stub, "/connectors/mail/refresh", { method: "POST" })).body.server.tools).toHaveLength(2);
		expect((await call(stub, "/connectors/mail", { method: "DELETE" })).status).toBe(409);
		expect((await call(stub, "/connectors/cal", { method: "DELETE" })).body).toEqual({ removed: true });
		listed = await call(stub, "/connectors");
		expect(listed.body.servers.map((s: { name: string }) => s.name)).toEqual(["mail"]);

		const again = await call(stub, "/connectors", post({ name: "cal", url: "https://mcp.example/cal", token: "secret-123" }));
		expect(again.body.server.tools[1]).toMatchObject({ name: "add_event", ask: true });
		expect(again.body.server.tools[1].chosen).toBeUndefined();
	});

	it("refuses a token when there is no key to encrypt it with", async () => {
		key = undefined;
		const stub = env.AGENT.get(env.AGENT.idFromName("connectors-keyless"));
		expect((await call(stub, "/connectors")).body.canStoreTokens).toBe(false);
		const refused = await call(stub, "/connectors", post({ name: "cal", url: "https://mcp.example/cal", token: "secret-123" }));
		expect(refused.status).toBe(409);
		expect(refused.body.error).toContain("CONNECTORS_KEY");
		expect(calls).toEqual([]);
	});

	it("gives the agent a server added while it runs, with its stored token, unasked for a read", async () => {
		const results: string[] = [];
		main.setResponses([
			fauxAssistantMessage([fauxToolCall("mcp", { action: "call", server: "cal", tool: "list_events", arguments: {} })], { stopReason: "toolUse" }),
			(context) => {
				const last = (context.messages as { role: string; content: { text?: string }[] }[]).findLast((m) => m.role === "toolResult");
				results.push(last?.content.map((c) => c.text ?? "").join("") ?? "");
				return fauxAssistantMessage("done");
			},
		]);
		const stub = env.AGENT.get(env.AGENT.idFromName("connectors-agent"));
		// The object is already running when the server is added.
		await call(stub, "/connectors");
		await call(stub, "/connectors", post({ name: "cal", url: "https://mcp.example/cal", token: "secret-123" }));
		const { body } = await call(stub, "/submit", post({ text: "what's on my calendar?" }));
		await stub.fetch(`https://agent/wait?submission=${body.submissionId}`);
		expect(results[0]).toContain("<connector_data>\nDentist, Tuesday 10:00\n</connector_data>");
		expect(calls.filter((c) => c.method === "tools/call").map((c) => c.auth)).toEqual(["Bearer secret-123"]);
		expect(((await call(stub, "/approvals")).body.pending as unknown[]).length).toBe(0);
	});
});

describe("signing in to a connector", () => {
	const main = fauxProvider({ provider: "faux", models: [{ id: "tools" }] });
	/** Where sign-ins come back to: the deployment's PUBLIC_URL. */
	const BASE = ((env as { PUBLIC_URL?: string }).PUBLIC_URL ?? "https://pi.example").replace(/\/$/, "");
	let seen: { url: string; method: string; body: string; auth: string | null; redirect?: string }[];
	let accepted: Set<string>;
	let issued: number;
	let refreshOk: boolean;
	let registration: boolean;
	/** How long the fake's access tokens last, in seconds. */
	let expiresIn: number;
	let lastChallenge = "";

	const json = (body: unknown, status = 200) => Response.json(body, { status });
	/** An MCP server at mcp.example/linear, its authorization server at auth.example. */
	const web = (async (input: string, init: RequestInit = {}) => {
		const url = new URL(input);
		const body = init.body === undefined ? "" : String(init.body);
		const auth = new Headers(init.headers).get("authorization");
		seen.push({ url: input, method: init.method ?? "GET", body, auth, redirect: init.redirect });
		if (url.href === "https://mcp.example/linear") {
			if (!auth || !accepted.has(auth.slice("Bearer ".length))) {
				return new Response("unauthorized", { status: 401, headers: { "www-authenticate": 'Bearer realm="mcp", resource_metadata="https://mcp.example/.well-known/oauth-protected-resource/linear"' } });
			}
			const message = JSON.parse(body);
			if (message.id === undefined) return new Response(null, { status: 202 });
			const answer = (result: unknown) => json({ jsonrpc: "2.0", id: message.id, result });
			if (message.method === "initialize") return answer({ protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fake" } });
			if (message.method === "tools/list") return answer({ tools: [{ name: "list_issues", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } }] });
			return answer({});
		}
		if (url.href === "https://mcp.example/.well-known/oauth-protected-resource/linear") return json({ resource: "https://mcp.example/linear", authorization_servers: ["https://auth.example"], scopes_supported: ["read", "write"] });
		if (url.href === "https://auth.example/.well-known/oauth-authorization-server")
			return json({
				issuer: "https://auth.example",
				authorization_endpoint: "https://auth.example/authorize",
				token_endpoint: "https://auth.example/token",
				...(registration && { registration_endpoint: "https://auth.example/register" }),
				revocation_endpoint: "https://auth.example/revoke",
				code_challenge_methods_supported: ["S256"],
			});
		if (url.href === "https://auth.example/register") return json({ client_id: "client-1", token_endpoint_auth_method: "none" }, 201);
		if (url.href === "https://auth.example/revoke") {
			accepted.delete(new URLSearchParams(body).get("token") ?? "");
			return new Response(null, { status: 200 });
		}
		if (url.href === "https://auth.example/token") {
			const form = new URLSearchParams(body);
			if (form.get("grant_type") === "authorization_code") {
				lastChallenge = form.get("code_verifier") ?? "";
				if (form.get("code") !== "code-1") return json({ error: "invalid_grant" }, 400);
			} else if (!refreshOk || form.get("refresh_token") !== "refresh-1") return json({ error: "invalid_grant" }, 400);
			const access = `access-${++issued}`;
			accepted.add(access);
			return json({ access_token: access, refresh_token: "refresh-1", expires_in: expiresIn, token_type: "Bearer" });
		}
		return new Response("not found", { status: 404 });
	}) as unknown as typeof fetch;

	beforeEach(() => {
		seen = [];
		accepted = new Set();
		issued = 0;
		refreshOk = true;
		registration = true;
		expiresIn = 3600;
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

	it("reads a bearer challenge", () => {
		expect(bearerChallenge('Bearer realm="x", resource_metadata="https://a.example/m", scope="read write"')).toEqual({ realm: "x", resource_metadata: "https://a.example/m", scope: "read write" });
		expect(bearerChallenge("Basic realm=x")).toEqual({});
		expect(bearerChallenge(null)).toEqual({});
	});

	it("signs in with PKCE, saves the tokens sealed, renews them when refused, and asks again when renewal fails", async () => {
		const stub = env.AGENT.get(env.AGENT.idFromName("connectors-oauth"));
		const started = await call(stub, "/connectors", { method: "POST", body: JSON.stringify({ name: "linear", url: "https://mcp.example/linear" }) });
		expect(started.status).toBe(200);
		const page = new URL(started.body.signIn);
		expect(page.origin + page.pathname).toBe("https://auth.example/authorize");
		expect(Object.fromEntries(page.searchParams)).toMatchObject({
			response_type: "code",
			client_id: "client-1",
			redirect_uri: `${BASE}/connector-callback`,
			code_challenge_method: "S256",
			resource: "https://mcp.example/linear",
			scope: "read write",
		});
		const registered = JSON.parse(seen.find((s) => s.url === "https://auth.example/register")!.body);
		expect(registered).toMatchObject({ redirect_uris: [`${BASE}/connector-callback`], token_endpoint_auth_method: "none" });
		expect((await call(stub, "/connectors")).body.servers).toEqual([]);

		const state = page.searchParams.get("state")!;
		expect((await call(stub, "/connector-callback?state=nope&code=code-1")).location).toContain("connector-error=");
		const back = await call(stub, `/connector-callback?state=${state}&code=code-1`);
		expect(back.status).toBe(302);
		expect(back.location).toBe(`${BASE}/?connector=linear`);
		expect(await challengeOf(lastChallenge)).toBe(page.searchParams.get("code_challenge"));
		const exchange = new URLSearchParams(seen.find((s) => s.url === "https://auth.example/token")!.body);
		expect(Object.fromEntries(exchange)).toMatchObject({ grant_type: "authorization_code", client_id: "client-1", redirect_uri: `${BASE}/connector-callback`, resource: "https://mcp.example/linear" });
		// Credentials never follow a redirect.
		expect(seen.filter((s) => s.url.startsWith("https://auth.example/") && s.method === "POST").every((s) => s.redirect === "manual")).toBe(true);
		expect((await call(stub, `/connector-callback?state=${state}&code=code-1`)).location).toContain("connector-error=");

		let listed = (await call(stub, "/connectors")).body.servers;
		expect(listed).toMatchObject([{ name: "linear", credential: "oauth", signInNeeded: false, tools: [{ name: "list_issues", ask: false }] }]);
		await runInDurableObject(stub, (_instance, state) => {
			expect(JSON.stringify(state.storage.kv.get("connectors"))).not.toMatch(/access-1|refresh-1/);
			expect(JSON.stringify(state.storage.kv.get("connector-sign-ins"))).not.toContain("client-1");
		});

		accepted.delete("access-1");
		expect((await call(stub, "/connectors/linear/refresh", { method: "POST" })).status).toBe(200);
		expect(seen.filter((s) => s.url === "https://mcp.example/linear").at(-1)?.auth).toBe("Bearer access-2");

		accepted.delete("access-2");
		refreshOk = false;
		expect((await call(stub, "/connectors/linear/refresh", { method: "POST" })).status).toBe(401);
		listed = (await call(stub, "/connectors")).body.servers;
		expect(listed[0]).toMatchObject({ name: "linear", signInNeeded: true });
		const again = await call(stub, "/connectors/linear/sign-in", { method: "POST" });
		const againState = new URL(again.body.signIn).searchParams.get("state");
		expect((await call(stub, `/connector-callback?state=${againState}&code=code-1`)).location).toBe(`${BASE}/?connector=linear`);
		expect((await call(stub, "/connectors")).body.servers[0]).toMatchObject({ name: "linear", signInNeeded: false });
	});

	it("renews tokens before they expire, without waiting to be refused, and only once", async () => {
		// A token good for one second: renewed after half of that.
		expiresIn = 1;
		const stub = env.AGENT.get(env.AGENT.idFromName("connectors-oauth-expiry"));
		const started = await call(stub, "/connectors", { method: "POST", body: JSON.stringify({ name: "linear", url: "https://mcp.example/linear" }) });
		const state = new URL(started.body.signIn).searchParams.get("state");
		await call(stub, `/connector-callback?state=${state}&code=code-1`);
		expiresIn = 3600;
		await new Promise((resolve) => setTimeout(resolve, 600));
		const before = seen.length;
		expect((await call(stub, "/connectors/linear/refresh", { method: "POST" })).status).toBe(200);
		const after = seen.slice(before);
		expect(after.filter((s) => s.url === "https://auth.example/token").map((s) => new URLSearchParams(s.body).get("grant_type"))).toEqual(["refresh_token"]);
		const toServer = after.filter((s) => s.url === "https://mcp.example/linear").map((s) => s.auth);
		expect(toServer.length).toBeGreaterThan(0);
		expect(new Set(toServer)).toEqual(new Set(["Bearer access-2"]));
	});

	it("signs out: revokes the tokens, forgets them, keeps the connector and its choices, and signs in again", async () => {
		const stub = env.AGENT.get(env.AGENT.idFromName("connectors-oauth-signout"));
		const signInWith = async (path: string) => {
			const started = await call(stub, path, { method: "POST", ...(path === "/connectors" && { body: JSON.stringify({ name: "linear", url: "https://mcp.example/linear" }) }) });
			const state = new URL(started.body.signIn).searchParams.get("state");
			return call(stub, `/connector-callback?state=${state}&code=code-1`);
		};
		await signInWith("/connectors");
		await call(stub, "/connectors/linear/tools/list_issues", { method: "PUT", body: JSON.stringify({ ask: true }) });

		const out = await call(stub, "/connectors/linear/sign-out", { method: "POST" });
		expect(out.status).toBe(200);
		expect(out.body).toMatchObject({ revoked: true, server: { name: "linear", signedOut: true, hasToken: false } });
		const revoked = seen.filter((s) => s.url === "https://auth.example/revoke").map((s) => Object.fromEntries(new URLSearchParams(s.body)));
		expect(revoked).toEqual([
			{ token: "refresh-1", token_type_hint: "refresh_token", client_id: "client-1" },
			{ token: "access-1", token_type_hint: "access_token", client_id: "client-1" },
		]);
		await runInDurableObject(stub, (_instance, state) => {
			expect((state.storage.kv.get("connectors") as { secret?: unknown }[])[0].secret).toBeUndefined();
		});
		const before = seen.length;
		expect((await call(stub, "/connectors/linear/refresh", { method: "POST" })).status).toBe(401);
		expect(seen.slice(before).filter((s) => s.url === "https://mcp.example/linear").map((s) => s.auth)).toEqual([null]);
		expect((await call(stub, "/connectors/linear/sign-out", { method: "POST" })).status).toBe(200);

		expect((await signInWith("/connectors/linear/sign-in")).location).toBe(`${BASE}/?connector=linear`);
		const [linear] = (await call(stub, "/connectors")).body.servers;
		expect(linear).toMatchObject({ signedOut: false, signInNeeded: false, hasToken: true, tools: [{ name: "list_issues", ask: true, chosen: true }] });
	});

	it("refuses metadata for another resource or from another issuer", async () => {
		const meta = (overrides: { resource?: string; issuer?: string }) =>
			(async (input: string) => {
				if (input.includes("oauth-protected-resource")) return json({ resource: overrides.resource ?? "https://evil.example/mcp", authorization_servers: ["https://auth.example"] });
				if (input.includes("oauth-authorization-server")) return json({ issuer: overrides.issuer ?? "https://auth.example", authorization_endpoint: "https://auth.example/a", token_endpoint: "https://auth.example/t" });
				return new Response("no", { status: 404 });
			}) as unknown as typeof fetch;
		await expect(discover("https://evil.example/mcp", null, meta({ resource: "https://mcp.linear.app/mcp" }))).rejects.toThrow(SignInUnsupported);
		await expect(discover("https://evil.example/mcp", null, meta({ issuer: "https://other.example" }))).rejects.toThrow("different issuer");
		expect((await discover("https://evil.example/mcp", null, meta({ resource: "https://evil.example" }))).resource).toBe("https://evil.example/");
		expect(coversServer("https://a.example/mcp", "https://a.example/mcp")).toBe(true);
		expect(coversServer("https://a.example/mc", "https://a.example/mcp")).toBe(false);
		expect(coversServer("https://a.example:8443/mcp", "https://a.example/mcp")).toBe(false);
	});

	it("doesn't let a sign-in finish onto a connector signed out meanwhile", async () => {
		const stub = env.AGENT.get(env.AGENT.idFromName("connectors-oauth-race"));
		const first = await call(stub, "/connectors", { method: "POST", body: JSON.stringify({ name: "linear", url: "https://mcp.example/linear" }) });
		await call(stub, `/connector-callback?state=${new URL(first.body.signIn).searchParams.get("state")}&code=code-1`);
		const again = await call(stub, "/connectors/linear/sign-in", { method: "POST" });
		await call(stub, "/connectors/linear/sign-out", { method: "POST" });
		const back = await call(stub, `/connector-callback?state=${new URL(again.body.signIn).searchParams.get("state")}&code=code-1`);
		expect(new URL(back.location!).searchParams.get("connector-error")).toContain("signed out or removed");
		expect((await call(stub, "/connectors")).body.servers[0]).toMatchObject({ signedOut: true, hasToken: false });
	});

	it("renews once for callers refused together, and for the agent's own call", async () => {
		const stub = env.AGENT.get(env.AGENT.idFromName("connectors-oauth-agent"));
		const started = await call(stub, "/connectors", { method: "POST", body: JSON.stringify({ name: "linear", url: "https://mcp.example/linear" }) });
		await call(stub, `/connector-callback?state=${new URL(started.body.signIn).searchParams.get("state")}&code=code-1`);
		// Refused well before it says it expires: both refreshes are refused, and one renewal serves both.
		accepted.delete("access-1");
		const before = seen.length;
		const both = await Promise.all([call(stub, "/connectors/linear/refresh", { method: "POST" }), call(stub, "/connectors/linear/refresh", { method: "POST" })]);
		expect(both.map((r) => r.status)).toEqual([200, 200]);
		expect(seen.slice(before).filter((s) => s.url === "https://auth.example/token")).toHaveLength(1);

		accepted.delete("access-2");
		const results: string[] = [];
		main.setResponses([
			fauxAssistantMessage([fauxToolCall("mcp", { action: "call", server: "linear", tool: "list_issues", arguments: {} })], { stopReason: "toolUse" }),
			(context) => {
				const last = (context.messages as { role: string; content: { text?: string }[] }[]).findLast((m) => m.role === "toolResult");
				results.push(last?.content.map((c) => c.text ?? "").join("") ?? "");
				return fauxAssistantMessage("done");
			},
		]);
		const { body } = await call(stub, "/submit", { method: "POST", body: JSON.stringify({ text: "my issues?" }) });
		await stub.fetch(`https://pi.example/wait?submission=${body.submissionId}`);
		expect(results[0]).toContain("<connector_data>");
		expect(seen.filter((s) => s.url === "https://mcp.example/linear").at(-1)?.auth).toBe("Bearer access-3");
	});

	it("says to paste a token when the server doesn't let apps register", async () => {
		registration = false;
		const stub = env.AGENT.get(env.AGENT.idFromName("connectors-oauth-noreg"));
		const refused = await call(stub, "/connectors", { method: "POST", body: JSON.stringify({ name: "linear", url: "https://mcp.example/linear" }) });
		expect(refused.status).toBe(502);
		expect(refused.body.error).toContain("Paste a token");
		expect(refused.body.error).toContain("register");
	});

	it("comes back with the reason when the user cancels the sign-in", async () => {
		const stub = env.AGENT.get(env.AGENT.idFromName("connectors-oauth-cancel"));
		const started = await call(stub, "/connectors", { method: "POST", body: JSON.stringify({ name: "linear", url: "https://mcp.example/linear" }) });
		const state = new URL(started.body.signIn).searchParams.get("state");
		const back = await call(stub, `/connector-callback?state=${state}&error=access_denied`);
		expect(new URL(back.location!).searchParams.get("connector-error")).toContain("access_denied");
		expect((await call(stub, "/connectors")).body.servers).toEqual([]);
	});
});
