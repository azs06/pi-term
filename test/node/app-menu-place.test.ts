import { expect, it } from "vitest";
import { menuPosition } from "../../public/app/ui/common/menuPlace.ts";

// A phone's window, its 16px gutter, and the message menu's size (emoji row and Copy).
const view = { width: 390, height: 844 };
const menu = { width: 300, height: 110 };
const side = 16;
const box = (left: number, top: number, right: number, bottom: number) => ({ left, top, right, bottom });
const point = (x: number, y: number) => box(x, y, x, y);

it("places a menu under what it opened from, else over it, as before (a button's ⋯ menu)", () => {
	expect(menuPosition(box(20, 100, 60, 140), menu, view, side)).toEqual({ left: 20, top: 148 });
	// No room below: over it.
	expect(menuPosition(box(20, 780, 60, 820), menu, view, side)).toEqual({ left: 20, top: 662 });
	// A menu that would run past the right edge ends under the button's right edge.
	expect(menuPosition(box(300, 100, 340, 140), menu, view, side)).toEqual({ left: 40, top: 148 });
});

it("opens a long-pressed bubble's menu under it, lined up with its right edge", () => {
	expect(menuPosition(box(70, 200, 374, 320), menu, view, side, { align: "end", fallback: point(200, 250) })).toEqual({ left: 74, top: 328 });
	// A short bubble near the right: the menu still ends at the bubble's edge, inside the gutter.
	expect(menuPosition(box(250, 200, 374, 240), menu, view, side, { align: "end" })).toEqual({ left: 74, top: 248 });
});

it("opens at the point pressed when a reply is taller than the window (no room under or over it)", () => {
	const reply = box(8, -400, 382, 1200);
	expect(menuPosition(reply, menu, view, side, { fallback: point(40, 500) })).toEqual({ left: 40, top: 508 });
	// Pressed low on it: over the point.
	expect(menuPosition(reply, menu, view, side, { fallback: point(40, 800) })).toEqual({ left: 40, top: 682 });
	// Without a point to fall back on, it keeps to the window's top, as a ⋯ menu always did.
	expect(menuPosition(reply, menu, view, side)).toEqual({ left: 16, top: 8 });
});

it("opens above the trigger first when prefer is 'above', falling back below if there is no room", () => {
	// Fits both above and below: opens above (chip above the composer).
	expect(menuPosition(box(20, 600, 140, 632), menu, view, side, { prefer: "above" })).toEqual({ left: 20, top: 482 });
	// Too close to the top to fit above: falls back below.
	expect(menuPosition(box(20, 40, 140, 72), menu, view, side, { prefer: "above" })).toEqual({ left: 20, top: 80 });
	// Fits neither above nor below and no fallback: clamps inside the top margin.
	expect(menuPosition(box(8, -400, 382, 1200), menu, view, side, { prefer: "above" })).toEqual({ left: 16, top: 8 });
});
