/*
 * A box that scrolls says whether there is more of it below what shows (data-more-below) and whether it has been
 * scrolled (data-scrolled), and the same sideways (data-more-right, data-more-left), so its style can fade its foot while there is more: Settings' pages, cut off at the
 * dialog's foot, read as cut off rather than finished. Kept up to date as it scrolls, resizes, or what is in it changes
 * size (another page shown, a list come in). Its whole height is kept as --content-height, for a floor no style can
 * otherwise say: "a few lines, or all of it when it is shorter".
 */
import { type RefObject, useLayoutEffect, useRef } from "react";

/** Whether a box at rest hides some of what is in it (more than a rounding pixel), however far it is scrolled. */
export function cutShort(box: { scrollHeight: number; clientHeight: number }): boolean {
	return box.scrollHeight - box.clientHeight > 2;
}

/**
 * Whether an approval card offers Show all for the part of it that gives way when room is short (its request, or its
 * body): while that part hides some of what is in it, unless it would hold all of it once the toggle's own row is given
 * back, so the toggle never reports a cut that only the toggle causes. The row given back reaches that part only as far
 * as the card itself isn't already scrolling past its foot (`cardOverflow`). Expanded (`all`), it offers Show less.
 */
export function offerShowAll({ scrollHeight, clientHeight, toggleRoom, cardOverflow, shown, all }: { scrollHeight: number; clientHeight: number; toggleRoom: number; cardOverflow: number; shown: boolean; all: boolean }): boolean {
	if (all) return true;
	if (!shown) return cutShort({ scrollHeight, clientHeight });
	// Withdrawn only when all of it would fit with no pixel to spare, a stricter test than offering it took, so the two
	// never pass a box back and forth (the toggle on, then off, then on).
	const given = Math.max(0, toggleRoom - Math.max(0, cardOverflow));
	return scrollHeight - (clientHeight + given) > 0;
}

/** `onCut`, when given, hears whether the box is cut short (cutShort) each time its size or its content's changes. */
export function useScrollEdges(ref: RefObject<HTMLElement | null>, active: boolean, onCut?: (cut: boolean, box: HTMLElement) => void): void {
	const heard = useRef(onCut);
	heard.current = onCut;
	useLayoutEffect(() => {
		const box = ref.current;
		if (!box || !active) return;
		const update = () => {
			box.toggleAttribute("data-more-below", box.scrollHeight - box.clientHeight - box.scrollTop > 2);
			box.toggleAttribute("data-scrolled", box.scrollTop > 2);
			// Sideways too (a wide table): more to its right, or scrolled away from its start.
			box.toggleAttribute("data-more-right", box.scrollWidth - box.clientWidth - box.scrollLeft > 2);
			box.toggleAttribute("data-more-left", box.scrollLeft > 2);
		};
		// All of it, however much shows: a box that gives way when room is short keeps at least a few lines, or all of a
		// short one (an approval's request). Read with the floor off, so a box whose words got shorter (a wider screen)
		// doesn't keep the height the floor held it at. On a change of size only, not on every scroll.
		const measure = () => {
			box.style.removeProperty("--content-height");
			box.style.setProperty("--content-height", `${box.scrollHeight}px`);
			update();
			heard.current?.(cutShort(box), box);
		};
		const sizes = new ResizeObserver(measure);
		const watch = () => {
			sizes.disconnect();
			sizes.observe(box);
			for (const child of box.children) sizes.observe(child);
		};
		const children = new MutationObserver(watch);
		watch();
		measure();
		box.addEventListener("scroll", update, { passive: true });
		children.observe(box, { childList: true });
		return () => {
			box.removeEventListener("scroll", update);
			sizes.disconnect();
			children.disconnect();
		};
	}, [ref, active]);
}
