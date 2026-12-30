/** The cloud machine's disk as a snapshot (src/cloud/snapshot.ts): when it is used, taken, and given up for the image. */
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it } from "vitest";
import { Box, type BoxStart, startTiming, stopTiming, type TakenSnapshot } from "../src/cloud/box.ts";
import { type CloudSnapshot, FRESH_ENTRYPOINT, sameDisk, usable } from "../src/cloud/snapshot.ts";
import type { Env } from "../src/index.ts";

const DAY = 24 * 60 * 60_000;
const snapshot: CloudSnapshot = { id: "s1", size: 5, image: "img@1", nonce: "n", at: 100 * DAY, usedAt: 100 * DAY, diskMb: 8000, usedBytes: 4e9, deltas: [], complete: true };

describe("which snapshot a start uses", () => {
	it("only one newer than the last save, that still exists, fits, and hasn't failed a start", () => {
		const now = { at: 101 * DAY, savedAt: 99 * DAY, diskMb: 8000, deltas: [] as string[] };
		expect(usable(undefined, now)).toBe(false);
		expect(usable(snapshot, now)).toBe(true);
		expect(usable(snapshot, { ...now, savedAt: undefined, diskMb: 20_000 })).toBe(true);
		expect(usable(snapshot, { ...now, savedAt: 100 * DAY + 1 })).toBe(false);
		expect(usable(snapshot, { ...now, at: 129 * DAY })).toBe(false);
		expect(usable({ ...snapshot, usedAt: 120 * DAY }, { ...now, at: 129 * DAY })).toBe(true);
		expect(usable({ ...snapshot, diskMb: 20_000 }, now)).toBe(false);
		expect(usable({ ...snapshot, tried: 7 }, now)).toBe(false);
	});

	it("not one with work R2 lacks, once a delta was made without that work", () => {
		const now = { at: 101 * DAY, savedAt: 99 * DAY, diskMb: 8000 };
		const partial = { ...snapshot, complete: false, deltas: ["d1"] };
		expect(usable(partial, { ...now, deltas: ["d1"] })).toBe(true);
		expect(usable(partial, { ...now, deltas: ["d1", "d2"] })).toBe(false);
		expect(usable(snapshot, { ...now, deltas: ["d2"] })).toBe(true);
	});

	it("takes packages installed since for another disk", () => {
		expect(sameDisk(snapshot, 4e9 + 1e6)).toBe(true);
		expect(sameDisk(snapshot, 4.5e9)).toBe(false);
		expect(sameDisk(snapshot, undefined)).toBe(false);
	});
});

/** A container that starts as told, and what was asked of it. */
class FakeContainer {
	images = { runner: "img@1" };
	running = false;
	started: { image?: string; containerSnapshot?: { id: string }; entrypoint?: string[] }[] = [];
	destroyed = 0;
	destroyThrows = false;
	broken: "throws" | "never runs" | "hangs" | undefined;
	snapshots = 0;
	snapping: () => Promise<void> = async () => {};
	start(options: FakeContainer["started"][number]) {
		if (options.containerSnapshot && this.broken === "throws") throw new Error("no such snapshot");
		this.started.push(options);
		this.running = true;
	}
	async exec() {
		if (this.broken === "hangs") return new Promise<never>(() => {});
		if (this.broken === "never runs") {
			this.running = false;
			throw new Error("Snapshot not found");
		}
		return { exitCode: Promise.resolve(0) };
	}
	async destroy() {
		this.destroyed++;
		this.running = false;
		if (this.destroyThrows) throw new Error("destroy failed");
	}
	monitor() {
		return new Promise<void>(() => {});
	}
	async setInactivityTimeout() {}
	async snapshotContainer() {
		this.snapshots++;
		await this.snapping();
		return { id: `s${this.snapshots}`, size: 5 };
	}
}

const START: BoxStart = { agent: "root", token: "t", url: "https://pi.example", home: "/Users/me" };

async function bench(name: string, run: (bench: { box: Box; container: FakeContainer; calls: string[]; taken: TakenSnapshot[]; agent: { wants: boolean; saves: boolean; hangs: boolean } }) => Promise<void>) {
	await runInDurableObject(env.STORAGE_PROBE.get(env.STORAGE_PROBE.idFromName(`snap-${name}`)), async (_probe, state) => {
		const container = new FakeContainer();
		const calls: string[] = [];
		const taken: TakenSnapshot[] = [];
		const agent = { wants: true, saves: true, hangs: false };
		const stub = {
			cloudBusy: async () => false,
			flushCloudNotes: async () => (calls.push("flush"), { ok: true }),
			saveCloudWorkspace: async () => (calls.push("save"), agent.hangs ? new Promise<never>(() => {}) : { saved: agent.saves }),
			cloudNotesUnsaved: async () => undefined,
			prepareCloudSnapshot: async () => (calls.push("prepare"), agent.wants),
			cloudSnapshotTaken: async (each: TakenSnapshot) => (calls.push("taken"), void taken.push(each)),
		};
		let alarm: number | null = null;
		Object.assign(state.storage, { setAlarm: async (at: number) => void (alarm = at), getAlarm: async () => alarm, deleteAlarm: async () => void (alarm = null) });
		Object.defineProperties(state, { container: { value: container, configurable: true }, waitUntil: { value: () => {}, configurable: true } });
		const box = new Box(state, { ...env, AGENT: { idFromName: (id: string) => id, get: () => stub } } as unknown as Env);
		await run({ box, container, calls, taken, agent });
	});
}

describe("the Box and its container's snapshot", () => {
	const timing = { start: startTiming.snapshotMs, stop: stopTiming.snapshotMs };
	afterEach(() => {
		startTiming.snapshotMs = timing.start;
		stopTiming.snapshotMs = timing.stop;
	});

	it("starts from one made from the base image there is now, keeps it across runner bundle releases, and drops it on base-image change", async () => {
		await bench("start", async ({ box, container }) => {
			const bundleV1 = { url: "https://pi.example/runner/cloud-bundle?agent=root", sha256: "1".repeat(64) };
			const bundleV2 = { url: "https://pi.example/runner/cloud-bundle?agent=root", sha256: "2".repeat(64) };
			await box.start({ ...START, snapshot: { id: "s0", image: "img@1" }, bundle: bundleV1 });
			expect(container.started).toEqual([
				expect.objectContaining({
					containerSnapshot: { id: "s0" },
					entrypoint: FRESH_ENTRYPOINT,
					enableInternet: true,
					env: expect.objectContaining({ HOME: "/Users/me", PI_TERM_RUNNER_TOKEN: "t", PI_TERM_RUNNER_BUNDLE_URL: bundleV1.url, PI_TERM_RUNNER_BUNDLE_SHA256: bundleV1.sha256 }),
				}),
			]);
			expect(container.started[0]).not.toHaveProperty("image");
			// After a runner-only release: same base image img@1, NEW bundle sha256 -> still starts from snapshot s0 with the new bundle!
			await box.start({ ...START, snapshot: { id: "s0", image: "img@1" }, bundle: bundleV2 });
			expect(container.started[1]).toEqual(
				expect.objectContaining({
					containerSnapshot: { id: "s0" },
					entrypoint: FRESH_ENTRYPOINT,
					env: expect.objectContaining({ PI_TERM_RUNNER_BUNDLE_URL: bundleV2.url, PI_TERM_RUNNER_BUNDLE_SHA256: bundleV2.sha256 }),
				}),
			);
			// After a base-image change: snapshot image img@0 !== img@1 -> drops snapshot and starts from the new base image with the bundle.
			await box.start({ ...START, snapshot: { id: "s0", image: "img@0" }, bundle: bundleV2 });
			expect(container.started[2]).toMatchObject({ image: "img@1", env: expect.objectContaining({ PI_TERM_RUNNER_BUNDLE_SHA256: bundleV2.sha256 }) });
			expect(container.started[2]).not.toHaveProperty("containerSnapshot");
		});
	});

	for (const broken of ["throws", "never runs", "hangs"] as const) {
		it(`starts the image when the snapshot's start ${broken}`, async () => {
			startTiming.snapshotMs = 20;
			await bench(`broken-${broken}`, async ({ box, container }) => {
				container.broken = broken;
				await box.start({ ...START, snapshot: { id: "s0", image: "img@1" } });
				expect(container.started.at(-1)).toMatchObject({ image: "img@1" });
				expect(container.running).toBe(true);
				expect(container.destroyed).toBe(broken === "hangs" ? 1 : 0);
				expect((await box.usage("UTC")).awake).toBe(true);
			});
		});
	}

	it("starts the image though ending the snapshot's container reports an error", async () => {
		startTiming.snapshotMs = 20;
		await bench("destroy-throws", async ({ box, container }) => {
			container.broken = "hangs";
			container.destroyThrows = true;
			await box.start({ ...START, snapshot: { id: "s0", image: "img@1" } });
			expect(container.started.at(-1)).toMatchObject({ image: "img@1" });
		});
	});

	it("waits less for the save after a slow flush, so the whole stop fits an alarm", async () => {
		const { busyMs, savedByMs, snapshotMs, markMs, noticeMs, flushMs } = stopTiming;
		expect(busyMs + savedByMs + 2 * markMs + snapshotMs + noticeMs).toBeLessThanOrEqual(14 * 60_000);
		expect(savedByMs).toBeGreaterThan(flushMs);
		stopTiming.savedByMs = 30;
		try {
			await bench("slow", async ({ box, container, agent }) => {
				await box.start(START);
				agent.hangs = true;
				await box.alarm();
				expect(container.running).toBe(false);
			});
		} finally {
			stopTiming.savedByMs = savedByMs;
		}
	});

	it("takes one at a stop after the save, whether or not that worked, then destroys", async () => {
		await bench("stop", async ({ box, container, calls, taken, agent }) => {
			await box.start(START);
			// A deploy brings another image while this container runs: the snapshot is of the one it runs.
			container.images.runner = "img@2";
			agent.saves = false;
			await box.alarm();
			expect(calls).toEqual(["flush", "save", "prepare", "taken"]);
			expect(taken).toEqual([{ id: "s1", size: 5, image: "img@1", nonce: expect.stringMatching(/^[0-9a-f-]{36}$/) }]);
			expect(container.running).toBe(false);
		});
	});

	it("takes none when the agent wants none, tells of none when it hangs, and stops all the same", async () => {
		stopTiming.snapshotMs = 20;
		await bench("none", async ({ box, container, calls, agent }) => {
			await box.start(START);
			agent.wants = false;
			await box.alarm();
			expect(container.snapshots).toBe(0);
			await box.start(START);
			agent.wants = true;
			container.snapping = () => new Promise(() => {});
			await box.alarm();
			expect(container.snapshots).toBe(1);
			expect(calls).not.toContain("taken");
			expect(container.running).toBe(false);
		});
	});

	it("drops one taken while a run picked the machine up, which goes on", async () => {
		await bench("touched", async ({ box, container, calls }) => {
			await box.start(START);
			container.snapping = () => box.touch();
			await box.alarm();
			expect(calls).not.toContain("taken");
			expect(container.running).toBe(true);
		});
	});
});
