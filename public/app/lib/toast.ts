import { app, patch } from "../store/app.ts";

let seq = 0;

export type ToastAction = { label: string; run: () => void };

export function toast(level: "info" | "success" | "error", text: string, action?: ToastAction): void {
	patch("ui", { toast: { level, text, seq: ++seq, ...(action ? { action } : {}) } });
}

export function hideToast(): void {
	if (app.getState().ui.toast) patch("ui", { toast: undefined });
}
