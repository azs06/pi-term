import { expect, it } from "vitest";
// @ts-expect-error plain JS module shared with the browser
import { axisTicks, axisUsd, busiestDay, dayTotals, niceMax, perMillion, usd } from "../public/app/usage.js";

it("rounds a chart's top up to a tidy number", () => {
	expect([niceMax(0), niceMax(0.0031), niceMax(1), niceMax(1.2), niceMax(2.3), niceMax(4.1), niceMax(7), niceMax(130)]).toEqual([1, 0.005, 1, 2, 2.5, 5, 10, 200]);
});

it("adds up each day's models into one bar, and finds the busiest day", () => {
	const report = {
		daily: [
			{ day: "2026-10-16", byModel: { "p/m1": { cost: 2, tokens: 20 }, "p/m0": { cost: 1, tokens: 10 }, "p/m8": { cost: 0.75, tokens: 50 } } },
			{ day: "2026-10-17", byModel: {} },
			{ day: "2026-10-18", byModel: { "p/m0": { cost: 3.75, tokens: 90 } } },
		],
	};
	expect(dayTotals(report, "cost")).toEqual([
		{ day: "2026-10-16", total: 3.75 },
		{ day: "2026-10-17", total: 0 },
		{ day: "2026-10-18", total: 3.75 },
	]);
	expect(dayTotals(report, "tokens").map((d: { total: number }) => d.total)).toEqual([80, 0, 90]);
	// A tie goes to the earlier day; by tokens the busiest is another day.
	expect(busiestDay(report, "cost")).toEqual({ day: "2026-10-16", total: 3.75 });
	expect(busiestDay(report, "tokens")).toEqual({ day: "2026-10-18", total: 90 });
	// Nothing spent: no busiest day to name.
	expect(busiestDay({ daily: [{ day: "2026-10-17", byModel: {} }] }, "cost")).toBeUndefined();
});

it("prices a million tokens of everything a model used", () => {
	expect(perMillion({ cost: 0.5, input: 100_000, output: 50_000, cacheRead: 350_000, cacheWrite: 0 })).toBeCloseTo(1);
	expect(perMillion({ cost: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 })).toBe(0);
});

it("writes every dollar figure on the page by one rule: to the cent, more places only where cents would say $0.00", () => {
	// A picked day's models: "$0.14" and "$0.01", never "$0.1400" and "$0.0070" beside a model's "$4.35".
	expect([usd(4.3456), usd(0.14), usd(0.007), usd(0.005)]).toEqual(["$4.35", "$0.14", "$0.01", "$0.01"]);
	// Too small for cents: its own places, never "$0.00".
	expect([usd(0.004), usd(0.0013), usd(0.000014)]).toEqual(["$0.004", "$0.0013", "under $0.0001"]);
	expect(usd(0)).toBe("$0");
});

it("labels each dollar gridline apart, with the places its step needs", () => {
	const labels = (max: number) => axisTicks(max).map((value: number) => axisUsd(value, axisTicks(max)[1]));
	expect(labels(0.01)).toEqual(["$0", "$0.002", "$0.004", "$0.006", "$0.008", "$0.010"]);
	expect(labels(0.5)).toEqual(["$0", "$0.10", "$0.20", "$0.30", "$0.40", "$0.50"]);
	expect(labels(20)).toEqual(["$0", "$5.00", "$10.00", "$15.00", "$20.00"]);
	expect(new Set(labels(0.025)).size).toBe(labels(0.025).length);
});
