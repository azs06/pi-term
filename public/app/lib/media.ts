import { useSyncExternalStore } from "react";

/** The media queries app.js kept, named once so every region asks the same question. */
export const MEDIA = {
	/** The sidebar docks beside the chat; narrower, it is a drawer. */
	wide: "(min-width: 960px)",
	/** Files shows the tree and the file side by side; Settings lists its pages on the left. */
	twoPanes: "(min-width: 720px)",
	/** The stylesheet's narrow layouts, word for word (`@media (max-width: 719px)`): not `twoPanes` turned round, which a width between 719 and 720 px answers differently. */
	narrow: "(max-width: 719px)",
	/** A diff shows two columns of code. */
	wideDiff: "(min-width: 1000px)",
	touch: "(pointer: coarse)",
	/** Enter breaks the line and the button sends (composer). */
	phone: "(pointer: coarse) and (max-width: 640px), (pointer: coarse) and (max-height: 500px)",
	/** Scrolls jump rather than glide. */
	reducedMotion: "(prefers-reduced-motion: reduce)",
	/** The OS or browser prefers dark appearance (used when Theme is "system"). */
	dark: "(prefers-color-scheme: dark)",
} as const;

const lists = new Map<string, MediaQueryList>();

/** One MediaQueryList per query, shared. */
export function mediaQuery(query: string): MediaQueryList {
	let list = lists.get(query);
	if (!list) {
		list = matchMedia(query);
		lists.set(query, list);
	}
	return list;
}

/** Whether `query` matches now, re-rendering when that changes. */
export function useMediaQuery(query: string): boolean {
	return useSyncExternalStore(
		(changed) => {
			const list = mediaQuery(query);
			list.addEventListener("change", changed);
			return () => list.removeEventListener("change", changed);
		},
		() => mediaQuery(query).matches,
	);
}
