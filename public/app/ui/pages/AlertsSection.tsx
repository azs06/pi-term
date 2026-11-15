import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useStore } from "zustand";
import { toast } from "../../lib/toast.ts";
import { authHeaders, postJSON } from "../../store/queries.ts";
import { alerts, deviceLabel, fromBase64Url, renderAlerts } from "./boot.ts";

/** #setting-alerts: Notifications on this device, drawn in Settings' General page (shown once push is supported). */
export function AlertsSection() {
	const { shown, on, drawn } = useStore(alerts);
	const [busy, setBusy] = useState(false);
	const toggle = useRef<HTMLInputElement>(null);
	// The browser's permission, read again whenever this page comes back to the front: unblocked in the browser's
	// settings meanwhile, the switch can turn on again without a reload.
	const [, setSeen] = useState(0);
	useEffect(() => {
		const look = () => setSeen((n) => n + 1);
		document.addEventListener("visibilitychange", look);
		window.addEventListener("focus", look);
		return () => {
			document.removeEventListener("visibilitychange", look);
			window.removeEventListener("focus", look);
		};
	}, []);
	const denied = shown && Notification.permission === "denied";
	// Left to the browser between draws (it flips on the tap), set here only once the subscription is known.
	useLayoutEffect(() => {
		if (toggle.current) toggle.current.checked = on && Notification.permission !== "denied";
	}, [on, drawn]);

	async function flip() {
		const registration = alerts.getState().registration;
		if (!registration) return;
		// Safari shows the permission prompt only inside the tap itself, so ask before anything is awaited: asked after the
		// subscription lookup, it was refused without a prompt and the switch did nothing.
		const permission = Notification.permission === "default" ? Notification.requestPermission() : Promise.resolve(Notification.permission);
		setBusy(true);
		try {
			const current = await registration.pushManager.getSubscription();
			if (current) {
				await postJSON("/push/unsubscribe", { endpoint: current.endpoint }).catch(() => {});
				await current.unsubscribe();
				toast("info", "Notifications off on this device.");
				return renderAlerts(false);
			}
			const answer = await permission;
			if (answer !== "granted") {
				toast("error", answer === "denied" ? "Notifications are blocked for this site: allow them in the browser's settings, then turn Alerts on again." : "Notifications weren't allowed.");
				return renderAlerts(false);
			}
			const response = await fetch("/push", { headers: authHeaders() });
			if (!response.ok) throw new Error(`/push: ${response.status}`);
			const { publicKey } = (await response.json()) as { publicKey: string };
			const subscription = await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: fromBase64Url(publicKey) });
			await postJSON("/push/subscribe", { subscription: subscription.toJSON(), label: deviceLabel() });
			toast("info", "Notifications on: you'll get one when your agent has news.");
			renderAlerts(true);
		} catch (error) {
			console.warn("notifications:", error);
			toast("error", `Could not change notifications: ${(error as Error).message ?? error}`);
			renderAlerts(Boolean(await registration.pushManager.getSubscription().catch(() => null)));
		} finally {
			setBusy(false);
		}
	}

	return (
		<section id="setting-alerts" data-page="general" aria-labelledby="alerts-title" hidden={!shown}>
			<h3 id="alerts-title" className="settings-head">Notifications</h3>
			<div className="settings-card">
				<label className="setting">
					<span className="setting-text">
						<span>Alerts on this device</span>
						<small id="notify-note" className={denied ? "setting-blocked" : undefined}>{denied ? "Blocked in this browser's settings" : "Approvals, reminders, finished tasks"}</small>
					</span>
					<input type="checkbox" id="notify" className="switch" role="switch" ref={toggle} disabled={busy || (denied && !on)} aria-busy={busy || undefined} onClick={() => void flip()} />
				</label>
			</div>
		</section>
	);
}
