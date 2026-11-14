import { expect, it } from "vitest";
// @ts-expect-error plain JS module shared with the browser
import { axisTicks, columnMoney, dayLabel, lastSpentDay, legend, niceMax, OTHER_COLOR, perMillion, SERIES_COLORS, small, stacks } from "../public/app/usage.js";

const models = Array.from({ length: 9 }, (_, i) => ({ model: `p/m${i}`, cost: 9 - i, calls: 1, input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }));

it("rounds a chart's top up to a tidy number", () => {
	expect([niceMax(0), niceMax(0.0031), niceMax(1), niceMax(1.2), niceMax(2.3), niceMax(4.1), niceMax(7), niceMax(130)]).toEqual([1, 0.005, 1, 2, 2.5, 5, 10, 200]);
});

it("names a day", () => {
	expect(dayLabel("2026-10-07")).toBe("Oct 7");
});

it("gives the dearest models their own colour and the rest one", () => {
	const { shown, hasOther, colorOf } = legend(models);
	expect(shown.map((s: { key: string }) => s.key)).toEqual(models.slice(0, SERIES_COLORS.length).map((m) => m.model));
	expect(hasOther).toBe(true);
	expect(colorOf.has("p/m8")).toBe(false);
	expect(legend(models.slice(0, 3)).hasOther).toBe(false);
});

it("stacks each day's models in legend order, folding the rest into other", () => {
	const report = {
		models,
		daily: [
			{ day: "2026-10-16", byModel: { "p/m1": { cost: 2, tokens: 20 }, "p/m0": { cost: 1, tokens: 10 }, "p/m8": { cost: 0.5, tokens: 5 }, "p/m7": { cost: 0.25, tokens: 2 } } },
			{ day: "2026-10-17", byModel: {} },
		],
	};
	const [first, quiet] = stacks(report, "cost");
	expect(first.segments.map((s: { model: string }) => s.model)).toEqual(["p/m0", "p/m1", "other"]);
	expect(first.total).toBeCloseTo(3.75);
	expect(first.segments.at(-1).color).toBe(OTHER_COLOR);
	expect(stacks(report, "tokens")[0].total).toBe(37);
	expect(quiet).toEqual({ day: "2026-10-17", total: 0, segments: [] });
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

it("opens Usage on the last day anything was spent", () => {
	const day = (d: string, calls: number) => ({ day: d, calls });
	expect(lastSpentDay({ days: ["a", "b", "c"], daily: [day("a", 2), day("b", 3), day("c", 0)] })).toBe("b");
	expect(lastSpentDay({ days: ["a", "b"], daily: [day("a", 0), day("b", 0)] })).toBe("b");
});
