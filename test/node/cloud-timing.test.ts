import { describe, expect, it, vi } from "vitest";
import { timingWords } from "../../public/app/ui/settings/cloudTiming.ts";
import { type CloudTiming, cloudTimings, recordTiming, StageClock, TIMINGS_KEPT, timingLine } from "../../src/cloud/timing.ts";
import { stageReader, withoutStages } from "../../src/sessions/sessions.ts";

function clockAt(kind: "start" | "checkout" = "start") {
	let now = 1_000;
	const clock = new StageClock(kind, {}, () => now);
	return { clock, after: (ms: number) => void (now += ms) };
}

const store = () => {
	const kept = new Map<string, unknown>();
	return { get: <T>(key: string) => kept.get(key) as T | undefined, put: (key: string, value: unknown) => void kept.set(key, value) };
};

describe("timing a start of the cloud machine", () => {
	it("gives each stage its time, the wait inside it and its size, and a total that covers them all", () => {
		const { clock, after } = clockAt();
		clock.stage("container");
		after(1_200);
		clock.stage("connect");
		after(40_000);
		clock.stage("files", 512 * 1024 ** 2);
		after(24_000);
		clock.began();
		after(28_000);
		clock.began(); // only the first says when it began
		const timing = clock.end(true);
		expect(timing).toEqual({
			kind: "start",
			at: 1_000,
			totalMs: 93_200,
			ok: true,
			stages: [
				{ name: "container", ms: 1_200 },
				{ name: "connect", ms: 40_000 },
				{ name: "files", ms: 52_000, waitMs: 24_000, bytes: 512 * 1024 ** 2 },
			],
		});
		expect(timingLine(timing)).toBe("cloud start 93.2s: container 1.2s, connect 40.0s, files 52.0s (512.0 MB, waited 24.0s)");
	});

	it("lists the first deltas one by one and adds up the rest, so a record stays small", () => {
		const { clock, after } = clockAt();
		for (let i = 0; i < 25; i++) {
			clock.stage("delta", 10);
			after(100);
		}
		const { stages } = clock.end(true);
		expect(stages).toHaveLength(10);
		expect(stages.at(-1)).toMatchObject({ ms: 1_600, bytes: 160, count: 16 });
	});

	it("keeps the last ones only, and never fails what it times", () => {
		const log = vi.spyOn(console, "log").mockImplementation(() => {});
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const kv = store();
		for (let i = 0; i < TIMINGS_KEPT + 5; i++) recordTiming(kv, { kind: "start", at: i, totalMs: 1, ok: true, stages: [] });
		expect(cloudTimings(kv)).toHaveLength(TIMINGS_KEPT);
		expect(cloudTimings(kv)[0]!.at).toBe(5);
		const full = { get: () => undefined, put: () => { throw new Error("storage is full"); } };
		expect(() => recordTiming(full, { kind: "start", at: 1, totalMs: 1, ok: true, stages: [] })).not.toThrow();
		log.mockRestore();
		warn.mockRestore();
	});
});

describe("a checkout script's stages", () => {
	it("are heard however the output is cut, and taken out of what git said", () => {
		const heard: string[] = [];
		const read = stageReader((stage) => heard.push(stage));
		for (const piece of ["pi-term-sta", "ge clone\npi-term-stage bra", "nch\nready pi/x abc - - 0\n"]) read(piece);
		expect(heard).toEqual(["clone", "branch"]);
		expect(withoutStages("pi-term-stage clone\nfatal: no\n")).toBe("fatal: no\n");
	});
});

describe("Settings' lines for them", () => {
	const start: CloudTiming = { kind: "start", at: 2, totalMs: 130_000, ok: true, stages: [{ name: "container", ms: 300 }, { name: "connect", ms: 40_000 }, { name: "files", ms: 85_000, bytes: 512 * 1024 ** 2 }, { name: "delta", ms: 1_000 }, { name: "delta", ms: 2_000 }] };

	it("name the last whole start and the last checkout, by stage", () => {
		const checkout: CloudTiming = { kind: "checkout", at: 3, totalMs: 12_000, ok: false, stages: [{ name: "clone", ms: 12_000 }] };
		const partial: CloudTiming = { kind: "start", at: 4, totalMs: 5_000, ok: true, partial: true, stages: [] };
		expect(timingWords([partial, checkout, start])).toEqual(["Last start 2 min 10 s: connecting 40 s, saved files 1 min 25 s (512 MB), later changes 3 s", "Last checkout failed after 12 s: clone 12 s"]);
	});

	it("say nothing before one was timed", () => {
		expect(timingWords(undefined)).toEqual([]);
		expect(timingWords([])).toEqual([]);
	});
});
