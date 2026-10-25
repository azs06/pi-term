/*
 * A passing word about something just done: floats over the page and goes, where a notice would sit in the strip.
 * Any code calls `toast()`; ui/common/Toast.tsx draws it (#toast).
 */
import { app, patch } from "../store/app.ts";

let seq = 0;

export function toast(level: "info" | "error", text: string): void {
	patch("ui", { toast: { level, text, seq: ++seq } });
}

export function hideToast(): void {
	if (app.getState().ui.toast) patch("ui", { toast: undefined });
}
