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

it("opens over a message near the composer, so the message stays in view", () => {
	// A bubble whose bottom is 80px off the window's: no room under it.
	expect(menuPosition(box(70, 600, 374, 764), menu, view, side, { align: "end", fallback: point(200, 700) })).toEqual({ left: 74, top: 482 });
});

it("opens at the point pressed when a reply is taller than the window (no room under or over it)", () => {
	const reply = box(8, -400, 382, 1200);
	expect(menuPosition(reply, menu, view, side, { fallback: point(40, 500) })).toEqual({ left: 40, top: 508 });
	// Pressed low on it: over the point.
	expect(menuPosition(reply, menu, view, side, { fallback: point(40, 800) })).toEqual({ left: 40, top: 682 });
	// Without a point to fall back on, it keeps to the window's top, as a ⋯ menu always did.
	expect(menuPosition(reply, menu, view, side)).toEqual({ left: 16, top: 8 });
});

it("places the menu again when More reactions grows it, still clear of the message where it fits", () => {
	const bubble = box(70, 380, 374, 500);
	expect(menuPosition(bubble, menu, view, side, { align: "end" }).top).toBe(508);
	// Grown to 360px: no longer fits under (508 + 360 > 836), so it goes over.
	expect(menuPosition(bubble, { width: 300, height: 360 }, view, side, { align: "end" })).toEqual({ left: 74, top: 12 });
});
