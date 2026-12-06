import { useLayoutEffect, useRef } from "react";
import { hideToast } from "../../lib/toast.ts";
import { useApp } from "../../store/hooks.ts";

/** #toast: lib/toast.ts's word, a popover so it shows over an open page (Settings, a diff) too. */
export function Toast() {
	const toast = useApp((s) => s.ui.toast);
	const ref = useRef<HTMLDivElement>(null);
	useLayoutEffect(() => {
		const el = ref.current;
		if (!el) return;
		if (!toast) {
			el.hidePopover?.();
			return;
		}
		// Just above the composer while it shows, so it covers neither the message being typed nor the header; on a
		// narrow project page, above its New session box at the page's foot, which is that page's composer.
		const composer = [document.getElementById("composer"), document.querySelector<HTMLElement>(".session-dock .session-new")].find((el) => el?.offsetParent);
		const composerTop = composer ? composer.getBoundingClientRect().top : innerHeight;
		el.style.bottom = `${Math.max(16, innerHeight - composerTop + 8)}px`;
		el.hidePopover?.();
		el.showPopover?.();
		const duration = toast.level === "error" ? 8000 : toast.action ? 6000 : 4000;
		const timer = setTimeout(hideToast, duration);
		return () => clearTimeout(timer);
	}, [toast]);
	return (
		<div id="toast" className={`toast surface-raised${toast?.action ? " has-action" : ""}`} role="status" aria-live="polite" popover="manual" hidden={!toast} data-level={toast?.level} ref={ref} onClick={hideToast}>
			<span>{toast?.text}</span>
			{toast?.action && (
				<button
					type="button"
					className="toast-action"
					onClick={(event) => {
						event.stopPropagation();
						const run = toast.action?.run;
						hideToast();
						run?.();
					}}
				>
					{toast.action.label}
				</button>
			)}
		</div>
	);
}
