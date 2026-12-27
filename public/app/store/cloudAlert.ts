// The cloud machine's standing warning (the `cloud_alert` frame, src/cloud/storage.ts), and "Not now" on this device
import { readKey, writeKey } from "../lib/storage.ts";
import { app, patch } from "./app.ts";

export type CloudAlert =
	| { kind: "save-failed"; at: number; lastSavedAt?: number }
	| { kind: "disk-low"; at: number; usedBytes: number; totalBytes: number };

const LATER_KEY = "pi-term.cloud-alert-later";
/** "Not now" lasts a day, not for good: saves failing for days unseen is what the warning is for. */
export const LATER_MS = 24 * 60 * 60_000;

export type AlertLater = { kind: string; until: number };

/** Put off by kind: a save that fails is shown even with the disk's own warning put off. */
export function alertDue(alert: CloudAlert | undefined, later: AlertLater | undefined, now: number): boolean {
	return alert !== undefined && !(later?.kind === alert.kind && now < later.until);
}

export function readAlertLater(): AlertLater | undefined {
	const [kind, until] = (readKey(LATER_KEY) ?? "").split(" ");
	return kind && Number.isFinite(Number(until)) ? { kind, until: Number(until) } : undefined;
}

export function putOffCloudAlert(now = Date.now()): void {
	const alert = app.getState().ui.cloudAlert;
	if (alert === undefined) return;
	const later = { kind: alert.kind, until: now + LATER_MS };
	writeKey(LATER_KEY, `${later.kind} ${later.until}`);
	patch("ui", { cloudAlertLater: later });
}
