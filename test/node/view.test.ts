import { describe, expect, it } from "vitest";
import { append, end, key, type Part, PLACEHOLDER, refold, render, renderBare, start, type TreeReader, viewBefore } from "../../src/memory/view.ts";

/** A tree where every node exists, each line `size` bytes. */
function fullTree(size = 100): TreeReader {
	return { text: () => "x".repeat(size) };
}

function tiles(view: readonly Part[], total: number) {
	let at = 0;
	for (const part of view) {
		expect(start(part)).toBe(at);
		at = end(part);
	}
	expect(at).toBe(total);
}

describe("fold", () => {
	it("tiles every message, stays under budget, and coarsens with age", () => {
		const tree = fullTree(100);
		let view: Part[] = [];
		for (let index = 0; index < 2000; index++) {
			view = append(view, index, tree, 5_000);
			tiles(view, index + 1);
			expect(view.length * 100).toBeLessThanOrEqual(5_000);
		}
		// Oldest lines cover the most messages, newest cover one.
		expect(view[0].l).toBeGreaterThan(view.at(-1)!.l);
		expect(view.at(-1)!.l).toBe(0);
		const levels = view.map((part) => part.l);
		expect([...levels].sort((a, b) => b - a)).toEqual(levels); // non-increasing towards the end
	});

	it("never splits: each new view is the old one coarsened, plus the new message", () => {
		const tree = fullTree(100);
		let view: Part[] = [];
		for (let index = 0; index < 600; index++) {
			const before = view;
			view = append(view, index, tree, 3_000);
			// Every old part is inside exactly one new part.
			for (const old of before) {
				const container = view.find((part) => start(part) <= start(old) && end(old) <= end(part));
				expect(container, `part ${key(old.l, old.i)} was split`).toBeDefined();
			}
		}
	});

	it("keeps consecutive views mostly identical from the start (what makes them cacheable)", () => {
		const tree = fullTree(100);
		let view: Part[] = [];
		const shared: number[] = [];
		for (let index = 0; index < 3000; index++) {
			const before = render(view, tree);
			view = append(view, index, tree, 20_000);
			const after = render(view, tree);
			let common = 0;
			while (common < before.length && before[common] === after[common]) common++;
			if (index > 500) shared.push(common / after.length);
		}
		const median = shared.sort((a, b) => a - b)[Math.floor(shared.length / 2)];
		expect(median).toBeGreaterThan(0.5);
	});

	it("waits over budget rather than merging unbuilt parents", () => {
		const level0Only: TreeReader = { text: (l) => (l === 0 ? "y".repeat(100) : undefined) };
		let view: Part[] = [];
		for (let index = 0; index < 20; index++) view = append(view, index, level0Only, 500);
		expect(view).toHaveLength(20); // over budget, but nothing to merge yet
	});

	it("refold equals the incremental fold when every node is available", () => {
		const tree = fullTree(80);
		let view: Part[] = [];
		for (let index = 0; index < 700; index++) view = append(view, index, tree, 4_000);
		expect(refold(700, tree, 4_000)).toEqual(view);
	});
});

describe("viewBefore", () => {
	it("cuts the view at a message, opening a straddling part into its children", () => {
		const view: Part[] = [{ l: 3, i: 0 }, { l: 1, i: 4 }, { l: 0, i: 10 }];
		expect(viewBefore(view, 11)).toEqual(view);
		expect(viewBefore(view, 10)).toEqual([{ l: 3, i: 0 }, { l: 1, i: 4 }]);
		expect(viewBefore(view, 9)).toEqual([{ l: 3, i: 0 }, { l: 0, i: 8 }]);
		expect(viewBefore(view, 5)).toEqual([{ l: 2, i: 0 }, { l: 0, i: 4 }]);
	});
});

describe("render", () => {
	it("renders id+n lines with newlines flattened, placeholders for unbuilt parts, and no ids when bare", () => {
		const tree: TreeReader = { text: (l, i) => (l === 1 && i === 0 ? "user: a\nuser: b" : undefined) };
		const view: Part[] = [{ l: 1, i: 0 }, { l: 0, i: 2 }];
		expect(render(view, tree)).toBe(`<chat>\n0+2|user: a user: b\n2+1|${PLACEHOLDER}\n</chat>`);
		expect(renderBare(view, tree)).toBe(`<chat>\nuser: a user: b\n${PLACEHOLDER}\n</chat>`);
	});
});

it("renders an empty view as an empty chat block", () => {
	expect(render([], fullTree())).toBe("<chat>\n</chat>");
	expect(renderBare([], fullTree())).toBe("<chat>\n</chat>");
});
