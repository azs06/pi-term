import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import { FactoryMeter } from "../src/usage/factory.ts";

const url = "https://factory.soikat.dev/mcp";
const answer = { id: "r1", source: "agent" as const, at: 1, model: "provider/model", input: 5, output: 1, cacheRead: 2, cacheWrite: 0, cost: 0.002 };
const claim = { requestId: "a" };
const close = { ...claim, job: "j", result: "draft", cash: 99, api: 50 };
const open = async () => ({ content: [{ type: "text", text: JSON.stringify({ meterStarted: true, attempt: 3, job: "j", expires: Date.now() + 60000 }) }] });
function withMeter(fn: (make: () => FactoryMeter) => Promise<void>) {
	return runInDurableObject(env.STORAGE_PROBE.get(env.STORAGE_PROBE.newUniqueId()), async (_instance, state) => {
		await fn(() => new FactoryMeter(state.storage.kv, "a".repeat(64), (c) => c === 1));
	});
}
it("keeps an exact attempt across restarts, separates conversations and freezes lost replies", async () => {
	await withMeter(async (make) => {
		const m = make();
		await m.tool(1, url, "factory_claim", claim, open);
		m.before(1);
		m.after(1, answer);
		m.after(1, answer);
		m.before(2);
		m.after(2, { ...answer, id: "unrelated" });
		await expect(m.tool(1, url, "factory_claim", { requestId: "other" }, open)).rejects.toThrow();
		const restored = make();
		restored.before(1);
		restored.after(1, { ...answer, id: "r2", cost: 0, listCost: 0.01 });
		let sent: Record<string, unknown> = {};
		await expect(restored.tool(1, url, "factory_finish", close, async (args) => {
			sent = args;
			throw Error("lost");
		})).rejects.toThrow();
		expect(sent.cash).toBeUndefined();
		expect(sent._factoryMeter).toMatchObject({
			attempt: 3,
			calls: [
				["provider/model", "r1", 5, 1, 2, 0, 2000000, 2000000],
				["provider/model", "r2", 5, 1, 2, 0, 0, 10000000],
			],
		});
		const retry = make();
		retry.before(1);
		retry.after(1, { ...answer, id: "r3" });
		await retry.tool(1, url, "factory_finish", close, async (args) => {
			expect(args).toEqual(sent);
			return {};
		});
	});
});
it("leaves incomplete or conflicting measurements pending and never signs for another host or chat", async () => {
	await withMeter(async (make) => {
		const m = make();
		for (const bad of [undefined, { ...answer, cost: 0 }, { ...answer, id: undefined }, { ...answer, output: 999 }]) {
			await m.tool(1, url, "factory_claim", claim, open);
			m.before(1);
			m.after(1, answer);
			m.before(1);
			m.after(1, bad);
			await m.tool(1, url, "factory_finish", close, async (args) => {
				expect(args).toEqual({ job: "j", requestId: "a", result: "draft" });
				return {};
			});
		}
		for (const [c, host] of [[2, url], [1, url + ".invalid"]] as const) {
			await m.tool(c, host, "factory_claim", claim, async (args) => {
				expect(args).toEqual(claim);
				return {};
			});
		}
	});
});

it("does not certify an interrupted generation or untracked side work", async () => {
	await withMeter(async (make) => {
		for (const side of [false, true]) {
			const meter = make();
			await meter.tool(1, url, "factory_claim", claim, open);
			meter.before(1);
			meter.after(1, answer);
			if (side) meter.incomplete(1);
			else meter.before(1);
			await meter.tool(1, url, "factory_finish", close, async (fields) => {
				expect(fields._factoryMeter).toBeUndefined();
				return {};
			});
		}
	});
});
