import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { AwakeLog, awakeCost, monthOf, monthUsage } from "../src/cloud/awake.ts";
import { CLOUD_INSTANCE } from "../src/cloud/box.ts";

const HALF = { vcpu: 0.5, memoryMib: 4096, diskMb: 8000 };
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const UNSEEN = 7 * MINUTE;
const START = Date.parse("2026-12-10T00:00:00Z");

/** Run on a log of its own, in a fresh Durable Object's storage. */
const withLog = (name: string, run: (log: AwakeLog, storage: DurableObjectStorage) => void) =>
	runInDurableObject(env.AGENT.get(env.AGENT.idFromName(`awake-${name}`)), (_agent, state) => run(new AwakeLog(state.storage, UNSEEN, START), state.storage));

describe("the cloud machine's awake time and cost", () => {
	it("prices an hour: memory and disk for certain, every vCPU busy at most", () => {
		const cost = awakeCost(CLOUD_INSTANCE, HOUR);
		expect(cost.floorUsd).toBeCloseTo(0.038016, 6);
		expect(cost.atMostUsd).toBeCloseTo(0.182016, 6);
		expect(awakeCost(HALF, HOUR).atMostUsd).toBeCloseTo(0.074016, 6);
	});

	it("counts only the part inside the month, in the user's zone", () => {
		const now = Date.parse("2026-12-31T18:30:00Z"); // 00:30 on 1 January in Dhaka
		expect(monthOf(now, "Asia/Dhaka")).toEqual({ month: "2027-01", from: Date.parse("2026-12-31T18:00:00Z"), to: Date.parse("2027-01-31T18:00:00Z") });
		expect(monthUsage([{ ...HALF, startedAt: now - HOUR }], now, "Asia/Dhaka", 0)).toMatchObject({ month: "2027-01", awakeMs: 30 * MINUTE, awake: true, partial: false });
		expect(monthUsage([{ ...HALF, startedAt: now - HOUR }], now, "UTC", 0)).toMatchObject({ month: "2026-12", awakeMs: HOUR });
	});

	it("prices each stretch at the size it ran at", () => {
		const intervals = [
			{ ...HALF, startedAt: START, endedAt: START + HOUR },
			{ ...CLOUD_INSTANCE, startedAt: START + 2 * HOUR, endedAt: START + 3 * HOUR },
		];
		expect(monthUsage(intervals, START + 4 * HOUR, "UTC", START).atMostUsd).toBeCloseTo(0.074016 + 0.182016, 6);
	});

	it("keeps the first end recorded for a stretch, and counts one still open up to now", async () => {
		await withLog("ends", (log) => {
			log.open(HALF, START);
			const id = log.openId()!;
			expect(log.usage(START + 10 * MINUTE, "UTC")).toMatchObject({ awake: true, awakeMs: 10 * MINUTE });
			log.close(id, START + 20 * MINUTE);
			log.close(id, START + 90 * MINUTE);
			expect(log.usage(START + 2 * HOUR, "UTC")).toMatchObject({ awake: false, awakeMs: 20 * MINUTE, partial: true });
			expect(log.seen(START + 2 * HOUR)).toBe(false);
		});
	});

	it("ends a stretch nobody saw stop soon after it was last seen", async () => {
		await withLog("lost", (log) => {
			log.open(HALF, START);
			log.seen(START + 5 * MINUTE);
			log.lost(START + 5 * HOUR);
			expect(log.usage(START + 6 * HOUR, "UTC").awakeMs).toBe(5 * MINUTE + UNSEEN);
		});
	});

	it("never has two stretches open, so no time counts twice, and a late end leaves the newer one alone", async () => {
		await withLog("overlap", (log) => {
			log.open(HALF, START);
			const first = log.openId()!;
			log.open(CLOUD_INSTANCE, START + MINUTE);
			log.close(first, START + HOUR);
			expect(log.openId()).not.toBe(first);
			expect(log.lastSize()).toEqual(CLOUD_INSTANCE);
			expect(log.usage(START + 3 * MINUTE, "UTC")).toMatchObject({ awake: true, awakeMs: 3 * MINUTE });
		});
	});

	it("remembers since when it counts across the object's restarts", async () => {
		await withLog("since", (_log, storage) => {
			expect(new AwakeLog(storage, UNSEEN, START + HOUR).usage(START + 2 * HOUR, "UTC").since).toBe(START);
		});
	});
});
