import { expect, it } from "vitest";
// @ts-expect-error plain JS module shared with the browser
import { emptyState, meter, money, tokens } from "../public/app/state.js";

it("sums this chat's spend and reads the last request's context size", () => {
	const state = {
		...emptyState(),
		usage: {
			models: {
				"deepseek/deepseek-flash": { input: 1000, cacheRead: 9000, output: 300, cost: { total: 0.002 } },
				"anthropic/claude-sonnet-5-5": { input: 5000, output: 800, cost: { total: 0.4 } },
			},
			tools: { web_search: { cost: { total: 0.01 } } },
		},
		entries: [
			{ kind: "pi.assistant", model: [{ provider: "anthropic", model: "claude-sonnet-5-5", usage: { input: 5000, output: 800, cost: { total: 0.4 } } }] },
			{ kind: "pi.assistant", model: [{ provider: "deepseek", model: "deepseek-flash", usage: { input: 1000, cacheRead: 17_000, output: 300, cost: { total: 0.002 } } }] },
			{ kind: "pi.user", model: [{ role: "user", content: "hi" }] },
		],
	};
	const m = meter(state as never);
	expect(m.total).toBeCloseTo(0.412);
	expect(m.context).toBe(18_000);
	expect(m.lastCost).toBe(0.002);
	expect(m.lastModel).toBe("deepseek/deepseek-flash");
	expect(m.models.map((x: { key: string }) => x.key)).toEqual(["anthropic/claude-sonnet-5-5", "deepseek/deepseek-flash"]);
	expect(meter(emptyState() as never)).toMatchObject({ total: 0, context: undefined });
});

it("formats money and token counts compactly", () => {
	expect([money(0), money(0.0042), money(0.4), money(12.345)]).toEqual(["$0", "$0.0042", "$0.40", "$12.35"]);
	expect([tokens(980), tokens(1234), tokens(18_200), tokens(1_250_000)]).toEqual(["980", "1.2k", "18k", "1.3M"]);
});
