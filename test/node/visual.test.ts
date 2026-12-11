import { readFileSync, readdirSync } from "node:fs";
import { expect, it } from "vitest";
import { ancestorIds, EXCEPTIONS, FOCUS_JITTER_PX, formatDiffSummary, judge, pixelsDiffer, shotChanged, STATE_JITTER_PX, TOLERANCE } from "../../scripts/visual-rules.ts";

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

it("allows focus-ring jitter on --focus-- shots and a few px on hover/active, keeps rest strict, and lists allowed shots in summary.md", () => {
	expect(shotChanged("components-buttons--light-desk.png", 0, false)).toBe(false);
	expect(shotChanged("components-buttons--light-desk.png", 1, false), "rest shot: 1 px is a change").toBe(true);
	expect(shotChanged("components-context-meter--hover--dark-desk.png", 2, false), "hover shot: edge jitter").toBe(false);
	expect(shotChanged("components-context-meter--active--light-desk.png", STATE_JITTER_PX, false), "active shot at threshold").toBe(false);
	expect(shotChanged("components-buttons--hover--light-desk.png", STATE_JITTER_PX + 1, false), "hover shot over threshold").toBe(true);
	expect(shotChanged("components-buttons--active--light-desk.png", 200, false), "active shot: a real change").toBe(true);
	expect(shotChanged("components-checks-and-switches--focus--dark-desk.png", FOCUS_JITTER_PX, false), "focus shot at threshold").toBe(false);
	expect(shotChanged("components-checks-and-switches--focus--dark-desk.png", FOCUS_JITTER_PX + 1, false), "focus shot over threshold").toBe(true);
	expect(shotChanged("components-checks-and-switches--focus--dark-desk.png", 0, true), "size change always counts").toBe(true);
	const summary = formatDiffSummary(208, [], 12, [
		{ name: "components-checks-and-switches--focus--dark-desk.png", n: 48 },
		{ name: "components-segmented--focus--light-desk.png", n: 6 },
	]);
	expect(summary).toContain("All 208 shots are the same.");
	expect(summary).toContain("54 px across 2 state shots");
	expect(summary).toContain("- components-checks-and-switches--focus--dark-desk.png: 48 px");
	expect(summary).toContain("- components-segmented--focus--light-desk.png: 6 px");
});

it("walks a DOM tree's children map to collect a control's ancestors (such as its wrapping label) up to scope", () => {
	// doc(1) -> body(2) -> stage(3) -> fieldset(4) -> label(5) -> input(6) + nested button(7)
	const tree = {
		nodeId: 1,
		children: [
			{
				nodeId: 2,
				children: [
					{
						nodeId: 3,
						children: [
							{
								nodeId: 4,
								children: [{ nodeId: 5, children: [{ nodeId: 6 }, { nodeId: 7 }] }],
							},
						],
					},
				],
			},
		],
	};
	expect(ancestorIds(tree, [6], 3)).toEqual([5, 4, 3]);
	// Excludes controls themselves if one control wraps another.
	expect(ancestorIds(tree, [5, 6], 3)).toEqual([4, 3]);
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
