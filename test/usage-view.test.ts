import { expect, it } from "vitest";
// @ts-expect-error plain JS module shared with the browser
import { axisTicks, axisUsd, busiestDay, dayLabel, dayTotals, longDay, niceMax, perMillion, small, usd } from "../public/app/usage.js";

it("rounds a chart's top up to a tidy number", () => {
	expect([niceMax(0), niceMax(0.0031), niceMax(1), niceMax(1.2), niceMax(2.3), niceMax(4.1), niceMax(7), niceMax(130)]).toEqual([1, 0.005, 1, 2, 2.5, 5, 10, 200]);
});

it("names a day", () => {
	expect(dayLabel("2026-10-07")).toBe("Oct 7");
});

it("names a day with its weekday, from the calendar date itself", () => {
	expect(longDay("2026-11-12")).toBe("Thursday, Nov 12");
	expect(longDay("2026-03-01")).toBe("Sunday, Mar 1");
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

it("says a price under a hundredth of a cent is that, not $0.", () => {
	expect([small(0.000014), small(0.0042), small(0)]).toEqual(["under $0.0001", "$0.0042", "$0"]);
});

it("puts the chart's gridlines on figures the axis prints exactly", () => {
	const round = (list: number[]) => list.map((value) => Math.round(value * 1e6) / 1e6);
	expect(round(axisTicks(0.05))).toEqual([0, 0.01, 0.02, 0.03, 0.04, 0.05]);
	expect(round(axisTicks(2))).toEqual([0, 0.5, 1, 1.5, 2]);
	expect(round(axisTicks(2.5))).toEqual([0, 0.5, 1, 1.5, 2, 2.5]);
	expect(round(axisTicks(1))).toEqual([0, 0.2, 0.4, 0.6, 0.8, 1]);
	expect(round(axisTicks(200))).toEqual([0, 50, 100, 150, 200]);
});

it("labels each dollar gridline apart, with the places its step needs", () => {
	const labels = (max: number) => axisTicks(max).map((value: number) => axisUsd(value, axisTicks(max)[1]));
	expect(labels(0.01)).toEqual(["$0", "$0.002", "$0.004", "$0.006", "$0.008", "$0.010"]);
	expect(labels(0.5)).toEqual(["$0", "$0.10", "$0.20", "$0.30", "$0.40", "$0.50"]);
	expect(labels(20)).toEqual(["$0", "$5.00", "$10.00", "$15.00", "$20.00"]);
	expect(new Set(labels(0.025)).size).toBe(labels(0.025).length);
});
