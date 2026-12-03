import { abortAllDurableObjects, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { beforeEach, describe, expect, it } from "vitest";
import { AgentDoc, LiveDoc } from "@earendil-works/pi-durable";
import { DEFAULT_RUNNER, setAgentDepsFactory } from "../src/agent-do.ts";
import { AGENT_EXTENSIONS, AGENT_REQUESTS_KEY, agentExtensionNames } from "../src/agents/agents.ts";
import { PLUGINS } from "../src/plugins/registry.ts";
import type { ServerToClient } from "../src/clients.ts";
import { PURGE_PENDING_KEY } from "../src/conversations/conversations.ts";
import { REMINDERS_KEY } from "../src/reminders/reminders.ts";

// Dedicated agents, server side (docs/threads.md §18, PR 5): the record, its conversation, the routes, and delete.

const faux = fauxProvider({ provider: "faux", models: [{ id: "chat" }, { id: "other" }] });
/** The job model, which names threads; its own provider, so its answers never mix with the chat's. */
const titler = fauxProvider({ provider: "titler", models: [{ id: "haiku" }] });

beforeEach(() => {
	faux.setResponses([]);
	titler.setResponses([]);
	setAgentDepsFactory(() => {
		const models = createModels();
		models.setProvider(faux.provider);
		models.setProvider(titler.provider);
		return { models, model: { provider: "faux", modelId: "chat" }, jobModel: { provider: "titler", modelId: "haiku" } };
	});
});

const agent = (name: string) => env.AGENT.get(env.AGENT.idFromName(name));
const inside = runInDurableObject as unknown as <T>(stub: DurableObjectStub, fn: (instance: any, state: DurableObjectState) => T | Promise<T>) => Promise<T>;

async function call(stub: DurableObjectStub, path: string, method = "GET", body?: unknown) {
	const response = await stub.fetch(`https://agent${path}`, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
	return { status: response.status, body: (await response.json()) as any };
}

const settle = (stub: DurableObjectStub) =>
	inside(stub, async (instance) => {
		for (let i = 0; i < 3; i++) {
			await instance.harness.waitForIdle(BACKGROUND_CONTEXT);
			await instance.threads.settled();
			await new Promise((resolve) => setTimeout(resolve, 30));
		}
	});

async function ask(stub: DurableObjectStub, id: number | undefined, text: string) {
	const submitted = await call(stub, `/submit${id === undefined ? "" : `?conversation=${id}`}`, "POST", { text });
	expect(submitted.status).toBe(200);
	expect((await call(stub, `/wait?submission=${submitted.body.submissionId}`)).body.status).toBe("done");
	await settle(stub);
}

const scout = { name: "Reddit scout", avatar: "🔭", purpose: "Find app ideas on r/SideProject", model: { provider: "faux", modelId: "chat" }, extensions: ["web", "reminders"] };

/** The extension names a conversation's stored agent selects. */
const selected = (stub: DurableObjectStub, conversationId: number) =>
	inside(stub, async (instance) => (await instance.harness.snapshot(AgentDoc, conversationId, BACKGROUND_CONTEXT)) as { extensions?: string[]; tools?: string[]; model?: { provider: string; modelId: string } });

async function openClient(stub: DurableObjectStub) {
	const response = await stub.fetch("https://agent/client", { headers: { upgrade: "websocket" } });
	const socket = response.webSocket!;
	socket.accept();
	const received: ServerToClient[] = [];
	socket.addEventListener("message", (event) => received.push(JSON.parse(event.data as string) as ServerToClient));
	const next = async (match: (m: ServerToClient) => boolean) => {
		for (let i = 0; i < 200; i++) {
			const found = received.find(match);
			if (found) return found;
			await new Promise((resolve) => setTimeout(resolve, 10));
		}
		throw new Error("no such frame");
	};
	return { socket, received, next, send: (message: unknown) => socket.send(JSON.stringify(message)) };
}

describe("creating and editing agents", () => {
	it("makes an agent with its own conversation, model and tools; lists, reads, edits and deletes it", async () => {
		const stub = agent("agents-crud");
		const made = await call(stub, "/agents", "POST", scout);
		expect(made.status).toBe(201);
		expect(made.body).toMatchObject({
			name: "Reddit scout",
			avatar: "🔭",
			purpose: "Find app ideas on r/SideProject",
			model: { provider: "faux", modelId: "chat" },
			extensions: ["web", "reminders"],
			// The form's defaults (§18.15, 7).
			dailyUsd: 0.5,
			runsPerDay: 24,
			whenMacSleeps: "fallback",
			shareUserMd: true,
			status: "active",
			createdBy: "user",
			rev: 1,
			appliedRev: 1,
		});
		expect(made.body.id).toMatch(/^[a-z0-9]{5}$/);
		const { id, conversationId } = made.body;

		// Its conversation is an agent's in the index, titled with its name, and has the extensions it chose (plus every chat's).
		expect(await inside(stub, (instance) => instance.conversations.row(conversationId))).toMatchObject({ kind: "agent", agentId: id, title: "Reddit scout", titleAuto: false });
		const stored = await selected(stub, conversationId);
		expect(stored.model).toEqual({ provider: "faux", modelId: "chat" });
		expect(stored.extensions).toEqual(expect.arrayContaining(["web", "reminders", "usage", "standing-instructions", "skills", "thread-reactions"]));
		for (const absent of ["coding-tools", "machine", "screenshot", "helpers", "memory", "schedule", "project", "email", "codemode", "job-run"]) expect(stored.extensions).not.toContain(absent);
		expect(stored.tools).toBeUndefined();

		expect((await call(stub, "/agents")).body.agents.map((a: any) => a.id)).toEqual([id]);
		expect((await call(stub, `/agents/${id}`)).body).toMatchObject({ id, name: "Reddit scout" });
		// Not a thread: the thread list never shows it.
		expect((await call(stub, "/conversations")).body.conversations).toEqual([]);

		// An edit bumps rev and is configured at once: files and shell bring what runs on a machine; a tool allowlist narrows.
		const edited = await call(stub, `/agents/${id}`, "PATCH", { name: "Idea scout", extensions: ["web", "coding-tools"], tools: ["web_search", "bash"], model: { provider: "faux", modelId: "other" }, dailyUsd: 2 });
		expect(edited.status).toBe(200);
		expect(edited.body).toMatchObject({ name: "Idea scout", extensions: ["web", "coding-tools"], tools: ["web_search", "bash"], model: { provider: "faux", modelId: "other" }, dailyUsd: 2, rev: 2, appliedRev: 2 });
		const after = await selected(stub, conversationId);
		expect(after.model).toEqual({ provider: "faux", modelId: "other" });
		expect(after.extensions).toEqual(expect.arrayContaining(["coding-tools", "machine", "web"]));
		expect(after.extensions).not.toContain("reminders");
		// The allowlist keeps what came with the choice (every chat's tools too), and only the named tools of the chosen ones.
		expect(after.tools).toEqual(expect.arrayContaining(["web_search", "bash"]));
		expect(after.tools).not.toContain("web_fetch");
		expect(after.tools).not.toContain("read");
		expect(await inside(stub, (instance) => instance.conversations.row(conversationId).title)).toBe("Idea scout");
		// Dropping the allowlist clears the stored one.
		await call(stub, `/agents/${id}`, "PATCH", { tools: null });
		expect((await selected(stub, conversationId)).tools).toBeUndefined();

		// Its chat is renamed and deleted with its record, never through the thread routes.
		expect((await call(stub, `/conversations/${conversationId}`, "PATCH", { title: "Sneaky" })).status).toBe(400);
		expect((await call(stub, `/conversations/${conversationId}`, "DELETE")).status).toBe(400);
		expect((await call(stub, `/agents/${id}`)).body).toMatchObject({ name: "Idea scout" });

		expect((await call(stub, `/agents/${id}`, "DELETE")).body).toEqual({ deleted: true });
		expect((await call(stub, `/agents/${id}`)).status).toBe(404);
		expect((await call(stub, "/agents")).body.agents).toEqual([]);
		expect((await call(stub, `/submit?conversation=${conversationId}`, "POST", { text: "Still there?" })).status).toBe(404);
		expect((await call(stub, "/agents/nobody", "DELETE")).status).toBe(404);
	});

	it("takes a schedule and gate checked as a job's are, keeps the gate across an edit of the time, and removes both with null", async () => {
		const stub = agent("agents-schedule");
		const refused = async (body: unknown, message: RegExp, path = "/agents", method = "POST") => {
			const { status, body: answer } = await call(stub, path, method, body);
			expect(status, JSON.stringify(answer)).toBe(400);
			expect(answer.error).toMatch(message);
		};
		await refused({ ...scout, schedule: { every: 30 } }, /schedule.every \(minutes\) must be a whole number of at least 60 for a schedule without a gate/);
		await refused({ ...scout, schedule: { every: 5 }, gate: { url: "https://a.example" } }, /at least 15/);
		await refused({ ...scout, schedule: { every: 60, daily: "09:00" } }, /exactly one of every and daily/);
		await refused({ ...scout, schedule: { daily: "25:00" } }, /schedule.daily must be a 24-hour time/);
		await refused({ ...scout, schedule: { daily: "09:00", days: [] } }, /at least one weekday/);
		await refused({ ...scout, schedule: "hourly" }, /schedule must be/);
		await refused({ ...scout, gate: { url: "https://a.example" } }, /a gate needs a schedule/);
		await refused({ ...scout, schedule: { every: 60 }, gate: { url: "file:///etc/passwd" } }, /gate.url must be an http/);
		await refused({ ...scout, schedule: { every: 60 }, gate: { github: "/repos/a/b" } }, /GitHub access is not set up/);
		await refused({ ...scout, schedule: { every: 60 }, gate: { url: "https://a.example", github: "/x" } }, /gate must be/);
		expect((await call(stub, "/agents")).body.agents).toEqual([]);

		const made = (await call(stub, "/agents", "POST", { ...scout, schedule: { daily: "07:30", days: [1, 2, 3, 4, 5] }, gate: { url: "https://a.example/new" } })).body;
		expect(made).toMatchObject({ schedule: { daily: "07:30", days: [1, 2, 3, 4, 5] }, gate: { url: "https://a.example/new" }, scheduleText: "Daily at 07:30 (Mon, Tue, Wed, Thu, Fri), when https://a.example/new changes", checking: false, lastRun: null });
		expect(made.nextAt).toBeGreaterThan(Date.now());
		// One job an agent, confirmed, kept out of /jobs.
		expect(await inside(stub, (instance) => instance.jobs.list().map((job: any) => ({ agentId: job.agentId, status: job.status, createdBy: job.createdBy })))).toEqual([{ agentId: made.id, status: "active", createdBy: "user" }]);
		expect((await call(stub, "/jobs")).body.jobs).toEqual([]);
		// The time changed, the gate kept (daily times, so no check is due, and no page read, while this runs); a gate
		// removed from a 15-minute schedule is refused; then the gate removed with a slower one.
		const edited = (await call(stub, `/agents/${made.id}`, "PATCH", { schedule: { daily: "06:00" } })).body;
		expect(edited).toMatchObject({ schedule: { daily: "06:00" }, gate: { url: "https://a.example/new" } });
		await refused({ schedule: { every: 15 }, gate: null }, /at least 60/, `/agents/${made.id}`, "PATCH");
		const slower = await inside(stub, async (instance) => {
			// Stored as the edit would, without its immediate first check.
			await instance.editAgent(made.id, { schedule: { daily: "12:00" }, gate: null });
			const job = instance.jobs.ofAgent(made.id);
			instance.jobs.scheduleAgent(made.id, "Reddit scout", { every: 120 }, undefined);
			instance.ctx.storage.kv.put(`job:${job.id}`, { ...instance.jobs.ofAgent(made.id), nextAt: Date.now() + 3_600_000 });
		});
		expect(slower).toBeUndefined();
		expect((await call(stub, `/agents/${made.id}`)).body).toMatchObject({ schedule: { every: 120 }, gate: null, scheduleText: "Every 2 h" });
		// The list and a summary row show it too.
		expect((await call(stub, "/agents")).body.agents[0]).toMatchObject({ schedule: { every: 120 }, scheduleText: "Every 2 h" });
		const row = await inside(stub, (instance) => instance.agentSummary(made.conversationId));
		expect(row.agent).toMatchObject({ schedule: { every: 120 }, gate: null, scheduleText: "Every 2 h" });
		expect((await call(stub, `/agents/${made.id}`, "PATCH", { schedule: null })).body).toMatchObject({ schedule: null, gate: null, nextAt: null, scheduleText: "When you message it" });
		expect(await inside(stub, (instance) => instance.jobs.list().length)).toBe(0);
		// The schedule tool can't touch an agent's.
		const again = (await call(stub, `/agents/${made.id}`, "PATCH", { schedule: { daily: "09:00" } })).body;
		const job = await inside(stub, (instance) => instance.jobs.ofAgent(made.id).id);
		expect((await call(stub, `/jobs/${job}/pause`, "POST")).status).toBe(404);
		expect((await call(stub, `/jobs/${job}`, "DELETE")).status).toBe(404);
		expect(again.schedule).toEqual({ daily: "09:00" });
	});

	it("refuses unknown models, extensions, tools and connectors, limits over the ceilings, and fields of later PRs", async () => {
		const stub = agent("agents-validation");
		const refused = async (body: unknown, message: RegExp) => {
			const { status, body: answer } = await call(stub, "/agents", "POST", body);
			expect(status).toBe(400);
			expect(answer.error).toMatch(message);
		};
		await refused({ ...scout, model: { provider: "faux", modelId: "nope" } }, /not available/);
		await refused({ ...scout, model: "faux/chat" }, /model must be/);
		await refused({ ...scout, extensions: ["web", "memory"] }, /unknown extension memory/);
		await refused({ ...scout, extensions: ["schedule"] }, /unknown extension schedule/);
		await refused({ ...scout, extensions: undefined }, /extensions/);
		await refused({ ...scout, tools: ["bash"] }, /tool bash isn't in the chosen extensions/);
		await refused({ ...scout, connectors: ["gmail"] }, /unknown connector gmail/);
		await refused({ ...scout, dailyUsd: 5.01 }, /at most 5/);
		await refused({ ...scout, dailyUsd: -1 }, /dailyUsd/);
		await refused({ ...scout, runsPerDay: 201 }, /at most 200/);
		await refused({ ...scout, runsPerDay: 1.5 }, /whole number/);
		await refused({ ...scout, name: " " }, /needs a name/);
		await refused({ ...scout, name: "main" }, /Main is taken/);
		await refused({ ...scout, purpose: undefined }, /purpose/);
		await refused({ ...scout, avatar: "ABC" }, /avatar/);
		await refused({ ...scout, thinkingLevel: "loud" }, /thinking level/);
		await refused({ ...scout, whenMacSleeps: "sleep" }, /whenMacSleeps/);
		await refused({ ...scout, schedule: { every: "2h" } }, /schedule/);
		await refused({ ...scout, briefFromMain: "yes" }, /briefFromMain/);
		// An extension of the menu this deployment hasn't set up is refused too.
		const missing = await inside(stub, (instance) => AGENT_EXTENSIONS.filter((name) => !instance.agentOffer.extensions.has(name)));
		if (missing.length > 0) await refused({ ...scout, extensions: [missing[0]] }, /isn't set up/);
		expect((await call(stub, "/agents")).body.agents).toEqual([]);

		// At the ceilings is allowed; a name another agent has (any case) is not.
		const made = await call(stub, "/agents", "POST", { ...scout, dailyUsd: 5, runsPerDay: 200, thinkingLevel: "low", avatar: "RS" });
		expect(made.body).toMatchObject({ dailyUsd: 5, runsPerDay: 200, thinkingLevel: "low", avatar: "RS" });
		await refused({ ...scout, name: "reddit SCOUT" }, /already an agent named/);
		// A PATCH is checked the same way, against the record as it would become.
		const patch = (body: unknown) => call(stub, `/agents/${made.body.id}`, "PATCH", body);
		expect((await patch({ runsPerDay: 500 })).status).toBe(400);
		expect((await patch({ tools: ["web_search"] })).status).toBe(200);
		expect((await patch({ extensions: ["reminders"] })).body.error).toMatch(/tool web_search isn't in the chosen extensions/);
		expect((await call(stub, `/agents/${made.body.id}`)).body).toMatchObject({ runsPerDay: 200, extensions: ["web", "reminders"], rev: 2 });
	});
});

describe("requestId dedupe", () => {
	it("makes one agent per requestId, over POST and WS, concurrently or sent again", async () => {
		const stub = agent("agents-dedupe");
		const [a, b] = await Promise.all([call(stub, "/agents", "POST", { ...scout, requestId: "r1" }), call(stub, "/agents", "POST", { ...scout, requestId: "r1" })]);
		expect(a.body.id).toBe(b.body.id);
		expect((await call(stub, "/agents", "POST", { ...scout, requestId: "r1" })).body.id).toBe(a.body.id);

		const client = await openClient(stub);
		await client.next((m) => m.type === "snapshot");
		client.send({ type: "create-agent", requestId: "r2", ...scout, name: "Inbox manager", purpose: "Keep my inbox at zero" });
		const first = (await client.next((m) => m.type === "agent_created" && m.requestId === "r2")) as Extract<ServerToClient, { type: "agent_created" }>;
		expect(first.agent).toMatchObject({ name: "Inbox manager" });
		// Sent again (a reconnect) it answers with the same agent; one that the POST made too.
		client.received.length = 0;
		client.send({ type: "create-agent", requestId: "r2", ...scout, name: "Inbox manager", purpose: "Keep my inbox at zero" });
		client.send({ type: "create-agent", requestId: "r1", ...scout });
		const again = (await client.next((m) => m.type === "agent_created" && m.requestId === "r2")) as Extract<ServerToClient, { type: "agent_created" }>;
		const viaPost = (await client.next((m) => m.type === "agent_created" && m.requestId === "r1")) as Extract<ServerToClient, { type: "agent_created" }>;
		expect(again.agent.id).toBe(first.agent.id);
		expect(viaPost.agent.id).toBe(a.body.id);
		// A refused one is an error frame, with its requestId.
		client.send({ type: "create-agent", requestId: "r3", ...scout, name: "Bad", model: { provider: "faux", modelId: "nope" } });
		expect(await client.next((m) => m.type === "error" && m.requestId === "r3")).toMatchObject({ message: expect.stringMatching(/not available/) });
		client.socket.close();

		expect((await call(stub, "/agents")).body.agents).toHaveLength(2);
		expect(Object.keys(await inside(stub, (_instance, state) => state.storage.kv.get(AGENT_REQUESTS_KEY) as object))).toEqual(["r1", "r2"]);
		// A requestId whose agent was deleted since makes no other, and says so.
		await call(stub, `/agents/${a.body.id}`, "DELETE");
		const late = await call(stub, "/agents", "POST", { ...scout, requestId: "r1" });
		expect(late.status).toBe(400);
		expect(late.body.error).toMatch(/was deleted/);
	});
});

describe("the startup re-apply", () => {
	it("configures again an edit cut short, drops an extension this build lacks, and pauses an agent whose model is gone", { timeout: 60_000 }, async () => {
		let stub = agent("agents-reapply");
		const cut = (await call(stub, "/agents", "POST", scout)).body;
		const renamed = (await call(stub, "/agents", "POST", { ...scout, name: "Renamed" })).body;
		const orphan = (await call(stub, "/agents", "POST", { ...scout, name: "Orphan", thinkingLevel: "high" })).body;
		await inside(stub, (instance, state) => {
			// An edit stored, its configure never done (a restart in between).
			instance.agents.update(cut.id, { ...instance.agents.get(cut.id), extensions: ["web"], model: { provider: "faux", modelId: "other" }, tools: undefined, connectors: undefined, thinkingLevel: undefined, pausedReason: undefined });
			// An extension a later build renamed, applied already.
			state.storage.sql.exec("UPDATE pt_agents SET extensions = ? WHERE id = ?", JSON.stringify(["web", "reminders", "gone-tool"]), renamed.id);
			// A model that left the registry.
			state.storage.sql.exec("UPDATE pt_agents SET model = 'faux/retired' WHERE id = ?", orphan.id);
		});
		expect((await selected(stub, cut.conversationId)).extensions).toContain("reminders");
		await abortAllDurableObjects();
		stub = agent("agents-reapply");

		const agents = Object.fromEntries((await call(stub, "/agents")).body.agents.map((a: any) => [a.id, a]));
		expect(agents[cut.id]).toMatchObject({ rev: 2, appliedRev: 2, extensions: ["web"] });
		const cutNow = await selected(stub, cut.conversationId);
		expect(cutNow.model).toEqual({ provider: "faux", modelId: "other" });
		expect(cutNow.extensions).toContain("web");
		expect(cutNow.extensions).not.toContain("reminders");

		expect(agents[renamed.id]).toMatchObject({ extensions: ["web", "reminders"], rev: 2, appliedRev: 2, status: "active" });
		expect((await selected(stub, renamed.conversationId)).extensions).toEqual(expect.arrayContaining(["web", "reminders"]));

		expect(agents[orphan.id]).toMatchObject({ model: { provider: "faux", modelId: "chat" }, status: "paused", pausedReason: "failures", appliedRev: 2 });
		expect(agents[orphan.id].thinkingLevel).toBeUndefined();
		expect((await selected(stub, orphan.conversationId)).model).toEqual({ provider: "faux", modelId: "chat" });
		// Still usable by the user.
		faux.setResponses([fauxAssistantMessage("Back on the default model.")]);
		await ask(stub, orphan.conversationId, "Are you there?");
		expect(JSON.stringify((await call(stub, `/context?conversation=${orphan.conversationId}`)).body)).toContain("Back on the default model.");

		// Nothing to do on the next start: nothing is configured again.
		await abortAllDurableObjects();
		stub = agent("agents-reapply");
		expect((await call(stub, `/agents/${cut.id}`)).body).toMatchObject({ rev: 2, appliedRev: 2 });
	});

	it("still takes edits after a deploy drops an extension whose tool the allowlist names", { timeout: 60_000 }, async () => {
		let stub = agent("agents-stale-tool");
		const made = (await call(stub, "/agents", "POST", { ...scout, tools: ["web_search", "remind"] })).body;
		expect(made.tools).toEqual(["web_search", "remind"]);
		await inside(stub, (_instance, state) => state.storage.sql.exec("UPDATE pt_agents SET extensions = ? WHERE id = ?", JSON.stringify(["web", "renamed-reminders"]), made.id));
		await abortAllDurableObjects();
		stub = agent("agents-stale-tool");
		expect((await call(stub, `/agents/${made.id}`)).body.extensions).toEqual(["web"]);
		expect((await call(stub, `/agents/${made.id}`, "PATCH", { paused: true })).status).toBe(200);
		expect((await selected(stub, made.conversationId)).tools).toEqual(expect.arrayContaining(["web_search"]));
	});

	it("keeps a model changed from the conversation's pill across an edit and a restart", { timeout: 60_000 }, async () => {
		let stub = agent("agents-pill");
		const made = (await call(stub, "/agents", "POST", scout)).body;
		await call(stub, `/configure?conversation=${made.conversationId}`, "POST", { model: { provider: "faux", modelId: "other" } });
		const followed = (await call(stub, `/agents/${made.id}`)).body;
		expect(followed.model).toEqual({ provider: "faux", modelId: "other" });
		// A thinking level nobody chose stays unset.
		expect(followed.thinkingLevel).toBeUndefined();
		await call(stub, `/agents/${made.id}`, "PATCH", { purpose: "Find better ideas" });
		await abortAllDurableObjects();
		stub = agent("agents-pill");
		expect((await selected(stub, made.conversationId)).model).toEqual({ provider: "faux", modelId: "other" });
	});
});

describe("agents in the sidebar's rows", () => {
	it("sends an agent's row in summaries after the main chat's and the threads', with its name, avatar, last message, busy and paused state", async () => {
		const stub = agent("agents-summaries");
		const thread = (await call(stub, "/conversations", "POST", { kind: "thread" })).body;
		const made = (await call(stub, "/agents", "POST", scout)).body;
		faux.setResponses([fauxAssistantMessage("Three ideas today.")]);
		await ask(stub, made.conversationId, "Anything new?");

		const rows = await inside(stub, (instance) => instance.summaries());
		expect(rows.map((r: any) => [r.kind, r.id])).toEqual([
			["main", 1],
			["thread", thread.id],
			["agent", made.conversationId],
		]);
		expect(rows[2]).toMatchObject({
			kind: "agent",
			title: "Reddit scout",
			busy: false,
			last: { text: "Three ideas today.", from: "assistant" },
			agent: { id: made.id, name: "Reddit scout", avatar: "🔭", paused: false },
		});
		expect(rows[2].agent.pausedReason).toBeUndefined();

		// Paused, and on a live client: the frame says so.
		const client = await openClient(stub);
		await client.next((m) => m.type === "summaries");
		client.received.length = 0;
		await call(stub, `/agents/${made.id}`, "PATCH", { paused: true });
		const frame = (await client.next((m) => m.type === "summaries" && m.list.some((r) => r.agent?.paused === true))) as Extract<ServerToClient, { type: "summaries" }>;
		expect(frame.list.find((r) => r.kind === "agent")?.agent).toMatchObject({ paused: true, pausedReason: "user" });
		// An agent's chat opens like a thread's, and says which agent.
		client.send({ type: "open", conversation: made.conversationId, requestId: "o1" });
		expect(await client.next((m) => m.type === "opened" && m.requestId === "o1")).toMatchObject({ conversationId: made.conversationId, kind: "agent", title: "Reddit scout", agentId: made.id });
		client.socket.close();
	});
});

describe("pause", () => {
	it("pauses and resumes, kept across a restart; the user can still chat with a paused agent", { timeout: 60_000 }, async () => {
		let stub = agent("agents-pause");
		const made = (await call(stub, "/agents", "POST", scout)).body;
		expect((await call(stub, "/agents", "POST", { ...scout, name: "Other", paused: true })).status).toBe(400);
		expect((await call(stub, `/agents/${made.id}`, "PATCH", { paused: "yes" })).status).toBe(400);
		expect((await call(stub, `/agents/${made.id}`, "PATCH", { paused: true })).body).toMatchObject({ status: "paused", pausedReason: "user", rev: 2 });
		await abortAllDurableObjects();
		stub = agent("agents-pause");
		expect((await call(stub, `/agents/${made.id}`)).body).toMatchObject({ status: "paused", pausedReason: "user" });
		faux.setResponses([fauxAssistantMessage("Paused, but here.")]);
		await ask(stub, made.conversationId, "Hello?");
		expect(JSON.stringify((await call(stub, `/context?conversation=${made.conversationId}`)).body)).toContain("Paused, but here.");
		const resumed = (await call(stub, `/agents/${made.id}`, "PATCH", { paused: false })).body;
		expect(resumed).toMatchObject({ status: "active" });
		expect(resumed.pausedReason).toBeUndefined();
	});
});

describe("delete", () => {
	it("cancels what the agent set and its approvals, hides it at once, and purges its conversation and record at the next start", { timeout: 60_000 }, async () => {
		let stub = agent("agents-delete");
		const made = (await call(stub, "/agents", "POST", scout)).body;
		const kept = (await call(stub, "/agents", "POST", { ...scout, name: "Kept" })).body;
		const cid = made.conversationId;
		faux.setResponses([fauxAssistantMessage("Noted.")]);
		await ask(stub, cid, "Remember the scout's secret word: periwinkle.");
		await inside(stub, async (instance, state) => {
			await instance.reminders.add("Scout's reminder", Date.now() + 3_600_000, cid);
			await instance.reminders.add("Kept's reminder", Date.now() + 3_600_000, kept.conversationId);
			state.storage.kv.put("approval:agent-1", { id: "agent-1", what: "Push", detail: "git push origin main", conversationId: String(cid), at: Date.now() });
			state.storage.kv.put("approval:kept-1", { id: "kept-1", what: "Push", detail: "git push origin main", conversationId: String(kept.conversationId), at: Date.now() });
		});

		expect((await call(stub, `/agents/${made.id}`, "DELETE")).status).toBe(200);
		const now = await inside(stub, async (instance, state) => ({
			reminders: instance.reminders.list().map((r: any) => r.text),
			pending: instance.approvals.pending().map((a: any) => a.id),
			purge: state.storage.kv.get(PURGE_PENDING_KEY),
			record: instance.agents.get(made.id),
			rows: (await instance.summaries()).map((r: any) => r.id),
			found: instance.conversations.search("periwinkle"),
		}));
		expect(now.reminders).toEqual(["Kept's reminder"]);
		expect(now.pending).toEqual(["kept-1"]);
		expect(now.purge).toContain(cid);
		expect(now.record.deletedAt).toBeGreaterThan(0);
		expect(now.rows).toEqual([1, kept.conversationId]);
		expect(now.found).toEqual([]);
		// Its name is free again.
		expect((await call(stub, "/agents", "POST", { ...scout, requestId: "again" })).status).toBe(201);

		await abortAllDurableObjects();
		stub = agent("agents-delete");
		const after = await inside(stub, (instance, state) => ({
			agentRow: state.storage.sql.exec("SELECT id FROM pt_agents WHERE id = ?", made.id).toArray(),
			indexRow: state.storage.sql.exec("SELECT id FROM pt_conversations WHERE id = ?", cid).toArray(),
			entries: state.storage.sql.exec("SELECT COUNT(*) AS n FROM entries WHERE conversation_id = ?", cid).one().n,
			corpus: state.storage.sql.exec("SELECT COUNT(*) AS n FROM pt_thread_text WHERE conversation_id = ?", cid).one().n,
			purge: state.storage.kv.get(PURGE_PENDING_KEY),
			reminders: (state.storage.kv.get(REMINDERS_KEY) as any[]).map((r) => r.text),
			kept: instance.agents.live(kept.id)?.name,
		}));
		expect(after).toEqual({ agentRow: [], indexRow: [], entries: 0, corpus: 0, purge: undefined, reminders: ["Kept's reminder"], kept: "Kept" });
	});
});

/** A run left going in `cid`: its model call never answers (the instance stops with it in flight). */
async function hangIn(stub: DurableObjectStub, cid: number) {
	faux.setResponses([() => new Promise(() => {})]);
	expect((await call(stub, `/submit?conversation=${cid}`, "POST", { text: "Go on." })).status).toBe(200);
	for (let i = 0; i < 100 && faux.state.callCount === 0; i++) await new Promise((resolve) => setTimeout(resolve, 10));
	expect(faux.state.callCount).toBeGreaterThan(0);
}

/** The instance stops between hiding a chat and stopping its run: the delete's read of the run fails, as a crash there would. */
const crashBeforeAbort = (stub: DurableObjectStub, cid: number) =>
	inside(stub, (instance) => {
		const snapshot = instance.harness.snapshot.bind(instance.harness);
		instance.harness.snapshot = async (doc: unknown, id: number, ...rest: unknown[]) => {
			if (doc === LiveDoc && id === cid) throw new Error("stopped here");
			return await snapshot(doc, id, ...rest);
		};
	});

/** The tasks of `cid` not yet ended, and whether each is marked aborted. */
const liveTasks = (stub: DurableObjectStub, cid: number) =>
	inside(stub, (_instance, state) => state.storage.sql.exec("SELECT abort_requested AS marked FROM tasks WHERE conversation_id = ? AND status != 'terminal'", cid).toArray().map((row: any) => row.marked));

/** After the restart: count the model calls, which none should be. */
function countCalls() {
	let calls = 0;
	faux.setResponses(Array.from({ length: 5 }, () => () => {
		calls++;
		return fauxAssistantMessage("Still here.");
	}));
	return () => calls;
}

describe("a delete cut short", () => {
	it("stops a deleted agent's run at the next start, before anything resumes it, and a retried DELETE finishes the cascade", { timeout: 60_000 }, async () => {
		let stub = agent("agents-delete-crash");
		const made = (await call(stub, "/agents", "POST", scout)).body;
		const cid = made.conversationId;
		await inside(stub, (instance) => instance.reminders.add("Scout's reminder", Date.now() + 3_600_000, cid));
		await hangIn(stub, cid);
		await crashBeforeAbort(stub, cid);
		expect((await call(stub, `/agents/${made.id}`, "DELETE")).status).toBe(500);
		// Hidden and queued, its run not marked: what a crash at that point leaves.
		expect(await inside(stub, (instance, state) => ({ deleted: instance.agents.get(made.id).deletedAt > 0, queued: (state.storage.kv.get(PURGE_PENDING_KEY) as number[]).includes(cid) }))).toEqual({ deleted: true, queued: true });
		expect(await liveTasks(stub, cid)).toContain(0);

		await abortAllDurableObjects();
		const calls = countCalls();
		stub = agent("agents-delete-crash");
		await settle(stub);
		expect(calls()).toBe(0);
		expect(await liveTasks(stub, cid)).toEqual([]);
		// What the delete didn't get to (its reminder), the retry does: not a 404 while the record is there.
		expect(await inside(stub, (instance) => instance.reminders.list().map((r: any) => r.text))).toEqual(["Scout's reminder"]);
		expect((await call(stub, `/agents/${made.id}`, "DELETE")).status).toBe(200);
		expect(await inside(stub, (instance) => instance.reminders.list())).toEqual([]);
		expect((await call(stub, `/agents/${made.id}`)).status).toBe(404);

		await abortAllDurableObjects();
		stub = agent("agents-delete-crash");
		await settle(stub);
		expect(calls()).toBe(0);
		const after = await inside(stub, (_instance, state) => ({
			agentRow: state.storage.sql.exec("SELECT id FROM pt_agents WHERE id = ?", made.id).toArray(),
			indexRow: state.storage.sql.exec("SELECT id FROM pt_conversations WHERE id = ?", cid).toArray(),
			tasks: state.storage.sql.exec("SELECT COUNT(*) AS n FROM tasks WHERE conversation_id = ?", cid).one().n,
			purge: state.storage.kv.get(PURGE_PENDING_KEY),
		}));
		expect(after).toEqual({ agentRow: [], indexRow: [], tasks: 0, purge: undefined });
		// Purged: now it is unknown.
		expect((await call(stub, `/agents/${made.id}`, "DELETE")).status).toBe(404);
	});

	it("does the same for a thread", { timeout: 60_000 }, async () => {
		let stub = agent("agents-delete-crash-thread");
		const thread = (await call(stub, "/conversations", "POST", { kind: "thread" })).body;
		await inside(stub, (instance) => instance.reminders.add("Thread's reminder", Date.now() + 3_600_000, thread.id));
		await hangIn(stub, thread.id);
		await crashBeforeAbort(stub, thread.id);
		expect((await call(stub, `/conversations/${thread.id}`, "DELETE")).status).toBe(400);
		expect(await liveTasks(stub, thread.id)).toContain(0);

		await abortAllDurableObjects();
		const calls = countCalls();
		stub = agent("agents-delete-crash-thread");
		await settle(stub);
		expect(calls()).toBe(0);
		expect(await liveTasks(stub, thread.id)).toEqual([]);
		expect((await call(stub, `/conversations/${thread.id}`, "DELETE")).status).toBe(200);
		expect(await inside(stub, (instance) => instance.reminders.list())).toEqual([]);
		expect((await call(stub, `/conversations/${thread.id}`, "PATCH", { title: "Back?" })).status).toBe(404);

		await abortAllDurableObjects();
		stub = agent("agents-delete-crash-thread");
		await settle(stub);
		expect(calls()).toBe(0);
		expect(await inside(stub, (_instance, state) => ({ row: state.storage.sql.exec("SELECT id FROM pt_conversations WHERE id = ?", thread.id).toArray(), purge: state.storage.kv.get(PURGE_PENDING_KEY) }))).toEqual({ row: [], purge: undefined });
		expect((await call(stub, `/conversations/${thread.id}`, "DELETE")).status).toBe(404);
	});
});

describe("usage", () => {
	it("counts an agent's calls as the agent's, by id, apart from threads and the main chat", async () => {
		const stub = agent("agents-usage");
		const made = (await call(stub, "/agents", "POST", scout)).body;
		const thread = (await call(stub, "/conversations", "POST", { kind: "thread" })).body;
		faux.setResponses([fauxAssistantMessage("The agent's answer."), fauxAssistantMessage("The thread's answer."), fauxAssistantMessage("Main's answer.")]);
		titler.setResponses([fauxAssistantMessage("A title")]);
		await ask(stub, made.conversationId, "Agent, go.");
		await ask(stub, thread.id, "Thread, go.");
		await ask(stub, undefined, "Main, go.");
		const rows = await inside(stub, (_instance, state) =>
			state.storage.sql.exec("SELECT source, model, conversation_id, agent_id FROM usage_calls WHERE source != 'memory' ORDER BY source, model").toArray(),
		);
		expect(rows).toEqual([
			{ source: "agent", model: "faux/chat", conversation_id: made.conversationId, agent_id: made.id },
			{ source: "chat", model: "faux/chat", conversation_id: 1, agent_id: null },
			{ source: "thread", model: "faux/chat", conversation_id: thread.id, agent_id: null },
			{ source: "thread", model: "titler/haiku", conversation_id: thread.id, agent_id: null },
		]);
		// The reconcile reads the agent's transcript as the agent's too: nothing counted twice, nothing as a thread's.
		await inside(stub, async (instance) => {
			instance.conversations.setReconciledTo(made.conversationId, 0);
			await instance.reconcileUsage(await instance.harness.conversation(made.conversationId, BACKGROUND_CONTEXT));
		});
		expect(await inside(stub, (_instance, state) => state.storage.sql.exec("SELECT COUNT(*) AS n FROM usage_calls WHERE conversation_id = ?", made.conversationId).one().n)).toBe(1);
		expect((await call(stub, "/usage?days=1")).body.sources.map((s: any) => s.source).sort()).toEqual(["agent", "chat", "thread"]);
	});
});

describe("threads and the main chat", () => {
	it("are what they were: each caller of userConversation treats an agent as a chat of the user's, never as side work", async () => {
		const stub = agent("agents-audit");
		const made = (await call(stub, "/agents", "POST", scout)).body;
		const thread = (await call(stub, "/conversations", "POST", { kind: "thread" })).body;
		const temp = (await call(stub, "/conversations", "POST", { kind: "temp" })).body;
		faux.setResponses([fauxAssistantMessage("Agents know about otters."), fauxAssistantMessage("Threads know about otters.")]);
		titler.setResponses([fauxAssistantMessage("Otters")]);
		await ask(stub, made.conversationId, "Otters?");
		await ask(stub, thread.id, "Otters?");

		const seen = await inside(stub, (instance) => {
			const of = (id: number) => ({
				user: instance.conversations.userConversation(id),
				chat: instance.chatOf(id),
				parks: instance.parks(id),
				url: instance.conversationUrl(id),
				lasting: instance.conversations.lasting(id),
			});
			return { main: of(1), thread: of(thread.id), agent: of(made.conversationId), temp: of(temp.id), helper: of(9999) };
		});
		expect(seen.main).toEqual({ user: { kind: "main" }, chat: "main", parks: true, url: "/", lasting: false });
		expect(seen.thread).toEqual({ user: { kind: "thread" }, chat: "thread", parks: true, url: `/#c/${thread.id}`, lasting: true });
		expect(seen.agent).toEqual({ user: { kind: "agent", agentId: made.id }, chat: "agent", parks: true, url: `/#c/${made.conversationId}`, lasting: true });
		expect(seen.temp).toEqual({ user: { kind: "temp" }, chat: "temp", parks: false, url: "/", lasting: false });
		expect(seen.helper).toEqual({ user: undefined, chat: undefined, parks: false, url: "/", lasting: false });

		// The thread list is threads only; search covers agents too, under the agent's name.
		expect((await call(stub, "/conversations")).body.conversations.map((c: any) => c.id)).toEqual([thread.id]);
		const found = (await call(stub, "/conversations?q=otters")).body.results;
		expect([...new Set(found.map((hit: any) => `${hit.conversationId}:${hit.title}`))].sort()).toEqual(
			[`${made.conversationId}:Reddit scout`, `${thread.id}:Otters`].sort(),
		);
		// The agent's chat isn't named by the title model, and its row's handling ran (indexed, handled).
		const row = await inside(stub, (instance) => instance.conversations.row(made.conversationId));
		expect(row).toMatchObject({ title: "Reddit scout", titleAuto: false });
		expect(row.handledTo).toBeGreaterThan(0);
		// A thread's agent is still the whole thread set, and a temporary chat's adds its notice, before today's date.
		const threadSet = (await selected(stub, thread.id)).extensions!;
		expect(threadSet).toEqual(expect.arrayContaining(["coding-tools", "web", "machine", "helpers", "reminders", "usage"]));
		expect(threadSet.at(-1)).toBe("today");
		expect((await selected(stub, thread.id)).tools).toBeUndefined();
		expect((await selected(stub, temp.id)).extensions).toEqual([...threadSet.slice(0, -1), "temp-chat", "today"]);
		// The main chat has no agent row and nothing of an agent's in its context.
		expect((await call(stub, "/context")).body).toEqual([]);
	});
});

describe("the kind migration", () => {
	it("rebuilds a table made before agents, keeping its rows and index, so an agent can be made", { timeout: 60_000 }, async () => {
		let stub = agent("agents-migration");
		const thread = (await call(stub, "/conversations", "POST", { kind: "thread" })).body;
		await call(stub, `/conversations/${thread.id}`, "PATCH", { title: "Old thread", pinned: true });
		// The table as it was before agents: kind limited to thread and temp.
		await inside(stub, (_instance, state) =>
			state.storage.transactionSync(() => {
				const sql = state.storage.sql;
				const old = (sql.exec("SELECT sql FROM sqlite_master WHERE name = 'pt_conversations'").one().sql as string).replace("'thread','temp','agent','session'", "'thread','temp'").replace("pt_conversations", "pt_conversations_old");
				sql.exec(old);
				sql.exec("INSERT INTO pt_conversations_old SELECT * FROM pt_conversations");
				sql.exec("DROP TABLE pt_conversations");
				sql.exec("ALTER TABLE pt_conversations_old RENAME TO pt_conversations");
				sql.exec("CREATE INDEX pt_conversations_list ON pt_conversations (kind, deleted_at, pinned DESC, updated_at DESC)");
			}),
		);
		expect(await inside(stub, (_instance, state) => state.storage.sql.exec("SELECT sql FROM sqlite_master WHERE name = 'pt_conversations'").one().sql)).not.toContain("'agent'");
		await abortAllDurableObjects();
		stub = agent("agents-migration");
		const schema = await inside(stub, (_instance, state) => ({
			table: state.storage.sql.exec("SELECT sql FROM sqlite_master WHERE name = 'pt_conversations'").one().sql as string,
			index: state.storage.sql.exec("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'pt_conversations_list'").toArray().length,
			leftover: state.storage.sql.exec("SELECT name FROM sqlite_master WHERE name = 'pt_conversations_new'").toArray().length,
		}));
		expect(schema.table).toContain("'agent'");
		expect(schema.table).toContain("'session'"); // and coding sessions (docs/coding-sessions.md §2)
		expect(schema).toMatchObject({ index: 1, leftover: 0 });
		expect((await call(stub, "/conversations")).body.conversations).toEqual([expect.objectContaining({ id: thread.id, title: "Old thread", pinned: true })]);
		expect((await call(stub, "/agents", "POST", scout)).status).toBe(201);
	});
});

describe("review fixes", () => {
	// A background helper in an agent's chat, refused here until PR 6, is gated by the agent's limits and pause: test/agent-caps.test.ts.

	it("gives a helper the agent waits for its own tools, not the agent's allowlist", async () => {
		const stub = agent("agents-helper-tools");
		const made = (await call(stub, "/agents", "POST", { ...scout, extensions: ["web", "helpers"], tools: ["helper"] })).body;
		let offered: string[] = [];
		faux.setResponses([fauxAssistantMessage([fauxToolCall("helper", { task: "Look around.", title: "look" })], { stopReason: "toolUse" }), fauxAssistantMessage("Done.")]);
		// The helper runs on the job model.
		titler.setResponses([
			(context) => {
				// A request's tools come in its system messages: those added, less those removed since.
				const system = (context.messages as any[]).filter((m) => m.role === "system");
				const removed = new Set(system.flatMap((m) => (m.toolsRemoved ?? []).map((t: any) => t.name ?? t)));
				offered = system.flatMap((m) => (m.toolsAdded ?? []).map((t: any) => t.name)).filter((name) => !removed.has(name));
				return fauxAssistantMessage("Nothing much.");
			},
		]);
		await ask(stub, made.conversationId, "look around");
		expect(offered).toEqual(expect.arrayContaining(["web_search", "web_fetch"]));
	});

	it("checks a model or thinking level set on an agent's chat (/configure, WS configure) as an edit is, before writing either", async () => {
		const stub = agent("agents-configure");
		const made = (await call(stub, "/agents", "POST", scout)).body;
		const bad = await call(stub, `/configure?conversation=${made.conversationId}`, "POST", { model: { provider: "faux", modelId: "missing" } });
		expect(bad.status).toBe(400);
		expect(bad.body.error).toMatch(/not available/);
		expect((await call(stub, `/configure?conversation=${made.conversationId}`, "POST", { thinkingLevel: "bogus" })).status).toBe(400);
		const client = await openClient(stub);
		await client.next((m) => m.type === "snapshot");
		client.send({ type: "configure", conversationId: made.conversationId, model: { provider: "faux", modelId: "missing" } });
		expect(await client.next((m) => m.type === "error")).toMatchObject({ message: expect.stringMatching(/not available/) });
		client.socket.close();
		// Neither the record nor the conversation took it.
		expect((await call(stub, `/agents/${made.id}`)).body).toMatchObject({ model: { provider: "faux", modelId: "chat" } });
		expect((await call(stub, `/agents/${made.id}`)).body.thinkingLevel).toBeUndefined();
		const stored = await selected(stub, made.conversationId);
		expect(stored.model).toEqual({ provider: "faux", modelId: "chat" });
		expect((stored as any).thinkingLevel).toBeUndefined();
		// A valid one goes through, to both.
		expect((await call(stub, `/configure?conversation=${made.conversationId}`, "POST", { model: { provider: "faux", modelId: "other" }, thinkingLevel: "low" })).status).toBe(200);
		expect((await call(stub, `/agents/${made.id}`)).body).toMatchObject({ model: { provider: "faux", modelId: "other" }, thinkingLevel: "low" });
		// The main chat's and a thread's are as before: not checked here.
		const thread = (await call(stub, "/conversations", "POST", { kind: "thread" })).body;
		expect((await call(stub, `/configure?conversation=${thread.id}`, "POST", { model: { provider: "faux", modelId: "missing" } })).status).toBe(200);
		expect((await call(stub, "/configure", "POST", { model: { provider: "faux", modelId: "missing" } })).status).toBe(200);
	});

	it("puts an agent's tools on its own machine choice, not the main chat's cloud task or open project (§18.3)", async () => {
		const stub = agent("agents-machine");
		const made = (await call(stub, "/agents", "POST", { ...scout, extensions: ["coding-tools"] })).body;
		const thread = (await call(stub, "/conversations", "POST", { kind: "thread" })).body;
		const chosen = await inside(stub, async (instance, state) => {
			// The Mac is online, and the main chat's work is on the cloud machine.
			instance.cloud = {};
			instance.link = (id: string) => (id === DEFAULT_RUNNER ? { alive: true, check: async () => true } : undefined);
			// The main chat's preference only: each chat keeps its own (a thread follows it no more).
			state.storage.kv.put("machine-pref", { kind: "fallback", machine: "cloud", from: "mac", since: Date.now(), usedAt: Date.now() });
			instance.startCloud = async () => ({ up: true });
			instance.projectMachineUp = async () => {};
			return {
				agentOf: await instance.machineOf(made.conversationId),
				threadOf: await instance.machineOf(thread.id),
				mainOf: await instance.machineOf(1),
				agentChoose: await instance.choose(made.conversationId, undefined, undefined),
				threadChoose: await instance.choose(thread.id, undefined, undefined),
			};
		});
		expect(chosen).toEqual({ agentOf: "mac", threadOf: "mac", mainOf: "cloud", agentChoose: "mac", threadChoose: "mac" });
	});

	it("keeps an agent's record and conversation on one model when a pill change and an edit cross", async () => {
		const stub = agent("agents-configure-race");
		const made = (await call(stub, "/agents", "POST", scout)).body;
		const [picked, edited] = [{ provider: "faux", modelId: "other" }, { provider: "faux", modelId: "chat" }];
		// Reading back what the pill set can wait (storage, another request): the edit runs meanwhile.
		await inside(stub, (instance) => {
			const snapshot = instance.harness.snapshot.bind(instance.harness);
			instance.harness.snapshot = async (...args: unknown[]) => {
				const read = await snapshot(...args);
				await new Promise((resolve) => setTimeout(resolve, 50));
				return read;
			};
		});
		const both = await Promise.all([
			call(stub, `/configure?conversation=${made.conversationId}`, "POST", { model: picked }),
			call(stub, `/agents/${made.id}`, "PATCH", { model: edited, thinkingLevel: "low" }),
		]);
		expect(both.map((each) => each.status)).toEqual([200, 200]);
		// Whichever ran last, the record says what the conversation has, so a re-apply changes nothing.
		const record = (await call(stub, `/agents/${made.id}`)).body;
		const stored = await selected(stub, made.conversationId);
		expect(stored.model).toEqual(record.model);
		expect((stored as any).thinkingLevel).toBe(record.thinkingLevel);
	});

	it("makes one agent of two creates with the same name sent at once", async () => {
		const stub = agent("agents-name-race");
		// Making a conversation can wait on more than storage (a model's setup, a binding): other requests run meanwhile.
		await inside(stub, (instance) => {
			const make = instance.harness.createConversation.bind(instance.harness);
			instance.harness.createConversation = async (...args: unknown[]) => {
				await new Promise((resolve) => setTimeout(resolve, 50));
				return await make(...args);
			};
		});
		const both = await Promise.all([call(stub, "/agents", "POST", { ...scout, requestId: "n1" }), call(stub, "/agents", "POST", { ...scout, name: "REDDIT scout", requestId: "n2" })]);
		expect(both.map((each) => each.status).sort()).toEqual([201, 400]);
		expect(both.find((each) => each.status === 400)!.body.error).toMatch(/already an agent named/);
		expect((await call(stub, "/agents")).body.agents).toHaveLength(1);
	});
});

describe("what the web app's form needs (PR 7)", () => {
	it("offers the tools this deployment has, and keeps the tile's colour, refusing one not offered", async () => {
		const stub = agent("agents-form");
		const listed = (await call(stub, "/agents")).body;
		expect(listed.agents).toEqual([]);
		// AGENT_EXTENSIONS' order, then integrations', only what is installed here.
		expect(listed.offered).toEqual(agentExtensionNames(PLUGINS.map((plugin) => plugin.id)).filter((name) => listed.offered.includes(name)));
		expect(listed.offered).toEqual(expect.arrayContaining(["web", "reminders"]));

		expect((await call(stub, "/agents", "POST", { ...scout, color: "pink" })).body.error).toMatch(/color must be one of/);
		const made = (await call(stub, "/agents", "POST", { ...scout, color: "orange" })).body;
		expect(made.color).toBe("orange");
		expect((await call(stub, `/agents/${made.id}`, "PATCH", { color: "teal" })).body.color).toBe("teal");
		// Left out of an edit, it stays.
		expect((await call(stub, `/agents/${made.id}`, "PATCH", { name: "Scout" })).body.color).toBe("teal");
		const row = (await inside(stub, (instance) => instance.summaries())).find((r: any) => r.kind === "agent");
		expect(row.agent).toMatchObject({ id: made.id, name: "Scout", color: "teal" });
	});

	it("takes the settings sheet's tools change: a dropped extension with `tools: null` beside it, as the app sends it", async () => {
		const stub = agent("agents-form-tools");
		const made = (await call(stub, "/agents", "POST", { ...scout, extensions: ["web", "reminders"], tools: ["web_search", "remind"] })).body;
		// Without clearing the allowlist, dropping web would leave web_search allowed: refused.
		expect((await call(stub, `/agents/${made.id}`, "PATCH", { extensions: ["reminders"] })).body.error).toMatch(/tool web_search isn't in the chosen extensions/);
		const edited = await call(stub, `/agents/${made.id}`, "PATCH", { extensions: ["reminders"], tools: null });
		expect(edited.status).toBe(200);
		expect(edited.body.extensions).toEqual(["reminders"]);
		expect(edited.body.tools).toBeUndefined();
		expect((await selected(stub, made.conversationId)).tools).toBeUndefined();
	});

	it("keeps the face an agent wears, refusing one PiTerm doesn't draw, and null puts the letter back", async () => {
		const stub = agent("agents-face");
		expect((await call(stub, "/agents", "POST", { ...scout, face: "dragon" })).body.error).toMatch(/face must be one of pip, fox/);
		expect((await call(stub, "/agents", "POST", { ...scout, face: 7 })).status).toBe(400);
		const plain = (await call(stub, "/agents", "POST", scout)).body;
		expect(plain.face).toBeUndefined();
		const made = (await call(stub, "/agents", "POST", { ...scout, name: "Fox scout", face: "fox" })).body;
		expect(made.face).toBe("fox");
		expect((await call(stub, `/agents/${made.id}`, "PATCH", { face: "boo" })).body.face).toBe("boo");
		expect((await call(stub, `/agents/${made.id}`, "PATCH", { face: "Boo" })).status).toBe(400);
		// Left out of an edit, a pause or a resume, it stays.
		expect((await call(stub, `/agents/${made.id}`, "PATCH", { name: "Ghost scout" })).body.face).toBe("boo");
		expect((await call(stub, `/agents/${made.id}`, "PATCH", { paused: true })).body.face).toBe("boo");
		expect((await call(stub, `/agents/${made.id}`, "PATCH", { paused: false })).body.face).toBe("boo");
		// Its sidebar row carries it; the letter tile's has none.
		const rows = (await inside(stub, (instance) => instance.summaries())).filter((r: any) => r.kind === "agent");
		expect(rows.find((r: any) => r.agent.id === made.id).agent).toMatchObject({ name: "Ghost scout", face: "boo" });
		expect(rows.find((r: any) => r.agent.id === plain.id).agent.face).toBeUndefined();
		// Null (or "") is the letter again.
		expect((await call(stub, `/agents/${made.id}`, "PATCH", { face: null })).body.face).toBeUndefined();
		expect((await call(stub, `/agents/${made.id}`, "PATCH", { face: "pip" })).body.face).toBe("pip");
		expect((await call(stub, `/agents/${made.id}`, "PATCH", { face: "" })).body.face).toBeUndefined();
		expect((await call(stub, `/agents/${made.id}`)).body.face).toBeUndefined();
	});

	it("keeps the face Main wears on its row for every device, refusing one PiTerm doesn't draw, and null puts the M back", async () => {
		const stub = agent("main-face");
		const mainRow = async () => (await inside(stub, (instance) => instance.summaries()))[0];
		// Unset: Main's row has no face (the app draws its M).
		expect(await mainRow()).not.toHaveProperty("face");
		const client = await openClient(stub);
		await client.next((m) => m.type === "summaries");
		const set = await call(stub, "/main", "PATCH", { face: "fox" });
		expect(set.status).toBe(200);
		expect(set.body).toMatchObject({ kind: "main", face: "fox" });
		// Every open app is sent the rows again, Main's with its face; never under `agent` (that is a dedicated agent's).
		const frame = (await client.next((m) => m.type === "summaries" && m.list[0]?.face === "fox")) as Extract<ServerToClient, { type: "summaries" }>;
		expect(frame.list[0]).toMatchObject({ kind: "main", face: "fox" });
		expect(frame.list[0]!.agent).toBeUndefined();
		// Refused: a face it doesn't draw, another type, a setting Main doesn't have, a body that isn't an object.
		expect((await call(stub, "/main", "PATCH", { face: "dragon" })).body.error).toMatch(/face must be one of pip, fox/);
		expect((await call(stub, "/main", "PATCH", { face: "Fox" })).status).toBe(400);
		expect((await call(stub, "/main", "PATCH", { face: 3 })).status).toBe(400);
		expect((await call(stub, "/main", "PATCH", { face: "boo", color: "orange" })).status).toBe(400);
		expect((await call(stub, "/main", "PATCH", ["boo"])).status).toBe(400);
		expect((await call(stub, "/main", "GET")).status).toBe(404);
		expect((await mainRow()).face).toBe("fox");
		// Left out, it stays.
		expect((await call(stub, "/main", "PATCH", {})).body.face).toBe("fox");
		// Null (or "") is the letter again.
		expect((await call(stub, "/main", "PATCH", { face: null })).body).not.toHaveProperty("face");
		expect(await mainRow()).not.toHaveProperty("face");
		expect((await call(stub, "/main", "PATCH", { face: "pip" })).body.face).toBe("pip");
		expect((await call(stub, "/main", "PATCH", { face: "" })).body).not.toHaveProperty("face");
		// One a later build no longer draws reads as none.
		await inside(stub, (_instance, state) => state.storage.kv.put("main-face", "dragon"));
		expect(await mainRow()).not.toHaveProperty("face");
		client.socket.close();
	});

	it("keeps the name the user gives Main for every device, checked as an agent's name is; reset, it is Main again", async () => {
		const stub = agent("main-name");
		const mainRow = async () => (await inside(stub, (instance) => instance.summaries()))[0];
		expect(await mainRow()).not.toHaveProperty("name");
		await call(stub, "/agents", "POST", scout);
		const client = await openClient(stub);
		await client.next((m) => m.type === "summaries");
		// Trimmed to one line, with its face in the same save; every open app is sent the rows again with it.
		const set = await call(stub, "/main", "PATCH", { name: "  Jarvis   the  first ", face: "fox" });
		expect(set).toMatchObject({ status: 200, body: { kind: "main", name: "Jarvis the first", face: "fox" } });
		const frame = (await client.next((m) => m.type === "summaries" && m.list[0]?.name === "Jarvis the first")) as Extract<ServerToClient, { type: "summaries" }>;
		expect(frame.list[0]).toMatchObject({ kind: "main", name: "Jarvis the first", face: "fox" });
		// Refused as an agent's would be: too long, another agent's (any case), not text; a refused face stores no name.
		expect((await call(stub, "/main", "PATCH", { name: "x".repeat(61) })).body.error).toBe("a name can be at most 60 characters");
		expect((await call(stub, "/main", "PATCH", { name: "reddit SCOUT" })).body.error).toBe("there is already an agent named reddit SCOUT");
		expect((await call(stub, "/main", "PATCH", { name: 3 })).status).toBe(400);
		expect((await call(stub, "/main", "PATCH", { name: "Other", face: "dragon" })).status).toBe(400);
		expect(await mainRow()).toMatchObject({ name: "Jarvis the first", face: "fox" });
		// Left out, it stays; an agent can't take it now.
		expect((await call(stub, "/main", "PATCH", { face: null })).body.name).toBe("Jarvis the first");
		expect((await call(stub, "/agents", "POST", { ...scout, name: "jarvis THE first" })).body.error).toBe("there is already an agent named jarvis THE first");
		// Null, "" or "Main" is Main again.
		expect((await call(stub, "/main", "PATCH", { name: "main" })).body).not.toHaveProperty("name");
		expect((await call(stub, "/main", "PATCH", { name: "Ada" })).body.name).toBe("Ada");
		expect((await call(stub, "/main", "PATCH", { name: "" })).body).not.toHaveProperty("name");
		expect((await call(stub, "/main", "PATCH", { name: "Ada" })).body.name).toBe("Ada");
		expect((await call(stub, "/main", "PATCH", { name: null })).body).not.toHaveProperty("name");
		expect(await mainRow()).not.toHaveProperty("name");
		// Its model, set from its page as the model pill sets it: every open app is sent its row again, with the model.
		expect((await call(stub, "/configure", "POST", { model: { provider: "faux", modelId: "chat" } })).status).toBe(200);
		const configured = (await client.next((m) => m.type === "summaries" && m.list[0]?.model?.modelId === "chat")) as Extract<ServerToClient, { type: "summaries" }>;
		expect(configured.list[0]).toMatchObject({ kind: "main", model: { provider: "faux", modelId: "chat" } });
		client.socket.close();
	});

	it("never lets Main and an agent end up with one name, however a create, an agent's rename and Main's rename interleave", async () => {
		const stub = agent("main-name-race");
		// Making a conversation can wait on more than storage (as it does in production): another request runs meanwhile.
		await inside(stub, (instance) => {
			const make = instance.harness.createConversation.bind(instance.harness);
			instance.harness.createConversation = async (...args: unknown[]) => {
				await new Promise((resolve) => setTimeout(resolve, 50));
				return make(...args);
			};
		});
		const won = (results: { status: number }[]) => results.filter((r) => r.status === 200 || r.status === 201).length;
		// A create first (it waits on making its conversation), Main's rename while it does; then the other way round.
		const first = await Promise.all([call(stub, "/agents", "POST", { ...scout, name: "Jarvis" }), call(stub, "/main", "PATCH", { name: "Jarvis" })]);
		expect(won(first)).toBe(1);
		const second = await Promise.all([call(stub, "/main", "PATCH", { name: "Ada" }), call(stub, "/agents", "POST", { ...scout, name: "Ada" })]);
		expect(won(second)).toBe(1);
		// An agent renamed to the name Main is being given, at once, both ways.
		const other = (await call(stub, "/agents", "POST", { ...scout, name: "Other" })).body;
		const third = await Promise.all([call(stub, `/agents/${other.id}`, "PATCH", { name: "Bea" }), call(stub, "/main", "PATCH", { name: "Bea" })]);
		expect(won(third)).toBe(1);
		const fourth = await Promise.all([call(stub, "/main", "PATCH", { name: "Cy" }), call(stub, `/agents/${other.id}`, "PATCH", { name: "Cy" })]);
		expect(won(fourth)).toBe(1);
		// Whatever won, no agent shares Main's name.
		const main = (await call(stub, "/main", "PATCH", {})).body.name?.toLowerCase();
		const names = (await call(stub, "/agents")).body.agents.map((a: { name: string }) => a.name.toLowerCase());
		expect(names).not.toContain(main);
	});

	it("keeps the letters or emoji on Main's tile for every device, checked as an agent's avatar is", async () => {
		const stub = agent("main-avatar");
		const mainRow = async () => (await inside(stub, (instance) => instance.summaries()))[0];
		expect(await mainRow()).not.toHaveProperty("avatar");
		const client = await openClient(stub);
		await client.next((m) => m.type === "summaries");
		// An emoji, with the face taken off in the same save (the tile shows it).
		const set = await call(stub, "/main", "PATCH", { avatar: " 🦊 ", face: null });
		expect(set).toMatchObject({ status: 200, body: { kind: "main", avatar: "🦊" } });
		expect(set.body).not.toHaveProperty("face");
		const frame = (await client.next((m) => m.type === "summaries" && m.list[0]?.avatar === "🦊")) as Extract<ServerToClient, { type: "summaries" }>;
		expect(frame.list[0]).toMatchObject({ kind: "main", avatar: "🦊" });
		// Two letters, as an agent's; three is refused, and nothing of that save is stored.
		expect((await call(stub, "/main", "PATCH", { avatar: "JA" })).body.avatar).toBe("JA");
		expect((await call(stub, "/main", "PATCH", { avatar: "JAR", name: "Jarvis" })).body.error).toBe("avatar must be one emoji or two letters");
		expect(await mainRow()).toMatchObject({ avatar: "JA" });
		expect(await mainRow()).not.toHaveProperty("name");
		expect((await call(stub, "/main", "PATCH", { avatar: 3 })).status).toBe(400);
		// Left out, it stays; null or "" is its name's letter again.
		expect((await call(stub, "/main", "PATCH", { face: "fox" })).body).toMatchObject({ avatar: "JA", face: "fox" });
		expect((await call(stub, "/main", "PATCH", { avatar: null })).body).not.toHaveProperty("avatar");
		expect((await call(stub, "/main", "PATCH", { avatar: "🐙" })).body.avatar).toBe("🐙");
		expect((await call(stub, "/main", "PATCH", { avatar: "" })).body).not.toHaveProperty("avatar");
		client.socket.close();
	});

	it("adds the face to a table made before it, every agent on its letter", async () => {
		const stub = agent("agents-face-migration");
		const made = (await call(stub, "/agents", "POST", scout)).body;
		await inside(stub, (_instance, state) => {
			state.storage.sql.exec("ALTER TABLE pt_agents DROP COLUMN face");
		});
		await abortAllDurableObjects();
		const again = agent("agents-face-migration");
		expect((await call(again, `/agents/${made.id}`)).body).toMatchObject({ id: made.id, name: "Reddit scout" });
		expect((await call(again, `/agents/${made.id}`, "PATCH", { face: "moggy" })).body.face).toBe("moggy");
	});

	it("adds the colour to a table made before it, keeping its rows", async () => {
		const stub = agent("agents-color-migration");
		const made = (await call(stub, "/agents", "POST", scout)).body;
		await inside(stub, (_instance, state) => {
			// The PR 6 table: no color column.
			state.storage.sql.exec("ALTER TABLE pt_agents DROP COLUMN color");
		});
		await abortAllDurableObjects();
		const again = agent("agents-color-migration");
		expect((await call(again, `/agents/${made.id}`)).body).toMatchObject({ id: made.id, name: "Reddit scout", color: "" });
	});
});

describe("an agent's chat from its menu", () => {
	it("is pinned and marked unread like any chat, and nothing else of it changes there", async () => {
		const stub = agent("agents-menu");
		const made = (await call(stub, "/agents", "POST", scout)).body;
		const id = made.conversationId;
		expect((await call(stub, `/conversations/${id}`, "PATCH", { pinned: true })).body).toMatchObject({ id, pinned: true });
		// Its title is its name: renamed with its record only.
		expect((await call(stub, `/conversations/${id}`, "PATCH", { title: "Other" })).status).toBe(400);
		expect((await call(stub, `/conversations/${id}`, "DELETE")).status).toBe(400);
		// Unread goes back to just before its last reply; with no reply there is nothing to mark.
		expect(await inside(stub, (instance) => instance.conversations.markUnread(id))).toBe(false);
		await inside(stub, (_instance, state) => state.storage.kv.put(`pt.last:${id}`, { text: "Found three", at: Date.now(), from: "assistant", entryId: 9 }));
		await call(stub, `/conversations/${id}`, "PATCH", { unread: true });
		expect(await inside(stub, (_instance, state) => state.storage.kv.get(`seen:${id}`))).toBe(8);
		// Every device's row carries the reset until the chat is shown past it.
		const reset = await inside(stub, async (instance) => (await instance.conversations.summary(instance.conversations.row(id))).unreadMark);
		expect(reset).toMatchObject({ seen: 8 });
		await inside(stub, async (instance) => {
			instance.conversations.newestEntry = async () => 9;
			await instance.conversations.markSeen(id, 9);
		});
		expect(await inside(stub, async (instance) => (await instance.conversations.summary(instance.conversations.row(id))).unreadMark)).toBeUndefined();
	});
});
