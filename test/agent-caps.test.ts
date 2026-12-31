import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { beforeEach, describe, expect, it } from "vitest";
import { AgentDoc } from "@earendil-works/pi-durable";
import { setAgentDepsFactory } from "../src/agent-do.ts";
import { Agents } from "../src/agents/agents.ts";
import { AGENT_NOTICE_KIND, capsTiming } from "../src/agents/caps.ts";
import { REMINDERS_KEY } from "../src/reminders/reminders.ts";
import { relayProvider, WAITS_FOR_MAC } from "../src/runner/relay-provider.ts";
import { versions } from "../src/runner/versions.ts";
import { hello } from "./helpers.ts";

/** The chat's model. Its answers cost nothing: a test's spend is written into the usage ledger as the usage hook would. */
const faux = fauxProvider({ provider: "faux", models: [{ id: "chat" }] });
/** The job model: helpers' and the one that names chats. */
const cheap = fauxProvider({ provider: "cheap", models: [{ id: "small" }] });
/** What answers for a relayed model while no Mac relays it. */
const claude = fauxProvider({ provider: "anthropic", models: [{ id: "claude-sonnet-5-5" }] });
const CODEX = { provider: "openai-codex", modelId: "gpt-6-sol" };

/** The pages helpers' and agents' web_fetch read: a tool that ran leaves its URL here. */
let fetched: string[] = [];

const helperAnswer = (answer: string) => async (context: unknown) => fauxAssistantMessage(JSON.stringify(context).includes("You name chats") ? "A title" : answer);

beforeEach(() => {
	capsTiming.macWaitMs = 6 * 60 * 60_000;
	fetched = [];
	faux.setResponses([]);
	claude.setResponses([]);
	cheap.setResponses(Array.from({ length: 6 }, () => helperAnswer("A title")));
	setAgentDepsFactory(() => {
		const models = createModels();
		models.setProvider(faux.provider);
		models.setProvider(cheap.provider);
		models.setProvider(claude.provider);
		return { models, model: { provider: "faux", modelId: "chat" }, jobModel: { provider: "cheap", modelId: "small" }, fallbacks: [{ provider: "anthropic", modelId: "claude-sonnet-5-5" }],
			web: {
				fetchPage: async (url: string) => {
					fetched.push(url);
					return { markdown: "A page.", via: "test" };
				},
			},
		};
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
	const settled = (await call(stub, `/wait?submission=${submitted.body.submissionId}`)).body;
	await settle(stub);
	return settled;
}

async function until(check: () => Promise<boolean>) {
	for (let i = 0; i < 200; i++) {
		if (await check()) return;
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
	throw new Error("never happened");
}

const scout = { name: "Reddit scout", avatar: "🔭", purpose: "Find app ideas", model: { provider: "faux", modelId: "chat" }, extensions: ["web", "reminders", "helpers"] };

const make = async (stub: DurableObjectStub, extra: object = {}) => {
	const made = await call(stub, "/agents", "POST", { ...scout, ...extra });
	expect(made.status).toBe(201);
	return made.body as { id: string; conversationId: number };
};

/** Unattended work into an agent's chat, as a background helper's report is delivered. */
const deliver = (stub: DurableObjectStub, id: string, n: number) =>
	inside(stub, (instance) => instance.agentCaps.deliver(instance.agents.live(id), { content: `[report ${n}]`, requestId: `background-report:test-${n}`, what: `report ${n}` })) as Promise<string>;

const spend = (stub: DurableObjectStub, agentId: string, cost: number, at = Date.now()) =>
	inside(stub, (instance) => instance.usage.record({ at, source: "agent", model: "faux/chat", input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost, agentId, id: `spend-${at}-${cost}-${Math.random()}` }));

const notices = (stub: DurableObjectStub, conversationId: number) =>
	inside(stub, async (instance) => {
		const conversation = await instance.harness.conversation(conversationId, BACKGROUND_CONTEXT);
		const page = await conversation.entries({}, 100, undefined, BACKGROUND_CONTEXT);
		return (page.items as any[]).filter((entry) => entry.kind === AGENT_NOTICE_KIND).map((entry) => entry.data.text as string).reverse();
	});

const record = (stub: DurableObjectStub, id: string) => call(stub, `/agents/${id}`).then((r) => r.body);

const lastUser = (context: any) => JSON.stringify((context.messages as any[]).findLast((m) => m.role === "user")?.content ?? "");

describe("the reservation before an unattended run", () => {
	it("starts a run under the limit, keeps the reserve per run in flight, and refuses at the limit: written down, paused for the day", async () => {
		const stub = agent("caps-reserve");
		const { id, conversationId } = await make(stub);
		await spend(stub, id, 0.41);
		const seen: string[] = [];
		faux.setResponses([
			async (context) => {
				seen.push(lastUser(context));
				await new Promise((resolve) => setTimeout(resolve, 200));
				return fauxAssistantMessage("On it.");
			},
		]);
		// $0.41 + $0.05 for this run is under $0.50; a second at once would be $0.51 with the first's reserve.
		expect(await deliver(stub, id, 1)).toBe("submitted");
		expect(await deliver(stub, id, 2)).toBe("refused");
		await settle(stub);
		expect(seen).toEqual([expect.stringContaining("[report 1]")]);
		expect(await notices(stub, conversationId)).toEqual(["Reddit scout is near its $0.50 daily limit with other work of its running, so report 2 came in without starting a run."]);
		const context = JSON.stringify((await call(stub, `/context?conversation=${conversationId}`)).body);
		expect(context).toContain("[pi-term, not the user: Reddit scout is near its $0.50 daily limit");
		expect(context).toContain("[report 2]");
		expect(await record(stub, id)).toMatchObject({ status: "active", today: { runs: 1, overLimit: false } });
		expect(await inside(stub, (_instance, state) => Array.from(state.storage.kv.list({ prefix: `agent-run:${id}:` })).length)).toBe(0);

		await spend(stub, id, 0.05);
		expect(await deliver(stub, id, 3)).toBe("refused");
		expect((await notices(stub, conversationId)).at(-1)).toBe("Reddit scout reached its $0.50 daily limit, so report 3 came in without starting a run.");
		expect(await record(stub, id)).toMatchObject({ status: "paused", pausedReason: "cap" });
		expect((await call(stub, `/agents/${id}`, "PATCH", { dailyUsd: 1 })).status).toBe(200);
		expect(await record(stub, id)).toMatchObject({ status: "active" });
		faux.setResponses([fauxAssistantMessage("Again.")]);
		expect(await deliver(stub, id, 4)).toBe("submitted");
		await settle(stub);
	});
});

describe("during an unattended run", () => {
	it("blocks a tool call in an unattended run once the agent is over its limit (beforeTool)", async () => {
		const stub = agent("caps-block");
		const { id } = await make(stub);
		// Only the tool block: the stop after the answer is switched off.
		const instance = await inside(stub, (inner) => {
			inner.agentCaps.checkSpend = async () => {};
			return inner;
		});
		let results: string[] = [];
		faux.setResponses([
			async () => {
				// Over the limit by the time its tool would run (another call of its spent meanwhile).
				instance.usage.record({ at: Date.now(), source: "agent", model: "faux/chat", input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: 1, agentId: id, id: "elsewhere" });
				return fauxAssistantMessage([fauxToolCall("remind", { action: "set", text: "Blocked", in_minutes: 30 })], { stopReason: "toolUse" });
			},
			(context) => {
				results = (context.messages as any[]).filter((m) => m.role === "toolResult").map((m) => `${m.isError ? "error: " : ""}${m.content.map((c: any) => c.text ?? "").join("")}`);
				return fauxAssistantMessage("Stopping.");
			},
		]);
		expect(await deliver(stub, id, 1)).toBe("submitted");
		await settle(stub);
		expect(results).toEqual([expect.stringMatching(/^error: [^]*Tool call blocked: Reddit scout reached its \$0\.50 daily limit: tools don't run in work it started on its own until midnight/)]);
		expect(await inside(stub, (_instance, state) => state.storage.kv.get(REMINDERS_KEY))).toBeUndefined();
	});
});

describe("the user's own turns", () => {
	it("are held over the spend limit until the user says to go on once, or raises it; then their tools run", async () => {
		const stub = agent("caps-user");
		const { id, conversationId } = await make(stub);
		await spend(stub, id, 0.75);
		// Not until the user says the limit is for their own messages too: its default is not one they chose.
		expect((await record(stub, id)).today).toMatchObject({ overLimit: true, holdsUser: false });
		faux.setResponses([fauxAssistantMessage("Hello.")]);
		expect((await ask(stub, conversationId, "hello")).status).toBe("done");
		expect((await call(stub, `/agents/${id}/holds-user`, "PUT", { on: true })).body.today).toMatchObject({ holdsUser: true, held: true });
		// Held: nothing is submitted, and the reason names the limit.
		const held = await call(stub, `/submit?conversation=${conversationId}`, "POST", { text: "remind me in half an hour" });
		expect(held).toMatchObject({ status: 409, body: { error: "Reddit scout reached its $0.50 daily limit." } });
		expect((await record(stub, id)).today).toMatchObject({ overLimit: true, held: true });
		// "Continue once" lets one message through, and only one.
		expect((await call(stub, `/agents/${id}/continue-once`, "POST")).body.today).toMatchObject({ once: true });
		faux.setResponses([fauxAssistantMessage([fauxToolCall("remind", { action: "set", text: "The user's own", in_minutes: 30 })], { stopReason: "toolUse" }), fauxAssistantMessage("Set.")]);
		expect((await ask(stub, conversationId, "remind me in half an hour")).status).toBe("done");
		expect((await inside(stub, (_instance, state) => state.storage.kv.get<any[]>(REMINDERS_KEY)))?.map((r) => r.text)).toEqual(["The user's own"]);
		expect(await notices(stub, conversationId)).toEqual([]);
		const shown = await record(stub, id);
		expect(shown.today).toMatchObject({ usd: expect.any(Number), runs: 0, overLimit: true });
		expect(shown.today.usd).toBeGreaterThanOrEqual(0.75);
		const summary = (await inside(stub, (instance) => instance.summaries())).find((row: any) => row.agent?.id === id);
		expect(summary.agent.today).toMatchObject({ runs: 0, overLimit: true });
		expect((await call(stub, "/agents")).body.agents[0].today).toMatchObject({ overLimit: true, held: true });
		expect((await call(stub, `/submit?conversation=${conversationId}`, "POST", { text: "and again" })).status).toBe(409);
		// A higher limit takes them again; so does none.
		const raised = await call(stub, `/agents/${id}`, "PATCH", { dailyUsd: 5 });
		expect(raised.body, JSON.stringify(raised.body)).toHaveProperty("today");
		expect(raised.body.today.held).toBeUndefined();
		faux.setResponses([fauxAssistantMessage("Here.")]);
		expect((await ask(stub, conversationId, "and again")).status).toBe("done");
		// The limit on runs is for what the agent starts on its own: it never holds the user.
		expect((await call(stub, `/agents/${id}`, "PATCH", { dailyUsd: null, runsPerDay: 1 })).status).toBe(200);
		faux.setResponses([fauxAssistantMessage("Still here.")]);
		expect((await ask(stub, conversationId, "once more")).status).toBe("done");
	});

	it("take a message sent again as the same one, spend a \"once\" only on a message that got in, and forget the setting with the agent", async () => {
		const stub = agent("caps-user-replay");
		const { id, conversationId } = await make(stub);
		faux.setResponses([fauxAssistantMessage("Hello.")]);
		const first = await call(stub, `/submit?conversation=${conversationId}`, "POST", { text: "hello", requestId: "r1" });
		expect(first.status).toBe(200);
		await spend(stub, id, 0.75);
		await call(stub, `/agents/${id}/holds-user`, "PUT", { on: true });
		// Its ack lost, the page sends it again: the server has it, so it isn't refused.
		expect(await call(stub, `/submit?conversation=${conversationId}`, "POST", { text: "hello", requestId: "r1" })).toMatchObject({ status: 200, body: { submissionId: first.body.submissionId } });
		expect((await call(stub, `/submit?conversation=${conversationId}`, "POST", { text: "new", requestId: "r2" })).status).toBe(409);
		// Nor does it use up a "Continue once"; neither does a Retry with nothing to retry.
		await call(stub, `/agents/${id}/continue-once`, "POST");
		expect((await call(stub, `/submit?conversation=${conversationId}`, "POST", { text: "hello", requestId: "r1" })).status).toBe(200);
		await expect(inside(stub, async (instance: any) => instance.retryRun(await instance.conversationFor(conversationId)))).rejects.toThrow();
		expect((await record(stub, id)).today).toMatchObject({ once: true });
		// A message steered at a chat with no run going would start one: held like any other.
		await inside(stub, (_instance, state) => state.storage.kv.delete(`agent-once:${id}`));
		expect((await call(stub, `/submit?conversation=${conversationId}`, "POST", { text: "steered", steer: true })).status).toBe(409);
		expect((await call(stub, `/agents/${id}`, "DELETE")).status).toBeLessThan(300);
		expect(await inside(stub, (_instance, state) => [...state.storage.kv.list({ prefix: "agent-holds-user:" })].length + [...state.storage.kv.list({ prefix: "agent-once:" })].length)).toBe(0);
	});
});

describe("helpers", () => {
	it("counts an agent's helpers' spend against the agent, as side work: one it waits for and one in the background", async () => {
		const stub = agent("caps-helpers");
		const { id, conversationId } = await make(stub);
		faux.setResponses([
			// Tasks of quite different lengths: the faux model's answers carry no id, so two helpers' calls with the same
			// figures in one millisecond would be one usage row (UsageLedger.record's key).
			fauxAssistantMessage([fauxToolCall("helper", { task: "Look it up." }), fauxToolCall("helper", { task: "And this one too, with every detail you can find.", background: true, title: "more" })], { stopReason: "toolUse" }),
			fauxAssistantMessage("Asked."),
			fauxAssistantMessage("Thanks, helper."),
		]);
		cheap.setResponses(Array.from({ length: 6 }, () => helperAnswer("Found it.")));
		expect((await ask(stub, conversationId, "look these up")).status).toBe("done");
		await until(async () => (await inside(stub, (instance) => instance.background.running().length)) === 0);
		await settle(stub);
		const rows = await inside(stub, (_instance, state) =>
			state.storage.sql.exec("SELECT conversation_id, source, agent_id FROM usage_calls WHERE conversation_id != ? ORDER BY at", conversationId).toArray(),
		);
		const helpers = rows.filter((row: any) => row.source === "side");
		expect(new Set(helpers.map((row: any) => row.conversation_id)).size).toBe(2);
		for (const row of helpers) expect(row).toMatchObject({ agent_id: id });
		for (const row of helpers) expect(await inside(stub, (_instance, state) => state.storage.kv.get(`conversation-agent:${row.conversation_id}`))).toEqual({ agentId: id });
	});

	it("brings a background helper's report into a run under the limit, and writes it down without one while paused or over", async () => {
		const stub = agent("caps-background");
		const { id, conversationId } = await make(stub);
		const seen: string[] = [];
		const start = (title: string) => fauxAssistantMessage([fauxToolCall("helper", { task: `Look up ${title}.`, background: true, title })], { stopReason: "toolUse" });
		const answering = (context: unknown) => {
			seen.push(lastUser(context));
			return fauxAssistantMessage("Noted.");
		};
		cheap.setResponses(Array.from({ length: 12 }, () => helperAnswer("Found it.")));
		const helped = async (title: string) => {
			faux.setResponses([start(title), fauxAssistantMessage("Running."), answering]);
			expect((await ask(stub, conversationId, `look up ${title} in the background`)).status).toBe("done");
			await until(async () => (await inside(stub, (instance) => instance.background.running().length)) === 0);
			await settle(stub);
		};

		await helped("first");
		expect(seen).toEqual([expect.stringContaining('[Background helper \\"first\\" finished.')]);
		expect((await record(stub, id)).today.runs).toBe(1);

		// Paused by the user: the helper still runs (the user asked), and its report is written down, no run.
		await call(stub, `/agents/${id}`, "PATCH", { paused: true });
		await helped("second");
		expect(seen).toHaveLength(1);
		expect(await notices(stub, conversationId)).toEqual(['Reddit scout is paused, so background helper "second"\'s report came in without starting a run.']);

		await call(stub, `/agents/${id}`, "PATCH", { paused: false });
		await spend(stub, id, 0.6);
		await helped("third");
		expect(seen).toHaveLength(1);
		expect((await notices(stub, conversationId)).at(-1)).toBe('Reddit scout reached its $0.50 daily limit, so background helper "third"\'s report came in without starting a run.');
		expect((await record(stub, id)).today.runs).toBe(1);
	});
});

describe("the day", () => {
	it("is the user's time zone's (TIMEZONE, Asia/Dhaka in tests): spend and runs reset at local midnight, and a pause for the limit lifts", async () => {
		const stub = agent("caps-midnight");
		const { id } = await make(stub);
		// 23:30 in Dhaka (UTC+6) on 20 October.
		let now = Date.parse("2026-10-20T17:30:00Z");
		await inside(stub, (instance) => {
			instance.agentCaps.deps.now = () => now;
		});
		await spend(stub, id, 0.2, Date.parse("2026-10-19T17:59:00Z")); // 23:59 on the 19th: yesterday's
		await spend(stub, id, 0.3, Date.parse("2026-10-19T18:00:00Z")); // 00:00 on the 20th
		await spend(stub, id, 0.25, Date.parse("2026-10-20T17:00:00Z")); // 23:00 on the 20th
		const today = () => inside(stub, (instance) => instance.agentCaps.today(instance.agents.live(id)));
		expect((await today()).usd).toBeCloseTo(0.55);
		expect(await deliver(stub, id, 1)).toBe("refused");
		expect(await record(stub, id)).toMatchObject({ status: "paused", pausedReason: "cap" });
		// The pause lifts at the next local midnight, 18:00 UTC: the alarm is set for it.
		expect(await inside(stub, (instance) => instance.agentCaps.nextDue())).toBe(Date.parse("2026-10-20T18:00:00Z"));

		now = Date.parse("2026-10-20T17:59:59Z");
		await inside(stub, (instance) => instance.agentCaps.sweep());
		expect(await record(stub, id)).toMatchObject({ status: "paused" });

		now = Date.parse("2026-10-20T18:00:01Z");
		await inside(stub, (instance) => instance.agentCaps.sweep());
		expect(await record(stub, id)).toMatchObject({ status: "active", today: { usd: 0, runs: 0, overLimit: false } });
		expect(await record(stub, id)).not.toHaveProperty("pausedReason");
	});

	it("keeps a pause the user chose over one for the limit: midnight doesn't lift it", async () => {
		const stub = agent("caps-user-pause");
		const { id } = await make(stub);
		await spend(stub, id, 0.6);
		expect(await deliver(stub, id, 1)).toBe("refused");
		await call(stub, `/agents/${id}`, "PATCH", { paused: true });
		expect(await record(stub, id)).toMatchObject({ status: "paused", pausedReason: "user" });
		await inside(stub, (instance) => {
			instance.agentCaps.deps.now = () => Date.now() + 2 * 86_400_000;
		});
		await inside(stub, (instance) => instance.agentCaps.sweep());
		expect(await record(stub, id)).toMatchObject({ status: "paused", pausedReason: "user" });
	});
});

describe("failures", () => {
	it("pauses an agent after three unattended runs fail in a row, with a line; only the user clears it", async () => {
		const stub = agent("caps-failures");
		const { id, conversationId } = await make(stub);
		const failing = () => fauxAssistantMessage([], { stopReason: "error", errorMessage: "the provider fell over" });
		faux.setResponses([failing(), fauxAssistantMessage("Fine."), ...Array.from({ length: 3 }, failing)]);
		for (const n of [1, 2, 3, 4, 5]) {
			expect(await deliver(stub, id, n)).toBe("submitted");
			await settle(stub);
		}
		// One failure, then a success (the count starts again), then three in a row.
		await until(async () => (await record(stub, id)).status === "paused");
		expect(await record(stub, id)).toMatchObject({ status: "paused", pausedReason: "failures" });
		expect(await notices(stub, conversationId)).toEqual(["Paused: the last 3 runs Reddit scout started on its own failed (model_error). Resume it to try again."]);
		await inside(stub, (instance) => {
			instance.agentCaps.deps.now = () => Date.now() + 2 * 86_400_000;
		});
		await inside(stub, (instance) => instance.agentCaps.sweep());
		expect(await record(stub, id)).toMatchObject({ pausedReason: "failures" });
		await inside(stub, (instance) => {
			instance.agentCaps.deps.now = undefined;
		});
		expect((await call(stub, `/agents/${id}`, "PATCH", { paused: false })).body).toMatchObject({ status: "active" });
		expect((await call(stub, `/agents/${id}`, "PATCH", { paused: false })).body).not.toHaveProperty("pausedReason");
	});
});

describe("when the Mac sleeps", () => {
	it("falls back by default: an unattended run on a relayed model is answered, billed, by the fallback", async () => {
		const stub = agent("caps-fallback");
		const { id, conversationId } = await make(stub, { model: CODEX });
		claude.setResponses([fauxAssistantMessage("Claude, while the Mac sleeps.")]);
		expect(await deliver(stub, id, 1)).toBe("submitted");
		await settle(stub);
		const reply = ((await call(stub, `/context?conversation=${conversationId}`)).body as any[]).findLast((m) => m.role === "assistant");
		expect(reply).toMatchObject({ provider: "anthropic", fallback: { requested: "openai-codex/gpt-6-sol" } });
		const rows = await inside(stub, (_instance, state) => state.storage.sql.exec("SELECT model, agent_id FROM usage_calls WHERE conversation_id = ?", conversationId).toArray());
		expect(rows).toContainEqual(expect.objectContaining({ model: "anthropic/claude-sonnet-5-5", agent_id: id }));
	});

	it("waits when set to: holds unattended work up to 6 h, then skips it with a line; the user's turn falls back", async () => {
		const stub = agent("caps-wait");
		const { id, conversationId } = await make(stub, { model: CODEX, whenMacSleeps: "wait" });
		expect(await deliver(stub, id, 1)).toBe("held");
		const held = await inside(stub, (_instance, state) => state.storage.kv.get<any>("agent-held:background-report:test-1"));
		expect(held).toMatchObject({ agentId: id, content: "[report 1]" });
		expect(await inside(stub, (instance) => instance.agentCaps.nextDue())).toBe(held.heldAt + 6 * 60 * 60_000);
		expect((await record(stub, id)).today.runs).toBe(0);

		claude.setResponses([fauxAssistantMessage("Claude, for the user.")]);
		expect((await ask(stub, conversationId, "anything new?")).status).toBe("done");
		expect(JSON.stringify((await call(stub, `/context?conversation=${conversationId}`)).body)).toContain("Claude, for the user.");

		await inside(stub, (instance) => instance.agentCaps.sweep());
		expect(await notices(stub, conversationId)).toEqual([]);
		await inside(stub, (instance) => {
			instance.agentCaps.deps.now = () => held.heldAt + 6 * 60 * 60_000;
		});
		await inside(stub, (instance) => instance.agentCaps.sweep());
		expect(await notices(stub, conversationId)).toEqual(["Skipped: Reddit scout waited 6 h for the Mac, which stayed asleep, so report 1 didn't start a run."]);
		expect(await inside(stub, (_instance, state) => state.storage.kv.get("agent-held:background-report:test-1"))).toBeUndefined();
		expect(await inside(stub, (instance) => instance.agentCaps.nextDue())).toBeUndefined();
	});

	it("says the Mac needs an update when that is why the work waited", async () => {
		const stub = agent("caps-wait-old");
		const { id, conversationId } = await make(stub, { model: CODEX, whenMacSleeps: "wait" });
		await inside(stub, (_instance, state) => state.storage.kv.put("runner-hello:mac", hello("mac")));
		versions.minProtocol = 1;
		try {
			expect(await deliver(stub, id, 1)).toBe("held");
			await inside(stub, (instance) => {
				instance.agentCaps.deps.now = () => Date.now() + 6 * 60 * 60_000;
			});
			await inside(stub, (instance) => instance.agentCaps.sweep());
			expect(await notices(stub, conversationId)).toEqual(["Skipped: Reddit scout waited 6 h for the Mac, which needs an update (run `pt update` on it), so report 1 didn't start a run."]);
		} finally {
			versions.minProtocol = 0;
		}
	});

	it("never falls back in an unattended run of an agent that waits: the run fails as the Mac's, not the agent's", async () => {
		const stub = agent("caps-wait-relay");
		const { id, conversationId } = await make(stub, { model: CODEX, whenMacSleeps: "wait" });
		// A user turn first: the conversation's provider session, which the relay hook tells it by, exists from then on.
		claude.setResponses([fauxAssistantMessage("Claude, for the user."), fauxAssistantMessage("Must not answer.")]);
		expect((await ask(stub, conversationId, "hi")).status).toBe("done");
		// The Mac seemed up when the work came in, and is gone by the request.
		await inside(stub, (instance) => {
			instance.relayServes = () => true;
		});
		expect(await deliver(stub, id, 1)).toBe("submitted");
		await settle(stub);
		const status = await inside(stub, async (instance) => {
			const conversation = await instance.harness.conversation(conversationId, BACKGROUND_CONTEXT);
			const page = await conversation.entries({}, 50, undefined, BACKGROUND_CONTEXT);
			return JSON.stringify(page.items);
		});
		expect(status).toContain(WAITS_FOR_MAC);
		expect(status).not.toContain("Must not answer.");
		await until(async () => (await inside(stub, (_instance, state) => Array.from(state.storage.kv.list({ prefix: `agent-run:${id}:` })).length)) === 0);
		expect(await inside(stub, (_instance, state) => state.storage.kv.get(`agent-failures:${id}`))).toBeUndefined();
	});

	it("compacts as the run that needs it would ask: the agent's own waits for the Mac, the user's falls back", async () => {
		const stub = agent("caps-wait-compaction");
		const { id, conversationId } = await make(stub, { model: CODEX, whenMacSleeps: "wait" });
		claude.setResponses([fauxAssistantMessage("Claude, for the user.")]);
		expect((await ask(stub, conversationId, "hi")).status).toBe("done");
		await inside(stub, async (instance) => {
			instance.relayServes = () => true;
			// Over the limit from here on: each run compacts before its first request.
			const conversation = await instance.harness.conversation(conversationId, BACKGROUND_CONTEXT);
			const { contextWindow } = instance.registry.getModel(CODEX.provider, CODEX.modelId);
			await conversation.configure({ compaction: { enabled: true, modelOverrides: { [`${CODEX.provider}/${CODEX.modelId}`]: { reserveTokens: contextWindow - 1, keepRecentTokens: 1 } } } }, BACKGROUND_CONTEXT);
		});
		const kinds = () =>
			inside(stub, async (instance) => {
				const page = await (await instance.harness.conversation(conversationId, BACKGROUND_CONTEXT)).entries({}, 50, undefined, BACKGROUND_CONTEXT);
				return (page.items as { kind: string }[]).map((entry) => entry.kind);
			});
		// The run before was the user's, which falls back; this one is the agent's own.
		claude.setResponses([fauxAssistantMessage("## Goal\nMust not summarize.")]);
		expect(await deliver(stub, id, 1)).toBe("submitted");
		await settle(stub);
		expect(await kinds()).not.toContain("pi.compaction");
		await until(async () => (await inside(stub, (_instance, state) => Array.from(state.storage.kv.list({ prefix: `agent-run:${id}:` })).length)) === 0);
		expect(await inside(stub, (_instance, state) => state.storage.kv.get(`agent-failures:${id}`))).toBeUndefined();
		// And the other way: after the agent's own, the user's.
		claude.setResponses([fauxAssistantMessage("## Goal\nA summary."), fauxAssistantMessage("Claude again.")]);
		expect((await ask(stub, conversationId, "anything new?")).status).toBe("done");
		expect(await kinds()).toContain("pi.compaction");
	});
});

describe("Main and threads", () => {
	it("are unchanged: no limits extension, a thread's background helper still reports into a run, and their spend is no agent's", async () => {
		const stub = agent("caps-unchanged");
		const { conversationId: agentChat } = await make(stub);
		const thread = (await call(stub, "/conversations", "POST", { title: "A thread" })).body.id as number;
		const extensionsOf = (id: number) => inside(stub, async (instance) => ((await instance.harness.snapshot(AgentDoc, id, BACKGROUND_CONTEXT)) as { extensions?: string[] } | undefined)?.extensions);
		expect(await extensionsOf(agentChat)).toContain("agent-caps");
		expect((await extensionsOf(thread)) ?? []).not.toContain("agent-caps");
		expect((await extensionsOf(1)) ?? []).not.toContain("agent-caps");

		const seen: string[] = [];
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("helper", { task: "Count the moons of Mars.", background: true, title: "moons" })], { stopReason: "toolUse" }),
			fauxAssistantMessage("It's running."),
			(context) => {
				seen.push(lastUser(context));
				return fauxAssistantMessage("Mars has two moons.");
			},
		]);
		cheap.setResponses(Array.from({ length: 6 }, () => helperAnswer("Two.")));
		expect((await ask(stub, thread, "moons of Mars, in the background")).status).toBe("done");
		await until(async () => seen.length > 0);
		await settle(stub);
		expect(seen[0]).toContain('[Background helper \\"moons\\" finished.');
		faux.setResponses([fauxAssistantMessage("Hello from Main.")]);
		expect((await ask(stub, undefined, "hi")).status).toBe("done");
		const attributed = await inside(stub, (_instance, state) => state.storage.sql.exec("SELECT COUNT(*) AS n FROM usage_calls WHERE agent_id IS NOT NULL").one().n);
		expect(attributed).toBe(0);
		expect(await notices(stub, thread)).toEqual([]);
	});
});

describe("review fixes", () => {
	/** The harness as the caps see it, with `conversation` wrapped (`wrap` gets the real one, or undefined). */
	const wrapHarness = (instance: any, wrap: (conversation: any) => any) => {
		const real = instance.harness;
		instance.agentCaps.deps.harness = () =>
			new Proxy(real, {
				get(target, key) {
					if (key === "conversation") return async (...args: unknown[]) => wrap(await target.conversation(...args));
					const value = Reflect.get(target, key, target);
					return typeof value === "function" ? value.bind(target) : value;
				},
			});
		return () => {
			instance.agentCaps.deps.harness = () => instance.harness;
		};
	};
	const reservations = (stub: DurableObjectStub, id: string) => inside(stub, (_instance, state) => Array.from(state.storage.kv.list<any>({ prefix: `agent-run:${id}:` })));

	it("stops only the unattended run over the limit: a message the user sent meanwhile stays queued and is answered", async () => {
		const stub = agent("caps-fix-user-queued");
		const { id, conversationId } = await make(stub);
		const instance = await inside(stub, (inner) => inner);
		let release!: () => void;
		const gate = new Promise<void>((resolve) => (release = resolve));
		let entered!: () => void;
		const inRun = new Promise<void>((resolve) => (entered = resolve));
		faux.setResponses([
			async () => {
				entered();
				await gate;
				instance.usage.record({ at: Date.now(), source: "agent", model: "faux/chat", input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: 0.7, agentId: id, conversationId, id: "over" });
				return fauxAssistantMessage([fauxToolCall("remind", { action: "set", text: "Should not be set", in_minutes: 30 })], { stopReason: "toolUse" });
			},
			fauxAssistantMessage("For you."),
		]);
		expect(await deliver(stub, id, 1)).toBe("submitted");
		await inRun;
		const submitted = await call(stub, `/submit?conversation=${conversationId}`, "POST", { text: "still there?" });
		expect(submitted.status).toBe(200);
		release();
		expect((await call(stub, `/wait?submission=${submitted.body.submissionId}`)).body.status).toBe("done");
		await settle(stub);
		expect(JSON.stringify((await call(stub, `/context?conversation=${conversationId}`)).body)).toContain("For you.");
		expect(await notices(stub, conversationId)).toEqual(["Stopped: Reddit scout reached its $0.50 daily limit."]);
		expect(await inside(stub, (_instance, state) => state.storage.kv.get(REMINDERS_KEY))).toBeUndefined();
	});

	/** An unattended run that hands a task to a helper, whose first answer takes the agent over its limit and asks for a page. */
	const helperOverLimit = async (stub: DurableObjectStub, id: string, asked: string[] = []) => {
		const instance = await inside(stub, (inner) => inner);
		const helperSaw: string[] = [];
		let helped = 0;
		cheap.setResponses(
			Array.from({ length: 6 }, () => async (context: any) => {
				if (JSON.stringify(context).includes("You name chats")) return fauxAssistantMessage("A title");
				asked.push(lastUser(context));
				if (helped++ === 0) {
					instance.usage.record({ at: Date.now(), source: "side", model: "cheap/small", input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: 1, agentId: id, id: "helper-over" });
					return fauxAssistantMessage([fauxToolCall("web_fetch", { url: "https://example.com/" })], { stopReason: "toolUse" });
				}
				// Time for its spend watch to act first.
				await new Promise((resolve) => setTimeout(resolve, 300));
				helperSaw.push(...(context.messages as any[]).filter((m) => m.role === "toolResult").map((m) => m.content.map((c: any) => c.text ?? "").join("")));
				return fauxAssistantMessage("Found.");
			}),
		);
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("helper", { task: "Look it up." })], { stopReason: "toolUse" }),
			fauxAssistantMessage("Done."),
		]);
		expect(await deliver(stub, id, 1)).toBe("submitted");
		await settle(stub);
		return helperSaw;
	};

	it("stops a helper an unattended run started once the agent is over its limit, before its tools run", async () => {
		const stub = agent("caps-fix-helper-stop");
		const { id, conversationId } = await make(stub);
		await helperOverLimit(stub, id);
		// What the agent's run got back from it; the run itself is stopped right after (its own limit).
		const results = ((await call(stub, `/context?conversation=${conversationId}`)).body as any[]).filter((m) => m.role === "toolResult");
		expect(results.map((m) => m.content[0].text)).toEqual([expect.stringMatching(/^The helper was stopped: Reddit scout reached its \$0\.50 daily limit/)]);
		expect(fetched).toEqual([]);
		expect(await record(stub, id)).toMatchObject({ status: "paused", pausedReason: "cap" });
	});

	it("blocks the tools of a helper an unattended run started over the limit, not those of one the user's turn started", async () => {
		const stub = agent("caps-fix-helper-block");
		const { id, conversationId } = await make(stub);
		// Only the tool block: the stops are the tests above and below.
		await inside(stub, (inner) => {
			inner.agentCaps.helperStop = async () => undefined;
			inner.agentCaps.stopsBefore = async () => undefined;
		});
		const helperSaw = await helperOverLimit(stub, id);
		expect(helperSaw).toEqual([expect.stringMatching(/Tool call blocked: Reddit scout, which this work is for, reached its \$0\.50 daily limit/)]);
		expect(fetched).toEqual([]);

		cheap.setResponses([
			async (context: any) => (JSON.stringify(context).includes("You name chats") ? fauxAssistantMessage("A title") : fauxAssistantMessage([fauxToolCall("web_fetch", { url: "https://example.com/mine" })], { stopReason: "toolUse" })),
			fauxAssistantMessage("Found."),
			fauxAssistantMessage("Found."),
		]);
		faux.setResponses([fauxAssistantMessage([fauxToolCall("helper", { task: "Look it up for me." })], { stopReason: "toolUse" }), fauxAssistantMessage("Here.")]);
		expect((await ask(stub, conversationId, "look it up")).status).toBe("done");
		expect(fetched).toEqual(["https://example.com/mine"]);
	});

	it("lets a helper an unattended run of an agent with no spend limit started run on past $5: its tools run, and it isn't stopped", async () => {
		const stub = agent("caps-fix-helper-unlimited");
		const { id, conversationId } = await make(stub, { dailyUsd: null });
		const helperSaw = await helperOverLimit(stub, id);
		expect(helperSaw).toEqual([expect.stringContaining("A page.")]);
		expect(fetched).toEqual(["https://example.com/"]);
		expect(await notices(stub, conversationId)).toEqual([]);
		expect(await record(stub, id)).toMatchObject({ status: "active", today: { usd: 1, overLimit: false } });
	});

	it("knows an unattended run by its requestId when a crash came between its submit and recording it, and submits one never sent", async () => {
		const stub = agent("caps-fix-crash");
		const { id, conversationId } = await make(stub);
		const instance = await inside(stub, (inner) => inner);
		faux.setResponses([
			() => {
				instance.usage.record({ at: Date.now(), source: "agent", model: "faux/chat", input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: 0.7, agentId: id, conversationId, id: "crash-over" });
				return fauxAssistantMessage([fauxToolCall("remind", { action: "set", text: "Should not be set", in_minutes: 30 })], { stopReason: "toolUse" });
			},
			fauxAssistantMessage("Not reached."),
		]);
		// Admitted and submitted, then the crash: no submission recorded on the reservation.
		await inside(stub, async (inner, state) => {
			state.storage.kv.put(`agent-run:${id}:background-report:test-1`, { at: Date.now(), content: "[report 1]" });
			const conversation = await inner.harness.conversation(conversationId, BACKGROUND_CONTEXT);
			await conversation.submit({ type: "input", content: "[report 1]", requestId: "background-report:test-1", whenBusy: "followUp" }, BACKGROUND_CONTEXT);
			await inner.submitted(conversationId);
		});
		await settle(stub);
		await until(async () => (await notices(stub, conversationId)).length > 0);
		expect(await notices(stub, conversationId)).toEqual(["Stopped: Reddit scout reached its $0.50 daily limit."]);
		expect(await inside(stub, (_instance, state) => state.storage.kv.get(REMINDERS_KEY))).toBeUndefined();
		expect(JSON.stringify((await call(stub, `/context?conversation=${conversationId}`)).body)).not.toContain("Not reached.");

		// Admitted, then the crash before the submit: the next look submits it (the run was counted for it).
		const other = await make(stub, { name: "Other" });
		const seen: string[] = [];
		faux.setResponses([
			(context) => {
				seen.push(lastUser(context));
				return fauxAssistantMessage("Got it.");
			},
		]);
		await inside(stub, (_instance, state) => state.storage.kv.put(`agent-run:${other.id}:background-report:test-2`, { at: Date.now(), content: "[report 2]" }));
		await inside(stub, (inner) => inner.agentCaps.sweep());
		await settle(stub);
		expect(seen).toEqual([expect.stringContaining("[report 2]")]);
		expect(await reservations(stub, other.id)).toEqual([]);
	});

	it("counts a failed run once when the alarm and the run's end settle it at once", async () => {
		const stub = agent("caps-fix-settle-once");
		const { id, conversationId } = await make(stub);
		// Held until its reservation is read below: a slow computer would find it settled already.
		let release!: () => void;
		const gate = new Promise<void>((resolve) => (release = resolve));
		faux.setResponses([
			async () => {
				await gate;
				return fauxAssistantMessage([], { stopReason: "error", errorMessage: "the provider fell over" });
			},
		]);
		expect(await deliver(stub, id, 1)).toBe("submitted");
		const [[key, reservation]] = await reservations(stub, id);
		release();
		expect(reservation.submissionId).toBeDefined();
		await settle(stub);
		// Its end seen once already (one failure): reserved again, as if both looks below were the first.
		await inside(stub, (_instance, state) => {
			state.storage.kv.delete(`agent-failures:${id}`);
			state.storage.kv.put(key, reservation);
		});
		await inside(stub, (inner) => Promise.all([inner.agentCaps.sweep(), inner.agentCaps.onEvents(conversationId, [{ type: "run_end", inputs: [reservation.submissionId] }])]));
		expect(await inside(stub, (_instance, state) => state.storage.kv.get(`agent-failures:${id}`))).toBe(1);
	});

	it("counts a replay of settled work once: it is the same run", async () => {
		const stub = agent("caps-fix-replay");
		const { id } = await make(stub);
		faux.setResponses([fauxAssistantMessage("Once.")]);
		expect(await deliver(stub, id, 1)).toBe("submitted");
		await settle(stub);
		expect(await reservations(stub, id)).toEqual([]);
		expect(await deliver(stub, id, 1)).toBe("submitted");
		await settle(stub);
		expect((await record(stub, id)).today.runs).toBe(1);
	});

	it("checks the agent as it is after looking up its chat: a pause the user set meanwhile holds", async () => {
		const stub = agent("caps-fix-stale");
		const { id, conversationId } = await make(stub);
		const instance = await inside(stub, (inner) => inner);
		wrapHarness(instance, (conversation) => {
			instance.agents.setPause(id, "paused", "user");
			return conversation;
		});
		expect(await deliver(stub, id, 1)).toBe("refused");
		expect(await notices(stub, conversationId)).toEqual(["Reddit scout is paused, so report 1 came in without starting a run."]);
		expect((await record(stub, id)).today.runs).toBe(0);
	});

	it("says a request that waits for the Mac failed for the Mac when the runner drops it mid-request, not only when none is there", async () => {
		const model = { id: "gpt-6-sol", name: "GPT", api: "openai-codex-responses", provider: "openai-codex", baseUrl: "", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 1000, maxTokens: 100 } as any;
		const failing = (waits: boolean) =>
			relayProvider({
				providerId: "openai-codex",
				name: "ChatGPT",
				models: [model],
				hops: () => [{ runnerId: "mac", link: { check: async () => true, model: async () => ({ ok: false, error: { message: "runner disconnected" } }) } as any }],
				waits: () => waits,
			});
		const errorOf = async (waits: boolean) => {
			let message: string | undefined;
			for await (const event of failing(waits).streamSimple(model, { messages: [] } as any)) if (event.type === "error") message = event.error.errorMessage;
			return message;
		};
		expect(await errorOf(true)).toContain(WAITS_FOR_MAC);
		expect(await errorOf(false)).not.toContain(WAITS_FOR_MAC);
	});

	/** A conversation whose every submit fails (a storage hiccup), through the caps' harness. */
	const failingSubmits = (instance: any) =>
		wrapHarness(instance, (conversation) =>
			conversation === undefined
				? undefined
				: new Proxy(conversation, {
						get(target, key) {
							if (key === "submit") return async () => Promise.reject(new Error("storage hiccup"));
							const value = Reflect.get(target, key, target);
							return typeof value === "function" ? value.bind(target) : value;
						},
					}),
		);

	it("stops an unattended run over the limit at its next request when its watch never saw the answer that took it over (a restart)", async () => {
		const stub = agent("caps-fix-resumed");
		const { id, conversationId } = await make(stub);
		const instance = await inside(stub, (inner) => inner);
		// The instance before stopped after the answer was paid for, before its watch looked: only run ends reach the caps.
		const real = instance.agentCaps.onEvents.bind(instance.agentCaps);
		instance.agentCaps.onEvents = (conversation: number, events: any[]) => real(conversation, events.filter((event) => event.type === "run_end"));
		faux.setResponses([
			() => {
				instance.usage.record({ at: Date.now(), source: "agent", model: "faux/chat", input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: 0.7, agentId: id, conversationId, id: "resumed-over" });
				return fauxAssistantMessage([fauxToolCall("remind", { action: "set", text: "Should not be set", in_minutes: 30 })], { stopReason: "toolUse" });
			},
			async () => {
				await new Promise((resolve) => setTimeout(resolve, 300));
				return fauxAssistantMessage("Not reached.");
			},
		]);
		expect(await deliver(stub, id, 1)).toBe("submitted");
		await settle(stub);
		await until(async () => (await notices(stub, conversationId)).length > 0);
		expect(await notices(stub, conversationId)).toEqual(["Stopped: Reddit scout reached its $0.50 daily limit."]);
		expect(JSON.stringify((await call(stub, `/context?conversation=${conversationId}`)).body)).not.toContain("Not reached.");
	});

	it("counts an agent's compaction against its daily limit: pi-durable's summary call is recorded in the ledger", async () => {
		const stub = agent("caps-fix-compaction");
		const { id, conversationId } = await make(stub);
		faux.setResponses([fauxAssistantMessage("First."), fauxAssistantMessage("Second."), fauxAssistantMessage("## Goal\nA summary.")]);
		expect((await ask(stub, conversationId, "one ".repeat(40))).status).toBe("done");
		expect((await ask(stub, conversationId, "two ".repeat(40))).status).toBe("done");
		expect((await record(stub, id)).today.usd).toBe(0);
		await inside(stub, async (inner) => {
			// The faux model bills nothing: the summary call is priced on its way back from the registry.
			const models = inner.registry;
			const complete = models.completeSimple.bind(models);
			models.completeSimple = async (...args: unknown[]) => {
				const reply = await complete(...args);
				return { ...reply, usage: { ...reply.usage, cost: { ...reply.usage.cost, total: 0.6 } } };
			};
			try {
				const conversation = await inner.harness.conversation(conversationId, BACKGROUND_CONTEXT);
				// Keep next to nothing word for word, so these few short messages are worth a compaction.
				await conversation.configure({ compaction: { enabled: true, modelOverrides: { "faux/chat": { keepRecentTokens: 1 } } } }, BACKGROUND_CONTEXT);
				const task = await conversation.compact(undefined, BACKGROUND_CONTEXT);
				await inner.harness.waitForTask(task, BACKGROUND_CONTEXT);
			} finally {
				delete models.completeSimple;
			}
		});
		expect(await record(stub, id)).toMatchObject({ today: { usd: 0.6, overLimit: true } });
		expect(await deliver(stub, id, 1)).toBe("refused");
	});

	it("tries a failed mend of a reservation again from the alarm", async () => {
		const stub = agent("caps-fix-mend-retry");
		const { id } = await make(stub);
		const instance = await inside(stub, (inner) => inner);
		// Admitted, then the crash before the submit; the next look's submit fails too.
		await inside(stub, (_instance, state) => state.storage.kv.put(`agent-run:${id}:background-report:test-1`, { at: Date.now(), content: "[report 1]" }));
		const restore = failingSubmits(instance);
		await inside(stub, (inner) => inner.agentCaps.sweep());
		const due = await inside(stub, (inner) => inner.agentCaps.nextDue());
		expect(due).toBeGreaterThan(Date.now());
		expect(due).toBeLessThanOrEqual(Date.now() + 61_000);
		restore();
		const seen: string[] = [];
		faux.setResponses([
			(context) => {
				seen.push(lastUser(context));
				return fauxAssistantMessage("Got it.");
			},
		]);
		await inside(stub, (inner) => {
			inner.agentCaps.deps.now = () => due;
		});
		await inside(stub, (inner) => inner.agentCaps.sweep());
		await settle(stub);
		expect(seen).toEqual([expect.stringContaining("[report 1]")]);
		expect(await reservations(stub, id)).toEqual([]);
		expect(await inside(stub, (inner) => inner.agentCaps.nextDue())).toBeUndefined();
	});

	it("stops a helper an unattended run started before its next request once the agent is over, when its spend watch didn't see it (a restart)", async () => {
		const stub = agent("caps-fix-helper-request");
		const { id } = await make(stub);
		// No spend watch: only the tool block (on its first answer's call) and the stop before its next request are left.
		await inside(stub, (inner) => {
			inner.agentCaps.helperStop = async () => undefined;
		});
		const asked: string[] = [];
		const helperSaw = await helperOverLimit(stub, id, asked);
		expect(asked).toHaveLength(1);
		expect(helperSaw).toEqual([]);
		expect(fetched).toEqual([]);
		expect(await record(stub, id)).toMatchObject({ status: "paused", pausedReason: "cap" });
	});

	it("tries the first submit of admitted work again from the alarm when it fails, not only a mend's", async () => {
		const stub = agent("caps-fix-first-submit");
		const { id } = await make(stub);
		const instance = await inside(stub, (inner) => inner);
		const restore = failingSubmits(instance);
		await expect(deliver(stub, id, 1)).rejects.toThrow("storage hiccup");
		const due = await inside(stub, (inner) => inner.agentCaps.nextDue());
		expect(due).toBeGreaterThan(Date.now());
		expect(due).toBeLessThanOrEqual(Date.now() + 61_000);
		restore();
		const seen: string[] = [];
		faux.setResponses([
			(context) => {
				seen.push(lastUser(context));
				return fauxAssistantMessage("Got it.");
			},
		]);
		await inside(stub, (inner) => {
			inner.agentCaps.deps.now = () => due;
		});
		await inside(stub, (inner) => inner.agentCaps.sweep());
		await settle(stub);
		expect(seen).toEqual([expect.stringContaining("[report 1]")]);
		expect(await reservations(stub, id)).toEqual([]);
		expect((await record(stub, id)).today.runs).toBe(1);
	});

	it("settles runs admitted in one millisecond in the order they were admitted (seq), not their keys'", async () => {
		const stub = agent("caps-fix-settle-seq");
		const { id } = await make(stub);
		const instance = await inside(stub, (inner) => inner);
		// One millisecond for all four: their `at`s tie.
		const at = Date.now();
		instance.agentCaps.deps.now = () => at;
		instance.agentCaps.onEvents = async () => {};
		instance.agentCaps.sweep = async () => {};
		const failed = () => fauxAssistantMessage([], { stopReason: "error", errorMessage: "the provider fell over" });
		// Their keys sort 1, 2, 3, 4: answered, failed, failed, failed.
		for (const [n, answer] of [
			[2, failed()],
			[3, failed()],
			[1, fauxAssistantMessage("Done.")],
			[4, failed()],
		] as const) {
			faux.setResponses([answer]);
			expect(await deliver(stub, id, n)).toBe("submitted");
			await settle(stub);
		}
		expect((await reservations(stub, id)).map(([, reservation]) => reservation.at)).toEqual([at, at, at, at]);
		delete instance.agentCaps.sweep;
		await inside(stub, (inner) => inner.agentCaps.sweep());
		expect(await reservations(stub, id)).toEqual([]);
		expect(await inside(stub, (_instance, state) => state.storage.kv.get(`agent-failures:${id}`))).toBe(1);
		expect(await record(stub, id)).toMatchObject({ status: "active" });
	});

	it("counts work on the day its run starts: one admitted before midnight and submitted after it doesn't run past today's runs_per_day", async () => {
		const stub = agent("caps-fix-run-day");
		const { id, conversationId } = await make(stub, { runsPerDay: 1 });
		// 00:01 on 21 October in Dhaka; the work was admitted, and counted, at 23:59 on the 20th, and its submit failed.
		const now = Date.parse("2026-10-20T18:01:00Z");
		await inside(stub, (inner, state) => {
			inner.agentCaps.deps.now = () => now;
			state.storage.kv.put(`agent-runs:${id}:2026-10-20`, 1);
			state.storage.kv.put(`agent-admitted:${id}:background-report:test-1`, "2026-10-20");
			state.storage.kv.put(`agent-run:${id}:background-report:test-1`, { at: Date.parse("2026-10-20T17:59:00Z"), content: "[report 1]" });
		});
		const seen: string[] = [];
		faux.setResponses(
			Array.from({ length: 2 }, () => (context: any) => {
				seen.push(lastUser(context));
				return fauxAssistantMessage("Got it.");
			}),
		);
		// Today's one run, then the mend: its run would be a second today.
		expect(await deliver(stub, id, 2)).toBe("submitted");
		await settle(stub);
		await inside(stub, (inner) => inner.agentCaps.sweep());
		await settle(stub);
		await until(async () => (await notices(stub, conversationId)).length > 0);
		expect(seen).toEqual([expect.stringContaining("[report 2]")]);
		expect(await notices(stub, conversationId)).toEqual(["Reddit scout reached its 1 runs for today, so work it took on before midnight came in without starting a run."]);
		expect(await record(stub, id)).toMatchObject({ status: "paused", pausedReason: "cap", today: { runs: 1 } });
		await until(async () => (await reservations(stub, id)).length === 0);
		expect(await inside(stub, (_instance, state) => state.storage.kv.get(`agent-failures:${id}`))).toBeUndefined();
	});

	it("charges a run that starts after midnight to its new day, when there's room: today's runs count it", async () => {
		const stub = agent("caps-fix-run-day-room");
		const { id } = await make(stub, { runsPerDay: 2 });
		const now = Date.parse("2026-10-20T18:01:00Z");
		await inside(stub, (inner, state) => {
			inner.agentCaps.deps.now = () => now;
			state.storage.kv.put(`agent-run:${id}:background-report:test-1`, { at: Date.parse("2026-10-20T17:59:00Z"), content: "[report 1]" });
		});
		faux.setResponses([fauxAssistantMessage("Got it.")]);
		await inside(stub, (inner) => inner.agentCaps.sweep());
		await settle(stub);
		expect((await record(stub, id)).today).toMatchObject({ runs: 1 });
		expect(await deliver(stub, id, 2)).toBe("submitted");
		await settle(stub);
		expect(await deliver(stub, id, 3)).toBe("refused");
	});

	it("doesn't try held work's failed submit again before its retryAt: neither the Mac saying hello again nor a sweep's release of held work", async () => {
		const stub = agent("caps-fix-held-retry-at");
		const { id } = await make(stub, { model: CODEX, whenMacSleeps: "wait" });
		expect(await deliver(stub, id, 1)).toBe("held");
		const instance = await inside(stub, (inner) => inner);
		instance.relayServes = () => true;
		let submits = 0;
		const restore = wrapHarness(instance, (conversation) =>
			conversation === undefined
				? undefined
				: new Proxy(conversation, {
						get(target, key) {
							if (key === "submit")
								return async () => {
									submits++;
									throw new Error("storage hiccup");
								};
							const value = Reflect.get(target, key, target);
							return typeof value === "function" ? value.bind(target) : value;
						},
					}),
		);
		await inside(stub, (inner) => inner.agentCaps.machineConnected());
		expect(submits).toBe(1);
		const [[, reserved]] = await reservations(stub, id);
		expect(reserved.retryAt).toBeGreaterThan(Date.now());
		for (let i = 0; i < 2; i++) {
			await inside(stub, (inner) => inner.agentCaps.machineConnected());
			await inside(stub, (inner) => inner.agentCaps.sweep());
		}
		expect(submits).toBe(1);
		expect(await inside(stub, (inner) => inner.agentCaps.nextDue())).toBe(reserved.retryAt);
		expect(await inside(stub, (_instance, state) => state.storage.kv.get<any>("agent-held:background-report:test-1"))).toMatchObject({ content: "[report 1]" });
		// Its Mac wait run out meanwhile: the alarm still waits for the retryAt, not the deadline past (it would come back at once).
		const held = await inside(stub, (_instance, state) => state.storage.kv.get<any>("agent-held:background-report:test-1"));
		await inside(stub, (_instance, state) => state.storage.kv.put("agent-held:background-report:test-1", { ...held, heldAt: Date.now() - 7 * 3_600_000 }));
		expect(await inside(stub, (inner) => inner.agentCaps.nextDue())).toBe(reserved.retryAt);
		await inside(stub, (_instance, state) => state.storage.kv.put("agent-held:background-report:test-1", held));
		restore();
		claude.setResponses([]);
		instance.agentCaps.deps.now = () => reserved.retryAt;
		await inside(stub, (inner) => inner.agentCaps.sweep());
		await settle(stub);
		expect(await inside(stub, (_instance, state) => state.storage.kv.get("agent-held:background-report:test-1"))).toBeUndefined();
		expect((await record(stub, id)).today.runs).toBe(1);
	});

	/** An unattended run admitted at 23:59 in Dhaka whose second request comes at 00:01, with the new day's runs at `runsToday`. */
	const pastMidnight = async (name: string, runsPerDay: number, runsToday: number) => {
		const stub = agent(name);
		const { id, conversationId } = await make(stub, { runsPerDay });
		const instance = await inside(stub, (inner) => inner);
		instance.agentCaps.deps.now = () => Date.parse("2026-10-20T17:59:00Z");
		const asked: string[] = [];
		faux.setResponses([
			async (context: any) => {
				asked.push(lastUser(context));
				// Midnight goes by during the run's first answer, and the new day's runs fill meanwhile.
				instance.agentCaps.deps.now = () => Date.parse("2026-10-20T18:01:00Z");
				instance.agentCaps.deps.kv.put(`agent-runs:${id}:2026-10-21`, runsToday);
				return fauxAssistantMessage([fauxToolCall("web_fetch", { url: "https://example.com/a" })], { stopReason: "toolUse" });
			},
			(context: any) => {
				asked.push(lastUser(context));
				return fauxAssistantMessage("Done.");
			},
		]);
		expect(await deliver(stub, id, 1)).toBe("submitted");
		await settle(stub);
		return { stub, id, conversationId, asked };
	};

	it("doesn't refuse a run already started at its requests after midnight when the new day's runs are full: it runs on", async () => {
		const { stub, id, conversationId, asked } = await pastMidnight("caps-fix-started-full", 1, 1);
		expect(asked).toHaveLength(2);
		expect(fetched).toEqual(["https://example.com/a"]);
		expect(await notices(stub, conversationId)).toEqual([]);
		expect(await record(stub, id)).toMatchObject({ status: "active", today: { runs: 1 } });
		expect(await inside(stub, (_instance, state) => state.storage.kv.get(`agent-failures:${id}`))).toBeUndefined();
	});

	it("skips held work whose wait is over even when the Mac is back by the time anything looks (a late alarm)", async () => {
		const stub = agent("caps-fix-held-late");
		const { id, conversationId } = await make(stub, { model: CODEX, whenMacSleeps: "wait" });
		expect(await deliver(stub, id, 1)).toBe("held");
		await inside(stub, (_instance, state) => {
			const held = state.storage.kv.get<any>("agent-held:background-report:test-1");
			state.storage.kv.put("agent-held:background-report:test-1", { ...held, heldAt: held.heldAt - 7 * 60 * 60_000 });
		});
		const instance = await inside(stub, (inner) => inner);
		instance.relayServes = () => true;
		await inside(stub, (inner) => inner.agentCaps.machineConnected());
		await settle(stub);
		expect(await notices(stub, conversationId)).toEqual(["Skipped: Reddit scout waited 6 h for the Mac, which stayed asleep, so report 1 didn't start a run."]);
		expect((await record(stub, id)).today.runs).toBe(0);
		expect(await inside(stub, (_instance, state) => state.storage.kv.get("agent-held:background-report:test-1"))).toBeUndefined();
	});
});

describe("no limit", () => {
	it("is a limit of null, on POST, PATCH and the WS create, each on its own; omitted, the defaults", async () => {
		const stub = agent("caps-none-set");
		expect((await call(stub, "/agents", "POST", scout)).body).toMatchObject({ dailyUsd: 0.5, runsPerDay: 24 });
		expect((await call(stub, "/agents", "POST", { ...scout, name: "No spend limit", dailyUsd: null })).body).toMatchObject({ dailyUsd: null, runsPerDay: 24 });
		const noRuns = (await call(stub, "/agents", "POST", { ...scout, name: "No runs limit", dailyUsd: 2, runsPerDay: null })).body;
		expect(noRuns).toMatchObject({ dailyUsd: 2, runsPerDay: null });
		expect((await call(stub, "/agents", "POST", { ...scout, name: "Too much", dailyUsd: 6 })).status).toBe(400);
		expect((await call(stub, "/agents", "POST", { ...scout, name: "Too many", runsPerDay: 201 })).status).toBe(400);

		expect((await call(stub, `/agents/${noRuns.id}`, "PATCH", { purpose: "Something else" })).body).toMatchObject({ dailyUsd: 2, runsPerDay: null });
		expect((await call(stub, `/agents/${noRuns.id}`, "PATCH", { dailyUsd: null })).body).toMatchObject({ dailyUsd: null, runsPerDay: null });
		expect((await call(stub, `/agents/${noRuns.id}`, "PATCH", { runsPerDay: 10 })).body).toMatchObject({ dailyUsd: null, runsPerDay: 10 });

		const response = await stub.fetch("https://agent/client", { headers: { upgrade: "websocket" } });
		const socket = response.webSocket!;
		socket.accept();
		const received: any[] = [];
		socket.addEventListener("message", (event) => received.push(JSON.parse(event.data as string)));
		socket.send(JSON.stringify({ type: "create-agent", requestId: "ws-none", ...scout, name: "Over the socket", runsPerDay: null }));
		await until(async () => received.some((m) => m.type === "agent_created" && m.requestId === "ws-none"));
		expect(received.find((m) => m.type === "agent_created").agent).toMatchObject({ dailyUsd: 0.5, runsPerDay: null });
		socket.close();
	});

	it("lets an agent with neither limit spend past $5 and run past 200 on its own: no refusal, stop, tool block or pause, still counted", async () => {
		const stub = agent("caps-none-run");
		const { id, conversationId } = await make(stub, { dailyUsd: null, runsPerDay: null });
		await spend(stub, id, 6);
		await inside(stub, (instance, state) => state.storage.kv.put(`agent-runs:${id}:${instance.agentCaps.day()}`, 205));
		const instance = await inside(stub, (inner) => inner);
		faux.setResponses([
			() => {
				instance.usage.record({ at: Date.now(), source: "agent", model: "faux/chat", input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: 1, agentId: id, conversationId, id: "no-limit" });
				return fauxAssistantMessage([fauxToolCall("remind", { action: "set", text: "Set anyway", in_minutes: 30 })], { stopReason: "toolUse" });
			},
			fauxAssistantMessage("Reached."),
		]);
		expect(await deliver(stub, id, 1)).toBe("submitted");
		await settle(stub);
		expect(JSON.stringify((await call(stub, `/context?conversation=${conversationId}`)).body)).toContain("Reached.");
		expect((await inside(stub, (_instance, state) => state.storage.kv.get<any[]>(REMINDERS_KEY)))?.map((r) => r.text)).toEqual(["Set anyway"]);
		expect(await notices(stub, conversationId)).toEqual([]);
		const shown = await record(stub, id);
		expect(shown).toMatchObject({ status: "active", dailyUsd: null, runsPerDay: null, today: { usd: 7, runs: 206, overLimit: false } });
		expect(shown).not.toHaveProperty("pausedReason");
		const summary = (await inside(stub, (inner) => inner.summaries())).find((row: any) => row.agent?.id === id);
		expect(summary.agent).toMatchObject({ dailyUsd: null, runsPerDay: null, today: { usd: 7, runs: 206, overLimit: false } });
	});

	it("holds the limit an agent has when the other is none", async () => {
		const stub = agent("caps-none-one");
		const runs = await make(stub, { dailyUsd: null, runsPerDay: 1 });
		await spend(stub, runs.id, 6);
		faux.setResponses([fauxAssistantMessage("Done.")]);
		expect(await deliver(stub, runs.id, 1)).toBe("submitted");
		await settle(stub);
		expect(await deliver(stub, runs.id, 2)).toBe("refused");
		expect((await notices(stub, runs.conversationId)).at(-1)).toBe("Reddit scout reached its 1 runs for today, so report 2 came in without starting a run.");
		expect(await record(stub, runs.id)).toMatchObject({ status: "paused", pausedReason: "cap", today: { usd: 6, runs: 1, overLimit: true } });

		const money = await make(stub, { name: "Spender", runsPerDay: null });
		await inside(stub, (instance, state) => state.storage.kv.put(`agent-runs:${money.id}:${instance.agentCaps.day()}`, 500));
		await spend(stub, money.id, 0.6);
		expect(await deliver(stub, money.id, 3)).toBe("refused");
		expect((await notices(stub, money.conversationId)).at(-1)).toBe("Spender reached its $0.50 daily limit, so report 3 came in without starting a run.");
		expect(await record(stub, money.id)).toMatchObject({ status: "paused", pausedReason: "cap", today: { runs: 500, overLimit: true } });
	});

	it("lifts a pause for the limit when the limit is made none", async () => {
		const stub = agent("caps-none-lift");
		const { id } = await make(stub);
		await spend(stub, id, 0.6);
		expect(await deliver(stub, id, 1)).toBe("refused");
		expect(await record(stub, id)).toMatchObject({ status: "paused", pausedReason: "cap" });
		expect((await call(stub, `/agents/${id}`, "PATCH", { dailyUsd: null })).status).toBe(200);
		// Lifted immediately inside writeEdit, even before a subsequent GET/summary read.
		expect(await inside(stub, (instance) => instance.agents.get(id))).toMatchObject({ status: "active", dailyUsd: null });
		expect(await record(stub, id)).toMatchObject({ status: "active", dailyUsd: null, today: { overLimit: false } });
		faux.setResponses([fauxAssistantMessage("Again.")]);
		expect(await deliver(stub, id, 2)).toBe("submitted");
		await settle(stub);
	});

	it("migrates a table PR 5 made, whose limits are NOT NULL: rebuilt with them nullable, its rows kept", async () => {
		const stub = agent("caps-none-migrate");
		const after = await inside(stub, (_instance, state) => {
			const sql = state.storage.sql;
			sql.exec("DROP TABLE pt_agents");
			sql.exec(`CREATE TABLE pt_agents (
				id TEXT PRIMARY KEY, conversation_id INTEGER NOT NULL UNIQUE, name TEXT NOT NULL, avatar TEXT NOT NULL DEFAULT '', purpose TEXT NOT NULL,
				brief TEXT NOT NULL DEFAULT '', brief_at INTEGER, notes TEXT NOT NULL DEFAULT '', model TEXT NOT NULL, thinking_level TEXT,
				when_mac_sleeps TEXT NOT NULL DEFAULT 'fallback', share_user_md INTEGER NOT NULL DEFAULT 1, extensions TEXT NOT NULL, tools TEXT, connectors TEXT,
				daily_usd REAL NOT NULL, runs_per_day INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','paused')), paused_reason TEXT,
				created_by TEXT NOT NULL CHECK (created_by IN ('user','main')), rev INTEGER NOT NULL DEFAULT 1, applied_rev INTEGER NOT NULL DEFAULT 0,
				created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, deleted_at INTEGER)`);
			sql.exec("INSERT INTO pt_agents (id, conversation_id, name, purpose, model, extensions, daily_usd, runs_per_day, created_by, rev, applied_rev, created_at, updated_at) VALUES ('aold1', 7, 'Old', 'From PR 5', 'faux/chat', '[]', 1.5, 12, 'user', 3, 3, 1, 2)");
			const agents = new Agents(state.storage);
			new Agents(state.storage);
			const notNull = sql.exec<{ name: string; notnull: number }>("PRAGMA table_info(pt_agents)").toArray().filter((column) => column.notnull === 1).map((column) => column.name);
			const old = agents.get("aold1");
			sql.exec("UPDATE pt_agents SET daily_usd = NULL WHERE id = 'aold1'");
			return { notNull, old, tables: sql.exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'pt_agents%'").toArray().map((row: any) => row.name) };
		});
		expect(after.notNull).not.toContain("daily_usd");
		expect(after.notNull).not.toContain("runs_per_day");
		expect(after.notNull).toContain("conversation_id");
		expect(after.old).toMatchObject({ id: "aold1", conversationId: 7, name: "Old", dailyUsd: 1.5, runsPerDay: 12, rev: 3, createdAt: 1, updatedAt: 2 });
		expect(after.tables).toEqual(["pt_agents"]);
		expect(await inside(stub, (instance) => instance.agents.get("aold1").dailyUsd)).toBeNull();
	});
});

describe("the day's runs, by who asked", () => {
	const send = (stub: DurableObjectStub, from: { id: string; name: string; conversationId?: number } | "main", to: string, ref: string) =>
		inside(stub, (instance) =>
			instance
				.sendMessage(from === "main" ? { id: "main", name: "Main", conversationId: instance.root.id } : from, to, "A request.", ref)
				.then((text: string) => ({ text }), (error: Error) => ({ refused: error.message })),
		) as Promise<{ text?: string; refused?: string }>;

	it("counts a scheduled check, a request from Main and one from another agent alike, and names the run limit when money remains", async () => {
		const stub = agent("caps-run-sources");
		const { id, conversationId } = await make(stub, { runsPerDay: 3, dailyUsd: 5 });
		const other = await make(stub, { name: "Robin" });
		faux.setResponses(Array.from({ length: 8 }, () => fauxAssistantMessage("Done.")));
		expect(await inside(stub, (instance) => instance.agentCaps.deliver(instance.agents.live(id), { content: "[check]", requestId: "job:test-1", what: "a scheduled check", source: "scheduled" }))).toBe("submitted");
		await settle(stub);
		expect((await send(stub, "main", id, "0:call-1")).text).toContain("Sent to Reddit scout");
		await settle(stub);
		// A rerun of the same call is the same run, counted once.
		expect((await send(stub, "main", id, "0:call-1")).text).toContain("Sent to Reddit scout");
		expect((await send(stub, { id: other.id, name: "Robin", conversationId: other.conversationId }, id, `${other.conversationId}:call-1`)).text).toContain("Sent to Reddit scout");
		await settle(stub);
		// The user's own message starts a run that isn't counted.
		await ask(stub, conversationId, "How is it going?");
		const shown = await record(stub, id);
		expect(shown.today).toMatchObject({ runs: 3, runsLeft: 0, limit: "runs", overLimit: true, timeZone: "Asia/Dhaka", bySource: { scheduled: 1, main: 1, agent: 1, helper: 0, other: 0 } });
		expect(shown.today.resetAt).toBeGreaterThan(Date.now());
		expect(shown.today.resetAt - Date.now()).toBeLessThanOrEqual(25 * 3_600_000);
		expect(shown.today.usd).toBeLessThan(5);

		// Used up: the refusal names the runs, says the message reached nobody, and doesn't send the user to the spend limit.
		const refused = (await send(stub, "main", id, "0:call-2")).refused ?? "";
		expect(refused).toContain("Not sent, and nothing is in its chat");
		expect(refused).toContain("has used its 3 runs for today");
		expect(refused).toContain("requests from Main or other agents each take one");
		expect(refused).toContain("A higher spending limit wouldn't help");
		expect(refused).toContain("(Asia/Dhaka)");
		// More money changes nothing; one more run a day does, at once.
		expect((await call(stub, `/agents/${id}`, "PATCH", { dailyUsd: 4 })).status).toBe(200);
		expect((await send(stub, "main", id, "0:call-3")).refused).toContain("has used its 3 runs for today");
		expect((await call(stub, `/agents/${id}`, "PATCH", { runsPerDay: 4 })).status).toBe(200);
		expect((await record(stub, id)).today).toMatchObject({ runs: 3, runsLeft: 1, overLimit: false });
		expect((await record(stub, id)).today.limit).toBeUndefined();
		expect((await send(stub, "main", id, "0:call-4")).text).toContain("Sent to Reddit scout");
		await settle(stub);
		expect((await record(stub, id)).today).toMatchObject({ runs: 4, runsLeft: 0, limit: "runs", bySource: { scheduled: 1, main: 2, agent: 1 } });

		// The next local day starts both counts again.
		const tomorrow = (await record(stub, id)).today.resetAt + 60_000;
		await inside(stub, (instance) => {
			instance.agentCaps.deps.now = () => tomorrow;
		});
		const next = (await record(stub, id)).today;
		expect(next).toMatchObject({ runs: 0, runsLeft: 4, overLimit: false, bySource: { scheduled: 0, main: 0, agent: 0, helper: 0, other: 0 } });
		expect(next.resetAt).toBeGreaterThan(tomorrow);
	});

	it("names the spend limit when that is the one reached, and both when both are", async () => {
		const stub = agent("caps-run-sources-budget");
		const { id } = await make(stub, { runsPerDay: 3, dailyUsd: 0.5 });
		await spend(stub, id, 0.6);
		const refused = (await send(stub, "main", id, "0:call-1")).refused ?? "";
		expect(refused).toContain("has reached its $0.50 daily spending limit");
		expect(refused).toContain("More runs a day wouldn't help");
		expect((await record(stub, id)).today).toMatchObject({ limit: "budget", runsLeft: 3 });
		await inside(stub, (_instance, state) => state.storage.kv.put(`agent-runs:${id}:${new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Dhaka" }).format(Date.now())}`, 3));
		// Counted before sources were kept: shown as "other", so the parts still add up.
		expect((await record(stub, id)).today).toMatchObject({ limit: "both", runs: 3, bySource: { other: 3 } });
		expect((await send(stub, "main", id, "0:call-2")).refused).toContain("it would need both limits raised");
	});
});
