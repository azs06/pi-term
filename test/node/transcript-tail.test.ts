import { expect, it } from "vitest";
import { EARLIER_ROWS, TAIL_LIMIT, TAIL_ROWS, tailOf } from "../../public/app/ui/transcript/tail.ts";

const rows = (n: number, from = 0) => Array.from({ length: n }, (_, i) => `r${from + i}`);

it("draws a short chat whole, and stays whole as it grows", () => {
	const first = tailOf(rows(TAIL_LIMIT), undefined);
	expect(first).toEqual({ from: 0, anchor: null });
	expect(tailOf(rows(TAIL_LIMIT * 4), first.anchor)).toEqual({ from: 0, anchor: null });
});

it("opens a long chat on its newest rows", () => {
	const ids = rows(600);
	const { from, anchor } = tailOf(ids, undefined);
	expect(ids.length - from).toBe(TAIL_ROWS);
	expect(anchor).toBe(`r${600 - TAIL_ROWS}`);
});

it("keeps its start while rows are added at the end, so a reader's top doesn't move", () => {
	const { anchor } = tailOf(rows(600), undefined);
	const grown = tailOf(rows(605), anchor);
	expect(grown.anchor).toBe(anchor);
	expect(605 - grown.from).toBe(TAIL_ROWS + 5);
});

it("starts from the newest again when its first row is gone (a live reply settled)", () => {
	const ids = rows(600);
	const { anchor } = tailOf(ids, undefined);
	const regrouped = ids.filter((id) => id !== anchor);
	const { from, anchor: next } = tailOf(regrouped, anchor);
	expect(regrouped.length - from).toBe(TAIL_ROWS);
	expect(next).toBe(regrouped[from]);
});

it("shows earlier rows by moving the anchor back, to the first row at the end of it", () => {
	const ids = rows(600);
	const { from } = tailOf(ids, undefined);
	const to = Math.max(0, from - EARLIER_ROWS);
	expect(tailOf(ids, ids[to])).toEqual({ from: to, anchor: ids[to] });
	expect(tailOf(ids, null)).toEqual({ from: 0, anchor: null });
});
