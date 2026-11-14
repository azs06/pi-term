/*
 * A box that scrolls says whether there is more of it below what shows (data-more-below) and whether it has been
 * scrolled (data-scrolled), so its style can fade its foot while there is more: Settings' pages, cut off at the
 * dialog's foot, read as cut off rather than finished. Kept up to date as it scrolls, resizes, or what is in it changes
 * size (another page shown, a list come in). Its whole height is kept as --content-height, for a floor no style can
 * otherwise say: "a few lines, or all of it when it is shorter".
 */
import { type RefObject, useLayoutEffect } from "react";

export function useScrollEdges(ref: RefObject<HTMLElement | null>, active: boolean): void {
	useLayoutEffect(() => {
		const box = ref.current;
		if (!box || !active) return;
		const update = () => {
			box.toggleAttribute("data-more-below", box.scrollHeight - box.clientHeight - box.scrollTop > 2);
			box.toggleAttribute("data-scrolled", box.scrollTop > 2);
		};
		// All of it, however much shows: a box that gives way when room is short keeps at least a few lines, or all of a
		// short one (an approval's request). Read with the floor off, so a box whose words got shorter (a wider screen)
		// doesn't keep the height the floor held it at. On a change of size only, not on every scroll.
		const measure = () => {
			box.style.removeProperty("--content-height");
			box.style.setProperty("--content-height", `${box.scrollHeight}px`);
			update();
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
