import { useSyncExternalStore } from "react";

export const MEDIA = {
	/** The sidebar docks beside the chat; narrower, it is a drawer. */
	wide: "(min-width: 960px)",
	/** Files shows the tree and the file side by side; Settings lists its pages on the left. */
	twoPanes: "(min-width: 720px)",
	/** The stylesheet's narrow layouts, word for word (`@media (max-width: 719px)`): not `twoPanes` turned round, which a width between 719 and 720 px answers differently. */
	narrow: "(max-width: 719px)",
	wideDiff: "(min-width: 1000px)",
	touch: "(pointer: coarse)",
	/** Enter breaks the line and the button sends (composer). */
	phone: "(pointer: coarse) and (max-width: 640px), (pointer: coarse) and (max-height: 500px)",
	reducedMotion: "(prefers-reduced-motion: reduce)",
	dark: "(prefers-color-scheme: dark)",
} as const;

const lists = new Map<string, MediaQueryList>();

export function mediaQuery(query: string): MediaQueryList {
	let list = lists.get(query);
	if (!list) {
		list = matchMedia(query);
		lists.set(query, list);
	}
	return list;
}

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
