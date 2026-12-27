// The cloud machine's standing warning (the `cloud_alert` frame, src/cloud/storage.ts), and "Not now" on this device
import { readKey, writeKey } from "../lib/storage.ts";
import { app, patch } from "./app.ts";

export type CloudAlert =
	| { kind: "save-failed"; at: number; lastSavedAt?: number }
	| { kind: "disk-low"; at: number; usedBytes: number; totalBytes: number };

const LATER_KEY = "pi-term.cloud-alert-later";
/** "Not now" lasts a day, not for good: saves failing for days unseen is what the warning is for. */
export const LATER_MS = 24 * 60 * 60_000;

/** Until when each kind is put off. */
export type AlertLater = { readonly [kind in CloudAlert["kind"]]?: number };

/** Put off by kind: a save that fails is shown even with the disk's own warning put off. */
export function alertDue(alert: CloudAlert | undefined, later: AlertLater, now: number): boolean {
	return alert !== undefined && now >= (later[alert.kind] ?? 0);
}

export function readAlertLater(): AlertLater {
	try {
		const kept = JSON.parse(readKey(LATER_KEY) ?? "{}");
		const until = (kind: CloudAlert["kind"]) => (typeof kept?.[kind] === "number" ? { [kind]: kept[kind] as number } : {});
		return { ...until("save-failed"), ...until("disk-low") };
	} catch {
		return {};
	}
}

export function putOffCloudAlert(now = Date.now()): void {
	const { cloudAlert, cloudAlertLater } = app.getState().ui;
	if (cloudAlert === undefined) return;
	const later = { ...readAlertLater(), ...cloudAlertLater, [cloudAlert.kind]: now + LATER_MS };
	writeKey(LATER_KEY, JSON.stringify(later));
	patch("ui", { cloudAlertLater: later });
}
