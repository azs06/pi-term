/*
 * Where the page's one popover menu goes (Menu.tsx MenuHost): a pure function, so its cases are tested without a page.
 */

/** A box on the screen, in the window's pixels. */
export type Rect = { left: number; right: number; top: number; bottom: number };

/**
 * How a menu is placed. `align`: which edge of `at` it lines up with ("end": its right edge, as under the user's bubble
 * on the right). `prefer`: whether it tries "below" (the default) or "above" `at` first (a chip above the composer opens
 * upward). `fallback`: where it goes when it fits neither below nor above `at` (the point a long press landed on a
 * message taller than the window).
 */
export type Placement = { align?: "start" | "end"; prefer?: "above" | "below"; fallback?: Rect };

/**
 * The menu's top-left corner: on `prefer`'s side of `at` if it fits, else the other side, else at `fallback`, kept
 * inside the window and, at the sides, inside the page's gutter (`side`). A menu that would run past the right edge
 * ends under `at`'s right edge instead of starting at its left.
 */
export function menuPosition(at: Rect, size: { width: number; height: number }, view: { width: number; height: number }, side: number, { align = "start", prefer = "below", fallback }: Placement = {}): { left: number; top: number } {
	const margin = 8;
	const { width, height } = size;
	const start = align === "end" || at.left + width > view.width - side ? at.right - width : at.left;
	const left = Math.min(Math.max(side, start), view.width - width - side);
	const below = at.bottom + margin;
	const above = at.top - margin - height;
	const fitsBelow = below + height <= view.height - margin;
	const fitsAbove = above >= margin;
	if (prefer === "above") {
		if (fitsAbove) return { left, top: above };
		if (fitsBelow) return { left, top: below };
		if (!fallback) return { left, top: Math.max(margin, above) };
		return menuPosition(fallback, size, view, side, { align, prefer });
	}
	if (fitsBelow || (!fitsAbove && !fallback)) return { left, top: fitsBelow ? below : Math.max(margin, above) };
	if (fitsAbove) return { left, top: above };
	// Neither: at the point pressed, as a menu with nothing to keep in view would be.
	return menuPosition(fallback!, size, view, side, { align, prefer });
}
