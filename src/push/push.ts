import { generateVapidKeys, type PushMessage, type PushSubscriptionJSON, sendPush, type VapidKeys, vapidPublicKey } from "./webpush.ts";

/**
 * Notifications to the user's devices by Web Push. The app subscribes each browser (on a phone, the app added to the
 * Home Screen); pi-term pushes scheduled-job reports, GitHub cards, and answers that finish while no device is in use.
 * A subscription made by a known device (src/push/devices.ts) carries its id, so a push can skip the devices in use.
 * The VAPID key pair is made on first use and never leaves this object's storage, so there is nothing to set up.
 */

const KEYS_KEY = "push-vapid";
const SUBS_KEY = "push-subscriptions";
/** Devices the user removed in Settings: one of them isn't subscribed again just because its browser starts (`renew`). */
const REMOVED_KEY = "push-removed";
const MAX_REMOVED = 200;

/** Devices kept at most; the oldest goes first. */
export const MAX_SUBSCRIPTIONS = 10;

type Stored = PushSubscriptionJSON & { readonly addedAt: number; readonly label?: string; readonly deviceId?: string };

export type NotifyOptions = {
	/** Leave out a subscription by its device (undefined: one made before devices had ids). */
	readonly skip?: (deviceId: string | undefined) => boolean;
};

export type PushDeps = {
	readonly kv: SyncKvStorage;
	/** Who sends: a mailto: or https: URL the push services can reach the sender at (Apple requires one). */
	readonly subject: string;
	readonly fetch?: typeof fetch;
};

function valid(subscription: unknown): subscription is PushSubscriptionJSON {
	const s = subscription as PushSubscriptionJSON | undefined;
	if (typeof s?.endpoint !== "string" || typeof s.keys?.p256dh !== "string" || typeof s.keys?.auth !== "string") return false;
	try {
		return new URL(s.endpoint).protocol === "https:";
	} catch {
		return false;
	}
}

export class Push {
	constructor(private readonly deps: PushDeps) {}

	private async keys(): Promise<VapidKeys> {
		const stored = this.deps.kv.get<VapidKeys>(KEYS_KEY);
		if (stored !== undefined) return stored;
		const keys = await generateVapidKeys();
		this.deps.kv.put(KEYS_KEY, keys);
		return keys;
	}

	private subscriptions(): Stored[] {
		return this.deps.kv.get<Stored[]>(SUBS_KEY) ?? [];
	}

	/** What the app needs to subscribe: the public key, and how many devices get notifications. */
	async status() {
		return { publicKey: vapidPublicKey(await this.keys()), devices: this.subscriptions().length };
	}

	/** A device has one subscription: a new one from the same device (its browser renewed it) replaces the old. */
	subscribe(subscription: unknown, label?: string, deviceId?: string, renew = false): { devices: number; removed?: true } {
		if (!valid(subscription)) throw new Error("not a push subscription");
		const { endpoint, keys } = subscription;
		// `renew`: the app telling the agent again as it starts, not the user turning notifications on. A device the user
		// removed stays removed then (the app drops its browser subscription); turning them on there brings it back.
		const removed = this.deps.kv.get<string[]>(REMOVED_KEY) ?? [];
		if (deviceId !== undefined && removed.includes(deviceId)) {
			if (renew) return { devices: this.subscriptions().length, removed: true };
			this.deps.kv.put(REMOVED_KEY, removed.filter((id) => id !== deviceId));
		}
		const others = this.subscriptions().filter((s) => s.endpoint !== endpoint && (deviceId === undefined || s.deviceId !== deviceId));
		const next = [...others, { endpoint, keys: { p256dh: keys.p256dh, auth: keys.auth }, addedAt: Date.now(), ...(label && { label: label.slice(0, 80) }), ...(deviceId && { deviceId }) }];
		this.deps.kv.put(SUBS_KEY, next.slice(-MAX_SUBSCRIPTIONS));
		return { devices: Math.min(next.length, MAX_SUBSCRIPTIONS) };
	}

	unsubscribe(endpoint: string): { devices: number } {
		const next = this.subscriptions().filter((s) => s.endpoint !== endpoint);
		this.deps.kv.put(SUBS_KEY, next);
		return { devices: next.length };
	}

	/** Drop a device's subscriptions (the user removed it in Settings). */
	unsubscribeDevice(deviceId: string): void {
		const all = this.subscriptions();
		const next = all.filter((s) => s.deviceId !== deviceId);
		if (next.length !== all.length) this.deps.kv.put(SUBS_KEY, next);
		const removed = this.deps.kv.get<string[]>(REMOVED_KEY) ?? [];
		if (!removed.includes(deviceId)) this.deps.kv.put(REMOVED_KEY, [...removed, deviceId].slice(-MAX_REMOVED));
	}

	/** The devices with a subscription, by id. */
	subscribedDevices(): Set<string> {
		return new Set(this.subscriptions().flatMap((s) => (s.deviceId ? [s.deviceId] : [])));
	}

	/**
	 * Push to every device but those `skip` leaves out. A subscription the push service says is gone (404, 410) is
	 * dropped; other failures are logged and kept. Never throws: a notification failing must not fail what it reports.
	 */
	async notify(message: PushMessage, options: NotifyOptions = {}): Promise<{ sent: number; dropped: number; failed: number }> {
		const subs = this.subscriptions().filter((s) => !options.skip?.(s.deviceId));
		if (subs.length === 0) return { sent: 0, dropped: 0, failed: 0 };
		const short = { ...message, title: message.title.slice(0, 120), body: message.body.length > 600 ? `${message.body.slice(0, 599)}…` : message.body };
		const keys = await this.keys();
		const gone = new Set<string>();
		let sent = 0;
		let failed = 0;
		await Promise.all(
			subs.map(async (sub) => {
				try {
					const response = await sendPush(sub, short, keys, this.deps.subject, this.deps.fetch);
					if (response.status === 404 || response.status === 410) gone.add(sub.endpoint);
					else if (response.ok) sent++;
					else {
						failed++;
						console.warn(`push to ${new URL(sub.endpoint).host}: ${response.status} ${(await response.text()).slice(0, 200)}`);
					}
				} catch (error) {
					failed++;
					console.warn(`push to ${new URL(sub.endpoint).host}: ${String(error)}`);
				}
			}),
		);
		if (gone.size > 0) this.deps.kv.put(SUBS_KEY, this.subscriptions().filter((s) => !gone.has(s.endpoint)));
		return { sent, dropped: gone.size, failed };
	}
}
