/* pi-term's service worker: shows the notifications the agent pushes (src/push/), and a tap opens the app. No caching. */

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));

self.addEventListener("push", (event) => {
	let message = {};
	try {
		message = event.data?.json() ?? {};
	} catch {
		message = { body: event.data?.text() ?? "" };
	}
	// Every push must show a notification: browsers (Safari above all) stop delivering to a worker that shows none.
	event.waitUntil(
		self.registration.showNotification(message.title || "pi-term", {
			body: message.body || "",
			tag: message.tag,
			icon: "/icon.svg",
			badge: "/icon.svg",
			data: { url: message.url || "/" },
		}),
	);
});

self.addEventListener("notificationclick", (event) => {
	event.notification.close();
	const url = new URL(event.notification.data?.url || "/", self.location.origin).href;
	event.waitUntil(
		(async () => {
			const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
			const open = windows.find((client) => new URL(client.url).origin === self.location.origin);
			if (open) return open.focus();
			return self.clients.openWindow(url);
		})(),
	);
});
