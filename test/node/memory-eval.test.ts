import { expect, it } from "vitest";
import { check, table } from "../../evals/memory.ts";
import { CHATS, SAMPLES } from "../../evals/memory-samples.ts";
import { LINE } from "../../src/memory/summarize.ts";

it("has samples whose own words pass their checks, and leaves long enough to be summarized", () => {
	expect(new Set(SAMPLES.map((each) => each.id)).size).toBe(SAMPLES.length);
	for (const sample of SAMPLES) {
		const text = typeof sample.stretch === "string" ? sample.stretch : sample.stretch.join("\n");
		expect(check(sample, text), sample.id).toEqual({ lost: [], invented: [] });
		expect(new TextEncoder().encode(text).byteLength, sample.id).toBeGreaterThan(LINE.node);
		expect(CHATS[sample.chat]).toContain("</chat>");
	}
});

it("counts what lines made up, lost and overran, and an error apart", () => {
	const sample = SAMPLES.find((each) => each.id === "echo-tests")!;
	const line = { sample: sample.id, run: 0, model: "m", ms: 2_000, cost: 0.001, calls: 1 };
	const rows = table([{ ...line, text: "echo: 65 of 66 pass, Bengali slug fails" }, { ...line, text: "user: 61 passed" }, { ...line, text: "", error: "402" }], SAMPLES).split("\n");
	expect(rows[2]).toBe("| m | 1 of 2 | 50% | 0 | 2.0 s | 2.0 s | $0.00100 | 1 |");
});
