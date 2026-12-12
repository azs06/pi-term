import { type RefObject, useLayoutEffect, useState } from "react";

/** Retain only the last visible content while its inert surface fades. Reopening cancels cleanup. */
export function useExitContent<T>(content: T | undefined, surface: RefObject<HTMLElement | null>) {
	const [last, setLast] = useState(content);
	useLayoutEffect(() => {
		if (content !== undefined) {
			setLast(() => content);
			return;
		}
		const animations = surface.current?.getAnimations?.() ?? [];
		if (!animations.length) {
			setLast(undefined);
			return;
		}
		let cancelled = false;
		void Promise.allSettled(animations.map((animation) => animation.finished)).then(() => {
			if (!cancelled) setLast(undefined);
		});
		return () => { cancelled = true; };
	}, [content, surface]);
	return content ?? last;
}
