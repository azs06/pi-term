// @vitest-environment jsdom
import { expect, it } from "vitest";
// @ts-expect-error plain JS module shared with the browser
import { renderUsage } from "../../public/app/usage.js";

const model = (id: string, calls: number, cost: number) => ({ model: id, calls, input: calls * 1000, output: 0, cacheRead: 0, cacheWrite: 0, cost, listCost: 0 });

it("marks the model table's worked-out columns (a call's price, the share) so a phone can leave them out", () => {
	const lead = document.createElement("div");
	const rail = document.createElement("div");
	const models = [model("anthropic/claude-haiku-5-5", 340, 4.35), model("deepseek/deepseek-v4-flash", 160, 0.21)];
	const total = { calls: 500, input: 500_000, output: 0, cacheRead: 0, cacheWrite: 0, cost: 4.56, listCost: 0 };
	renderUsage(lead, rail, { total, models, days: ["2026-11-12"], daily: [], sources: [], since: null, countedDays: 1 }, { days: 30, metric: "cost", day: "2026-11-12" });
	const heads = [...lead.querySelectorAll("th")].map((th) => [th.textContent, th.classList.contains("aside")]);
	expect(heads).toEqual([
		["Model", false],
		["Calls", false],
		["Tokens", false],
		["A call", true],
		["Spent", false],
		["Of spend", true],
	]);
	// Each row's cells follow their head.
	const first = [...lead.querySelectorAll("tbody tr")[0].querySelectorAll("td")].map((td) => td.classList.contains("aside"));
	expect(first).toEqual([false, false, false, true, false, true]);
});
