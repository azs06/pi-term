/*
 * What the pages region starts with the page (main.tsx calls these once, after the first route): Web Push (app.js
 * setupPush: register /sw.js, re-announce the subscription, show Settings → Notifications) and a tapped notification
 * switching chats in place (the service worker's `open` message, answered so it doesn't navigate).
 */
import { createStore } from "zustand/vanilla";
import { MAIN_CONVERSATION, parseRoute } from "../../state.js";
import { goToChat } from "../../store/chat.ts";
import { closeDrawer } from "../../store/persist.ts";
import { deviceId } from "../../store/device.ts";
import { postJSON } from "../../store/queries.ts";
import { applyRoute } from "../../store/route.ts";

/* Web Push: on a phone, only the app added to the Home Screen gets PushManager (iOS 16.4+). */
export const pushSupported = "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;

/**
 * Notifications on this device, for Settings' switch (AlertsSection): `shown` once the worker is registered, `on`
 * while this device is subscribed. `drawn` is bumped on each renderAlerts, so the switch is set again even when `on`
 * didn't change (the browser flipped it on the tap).
 */
export type Alerts = { registration?: ServiceWorkerRegistration; shown: boolean; on: boolean; drawn: number };
export const alerts = createStore<Alerts>(() => ({ shown: false, on: false, drawn: 0 }));

/** The switch follows the subscription, not the tap: the browser flips it before anything is known. */
export function renderAlerts(on: boolean): void {
	alerts.setState((a) => ({ on, drawn: a.drawn + 1 }));
}

export async function setupPush(): Promise<void> {
	if (!pushSupported) return;
	const registration = await navigator.serviceWorker.register("/sw.js").catch(() => undefined);
	if (!registration) return;
	alerts.setState({ registration, shown: true });
	const subscription = await registration.pushManager.getSubscription();
	// Tell the agent again on each start: it drops devices the push service reports gone, and this one may be back.
	// `renew`: not the user turning them on. A device removed in Settings stays removed: its browser subscription goes too.
	if (subscription && Notification.permission === "granted") {
		const answer = await postJSON<{ removed?: boolean }>("/push/subscribe", { subscription: subscription.toJSON(), label: deviceLabel(), deviceId, renew: true }).catch(() => undefined);
		if (answer?.removed === true) {
			await subscription.unsubscribe().catch(() => false);
			return renderAlerts(false);
		}
	}
	renderAlerts(Boolean(subscription));
}

export function fromBase64Url(text: string): Uint8Array<ArrayBuffer> {
	const binary = atob(text.replaceAll("-", "+").replaceAll("_", "/") + "=".repeat((4 - (text.length % 4)) % 4));
	return Uint8Array.from(binary, (c) => c.charCodeAt(0));
}

export function deviceLabel(): string {
	const ua = navigator.userAgent;
	return /iPhone|iPad/.test(ua) ? "iPhone/iPad" : /Android/.test(ua) ? "Android" : /Mac/.test(ua) ? "Mac" : "Browser";
}

type OpenMessage = { type?: unknown; url?: unknown; nonce?: unknown };

/** A tapped notification (public/sw.js) names the chat it is about: show it here. */
export function installNotificationTaps(): void {
	navigator.serviceWorker?.addEventListener("message", (event: MessageEvent<OpenMessage | undefined>) => {
		if (event.data?.type !== "open" || typeof event.data.url !== "string") return;
		const url = new URL(event.data.url, location.origin);
		if (url.origin !== location.origin) return;
		closeDrawer();
		// A thread's or an agent's notification opens its chat (a thread's goes on to the main chat with the thread UI off,
		// openedFallsBack). The temporary chat's (#temp) opens the one this page holds, or the main chat (route).
		const target = parseRoute(url.hash);
		if (target.kind === "temp") {
			if (location.hash === "#temp") applyRoute();
			else location.hash = "#temp";
		} else if (target.kind === "thread") goToChat(target.id);
		else if (target.kind === "main") goToChat(MAIN_CONVERSATION);
		else location.hash = url.hash;
		// Answered, so the worker doesn't navigate this window there too (a window that can't answer is navigated).
		if (typeof event.data.nonce === "string") ((event.source as ServiceWorker | null) ?? navigator.serviceWorker.controller)?.postMessage({ type: "opened", nonce: event.data.nonce });
	});
	navigator.serviceWorker?.startMessages?.();
}
