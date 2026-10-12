import { describe, expect, it } from "vitest";
import { append, end, firstUnbuilt, key, type Part, PLACEHOLDER, refold, render, renderBare, renderSplit, start, type TreeReader, viewBefore } from "../../src/memory/view.ts";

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

	it("folds in batches down to the floor, and between folds only appends", () => {
		const tree = fullTree(100);
		let view: Part[] = [];
		let folds = 0;
		for (let index = 0; index < 1500; index++) {
			const before = view;
			view = append(view, index, tree, 5_000, 3_000);
			tiles(view, index + 1);
			expect(view.length * 100).toBeLessThanOrEqual(5_000);
			const appended = before.every((part, k) => view[k].l === part.l && view[k].i === part.i);
			if (!appended) {
				folds++;
				expect(view.length * 100).toBeLessThanOrEqual(3_000);
			}
		}
		// About one fold per 20 messages (the 2,000 bytes between floor and budget), not one per message.
		expect(folds).toBeLessThan(1500 / 15);
		expect(refold(1500, tree, 5_000, 3_000)).toEqual(view);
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

describe("renderSplit", () => {
	const tree = fullTree(10);
	const view: Part[] = [{ l: 2, i: 0 }, { l: 1, i: 2 }, { l: 0, i: 6 }, { l: 0, i: 7 }];

	it("cuts after the parts that end by the settled mark, joining back to the whole render", () => {
		const pieces = renderSplit(view, tree, 6);
		expect(pieces).toEqual([`<chat>\n0+4|${"x".repeat(10)}\n4+2|${"x".repeat(10)}\n`, `6+1|${"x".repeat(10)}\n7+1|${"x".repeat(10)}\n</chat>`]);
		expect(pieces.join("")).toBe(render(view, tree));
		// Everything settled: the second piece only closes the chat.
		expect(renderSplit(view, tree, 8)).toEqual([render(view, tree).slice(0, -"</chat>".length), "</chat>"]);
	});

	it("is one piece while nothing is settled", () => {
		expect(renderSplit(view, tree, 0)).toEqual([render(view, tree)]);
		expect(renderSplit(view, tree, 3)).toEqual([render(view, tree)]); // the first part ends after it
		expect(renderSplit([], tree, 5)).toEqual(["<chat>\n</chat>"]);
	});

	it("keeps the settled piece byte-identical from one fold to the next", () => {
		const big = fullTree(100);
		let view: Part[] = [];
		let settled = 0;
		let previous: string | undefined;
		let folds = 0;
		let changes = 0;
		for (let index = 0; index < 800; index++) {
			const before = view;
			view = append(view, index, big, 5_000, 3_000);
			const folded = !before.every((part, k) => view[k].l === part.l && view[k].i === part.i);
			if (folded) {
				folds++;
				settled = firstUnbuilt(view, index + 1, big);
			}
			const [head, rest] = renderSplit(view, big, settled);
			if (folds > 0) {
				expect(rest).toBeDefined();
				if (head !== previous) changes++;
				if (!folded) expect(head).toBe(previous);
			}
			previous = head;
		}
		expect(folds).toBeGreaterThan(10);
		expect(changes).toBe(folds);
	});
});

it("renders an empty view as an empty chat block", () => {
	expect(render([], fullTree())).toBe("<chat>\n</chat>");
	expect(renderBare([], fullTree())).toBe("<chat>\n</chat>");
});

it("gives the compactor only the newest lines that fit its context budget", () => {
	const lines = ["aaaa", "bbbb", "cccc"];
	const tree: TreeReader = { text: (_l, i) => lines[i] };
	const view = lines.map((_, i) => ({ l: 0, i }));
	// Each line counts with its newline.
	expect(renderBare(view, tree, 10)).toBe("<chat>\nbbbb\ncccc\n</chat>");
	expect(renderBare(view, tree, 9)).toBe("<chat>\ncccc\n</chat>");
	expect(renderBare(view, tree, 3)).toBe("<chat>\n</chat>");
});
