import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import { callFrom, UsageLedger } from "../src/usage/ledger.ts";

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
		expect(report).toMatchObject({ since: null, models: [], total: { calls: 0, cost: 0 } });
		expect(report.days).toHaveLength(30);
	});
});
