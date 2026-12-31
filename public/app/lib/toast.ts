import { app, patch } from "../store/app.ts";

let seq = 0;

export type ToastAction = { label: string; run: () => void };

/** `icon`: a path from ui/common/icons.ts, for an info toast that is about one thing; the other levels have their own. */
export function toast(level: "info" | "success" | "error", text: string, action?: ToastAction, icon?: string): void {
	patch("ui", { toast: { level, text, seq: ++seq, ...(action ? { action } : {}), ...(icon ? { icon } : {}) } });
}

export function hideToast(): void {
	if (app.getState().ui.toast) patch("ui", { toast: undefined });
}
