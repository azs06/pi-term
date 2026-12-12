import { type RefObject, useLayoutEffect } from "react";
import type { Tab } from "../../store/types.ts";

function fitDraft(el: HTMLTextAreaElement) {
	el.style.height = "auto";
	el.style.height = `${el.scrollHeight}px`;
}

export function useComposerViewport(ref: RefObject<HTMLTextAreaElement | null>, tab: Tab, text: string) {
	// Native sizing follows wrapping, font changes and edits without a synchronous layout per key.
	const nativeSizing = typeof CSS !== "undefined" && CSS.supports?.("field-sizing: content");
	// Fallback: the hidden composer measures zero. Refit on return as well as on each edit.
	useLayoutEffect(() => {
		const el = ref.current;
		if (!nativeSizing && el && tab === "agent") fitDraft(el);
	}, [ref, text, tab, nativeSizing]);
	// Resizing the drawer or rotating the phone can rewrap a draft without changing its text.
	useLayoutEffect(() => {
		const el = ref.current;
		if (nativeSizing || !el || tab !== "agent" || typeof ResizeObserver === "undefined") return;
		let width = el.clientWidth;
		const observer = new ResizeObserver(() => {
			if (width === el.clientWidth) return;
			width = el.clientWidth;
			fitDraft(el);
		});
		observer.observe(el);
		return () => observer.disconnect();
	}, [ref, tab, nativeSizing]);
	// Safari can resize only the visual viewport. Keep the composer above the keyboard
	// without shrinking a second time on browsers that already resize the layout.
	useLayoutEffect(() => {
		const viewport = window.visualViewport;
		const el = ref.current;
		if (!viewport || !el || tab !== "agent") return;
		const body = document.body;
		const reset = () => {
			if (!body.hasAttribute("data-chat-keyboard")) return;
			body.removeAttribute("data-chat-keyboard");
			body.style.removeProperty("height");
		};
		const fit = () => {
			const bottom = viewport.height + viewport.offsetTop;
			if (document.activeElement !== el || viewport.scale !== 1 || innerHeight - bottom < 120) return reset();
			const height = `${Math.round(bottom)}px`;
			if (!body.hasAttribute("data-chat-keyboard")) body.setAttribute("data-chat-keyboard", "");
			if (body.style.height !== height) body.style.height = height;
		};
		viewport.addEventListener("resize", fit);
		viewport.addEventListener("scroll", fit);
		el.addEventListener("focus", fit);
		el.addEventListener("blur", reset);
		fit();
		return () => {
			viewport.removeEventListener("resize", fit);
			viewport.removeEventListener("scroll", fit);
			el.removeEventListener("focus", fit);
			el.removeEventListener("blur", reset);
			reset();
		};
	}, [ref, tab]);
}
