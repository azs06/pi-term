// A provider that refuses the account memory uses (the `memory_alert` frame, src/memory/memory.ts), and "Not now" on this device
import { readKey, writeKey } from "../lib/storage.ts";
import { app, patch } from "./app.ts";
import { LATER_MS } from "./cloudAlert.ts";

export type MemoryAlert = { provider: string; reason: "credit" | "key"; using?: string };

/** What was put off, and until when: another provider's refusal, or no provider left, is shown all the same. */
export type MemoryAlertLater = { readonly about: string; readonly until: number };

const LATER_KEY = "pi-term.memory-alert-later";
const about = (alert: MemoryAlert) => `${alert.provider} ${alert.reason} ${alert.using === undefined ? "none" : "other"}`;

export function memoryAlertDue(alert: MemoryAlert | undefined, later: MemoryAlertLater | undefined, now: number): boolean {
	return alert !== undefined && !(later?.about === about(alert) && now < later.until);
}

export function readMemoryAlertLater(): MemoryAlertLater | undefined {
	try {
		const kept = JSON.parse(readKey(LATER_KEY) ?? "null");
		return typeof kept?.about === "string" && typeof kept.until === "number" ? { about: kept.about, until: kept.until } : undefined;
	} catch {
		return undefined;
	}
}

export function putOffMemoryAlert(now = Date.now()): void {
	const { memoryAlert } = app.getState().ui;
	if (memoryAlert === undefined) return;
	const later = { about: about(memoryAlert), until: now + LATER_MS };
	writeKey(LATER_KEY, JSON.stringify(later));
	patch("ui", { memoryAlertLater: later });
}
