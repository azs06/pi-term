import { readFileSync, readdirSync } from "node:fs";
import { expect, it } from "vitest";
import { EXCEPTIONS, judge, pixelsDiffer, TOLERANCE } from "../../scripts/visual-rules.ts";

// The rendered checks' own logic (scripts/visual-rules.ts, used by scripts/visual.ts), without a browser: what the diff counts as a change, and how a
// finding meets its exception. The checks themselves run in .github/workflows/visual.yml.

const flat = (v: number, n = 16) => Array.from({ length: n * 4 }, (_, i) => (i % 4 === 3 ? 255 : v));

it("counts a change of 3 levels and up, and not the anti-aliasing under it", () => {
	expect(TOLERANCE).toBe(2);
	expect(pixelsDiffer(flat(245), flat(242), TOLERANCE).n, "gray-l2 against a fill 3 levels darker").toBe(16);
	expect(pixelsDiffer(flat(245), flat(241), TOLERANCE).n, "gray-l2 against gray-l3").toBe(16);
	const jitter = pixelsDiffer(flat(245), flat(244), TOLERANCE);
	expect([jitter.n, jitter.within]).toEqual([0, 16]);
	expect(pixelsDiffer(flat(100), flat(100), TOLERANCE)).toMatchObject({ n: 0, within: 0 });
});

it("allows a finding only as bad as its exception, once, and fails a stale exception", () => {
	const allowed = { "p a": { worst: 40, why: "40px" }, "p gone": { worst: 30, why: "fixed" } };
	const out = judge(
		[
			{ key: "p a", value: 40, what: "40×40" },
			{ key: "p b", value: 30, what: "30×30" },
		],
		allowed,
	);
	expect(out.allowedCount).toBe(1);
	expect(out.fail).toEqual(["p b: 30×30", 'the exception "p gone" no longer applies: remove it from EXCEPTIONS']);
	expect(judge([{ key: "p a", value: 24, what: "24×24" }], { "p a": allowed["p a"] }).fail, "worse than allowed").toEqual(["p a: 24×24, worse than the 40 its exception allows"]);
	const twice = judge([{ key: "p a", value: 40, what: "40×40" }, { key: "p a", value: 40, what: "40×40" }], { "p a": allowed["p a"] });
	expect(twice.fail).toEqual(["p a: 2 nodes share this key: name them apart"]);
});

it("names every exception's reason", () => {
	for (const kind of ["contrast", "targets"] as const) for (const [key, a] of Object.entries(EXCEPTIONS[kind])) expect(a.why, key).toMatch(/\w/);
});

it("gives every styleguide example its own data-sg-id, so a shot keeps its name when examples move", () => {
	for (const page of readdirSync("styleguide").filter((f) => f.endsWith(".html"))) {
		const html = readFileSync(`styleguide/${page}`, "utf8");
		const examples = [...html.matchAll(/<div class="sg-example"([^>]*)>/g)].map((m) => /data-sg-id="([^"]+)"/.exec(m[1]!)?.[1]);
		expect(examples.filter((id) => !id), `${page}: an example without an id`).toEqual([]);
		expect(new Set(examples).size, `${page}: two examples share an id`).toBe(examples.length);
	}
});
