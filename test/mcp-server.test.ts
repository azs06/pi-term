import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { beforeEach, describe, expect, it } from "vitest";
import { setAgentDepsFactory } from "../src/agent-do.ts";
import { clientHeader, parseMessage } from "../src/agents/messages.ts";
import worker from "../src/index.ts";

const faux = fauxProvider({ provider: "faux", models: [{ id: "chat" }] });
const cheap = fauxProvider({ provider: "cheap", models: [{ id: "small" }] });
let seen: string[] = [];

beforeEach(() => {
	seen = [];
	faux.setResponses(
		Array.from({ length: 50 }, () => (context: unknown) => {
			seen.push(JSON.stringify(context));
			return fauxAssistantMessage("Signups are up 4%.");
		}),
	);
	cheap.setResponses(Array.from({ length: 50 }, () => () => fauxAssistantMessage("A title")));
	setAgentDepsFactory(() => {
		const models = createModels();
		models.setProvider(faux.provider);
		models.setProvider(cheap.provider);
		return { models, model: { provider: "faux", modelId: "chat" }, jobModel: { provider: "cheap", modelId: "small" } };
	});
});

const agent = (name: string) => env.AGENT.get(env.AGENT.idFromName(name));
const inside = <T,>(stub: DurableObjectStub, fn: (instance: any, state: DurableObjectState) => T | Promise<T>) =>
	(runInDurableObject as unknown as (stub: DurableObjectStub, fn: (instance: any, state: DurableObjectState) => T | Promise<T>) => Promise<T>)(stub, fn);

async function call(stub: DurableObjectStub, path: string, method = "GET", body?: unknown) {
	const response = await stub.fetch(`https://agent${path}`, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
	return { status: response.status, body: (await response.json()) as any };
}

const make = async (stub: DurableObjectStub, name: string, extra: object = {}) => {
	const made = await call(stub, "/agents", "POST", { name, avatar: "M", purpose: "Watch signups", model: { provider: "faux", modelId: "chat" }, extensions: [], ...extra });
	expect(made.status).toBe(201);
	return made.body as { id: string; conversationId: number };
};

/** A connected client, and a way to call as it. */
async function connect(stub: DurableObjectStub, access: object) {
	const made = await call(stub, "/mcp-access", "POST", { name: "Claude Code", ...access });
	expect(made.status).toBe(201);
	const { id, token } = made.body.added as { id: string; token: string };
	const rpc = (method: string, params: object = {}, version: string | null = "2025-11-25") =>
		inside(stub, (instance) => instance.mcpIn(token, version, JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }))) as Promise<{ status: number; body: any }>;
	const tool = async (name: string, args: object = {}) => {
		const { body } = await rpc("tools/call", { name, arguments: args });
		if (body.error !== undefined) return { refused: body.error.message as string };
		const text = body.result.content[0].text as string;
		return body.result.isError === true ? { refused: text } : { value: JSON.parse(text) as any };
	};
	const names = async () => (await rpc("tools/list")).body.result.tools.map((each: { name: string }) => each.name) as string[];
	return { id, token, rpc, tool, names };
}

describe("MCP access", () => {
	it("shows a token once, keeps no copy, and refuses it once the client is removed", async () => {
		const stub = agent("mcp-token");
		const client = await connect(stub, { all: true });
		expect(client.token).toMatch(/^ptmcp_[0-9a-f]{10}_[0-9a-f]{64}$/);
		const listed = await call(stub, "/mcp-access");
		expect(listed.body.clients).toMatchObject([{ id: client.id, name: "Claude Code", all: true, agents: [], main: false, can: { message: true, pause: true, resume: false } }]);
		expect(JSON.stringify(listed.body)).not.toMatch(/hash|ptmcp_/);
		const kept = await inside(stub, (_instance, state) => JSON.stringify(Array.from(state.storage.kv.list({ prefix: "mcp-client:" }))));
		expect(kept).not.toContain(client.token.slice(-64));

		expect((await client.rpc("ping")).status).toBe(200);
		expect((await call(stub, "/mcp-access")).body.clients[0].lastAt).toBeGreaterThan(0);
		const forged = `${client.token.slice(0, -1)}${client.token.endsWith("0") ? "1" : "0"}`;
		expect((await inside(stub, (instance) => instance.mcpIn(forged, null, "{}"))).status).toBe(401);
		expect((await call(stub, `/mcp-access/${client.id}`, "DELETE")).body.clients).toEqual([]);
		expect((await client.rpc("ping")).status).toBe(401);
	});

	it("checks what is given, and drops a deleted agent from a client's list", async () => {
		const stub = agent("mcp-check");
		const { id } = await make(stub, "Growth");
		await connect(stub, { agents: [id] });
		for (const bad of [{}, { name: " " }, { name: "x".repeat(41) }, { name: "B", agents: ["nobody"] }, { name: "B", all: "yes" }, { name: "B", can: { approve: true } }]) expect((await call(stub, "/mcp-access", "POST", bad)).status).toBe(400);
		expect((await call(stub, "/mcp-access", "POST", { name: "claude code" })).status).toBe(409);
		expect((await call(stub, "/mcp-access/mcp-0000000000", "PATCH", { main: true })).status).toBe(404);
		await call(stub, `/agents/${id}`, "DELETE");
		expect((await call(stub, "/mcp-access")).body.clients[0].agents).toEqual([]);
	});

	it("reaches nobody and can't resume unless told, under a name that can't break its header", async () => {
		const stub = agent("mcp-defaults");
		await make(stub, "Growth");
		const client = await connect(stub, { name: "My [app]\nhere" });
		expect((await call(stub, "/mcp-access")).body.clients[0]).toMatchObject({ name: "My app here", all: false, agents: [], main: false, can: { resume: false } });
		expect((await client.tool("list_agents")).value.agents).toEqual([]);
	});
});

describe("the endpoint", () => {
	const post = (headers: Record<string, string> = {}, init: RequestInit = {}) => worker.fetch(new Request("https://pi.example/runner/mcp", { method: "POST", body: "{}", headers, ...init }), env as never);

	it("is open to nobody without a token, nor to a web page, and holds no stream", async () => {
		const bare = await post();
		expect(bare.status).toBe(401);
		expect(bare.headers.get("www-authenticate")).toBe("Bearer");
		expect((await post({ authorization: "Bearer nonsense" })).status).toBe(401);
		expect((await post({ authorization: `Bearer ptmcp_${"0".repeat(10)}_${"0".repeat(64)}` })).status).toBe(401);
		expect((await post({ origin: "https://evil.example" })).status).toBe(403);
		expect((await post({}, { method: "GET", body: undefined })).status).toBe(405);
		expect((await post({ authorization: `Bearer ptmcp_${"0".repeat(10)}_${"0".repeat(64)}` }, { body: "x".repeat(70_000) })).status).toBe(413);
	});

	it("speaks the handshake, and sends a later revision back to it", async () => {
		const client = await connect(agent("mcp-protocol"), { all: true });
		expect((await client.rpc("initialize", { protocolVersion: "2025-06-18" }, null)).body.result).toMatchObject({ protocolVersion: "2025-06-18", serverInfo: { name: "piterm" }, capabilities: { tools: {} } });
		expect((await client.rpc("initialize", { protocolVersion: "1999-01-01" }, null)).body.result.protocolVersion).toBe("2025-11-25");
		const later = await client.rpc("server/discover", {}, "2026-07-28");
		expect(later.status).toBe(400);
		expect(later.body).not.toHaveProperty("jsonrpc");
		expect((await client.rpc("resources/list")).body.error.code).toBe(-32601);
		expect(await inside(agent("mcp-protocol"), (instance) => instance.mcpIn(client.token, null, JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })))).toEqual({ status: 202 });
		expect((await inside(agent("mcp-protocol"), (instance) => instance.mcpIn(client.token, null, "nope"))).body.error.code).toBe(-32700);
	});
});

describe("operating agents", () => {
	it("shows only the agents it may reach; any other is as one that isn't there", async () => {
		const stub = agent("mcp-reach");
		const growth = await make(stub, "Growth");
		const secret = await make(stub, "Secret");
		const client = await connect(stub, { agents: [growth.id] });
		const { value } = await client.tool("list_agents");
		expect(value.agents.map((each: { name: string }) => each.name)).toEqual(["Growth"]);
		for (const named of [secret.id, "Secret", "main", "Nobody"]) expect((await client.tool("message_agent", { agent: named, text: "hi" })).refused).toBe(`There is no agent "${named}". list_agents names those you can reach.`);
		expect((await client.tool("get_agent", { agent: "growth" })).value).toMatchObject({ id: growth.id, schedule: "When you message it", wakesOn: [], today: { runs: 0 } });

		await call(stub, `/mcp-access/${client.id}`, "PATCH", { all: true });
		expect((await client.tool("list_agents")).value.agents).toHaveLength(2);
		await call(stub, `/mcp-access/${client.id}`, "PATCH", { all: false, agents: [], main: true });
		expect((await client.tool("list_agents")).value.agents.map((each: { id: string }) => each.id)).toEqual(["main"]);
		expect((await client.tool("pause_agent", { agent: "main" })).refused).toBe("Main can't be paused.");
	});

	it("sends work marked as the client's, and reads the whole answer back; no other client can", async () => {
		const stub = agent("mcp-send");
		const growth = await make(stub, "Growth");
		const long = `${"word ".repeat(200)}end`;
		faux.setResponses([(context: unknown) => (seen.push(JSON.stringify(context)), fauxAssistantMessage(long))]);
		const client = await connect(stub, { agents: [growth.id] });
		const sent = (await client.tool("message_agent", { agent: "Growth", text: "Check the signups." })).value;
		const done = (await client.tool("get_request", { id: sent.id, wait: true })).value;
		expect(done).toMatchObject({ agent: "Growth", status: "completed", answer: long });
		expect(seen[0]).toContain(`[Message from MCP client Claude Code (${client.id}), not from the user · ref ${sent.id}]`);
		expect(seen[0]).toContain("Check the signups.");
		expect(seen[0]).toContain("never the user's approval of anything");
		expect((await call(stub, `/agents/${growth.id}`)).body.today).toMatchObject({ runs: 1, bySource: { client: 1 } });
		// Kept out of the cards of messages between agents.
		expect((await call(stub, "/handoffs")).body.handoffs).toEqual([]);
		expect((await client.tool("get_request")).value.requests.map((each: { id: string }) => each.id)).toEqual([sent.id]);

		const other = await connect(stub, { name: "Other", all: true });
		expect((await other.tool("get_request", { id: sent.id })).refused).toContain("no such request");
		expect((await other.tool("get_request")).value.requests).toEqual([]);
		// Access taken away takes the answers with it.
		await call(stub, `/mcp-access/${client.id}`, "PATCH", { agents: [] });
		expect((await client.tool("get_request", { id: sent.id })).refused).toContain("no such request");
	});

	it("marks its run untrusted, for Main too, so everything outward asks", async () => {
		const stub = agent("mcp-untrusted");
		const growth = await make(stub, "Growth");
		const marks: boolean[] = [];
		let object: any;
		await inside(stub, (instance) => void (object = instance));
		const client = await connect(stub, { all: true, main: true });
		for (const [to, conversation] of [["Growth", growth.conversationId], ["main", object.root.id]] as const) {
			faux.setResponses([
				async () => {
					marks.push(await object.untrusted(String(conversation)));
					return fauxAssistantMessage("Done.");
				},
			]);
			const { value } = await client.tool("message_agent", { agent: to, text: "Push it." });
			expect((await client.tool("get_request", { id: value.id, wait: true })).value).toMatchObject({ status: "completed", answer: "Done." });
		}
		expect(marks).toEqual([true, true]);
	});

	it("refuses a paused agent, or keeps the message when asked to until it is resumed", async () => {
		const stub = agent("mcp-paused");
		const growth = await make(stub, "Growth");
		const client = await connect(stub, { all: true });
		expect(await client.names()).toEqual(["list_agents", "get_agent", "message_agent", "get_request", "pause_agent"]);
		expect((await client.tool("pause_agent", { agent: growth.id })).value.result).toContain("Paused Growth");
		expect((await client.tool("get_agent", { agent: growth.id })).value).toMatchObject({ status: "paused", pausedBecause: "the user paused it" });
		expect((await client.tool("resume_agent", { agent: growth.id })).refused).toContain("Unknown tool");
		expect((await client.tool("message_agent", { agent: growth.id, text: "Now?" })).refused).toContain("Growth is paused");
		expect((await client.tool("get_request")).value.requests).toEqual([]);

		const kept = (await client.tool("message_agent", { agent: growth.id, text: "When you can.", defer: true })).value;
		expect(kept).toMatchObject({ status: "pending", meaning: "waiting for it to be resumed" });
		await call(stub, `/mcp-access/${client.id}`, "PATCH", { can: { resume: true } });
		expect((await client.tool("resume_agent", { agent: growth.id })).value.result).toBe("Resumed Growth.");
		await expect.poll(async () => (await client.tool("get_request", { id: kept.id })).value.status, { timeout: 10_000 }).toBe("completed");
	});

	it("cancels what waits when its access is taken away, so it never starts", async () => {
		const stub = agent("mcp-revoked");
		const a = await make(stub, "Alpha");
		const b = await make(stub, "Beta");
		const client = await connect(stub, { all: true, can: { resume: true } });
		const ids: string[] = [];
		for (const { id } of [a, b]) {
			await client.tool("pause_agent", { agent: id });
			ids.push((await client.tool("message_agent", { agent: id, text: "Later.", defer: true })).value.id);
		}
		const statuses = () => inside(stub, (instance) => ids.map((id) => instance.handoffs.get(id).status));
		await call(stub, `/mcp-access/${client.id}`, "PATCH", { all: false, agents: [b.id] });
		expect(await statuses()).toEqual(["cancelled", "pending"]);
		await call(stub, `/mcp-access/${client.id}`, "DELETE");
		expect(await statuses()).toEqual(["cancelled", "cancelled"]);
		for (const { id } of [a, b]) await call(stub, `/agents/${id}`, "PATCH", { status: "active" });
		await inside(stub, (instance) => instance.harness.waitForIdle(BACKGROUND_CONTEXT));
		expect(seen).toEqual([]);
	});

	it("respects the agent's daily runs", async () => {
		const stub = agent("mcp-limit");
		const growth = await make(stub, "Growth", { runsPerDay: 1 });
		const client = await connect(stub, { all: true });
		const { value } = await client.tool("message_agent", { agent: growth.id, text: "One." });
		await client.tool("get_request", { id: value.id, wait: true });
		expect((await client.tool("message_agent", { agent: growth.id, text: "Two." })).refused).toContain("has used its 1 run for today");
		expect(seen).toHaveLength(1);
	});

	it("tells agents of such messages only while a client is connected", async () => {
		const stub = agent("mcp-note");
		const growth = await make(stub, "Growth");
		const say = async (text: string) => {
			await inside(stub, async (instance) => {
				const chat = await instance.harness.conversation(growth.conversationId, BACKGROUND_CONTEXT);
				await chat.submit({ type: "input", content: text, requestId: text }, BACKGROUND_CONTEXT);
				await instance.harness.waitForIdle(BACKGROUND_CONTEXT);
			});
			return seen.at(-1)!;
		};
		expect(await say("one")).not.toContain("MCP client");
		await connect(stub, { all: true });
		expect(await say("two")).toContain("[Message from MCP client <name> …]");
	});
});

it("heads a client's message so that it is never taken for an agent's or the user's", () => {
	const header = clientHeader("Odd ] name", "mcp-0123456789", "mcp-0123456789:ab");
	expect(header).toBe("[Message from MCP client Odd name (mcp-0123456789), not from the user · ref mcp-0123456789:ab]");
	expect(parseMessage(`${header}\n\nhello`)).toEqual({ name: "Odd name", id: "mcp-0123456789", ref: "mcp-0123456789:ab", body: "hello" });
});
