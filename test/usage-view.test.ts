import { expect, it } from "vitest";
// @ts-expect-error plain JS module shared with the browser
import { axisTicks, busiestDay, columnMoney, dayLabel, dayTotals, longDay, niceMax, perMillion, small } from "../public/app/usage.js";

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

it("writes a column of dollars to the same places", () => {
	const cents = columnMoney([0.005, 0.0044, 0]);
	expect([cents(0.005), cents(0.0044), cents(0)]).toEqual(["$0.0050", "$0.0044", "$0"]);
	const dollars = columnMoney([1.2, 0.4]);
	expect([dollars(1.2), dollars(0.4)]).toEqual(["$1.20", "$0.40"]);
	// Dollars beside a sub-cent figure stay at two places; the small one keeps what places it needs.
	const mixed = columnMoney([12.345, 0.004]);
	expect([mixed(12.345), mixed(0.004)]).toEqual(["$12.35", "$0.004"]);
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
