import { describe, expect, it } from "vitest";
import { budgetOver } from "../../public/app/ui/agents/BarAgent.tsx";

const agent = (overrides: Record<string, unknown> = {}) =>
	({
		id: "a",
		name: "Factory Growth",
		avatar: "",
		color: "slate",
		paused: false,
		dailyUsd: 0.5,
		runsPerDay: 24,
		today: { usd: 0.05, runs: 1, overLimit: false },
		...overrides,
	}) as Parameters<typeof budgetOver>[0];

describe("budgetOver", () => {
	it("is false when runs limit is hit but spend is under dailyUsd", () => {
		expect(budgetOver(agent({ today: { usd: 0.05, runs: 24, overLimit: true } }))).toBe(false);
	});

	it("is true when spend reaches or exceeds dailyUsd", () => {
		expect(budgetOver(agent({ today: { usd: 0.5, runs: 1, overLimit: true } }))).toBe(true);
		expect(budgetOver(agent({ today: { usd: 0.75, runs: 1, overLimit: true } }))).toBe(true);
	});

	it("handles dailyUsd === 0 matching server enforcement", () => {
		expect(budgetOver(agent({ dailyUsd: 0, today: { usd: 0, runs: 0, overLimit: true } }))).toBe(true);
		expect(budgetOver(agent({ dailyUsd: 0, today: { usd: 0.01, runs: 1, overLimit: true } }))).toBe(true);
	});

	it("is false when there is no spend limit", () => {
		expect(budgetOver(agent({ dailyUsd: null, today: { usd: 10, runs: 1, overLimit: false } }))).toBe(false);
		expect(budgetOver(agent({ dailyUsd: undefined, today: { usd: 10, runs: 1, overLimit: false } }))).toBe(false);
	});

	it("is false when paused or undefined", () => {
		expect(budgetOver(undefined)).toBe(false);
		expect(budgetOver(agent({ paused: true, today: { usd: 1, runs: 1, overLimit: true } }))).toBe(false);
	});
});
