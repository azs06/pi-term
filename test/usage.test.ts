import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { expect, it } from "vitest";
import { setAgentDepsFactory } from "../src/agent-do.ts";
import { callFrom, MAX_REPORT_DAYS, UsageLedger, USAGE_KEEP_MS } from "../src/usage/ledger.ts";

function withStorage(fn: (storage: DurableObjectStorage) => void) {
	return runInDurableObject(env.STORAGE_PROBE.get(env.STORAGE_PROBE.newUniqueId()), (_instance, state) => fn(state.storage));
}

const NOW = Date.UTC(2026, 9, 17, 12, 0, 0);
const HOUR = 3_600_000;
const call = (hoursAgo: number, model: string, cost: number, extra: Partial<Parameters<UsageLedger["record"]>[0]> = {}) => ({
	at: NOW - hoursAgo * HOUR,
	source: "chat" as const,
	model,
	input: 1000,
	output: 100,
	cacheRead: 0,
	cacheWrite: 0,
	cost,
	...extra,
});

it("reads a call from an assistant message, and skips one that cost nothing", () => {
	const answered = { provider: "deepseek", model: "deepseek-flash", timestamp: 5, usage: { input: 10, output: 2, cacheRead: 7, cost: { total: 0.01 } } };
	expect(callFrom(answered, "chat", 99)).toEqual({ at: 5, source: "chat", model: "deepseek/deepseek-flash", input: 10, output: 2, cacheRead: 7, cacheWrite: 0, cost: 0.01 });
	expect(callFrom({ ...answered, responseId: "resp_1" }, "chat", 99)?.id).toBe("resp_1");
	expect(callFrom({ ...answered, timestamp: undefined }, "side", 99)?.at).toBe(99);
	expect(callFrom({ provider: "x", model: "y", usage: { input: 0, output: 0, cost: { total: 0 } } }, "chat", 1)).toBeUndefined();
	expect(callFrom({ provider: "x", model: "y" }, "chat", 1)).toBeUndefined();
});

it("counts a call through the Mac's own login at $0, keeping its API price apart", () => {
	const viaMac = (provider: string) => provider === "openai";
	const answered = { provider: "openai", model: "gpt-6.1-sol", timestamp: 5, usage: { input: 10, output: 2, cost: { total: 0.25 } } };
	expect(callFrom(answered, "chat", 99, viaMac)).toMatchObject({ cost: 0, listCost: 0.25 });
	// The fallback that answered for it names its own provider, and is billed.
	expect(callFrom({ ...answered, provider: "anthropic" }, "chat", 99, viaMac)).toMatchObject({ cost: 0.25 });
	expect(callFrom({ ...answered, provider: "anthropic" }, "chat", 99, viaMac)?.listCost).toBeUndefined();
});

it("reports subscription calls apart, and divides per day by the days the ledger covers", async () => {
	await withStorage((storage) => {
		const ledger = new UsageLedger(storage);
		ledger.record(call(0, "openai/gpt-6.1-sol", 0, { listCost: 0.4 }));
		ledger.record(call(1, "deepseek/cheap", 0.05));
		const report = ledger.report(30, "Asia/Dhaka", NOW);
		expect(report.total).toMatchObject({ calls: 2, cost: 0.05, listCost: 0.4 });
		expect(report.models.map((m) => [m.model, m.cost, m.listCost])).toEqual([
			["deepseek/cheap", 0.05, 0],
			["openai/gpt-6.1-sol", 0, 0.4],
		]);
		expect(report.daily.at(-1)?.byModel["openai/gpt-6.1-sol"]).toEqual({ cost: 0, tokens: 1100 });
		// The ledger began today: one day counted out of the thirty shown.
		expect(report.countedDays).toBe(1);
		ledger.record(call(24 * 3, "deepseek/cheap", 0.05));
		expect(ledger.report(30, "Asia/Dhaka", NOW).countedDays).toBe(4);
		expect(ledger.report(2, "Asia/Dhaka", NOW).countedDays).toBe(2);
	});
});

it("neither skips nor repeats a day across a DST change", async () => {
	await withStorage((storage) => {
		const ledger = new UsageLedger(storage);
		// New York springs forward on 2026-03-08, a 23-hour day. 00:30 on the 9th (EDT) is 04:30 UTC.
		const now = Date.parse("2026-03-09T04:30:00Z");
		// 06:00 UTC on the 8th is 01:00 EST: on the short day, and more than 24 h before now.
		ledger.record({ ...call(0, "a/m", 0.5), at: Date.parse("2026-03-08T06:00:00Z") });
		// 05:30 UTC on the 7th is 00:30 EST that day, early on the first day of a 3-day view: counted.
		ledger.record({ ...call(0, "a/m", 0.25), at: Date.parse("2026-03-07T05:30:00Z") });
		const report = ledger.report(3, "America/New_York", now);
		expect(report.days).toEqual(["2026-03-07", "2026-03-08", "2026-03-09"]);
		expect(report.daily.map((d) => d.cost)).toEqual([0.25, 0.5, 0]);
		// Autumn: 2026-11-01 is 25 hours long.
		const fall = ledger.report(3, "America/New_York", Date.parse("2026-11-02T23:30:00Z"));
		expect(fall.days).toEqual(["2026-10-31", "2026-11-01", "2026-11-02"]);
	});
});

it("adds the API-price column to a ledger made before it", async () => {
	await withStorage((storage) => {
		storage.sql.exec(
			"CREATE TABLE usage_calls (key TEXT PRIMARY KEY, at INTEGER NOT NULL, source TEXT NOT NULL, model TEXT NOT NULL, input INTEGER NOT NULL, output INTEGER NOT NULL, cache_read INTEGER NOT NULL, cache_write INTEGER NOT NULL, cost REAL NOT NULL)",
		);
		storage.sql.exec("INSERT INTO usage_calls VALUES ('k', ?, 'chat', 'a/m', 1, 1, 0, 0, 0.5)", NOW);
		const ledger = new UsageLedger(storage);
		expect(ledger.record(call(1, "openai/x", 0, { listCost: 0.1 }))).toBe(true);
		expect(ledger.report(1, "UTC", NOW).total).toMatchObject({ calls: 2, cost: 0.5, listCost: 0.1 });
	});
});

it("adds the conversation column to a ledger made before it, and keeps which conversation made each call", async () => {
	await withStorage((storage) => {
		storage.sql.exec(
			"CREATE TABLE usage_calls (key TEXT PRIMARY KEY, at INTEGER NOT NULL, source TEXT NOT NULL, model TEXT NOT NULL, input INTEGER NOT NULL, output INTEGER NOT NULL, cache_read INTEGER NOT NULL, cache_write INTEGER NOT NULL, cost REAL NOT NULL, list_cost REAL NOT NULL DEFAULT 0)",
		);
		storage.sql.exec("INSERT INTO usage_calls VALUES ('old', ?, 'chat', 'a/m', 1, 1, 0, 0, 0.5, 0)", NOW);
		const ledger = new UsageLedger(storage);
		expect(ledger.record(call(1, "a/m", 0.1, { source: "thread", conversationId: 7, id: "r1" }))).toBe(true);
		expect(ledger.record(call(1, "a/m", 0.1, { id: "r2" }))).toBe(true);
		const rows = storage.sql.exec<{ key: string; source: string; conversation_id: number | null }>("SELECT key, source, conversation_id FROM usage_calls ORDER BY key").toArray();
		expect(rows).toEqual([
			{ key: "id:a/m:r1", source: "thread", conversation_id: 7 },
			{ key: "id:a/m:r2", source: "chat", conversation_id: null },
			{ key: "old", source: "chat", conversation_id: null },
		]);
		expect(ledger.report(1, "UTC", NOW).sources.map((s) => s.source).sort()).toEqual(["chat", "thread"]);
	});
});

it("keeps a call once however often it is recorded", async () => {
	await withStorage((storage) => {
		const ledger = new UsageLedger(storage);
		expect(ledger.record(call(1, "a/m", 0.5))).toBe(true);
		expect(ledger.record(call(1, "a/m", 0.5))).toBe(false);
		// Same moment, different call.
		expect(ledger.record(call(1, "a/m", 0.5, { output: 101 }))).toBe(true);
		expect(ledger.count()).toBe(2);
		// Identical figures at the same moment, but two responses: both count; the same response twice counts once.
		expect(ledger.record(call(1, "a/m", 0.5, { id: "r1" }))).toBe(true);
		expect(ledger.record(call(1, "a/m", 0.5, { id: "r2" }))).toBe(true);
		expect(ledger.record(call(1, "a/m", 0.5, { id: "r2", at: NOW }))).toBe(false);
		expect(ledger.count()).toBe(4);
		// A reload keeps them.
		expect(new UsageLedger(storage).count()).toBe(4);
	});
});

it("reports per model, per day in the user's zone, and per source", async () => {
	await withStorage((storage) => {
		const ledger = new UsageLedger(storage);
		// 12:00 UTC is 18:00 in Dhaka. 7 hours ago is 11:00 Dhaka the same day; 20 hours ago is the day before there.
		ledger.record(call(0, "openai/big", 1));
		ledger.record(call(7, "openai/big", 2));
		ledger.record(call(20, "deepseek/cheap", 0.05, { source: "side" }));
		ledger.record(call(30, "deepseek/cheap", 0.05, { source: "memory", input: 2000 }));
		// Outside a 2-day window in Dhaka.
		ledger.record(call(24 * 4, "old/model", 9));

		const report = ledger.report(2, "Asia/Dhaka", NOW);
		expect(report.days).toEqual(["2026-10-16", "2026-10-17"]);
		expect(report.total).toMatchObject({ calls: 4, cost: 3.1 });
		expect(report.models.map((m) => [m.model, m.calls, m.input, Math.round(m.cost * 100) / 100])).toEqual([
			["openai/big", 2, 2000, 3],
			["deepseek/cheap", 2, 3000, 0.1],
		]);
		expect(report.daily.map((d) => [d.day, d.calls, d.byModel])).toEqual([
			["2026-10-16", 2, { "deepseek/cheap": { cost: 0.1, tokens: 3100 + 100 } }],
			["2026-10-17", 2, { "openai/big": { cost: 3, tokens: 2200 } }],
		]);
		expect(report.sources.map((s) => [s.source, s.calls])).toEqual([["chat", 2], ["memory", 1], ["side", 1]]);
		expect(report.since).toBe(NOW - 24 * 4 * HOUR);

		// The same calls in UTC land on other days: 30 hours ago is the 16th, 20 hours ago the 16th too.
		expect(ledger.report(2, "UTC", NOW).daily.map((d) => d.calls)).toEqual([2, 2]);
		// Quiet days are in the list, with nothing on them.
		const wide = ledger.report(7, "Asia/Dhaka", NOW);
		expect(wide.days).toHaveLength(7);
		expect(wide.daily.find((d) => d.day === "2026-10-13")).toMatchObject({ calls: 1, cost: 9 });
		expect(wide.daily.find((d) => d.day === "2026-10-14")).toMatchObject({ calls: 0, cost: 0, byModel: {} });
	});
});

it("reports an empty ledger", async () => {
	await withStorage((storage) => {
		const report = new UsageLedger(storage).report(30, "UTC", NOW);
		expect(report).toMatchObject({ since: null, models: [], total: { calls: 0, cost: 0, listCost: 0 }, countedDays: 0 });
		expect(report.days).toHaveLength(30);
	});
});

it("records which conversation each of the agent's calls was for: the main chat's as chat, a side conversation's as side", async () => {
	const faux = fauxProvider({ provider: "faux", models: [{ id: "chat" }] });
	setAgentDepsFactory(() => {
		const models = createModels();
		models.setProvider(faux.provider);
		return { models, model: { provider: "faux", modelId: "chat" } };
	});
	faux.setResponses([fauxAssistantMessage("Main answer."), fauxAssistantMessage("Side answer.")]);
	const stub = env.AGENT.get(env.AGENT.idFromName("usage-conversations"));
	const inside = runInDurableObject as unknown as <T>(stub: DurableObjectStub, fn: (instance: any, state: DurableObjectState) => T | Promise<T>) => Promise<T>;
	const { submissionId } = (await (await stub.fetch("https://agent/submit", { method: "POST", body: JSON.stringify({ text: "hi" }) })).json()) as { submissionId: number };
	await stub.fetch(`https://agent/wait?submission=${submissionId}`);
	const side = await inside(stub, async (instance) => {
		const conversation = await instance.harness.createConversation({ ownership: { kind: "ownerless" }, agent: { model: { provider: "faux", modelId: "chat" } } }, BACKGROUND_CONTEXT);
		await conversation.submit({ type: "input", content: "hi" }, BACKGROUND_CONTEXT);
		for (let i = 0; i < 100 && (await instance.harness.inspect(BACKGROUND_CONTEXT)).tasks.length > 0; i++) await new Promise((resolve) => setTimeout(resolve, 20));
		return conversation.id as number;
	});
	const rows = await inside(stub, (_instance, state) =>
		state.storage.sql.exec<{ source: string; conversation_id: number }>("SELECT source, conversation_id FROM usage_calls WHERE source != 'memory' ORDER BY at").toArray(),
	);
	expect(rows).toEqual([
		{ source: "chat", conversation_id: 1 },
		{ source: "side", conversation_id: side },
	]);
});

it("lets go of calls older than any report reaches, and no report changes for it", async () => {
	await withStorage((storage) => {
		const ledger = new UsageLedger(storage);
		const DAY = 24 * HOUR;
		ledger.record(call(0, "a/m", 1));
		ledger.record(call(MAX_REPORT_DAYS * 24 - 24, "a/m", 2));
		ledger.record({ ...call(0, "a/m", 4), at: NOW - USAGE_KEEP_MS + DAY });
		ledger.record({ ...call(0, "a/m", 8), at: NOW - USAGE_KEEP_MS - DAY });
		const before = ledger.report(MAX_REPORT_DAYS, "Asia/Dhaka", NOW);
		expect(before.total).toMatchObject({ calls: 2, cost: 3 });
		expect(ledger.prune(NOW)).toBe(1);
		expect(ledger.count()).toBe(3);
		expect(ledger.prune(NOW)).toBe(0);
		// The longest report counts what it did; only `since` (the oldest kept) moves, still before the report's first day.
		const after = ledger.report(MAX_REPORT_DAYS, "Asia/Dhaka", NOW);
		expect({ ...after, since: null }).toEqual({ ...before, since: null });
		expect(after.since).toBe(NOW - USAGE_KEEP_MS + DAY);
	});
});

it("prunes the ledger from the daily upkeep in the alarm", async () => {
	const stub = env.AGENT.get(env.AGENT.idFromName("usage-prune"));
	const inside = runInDurableObject as unknown as <T>(stub: DurableObjectStub, fn: (instance: any, state: DurableObjectState) => T | Promise<T>) => Promise<T>;
	await inside(stub, async (instance, state) => {
		instance.usage.record({ ...call(0, "a/m", 1), at: Date.now() - USAGE_KEEP_MS - HOUR });
		instance.usage.record({ ...call(0, "a/m", 1), at: Date.now() - HOUR });
		state.storage.kv.delete("upkeep-done");
		await state.storage.setAlarm(Date.now() + 3_600_000);
	});
	expect(await runDurableObjectAlarm(stub)).toBe(true);
	expect(await inside(stub, (instance, state) => [instance.usage.count(), typeof state.storage.kv.get("upkeep-done")])).toEqual([1, "number"]);
});

it("stamps a daily sweep once it succeeds, starts none twice, and tries a failed one again in an hour", async () => {
	const stub = env.AGENT.get(env.AGENT.idFromName("usage-sweep-daily"));
	const inside = runInDurableObject as unknown as <T>(stub: DurableObjectStub, fn: (instance: any, state: DurableObjectState) => T | Promise<T>) => Promise<T>;
	await inside(stub, async (instance, state) => {
		const kv = state.storage.kv;
		let finish!: () => void;
		let fail!: (error: Error) => void;
		let runs = 0;
		const slow = () => {
			runs++;
			return new Promise<void>((resolve, reject) => ((finish = resolve), (fail = reject)));
		};
		instance.sweepDaily("test-swept", "test", slow);
		instance.sweepDaily("test-swept", "test", slow);
		await new Promise((resolve) => setTimeout(resolve, 10));
		// Not stamped while it runs, and not started a second time meanwhile.
		expect([runs, kv.get("test-swept")]).toEqual([1, undefined]);
		fail(new Error("bucket down"));
		await new Promise((resolve) => setTimeout(resolve, 10));
		// Failed: due again an hour from now, not a day.
		const rewound = kv.get<number>("test-swept")!;
		expect(Math.abs(rewound - (Date.now() - 86_400_000 + 3_600_000))).toBeLessThan(1_000);
		instance.sweepDaily("test-swept", "test", slow);
		expect(runs).toBe(1);
		kv.put("test-swept", rewound - 3_600_000);
		instance.sweepDaily("test-swept", "test", slow);
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(runs).toBe(2);
		finish();
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(Math.abs(kv.get<number>("test-swept")! - Date.now())).toBeLessThan(1_000);
	});
});
