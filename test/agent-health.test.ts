import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { beforeEach, describe, expect, it } from "vitest";
import { setAgentDepsFactory } from "../src/agent-do.ts";
import { AgentHealth, HEALTH_MS } from "../src/agents/health.ts";

const faux = fauxProvider({ provider: "faux", models: [{ id: "chat" }] });
const cheap = fauxProvider({ provider: "cheap", models: [{ id: "small" }] });

beforeEach(() => {
	faux.setResponses([]);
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

const settle = (stub: DurableObjectStub) =>
	inside(stub, async (instance) => {
		for (let i = 0; i < 3; i++) {
			await instance.harness.waitForIdle(BACKGROUND_CONTEXT);
			await new Promise((resolve) => setTimeout(resolve, 30));
		}
	});

const make = async (stub: DurableObjectStub, name: string, extra: object = {}) => {
	const made = await call(stub, "/agents", "POST", { name, avatar: "R", purpose: "Find buying evidence", model: { provider: "faux", modelId: "chat" }, extensions: [], ...extra });
	expect(made.status).toBe(201);
	return made.body as { id: string; conversationId: number };
};

const facts = { name: "Ricky", spendUsd: 0, dependencies: [], approvalsWaiting: 0, unattended: true };

describe("an agent's health, from what is kept", () => {
	it("keeps execution apart from coverage, and lets fresh evidence replace an old observation", async () => {
		await inside(agent("health-store"), (_instance, state) => {
			let now = 10 * HEALTH_MS;
			const health = new AgentHealth(state.storage.kv, () => now);
			expect(health.view("a", { ...facts, unattended: false })).toMatchObject({ state: "on_demand", runs: { completed: 0, failed: 0 } });
			expect(health.view("a", facts)).toMatchObject({ state: "healthy" });

			// It ran fine, and said its archive was stale: finished, yet not healthy.
			health.ran("a", true, "a scheduled check");
			health.said("a", { result: "nothing_new", sources: "partial", note: "the archive was last updated in May" });
			const stale = health.view("a", facts);
			expect(stale).toMatchObject({ state: "partial", runs: { completed: 1, failed: 0 }, results: { useful: 0, nothingNew: 1 }, observation: { kind: "partial", note: "the archive was last updated in May" } });
			expect(stale.text).toBe("Ricky said it could only partly check its sources: the archive was last updated in May");
			expect(stale.lastSourcesChecked).toBeUndefined();

			// Out of credits: blocked, in its own words.
			now += 60_000;
			health.ran("a", true);
			health.said("a", { result: "blocked", sources: "unavailable", note: "Firecrawl is out of credits" });
			expect(health.view("a", facts)).toMatchObject({ state: "blocked", text: "Ricky said it was blocked: Firecrawl is out of credits", results: { blocked: 1 } });

			// A later run that could check its sources clears it.
			now += 60_000;
			health.ran("a", true);
			health.said("a", { result: "useful", sources: "checked", note: "two leads" });
			const fresh = health.view("a", facts);
			expect(fresh).toMatchObject({ state: "healthy", lastUseful: { at: now, note: "two leads" }, lastSourcesChecked: now, runs: { completed: 3 }, results: { useful: 1, nothingNew: 1, blocked: 1, unsaid: 0 } });
			expect(fresh.observation).toBeUndefined();

			// Runs it said nothing of are counted as such, not as useful.
			health.ran("a", true);
			expect(health.view("a", facts).results.unsaid).toBe(1);

			// And everything ages out.
			now += HEALTH_MS + 1;
			expect(health.view("a", facts)).toMatchObject({ runs: { completed: 0, failed: 0 }, results: { useful: 0 } });
			expect(health.view("a", facts).lastUseful).toBeUndefined();
		});
	});

	it("says what holds first: a person's pause, a missing dependency, failing runs, a quiet week", async () => {
		await inside(agent("health-states"), (_instance, state) => {
			let now = 10 * HEALTH_MS;
			const health = new AgentHealth(state.storage.kv, () => now);
			for (let i = 0; i < 3; i++) health.ran("b", false);
			expect(health.view("b", facts)).toMatchObject({ state: "failing", text: "Its last 3 runs failed.", runs: { completed: 0, failed: 3 } });
			const missing = [{ kind: "connector" as const, text: "its connector factory-read is no longer connected" }, { kind: "limit" as const, text: "it is over today's limit" }];
			expect(health.view("b", { ...facts, dependencies: missing })).toMatchObject({ state: "blocked", text: "Blocked: its connector factory-read is no longer connected, and 1 more." });
			// Paused on purpose is not a fault, whatever else is true.
			expect(health.view("b", { ...facts, dependencies: [], pausedBy: "user" })).toMatchObject({ state: "paused", text: "Paused by you. It runs again once resumed." });

			now += 1000;
			for (let i = 0; i < 4; i++) {
				health.ran("c", true);
				health.said("c", { result: "nothing_new", sources: "checked", note: "no new posts" });
			}
			expect(health.view("c", facts)).toMatchObject({ state: "quiet", text: "It ran 4 times in 7 days and reported nothing useful.", lastSourcesChecked: now });
		});
	});
});

describe("an agent's health, live", () => {
	it("takes run_outcome from the agent's own chat, needs a note for anything but a clean run, and shows it at GET /agents/<id>/health", async () => {
		const stub = agent("health-live");
		const ricky = await make(stub, "Ricky");
		expect((await call(stub, `/agents/${ricky.id}/health`)).body).toMatchObject({ state: "on_demand", days: 7, approvalsWaiting: 0, dependencies: [] });
		expect((await call(stub, "/agents/nobody/health")).status).toBe(404);

		const results: string[] = [];
		const toolResult = (context: any) => {
			results.push(JSON.stringify((context.messages as any[]).findLast((m) => m.role === "toolResult")?.content));
			return fauxAssistantMessage("Done.");
		};
		faux.setResponses([fauxAssistantMessage([fauxToolCall("run_outcome", { result: "blocked", sources: "unavailable" })], { stopReason: "toolUse" }), toolResult]);
		const sent = await call(stub, `/submit?conversation=${ricky.conversationId}`, "POST", { text: "check" });
		await call(stub, `/wait?submission=${sent.body.submissionId}`);
		await settle(stub);
		expect(results[0]).toContain("Add a note");
		expect((await call(stub, `/agents/${ricky.id}/health`)).body.observation).toBeUndefined();

		faux.setResponses([fauxAssistantMessage([fauxToolCall("run_outcome", { result: "blocked", sources: "unavailable", note: " Firecrawl is out\nof credits " })], { stopReason: "toolUse" }), toolResult]);
		const again = await call(stub, `/submit?conversation=${ricky.conversationId}`, "POST", { text: "check again" });
		await call(stub, `/wait?submission=${again.body.submissionId}`);
		await settle(stub);
		expect(results[1]).toContain("Noted.");
		const health = (await call(stub, `/agents/${ricky.id}/health`)).body;
		expect(health).toMatchObject({ state: "blocked", observation: { kind: "blocked", note: "Firecrawl is out of credits" }, text: "Ricky said it was blocked: Firecrawl is out of credits" });

		// Main's list of agents carries the line, for an agent something is off with.
		let listed = "";
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("agents", { action: "list" })], { stopReason: "toolUse" }),
			(context: any) => {
				listed = JSON.stringify((context.messages as any[]).findLast((m) => m.role === "toolResult")?.content);
				return fauxAssistantMessage("Listed.");
			},
		]);
		const asked = await call(stub, "/submit", "POST", { text: "how are the agents?" });
		await call(stub, `/wait?submission=${asked.body.submissionId}`);
		await settle(stub);
		expect(listed).toContain("health: Ricky said it was blocked: Firecrawl is out of credits");

		// Deleted with the agent.
		await call(stub, `/agents/${ricky.id}`, "DELETE");
		expect(await inside(stub, (instance) => instance.health.outcomes(ricky.id))).toEqual([]);
	});

	it("doesn't call an agent on demand when only an event trigger starts it", async () => {
		const stub = agent("health-trigger");
		const { id } = await make(stub, "Builder");
		expect((await call(stub, `/agents/${id}/health`)).body.state).toBe("on_demand");
		await inside(stub, (instance) => instance.events.setTriggers(id, [{ source: "github", type: "failed", note: "Fix it." }]));
		expect((await call(stub, `/agents/${id}/health`)).body.state).toBe("healthy");
	});

	it("counts an unattended run that ended, names a manual pause as meant, and a limit as in the way", async () => {
		const stub = agent("health-runs");
		const main = { id: "main", name: "Main", conversationId: 1 };
		const growth = await make(stub, "Growth", { runsPerDay: 1 });
		faux.setResponses([fauxAssistantMessage("Drafted.")]);
		await inside(stub, async (instance) => instance.sendMessage({ ...main, conversationId: instance.root.id }, "Growth", "Draft the campaign.", "1:call-1"));
		await settle(stub);
		await inside(stub, (instance) => instance.agentCaps.sweep());
		const after = (await call(stub, `/agents/${growth.id}/health`)).body;
		expect(after.runs).toEqual({ completed: 1, failed: 0 });
		expect(after.results.unsaid).toBe(1);
		// Its one run a day is used: that is what is in its way now.
		expect(after).toMatchObject({ state: "blocked", dependencies: [{ kind: "limit" }] });

		await call(stub, `/agents/${growth.id}`, "PATCH", { runsPerDay: 5, paused: true });
		expect((await call(stub, `/agents/${growth.id}/health`)).body).toMatchObject({ state: "paused", dependencies: [], text: "Paused by you. It runs again once resumed." });
	});
});
