import { useLayoutEffect, useRef } from "react";
import { Icon } from "./Icon.tsx";
import { ALERT_ICON, CHECK_ICON } from "./icons.ts";
import { hideToast } from "../../lib/toast.ts";
import { useApp } from "../../store/hooks.ts";

/** A popover so it shows over an open page (Settings, a diff) too */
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
		const box = composer?.getBoundingClientRect();
		el.style.bottom = `${Math.max(16, innerHeight - (box?.top ?? innerHeight) + 8)}px`;
		// Over the composer's middle, not the window's: the sidebar moves the one from the other.
		el.style.left = box?.width ? `${box.left + box.width / 2}px` : "";
		el.hidePopover?.();
		el.showPopover?.();
		const duration = toast.level === "error" ? 8000 : toast.action ? 6000 : toast.level === "success" ? 2000 : 4000;
		const timer = setTimeout(hideToast, duration);
		return () => clearTimeout(timer);
	}, [toast]);
	return (
		<div id="toast" className={`toast surface-raised${toast?.action ? " has-action" : ""}`} role="status" aria-live="polite" popover="manual" hidden={!toast} data-level={toast?.level} ref={ref} onClick={hideToast}>
			{toast?.level === "success" && <Icon key={toast.seq} path={CHECK_ICON} size={16} />}
			{toast?.level === "error" && <Icon key={toast.seq} path={ALERT_ICON} size={16} />}
			{toast?.level === "info" && toast.icon && <Icon path={toast.icon} size={16} />}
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
