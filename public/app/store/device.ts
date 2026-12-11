/*
 * An id kept per browser so the agent knows which of the user's devices is on screen and whose alerts are whose
 * (src/push/devices.ts). Private mode gets an id per load, which the agent soon forgets.
 */
import { readKey, writeKey } from "../lib/storage.ts";

const DEVICE_KEY = "pi-term-device";

/** The ids the server takes (src/push/devices.ts deviceId); anything else kept here is replaced. */
const DEVICE_ID = /^[A-Za-z0-9_-]{8,64}$/;

export function keptDeviceId(): string {
	const kept = readKey(DEVICE_KEY);
	if (kept !== undefined && DEVICE_ID.test(kept)) return kept;
	const fresh = crypto.randomUUID();
	writeKey(DEVICE_KEY, fresh);
	return fresh;
}

export const deviceId = keptDeviceId();

export function deviceKind(): "web" | "pwa" {
	return matchMedia("(display-mode: standalone)").matches || (navigator as { standalone?: boolean }).standalone === true ? "pwa" : "web";
}

/**
 * Whether the user can see this page now: on screen and the focused window. An unfocused window may sit behind others
 * (browsers report most such windows as visible), so it doesn't hold back a push to the phone.
 */
export function onScreen(): boolean {
	return document.visibilityState === "visible" && document.hasFocus();
}
