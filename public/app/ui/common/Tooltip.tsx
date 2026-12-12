import { useEffect, useRef } from "react";

/** One top-layer hint for the sidebar, controls in dialogs, and dynamically rendered content. */
export function Tooltip() {
	const ref = useRef<HTMLDivElement>(null);
	useEffect(() => {
		const tip = ref.current;
		if (!tip?.showPopover) return;
		let host: HTMLElement | undefined;
		let title: string | null = null;
		let timer: number | undefined;
		let dismissing = false;
		const observer = typeof IntersectionObserver === "undefined" ? undefined : new IntersectionObserver((entries) => {
			if (entries.some((entry) => entry.target === host && !entry.isIntersecting)) clear();
		});
		const clear = () => {
			window.clearTimeout(timer);
			if (!host) return;
			observer?.disconnect();
			tip.hidePopover?.();
			// Restore the browser fallback unless React has since replaced it.
			if (title && host.getAttribute("title") === "") host.title = title;
			const ids = host.getAttribute("aria-describedby")?.split(/\s+/).filter((id) => id !== tip.id);
			if (ids?.length) host.setAttribute("aria-describedby", ids.join(" "));
			else if (ids) host.removeAttribute("aria-describedby");
			host = undefined;
		};
		const show = () => {
			if (!host?.getClientRects().length) return clear();
			const rail = host.closest(".sidebar[data-rail]");
			const label = (rail ? host.dataset.tip : undefined) || host.title || title || host.dataset.tip;
			if (!label) return clear();
			tip.textContent = label;
			if (host.dataset.tipSub && (rail || !title)) {
				const sub = document.createElement("span");
				sub.className = "app-tooltip-sub";
				sub.textContent = host.dataset.tipSub;
				tip.append(sub);
			}
			const description = host.getAttribute("aria-describedby");
			host.setAttribute("aria-describedby", [description, tip.id].filter(Boolean).join(" "));
			observer?.observe(host);
			tip.showPopover();
			const at = host.getBoundingClientRect();
			const { width, height } = tip.getBoundingClientRect();
			const gap = 8;
			const right = rail && at.right + width + 2 * gap <= innerWidth;
			const x = right ? at.right + gap : at.left + (at.width - width) / 2;
			const y = right ? at.top + (at.height - height) / 2 : at.top >= height + 2 * gap ? at.top - height - gap : at.bottom + gap;
			tip.style.left = `${Math.max(gap, Math.min(x, innerWidth - width - gap))}px`;
			tip.style.top = `${Math.max(gap, Math.min(y, innerHeight - height - gap))}px`;
		};
		const enter = (event: PointerEvent | FocusEvent) => {
			const target = event.target;
			if (!(target instanceof Element) || (event.type === "focusin" && dismissing)) return;
			if ("pointerType" in event ? event.pointerType === "touch" : !target.matches(":focus-visible")) return;
			const next = target.closest("[data-tip], [title]");
			if (next === host || (!next && !host)) return;
			clear();
			if (!(next instanceof HTMLElement) || next.matches("iframe, option") || (!next.title && !next.dataset.tip)) return;
			host = next;
			title = host.getAttribute("title");
			if (title) host.title = "";
			// Focus may be moving inside another popover's native show/hide operation.
			timer = window.setTimeout(show, event.type === "focusin" ? 0 : 300);
		};
		const leave = (event: PointerEvent | FocusEvent) => {
			if (host && event.target instanceof Node && host.contains(event.target) && !(event.relatedTarget instanceof Node && host.contains(event.relatedTarget))) clear();
		};
		const controller = new AbortController();
		const options = { capture: true, signal: controller.signal };
		document.addEventListener("pointerover", enter, options);
		document.addEventListener("pointerout", leave, options);
		document.addEventListener("focusin", enter, options);
		document.addEventListener("focusout", leave, options);
		document.addEventListener("keydown", (event) => {
			dismissing = event.key === "Escape";
			if (dismissing) clear();
		}, options);
		document.addEventListener("keyup", () => { dismissing = false; }, options);
		for (const type of ["pointerdown", "click", "scroll", "resize", "hashchange", "blur"]) window.addEventListener(type, clear, options);
		return () => {
			controller.abort();
			clear();
		};
	}, []);
	return <div ref={ref} className="app-tooltip" id="app-tooltip" role="tooltip" popover="manual" />;
}
