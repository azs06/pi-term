/*
 * A box that scrolls says whether there is more of it below what shows (data-more-below) and whether it has been
 * scrolled (data-scrolled), so its style can fade its foot while there is more: Settings' pages, cut off at the
 * dialog's foot, read as cut off rather than finished. Kept up to date as it scrolls, resizes, or what is in it changes
 * size (another page shown, a list come in).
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
		const sizes = new ResizeObserver(update);
		const watch = () => {
			sizes.disconnect();
			sizes.observe(box);
			for (const child of box.children) sizes.observe(child);
		};
		const children = new MutationObserver(watch);
		watch();
		update();
		box.addEventListener("scroll", update, { passive: true });
		children.observe(box, { childList: true });
		return () => {
			box.removeEventListener("scroll", update);
			sizes.disconnect();
			children.disconnect();
		};
	}, [ref, active]);
}
