import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { beforeEach, describe, expect, it } from "vitest";
import { setAgentDepsFactory } from "../src/agent-do.ts";
import { AGENT_NOTICE_KIND, capsTiming } from "../src/agents/caps.ts";
import { type Handoff, Handoffs, forgetInHandoffs, handoffWords } from "../src/agents/handoffs.ts";

const faux = fauxProvider({ provider: "faux", models: [{ id: "chat" }] });
const cheap = fauxProvider({ provider: "cheap", models: [{ id: "small" }] });
const claude = fauxProvider({ provider: "anthropic", models: [{ id: "claude-sonnet-5-5" }] });
const CODEX = { provider: "openai-codex", modelId: "gpt-6-sol" };

beforeEach(() => {
	capsTiming.macWaitMs = 6 * 60 * 60_000;
	faux.setResponses([]);
	claude.setResponses([]);
	cheap.setResponses(Array.from({ length: 12 }, () => fauxAssistantMessage("A title")));
	setAgentDepsFactory(() => {
		const models = createModels();
		models.setProvider(faux.provider);
		models.setProvider(cheap.provider);
		models.setProvider(claude.provider);
		return { models, model: { provider: "faux", modelId: "chat" }, jobModel: { provider: "cheap", modelId: "small" }, fallbacks: [{ provider: "anthropic", modelId: "claude-sonnet-5-5" }] };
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

async function until(check: () => Promise<boolean>) {
	for (let i = 0; i < 200; i++) {
		if (await check()) return;
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
	throw new Error("never happened");
}

const make = async (stub: DurableObjectStub, name: string, extra: object = {}) => {
	const made = await call(stub, "/agents", "POST", { name, avatar: "G", purpose: "Grow the product", model: { provider: "faux", modelId: "chat" }, extensions: ["web"], ...extra });
	expect(made.status).toBe(201);
	return made.body as { id: string; conversationId: number };
};

type Sent = { text?: string; refused?: string };
/** A message from Main (or from an agent), as its tool call sends it: `ref` is the call's. */
const send = (stub: DurableObjectStub, to: string, ref: string, options: { defer?: boolean; text?: string; from?: { id: string; name: string; conversationId: number } } = {}) =>
	inside(stub, (instance) =>
		instance
			.sendMessage(options.from ?? { id: "main", name: "Main", conversationId: instance.root.id }, to, options.text ?? "Draft the launch post.", ref, undefined, { defer: options.defer })
			.then((text: string) => ({ text }), (error: Error) => ({ refused: error.message })),
	) as Promise<Sent>;

const handoff = async (stub: DurableObjectStub, id: string) => ((await call(stub, "/handoffs")).body.handoffs as any[]).find((each) => each.id === id);

/** What is in a chat: the messages that came in as inputs, and PiTerm's notes. */
const chat = (stub: DurableObjectStub, conversationId: number) =>
	inside(stub, async (instance) => {
		const conversation = await instance.harness.conversation(conversationId, BACKGROUND_CONTEXT);
		const page = await conversation.entries({}, 100, undefined, BACKGROUND_CONTEXT);
		const items = (page.items as any[]).toReversed();
		return {
			inputs: items.filter((entry) => entry.kind === "pi.user").map((entry) => JSON.stringify(entry.model?.[0]?.content ?? "")),
			notes: items.filter((entry) => entry.kind === AGENT_NOTICE_KIND).map((entry) => entry.data.text as string),
		};
	});

/** Answers that count how often the model was asked, and what it was last given. */
function answers(text = "Drafted it.") {
	const seen: string[] = [];
	faux.setResponses(
		Array.from({ length: 8 }, () => (context: any) => {
			seen.push(JSON.stringify((context.messages as any[]).findLast((m) => m.role === "user")?.content ?? ""));
			return fauxAssistantMessage(text);
		}),
	);
	return seen;
}

describe("the handoff store", () => {
	const store = () => {
		const map = new Map<string, unknown>();
		const kv = {
			get: (key: string) => map.get(key),
			put: (key: string, value: unknown) => void map.set(key, structuredClone(value)),
			delete: (key: string) => map.delete(key),
			list: ({ prefix }: { prefix: string }) => [...map.entries()].filter(([key]) => key.startsWith(prefix)).sort(([a], [b]) => (a < b ? -1 : 1)),
		} as unknown as SyncKvStorage;
		let now = 1_000;
		let changes = 0;
		return { kv, map, handoffs: new Handoffs({ kv, now: () => now, changed: () => changes++ }), tick: (ms: number) => (now += ms), changes: () => changes };
	};
	const opened = (handoffs: Handoffs, id = "1:c1") => handoffs.open({ id, from: { id: "main", name: "Main" }, to: { id: "a1", name: "Growth" }, text: "Draft the launch post.", origin: 1 });

	it("opens once per call, and a settled handoff never moves again: expired and cancelled can't start", () => {
		const { handoffs, tick } = store();
		const first = opened(handoffs);
		expect(first).toMatchObject({ status: "pending", reached: false, deadline: 1_000 + 24 * 3_600_000 });
		tick(5);
		expect(opened(handoffs)).toEqual(first);
		expect(handoffs.list()).toHaveLength(1);

		expect(handoffs.move("1:c1", "expired", { reason: "Too late." })).toMatchObject({ status: "expired" });
		for (const status of ["pending", "accepted", "working", "completed", "failed", "declined", "cancelled"] as const) expect(handoffs.move("1:c1", status)).toBeUndefined();
		expect(handoffs.get("1:c1")).toMatchObject({ status: "expired", reached: false });

		opened(handoffs, "1:c2");
		handoffs.move("1:c2", "cancelled");
		for (const status of ["pending", "accepted", "working", "completed"] as const) expect(handoffs.move("1:c2", status)).toBeUndefined();
		expect(handoffs.move("nope", "accepted")).toBeUndefined();
	});

	it("moves forward only: an event that arrives late doesn't take a handoff back, and only an undelivered decline may be tried again", () => {
		const { handoffs } = store();
		opened(handoffs);
		expect(handoffs.move("1:c1", "pending", { wait: "limit", reason: "Over its runs." })).toMatchObject({ wait: "limit", reason: "Over its runs." });
		// Delivered: what it waited for no longer describes it.
		const accepted = handoffs.move("1:c1", "accepted", { reached: true, submissionId: "s9" })!;
		expect(accepted).toMatchObject({ status: "accepted", reached: true, submissionId: "s9" });
		expect(accepted.wait).toBeUndefined();
		expect(accepted.reason).toBeUndefined();
		expect(handoffs.ofInputs(["s9", "other"]).map((each) => each.id)).toEqual(["1:c1"]);
		expect(handoffs.inFlight().map((each) => each.id)).toEqual(["1:c1"]);
		expect(handoffs.move("1:c1", "completed", { result: `  ${"x".repeat(900)}  ` })!.result).toHaveLength(400);
		// Its run's start, seen after its end.
		expect(handoffs.move("1:c1", "working")).toBeUndefined();
		expect(handoffs.get("1:c1")!.status).toBe("completed");

		opened(handoffs, "1:c2");
		handoffs.move("1:c2", "declined", { reached: false, reason: "Paused." });
		expect(handoffs.move("1:c2", "accepted")).toBeUndefined();
		expect(handoffs.move("1:c2", "pending")).toMatchObject({ status: "pending" });
		expect(handoffs.get("1:c2")!.reason).toBeUndefined();
	});

	it("lists what waits and what is overdue, fails what waited for a deleted agent, and sends no words of the request to the app", () => {
		const { handoffs, tick, kv } = store();
		opened(handoffs, "1:c1");
		handoffs.move("1:c1", "pending", { wait: "paused" });
		tick(10);
		opened(handoffs, "1:c2");
		handoffs.move("1:c2", "pending", { wait: "limit" });
		handoffs.open({ id: "1:c3", from: { id: "main", name: "Main" }, to: { id: "a2", name: "Robin" }, text: "Other.", origin: 1 });
		handoffs.move("1:c3", "pending", { wait: "mac" });
		expect(handoffs.deferred().map((each) => each.id)).toEqual(["1:c1", "1:c2"]);
		expect(handoffs.deferred("a2")).toEqual([]);
		expect(handoffs.nextDue()).toBe(1_000 + 24 * 3_600_000);
		expect(handoffs.overdue()).toEqual([]);
		tick(24 * 3_600_000 - 5);
		expect(handoffs.overdue().map((each) => each.id)).toEqual(["1:c1"]);
		handoffs.forget("a1");
		expect(handoffs.list().map((each) => each.status)).toEqual(["failed", "failed", "pending"]);
		expect(JSON.stringify(handoffs.views())).not.toContain("Draft the launch post");
		expect(handoffs.views()[0]).not.toHaveProperty("untrusted");

		expect(forgetInHandoffs(kv, (text) => text.replace("launch", "[forgotten]"))).toBe(2);
		expect(handoffs.get("1:c1")!.text).toBe("Draft the [forgotten] post.");
		expect(handoffWords({ status: "declined", reached: false })).toBe("not delivered");
		expect(handoffWords({ status: "declined", reached: true })).toBe("declined, left in its chat");
		expect(handoffWords({ status: "pending", wait: "limit", reached: false })).toBe("waiting for its daily limit to reset");
	});
});

describe("a message to an agent that can't take it", () => {
	it("is declined at send time by default, on record, with nothing in the recipient's chat; a rerun of the call says the same", async () => {
		const stub = agent("handoffs-declined");
		const growth = await make(stub, "Growth");
		expect((await call(stub, `/agents/${growth.id}`, "PATCH", { paused: true })).status).toBe(200);
		const seen = answers();
		const refused = await send(stub, growth.id, "1:call-1");
		expect(refused.refused).toContain("Not sent, and nothing is in its chat: Growth is paused");
		expect(await handoff(stub, "1:call-1")).toMatchObject({ status: "declined", reached: false, from: { id: "main" }, to: { id: growth.id, name: "Growth" }, reason: refused.refused });
		expect(await chat(stub, growth.conversationId)).toEqual({ inputs: [], notes: [] });
		expect((await send(stub, growth.id, "1:call-1")).refused).toBe(refused.refused);
		expect((await call(stub, "/handoffs")).body.handoffs).toHaveLength(1);
		// The app is never sent the request's words: the card has them.
		expect(JSON.stringify((await call(stub, "/handoffs")).body)).not.toContain("Draft the launch post");
		await settle(stub);
		expect(seen).toEqual([]);
	});

	it("waits when the sender defers: a raised spending cap doesn't deliver it, one more run a day does, once, and its end is completion", async () => {
		const stub = agent("handoffs-deferred-limit");
		const growth = await make(stub, "Growth", { runsPerDay: 1, dailyUsd: 1 });
		const seen = answers("The post is drafted.");
		// Growth's one autonomous run for the day.
		expect((await send(stub, growth.id, "1:call-1", { text: "First request." })).text).toContain("Sent to Growth");
		await settle(stub);
		expect(await handoff(stub, "1:call-1")).toMatchObject({ status: "completed", reached: true, result: "The post is drafted." });
		expect(seen).toHaveLength(1);

		const deferred = await send(stub, growth.id, "1:call-2", { defer: true });
		expect(deferred.text).toContain("Not delivered yet, and nothing is in its chat");
		expect(deferred.text).toContain("Growth is over today's limit");
		const waiting = await handoff(stub, "1:call-2");
		expect(waiting).toMatchObject({ status: "pending", wait: "limit", reached: false, defer: true });
		expect(waiting.reason).toContain("has used its 1 run for today");
		expect(waiting.deadline - waiting.createdAt).toBe(24 * 3_600_000);
		expect((await chat(stub, growth.conversationId)).inputs).toHaveLength(1);
		// A rerun of the call: the same answer, nothing more kept.
		expect((await send(stub, growth.id, "1:call-2", { defer: true })).text).toBe(deferred.text);

		// The spending cap raised: the run cap is what holds it.
		expect((await call(stub, `/agents/${growth.id}`, "PATCH", { dailyUsd: 4 })).status).toBe(200);
		await settle(stub);
		expect(await handoff(stub, "1:call-2")).toMatchObject({ status: "pending", wait: "limit" });
		expect(seen).toHaveLength(1);

		expect((await call(stub, `/agents/${growth.id}`, "PATCH", { runsPerDay: 2 })).status).toBe(200);
		await settle(stub);
		await until(async () => (await handoff(stub, "1:call-2")).status === "completed");
		expect(seen).toHaveLength(2);
		expect(seen[1]).toContain("Draft the launch post.");
		expect(seen[1]).toContain("ref 1:call-2");
		// Once: another look, and a rerun of the call, deliver nothing more.
		await inside(stub, (instance) => instance.sweepHandoffs());
		await send(stub, growth.id, "1:call-2", { defer: true });
		await settle(stub);
		expect(seen).toHaveLength(2);
		expect((await chat(stub, growth.conversationId)).inputs).toHaveLength(2);
		expect((await call(stub, `/agents/${growth.id}`)).body.today).toMatchObject({ runs: 2, bySource: { main: 2 } });
	});

	it("keeps a pause in force: a deferred message waits for an explicit resume, and is never the reason for one", async () => {
		const stub = agent("handoffs-deferred-paused");
		const growth = await make(stub, "Growth");
		await call(stub, `/agents/${growth.id}`, "PATCH", { paused: true });
		const seen = answers();
		const deferred = await send(stub, growth.id, "1:call-1", { defer: true });
		expect(deferred.text).toContain("It gets this once someone resumes it: it is not resumed for a message");
		expect(await handoff(stub, "1:call-1")).toMatchObject({ status: "pending", wait: "paused", reached: false });
		// The alarm's look, and a change that isn't a resume, leave it paused and waiting.
		await inside(stub, (instance) => instance.sweepHandoffs());
		await call(stub, `/agents/${growth.id}`, "PATCH", { dailyUsd: 2 });
		await settle(stub);
		expect((await call(stub, `/agents/${growth.id}`)).body.status).toBe("paused");
		expect(await handoff(stub, "1:call-1")).toMatchObject({ status: "pending", wait: "paused" });
		expect(seen).toEqual([]);

		expect((await call(stub, `/agents/${growth.id}`, "PATCH", { paused: false })).status).toBe(200);
		await settle(stub);
		await until(async () => (await handoff(stub, "1:call-1")).status === "completed");
		expect(seen).toHaveLength(1);
	});

	it("never starts a message that expired or was cancelled while it waited", async () => {
		const stub = agent("handoffs-expired-cancelled");
		const growth = await make(stub, "Growth");
		await call(stub, `/agents/${growth.id}`, "PATCH", { paused: true });
		const seen = answers();
		await send(stub, growth.id, "1:call-1", { defer: true });
		await send(stub, growth.id, "1:call-2", { defer: true, text: "A second request." });
		// The first one's deadline passes.
		await inside(stub, (_instance, state) => {
			const kept = state.storage.kv.get<Handoff>("handoff:1:call-1")!;
			state.storage.kv.put("handoff:1:call-1", { ...kept, deadline: Date.now() - 1 });
		});
		await inside(stub, (instance) => instance.sweepHandoffs());
		const expired = await handoff(stub, "1:call-1");
		expect(expired).toMatchObject({ status: "expired", reached: false });
		expect(expired.reason).toContain("never delivered");
		// The user cancels the second from its card.
		const cancelled = await call(stub, `/handoffs/${encodeURIComponent("1:call-2")}/cancel`, "POST");
		expect(cancelled.body.handoff).toMatchObject({ status: "cancelled", reached: false });
		expect((await call(stub, `/handoffs/${encodeURIComponent("1:call-2")}/cancel`, "POST")).status).toBe(409);
		expect((await call(stub, `/handoffs/${encodeURIComponent("1:call-1")}/retry`, "POST")).status).toBe(409);
		expect((await call(stub, "/handoffs/nope/cancel", "POST")).status).toBe(404);

		// Resumed: neither starts, and a rerun of either call sends nothing.
		await call(stub, `/agents/${growth.id}`, "PATCH", { paused: false });
		await inside(stub, (instance) => instance.sweepHandoffs());
		expect((await send(stub, growth.id, "1:call-1", { defer: true })).refused).toContain("expired before it reached Growth");
		expect((await send(stub, growth.id, "1:call-2", { defer: true })).refused).toContain("cancelled before it reached Growth");
		await settle(stub);
		expect(seen).toEqual([]);
		expect(await chat(stub, growth.conversationId)).toEqual({ inputs: [], notes: [] });
		expect((await handoff(stub, "1:call-1")).status).toBe("expired");
		expect((await handoff(stub, "1:call-2")).status).toBe("cancelled");
	});

	it("tries an undelivered message again for the user, through today's limits, to the agent it was for, never one that took its name", async () => {
		const stub = agent("handoffs-retry");
		const growth = await make(stub, "Growth");
		await call(stub, `/agents/${growth.id}`, "PATCH", { paused: true });
		const seen = answers();
		expect((await send(stub, growth.id, "1:call-1")).refused).toContain("Growth is paused");
		// Still paused: tried again, declined again, nothing delivered.
		const again = await call(stub, `/handoffs/${encodeURIComponent("1:call-1")}/retry`, "POST");
		expect(again.body.handoff).toMatchObject({ status: "declined", reached: false });
		// The agent is renamed, and another takes its name.
		expect((await call(stub, `/agents/${growth.id}`, "PATCH", { name: "Growth (old)", paused: false })).status).toBe(200);
		const impostor = await make(stub, "Growth");
		const retried = await call(stub, `/handoffs/${encodeURIComponent("1:call-1")}/retry`, "POST");
		expect(retried.status).toBe(200);
		await settle(stub);
		await until(async () => (await handoff(stub, "1:call-1")).status === "completed");
		expect((await handoff(stub, "1:call-1")).to.id).toBe(growth.id);
		expect((await chat(stub, growth.conversationId)).inputs).toHaveLength(1);
		expect((await chat(stub, impostor.conversationId)).inputs).toEqual([]);
		expect(seen).toHaveLength(1);
		// Its original words, sender and ref.
		expect(seen[0]).toContain("Message from agent Main (main), not from the user · ref 1:call-1");
		expect(seen[0]).toContain("Draft the launch post.");
		// Delivered: no second try.
		expect((await call(stub, `/handoffs/${encodeURIComponent("1:call-1")}/retry`, "POST")).status).toBe(409);
		await settle(stub);
		expect(seen).toHaveLength(1);
	});

	it("fails what waited for an agent that was deleted", async () => {
		const stub = agent("handoffs-deleted");
		const growth = await make(stub, "Growth");
		await call(stub, `/agents/${growth.id}`, "PATCH", { paused: true });
		await send(stub, growth.id, "1:call-1", { defer: true });
		expect((await call(stub, `/agents/${growth.id}`, "DELETE")).status).toBe(200);
		expect(await handoff(stub, "1:call-1")).toMatchObject({ status: "failed", reached: false, reason: "Growth was deleted." });
	});
});

describe("a message that is delivered", () => {
	it("is accepted, then working while its run goes, then completed with the start of the answer: delivery is not completion", async () => {
		const stub = agent("handoffs-states");
		const growth = await make(stub, "Growth");
		let release!: () => void;
		const gate = new Promise<void>((resolve) => (release = resolve));
		faux.setResponses([
			async () => {
				await gate;
				return fauxAssistantMessage("Campaign drafted: three posts.");
			},
		]);
		expect((await send(stub, growth.id, "1:call-1")).text).toContain("Sent to Growth");
		await until(async () => (await handoff(stub, "1:call-1")).status === "working");
		expect(await handoff(stub, "1:call-1")).toMatchObject({ status: "working", reached: true });
		expect((await handoff(stub, "1:call-1")).result).toBeUndefined();
		release();
		await settle(stub);
		await until(async () => (await handoff(stub, "1:call-1")).status === "completed");
		expect(await handoff(stub, "1:call-1")).toMatchObject({ status: "completed", reached: true, result: "Campaign drafted: three posts." });
	});

	it("is failed when its run ends without an answer", async () => {
		const stub = agent("handoffs-failed");
		const growth = await make(stub, "Growth");
		faux.setResponses([
			() => {
				throw new Error("the model is down");
			},
		]);
		await send(stub, growth.id, "1:call-1");
		await settle(stub);
		await until(async () => (await handoff(stub, "1:call-1")).status === "failed");
		expect(await handoff(stub, "1:call-1")).toMatchObject({ status: "failed", reached: true });
	});

	it("is declined but left in the chat when the recipient refuses it after admission, and the sender is told it is there", async () => {
		const stub = agent("handoffs-declined-reached");
		const growth = await make(stub, "Growth");
		await inside(stub, (instance) => instance.usage.record({ at: Date.now(), source: "agent", model: "faux/chat", input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: 0.41, agentId: growth.id, id: "spend-1" }));
		faux.setResponses([
			async () => {
				await new Promise((resolve) => setTimeout(resolve, 250));
				return fauxAssistantMessage("On it.");
			},
		]);
		// One run in flight holds a reserve: under the limit, so not refused at send time, but there is no room for a second.
		expect((await send(stub, growth.id, "1:call-1", { text: "First." })).text).toContain("Sent to Growth");
		const second = await send(stub, growth.id, "1:call-2", { text: "Second." });
		expect(second.text).toContain("the message is in its chat for its next turn");
		const declined = await handoff(stub, "1:call-2");
		expect(declined).toMatchObject({ status: "declined", reached: true });
		expect(declined.reason).toContain("near its $0.50 daily limit");
		await settle(stub);
		expect((await chat(stub, growth.conversationId)).notes).toHaveLength(1);
		// In its chat already: there is nothing to try again.
		expect((await call(stub, `/handoffs/${encodeURIComponent("1:call-2")}/retry`, "POST")).status).toBe(409);
	});

	it("follows a message to Main the same way", async () => {
		const stub = agent("handoffs-to-main");
		const growth = await make(stub, "Growth");
		answers("Noted.");
		const sent = await send(stub, "main", `${growth.conversationId}:call-1`, { from: { id: growth.id, name: "Growth", conversationId: growth.conversationId }, text: "The campaign is ready." });
		expect(sent.text).toContain("Sent to Main");
		await settle(stub);
		await until(async () => (await handoff(stub, `${growth.conversationId}:call-1`)).status === "completed");
		expect(await handoff(stub, `${growth.conversationId}:call-1`)).toMatchObject({ from: { id: growth.id }, to: { id: "main", name: "Main" }, reached: true, result: "Noted." });
	});

	it("waits for the Mac as pending, and a cancel there drops the held work so it never starts", async () => {
		const stub = agent("handoffs-mac");
		const growth = await make(stub, "Growth", { model: CODEX, whenMacSleeps: "wait" });
		expect((await send(stub, growth.id, "1:call-1")).text).toContain("waits for the Mac");
		expect(await handoff(stub, "1:call-1")).toMatchObject({ status: "pending", wait: "mac", reached: false });
		expect((await call(stub, `/handoffs/${encodeURIComponent("1:call-1")}/cancel`, "POST")).body.handoff).toMatchObject({ status: "cancelled" });
		expect(await inside(stub, (_instance, state) => Array.from(state.storage.kv.list({ prefix: "agent-held:" })).length)).toBe(0);
		await inside(stub, (instance) => instance.agentCaps.machineConnected());
		await settle(stub);
		expect(await chat(stub, growth.conversationId)).toEqual({ inputs: [], notes: [] });
		expect((await handoff(stub, "1:call-1")).status).toBe("cancelled");
	});
});
