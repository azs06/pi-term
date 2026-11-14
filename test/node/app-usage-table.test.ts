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

it("writes a call's price to one number of places down its column, and the busiest day as one value line", () => {
	const lead = document.createElement("div");
	const rail = document.createElement("div");
	// $4.35 over 340 calls is 1.28¢ a call; $0.21 over 160 is 0.13¢: both to four places, not "$0.01" over "$0.0013".
	const models = [model("anthropic/claude-haiku-5-5", 340, 4.35), model("deepseek/deepseek-v4-flash", 160, 0.21)];
	const total = { calls: 500, input: 500_000, output: 0, cacheRead: 0, cacheWrite: 0, cost: 4.56, listCost: 0 };
	const daily = [{ day: "2026-10-31", calls: 30, input: 1000, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0.27, byModel: { "anthropic/claude-haiku-5-5": { cost: 0.27, tokens: 1000 } } }];
	renderUsage(lead, rail, { total, models, days: ["2026-10-31"], daily, sources: [], since: null, countedDays: 1 }, { days: 30, metric: "cost", day: "2026-10-31" });
	const calls = [...lead.querySelectorAll("tbody tr")].map((tr) => tr.querySelectorAll("td")[3].textContent);
	expect(calls).toEqual(["$0.0128", "$0.0013"]);
	const busiest = [...lead.querySelectorAll(".usage-figure")].find((f) => f.textContent?.startsWith("Busiest day"));
	const value = busiest?.querySelector(".usage-figure-value");
	expect(value?.textContent).toBe("Oct 31, $0.27");
	// One face for the line: no inner element to set part of it apart.
	expect(value?.children.length).toBe(0);
	// The picked day's sentence keeps its face: its figures are not set in the mono.
	expect(lead.querySelector(".usage-detail-head .mono")).toBeNull();
	expect(lead.querySelector(".usage-detail-head")?.textContent).toBe("Saturday, Oct 31: $0.27 across 30 calls, 1.0k tokens.");
});
