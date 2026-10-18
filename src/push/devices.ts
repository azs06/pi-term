/**
 * The devices the user talks to the agent from: each browser, Home Screen app, and `pt` install, known by an id the
 * client makes once and sends with every `/client` connection. Settings lists them; notifications skip the ones in use.
 * Not the machines tools run on (those are runners).
 */

const DEVICES_KEY = "devices";

/** Devices kept at most; the least recently seen goes first. */
export const MAX_DEVICES = 30;

/** How often a device's last-seen time is written while it stays in use; finer than this, Settings has no need for. */
const SEEN_EVERY_MS = 5 * 60_000;

export type DeviceKind = "web" | "pwa" | "pt";

export type DeviceRecord = {
	readonly id: string;
	readonly kind: DeviceKind;
	/** What the user called it in Settings; unset, the app shows `autoLabel`. */
	readonly name?: string;
	readonly autoLabel: string;
	readonly firstSeenAt: number;
	readonly lastSeenAt: number;
};

/** A client's device id, or undefined for anything else (an old client sends none, and keeps working as before). */
export function deviceId(value: unknown): string | undefined {
	return typeof value === "string" && /^[A-Za-z0-9_-]{8,64}$/.test(value) ? value : undefined;
}

export function deviceKind(value: unknown): DeviceKind {
	return value === "pwa" || value === "pt" ? value : "web";
}

/** Printable text of at most `max` characters, control characters removed. */
export function cleanLabel(value: unknown, max: number): string {
	return typeof value === "string" ? value.replace(/\p{Cc}/gu, "").trim().slice(0, max).trim() : "";
}

/** "iPhone · Safari", "Mac · Chrome": enough to tell the user's devices apart, from the browser's user agent. */
export function labelFromUserAgent(ua: string): string {
	const device = /iPhone/.test(ua) ? "iPhone" : /iPad/.test(ua) ? "iPad" : /Android/.test(ua) ? "Android" : /Mac/.test(ua) ? "Mac" : /Windows/.test(ua) ? "Windows" : /Linux|CrOS/.test(ua) ? "Linux" : "";
	// Most browsers' strings name Safari or Chrome too, so the specific ones are checked first.
	const browser = /Edg/.test(ua) ? "Edge" : /Firefox|FxiOS/.test(ua) ? "Firefox" : /CriOS|Chrome/.test(ua) ? "Chrome" : /Safari/.test(ua) ? "Safari" : "";
	return [device, browser].filter(Boolean).join(" · ") || "Browser";
}

export class Devices {
	constructor(private readonly kv: SyncKvStorage) {}

	list(): DeviceRecord[] {
		return this.kv.get<DeviceRecord[]>(DEVICES_KEY) ?? [];
	}

	get(id: string): DeviceRecord | undefined {
		return this.list().find((d) => d.id === id);
	}

	/**
	 * A device connected or said it is in use. A new device, or one whose kind or label changed, is written at once;
	 * otherwise its last-seen time only every few minutes, so a busy tab costs no storage writes.
	 */
	touch(id: string, kind: DeviceKind, autoLabel: string, now = Date.now()): void {
		const all = this.list();
		const known = all.find((d) => d.id === id);
		if (known !== undefined && known.kind === kind && known.autoLabel === autoLabel && now - known.lastSeenAt < SEEN_EVERY_MS) return;
		const record: DeviceRecord = known !== undefined ? { ...known, kind, autoLabel, lastSeenAt: now } : { id, kind, autoLabel, firstSeenAt: now, lastSeenAt: now };
		const next = [...all.filter((d) => d.id !== id), record].sort((a, b) => b.lastSeenAt - a.lastSeenAt);
		this.kv.put(DEVICES_KEY, next.slice(0, MAX_DEVICES));
	}

	/** Name a device (trimmed, at most 60 characters); an empty name goes back to its automatic label. */
	rename(id: string, name: unknown): DeviceRecord | undefined {
		const all = this.list();
		const known = all.find((d) => d.id === id);
		if (known === undefined) return undefined;
		const { name: _old, ...rest } = known;
		const clean = cleanLabel(name, 60);
		const record: DeviceRecord = clean ? { ...rest, name: clean } : rest;
		this.kv.put(DEVICES_KEY, all.map((d) => (d.id === id ? record : d)));
		return record;
	}

	remove(id: string): boolean {
		const all = this.list();
		const next = all.filter((d) => d.id !== id);
		if (next.length === all.length) return false;
		this.kv.put(DEVICES_KEY, next);
		return true;
	}
}
