import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { beforeEach, describe, expect, it } from "vitest";
import { setAgentDepsFactory } from "../src/agent-do.ts";
import { serverProblem } from "../src/mcp/client.ts";
import { mcpSkipsApproval, setAskOverride } from "../src/mcp/extension.ts";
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
			// Another key, or the blob moved to another name, opens nothing.
			expect(await new Connectors(state.storage.kv, "another key").secret("cal")).toBeUndefined();
			const [stored] = store.list();
			state.storage.kv.put("connectors", [stored, { ...stored, name: "mail" }]);
			expect(await store.secret("mail")).toBeUndefined();
			await store.setSecret("cal", { kind: "token", token: "secret-456" });
			expect(await store.secret("cal")).toEqual({ kind: "token", token: "secret-456" });
			expect(store.get("cal")?.revision).toBe(2);
			await expect(store.add("cal", "https://x.example", undefined)).rejects.toThrow("already exists");
			expect(store.remove("cal")).toBe(true);
			expect(store.get("cal")).toBeUndefined();
			// Without a key, a server can still be added without a credential.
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

		// Added again: the earlier choice doesn't carry over.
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
