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

// A tap opens the chat the notification is about (`data.url`: "/" for the main chat, "/#c/<id>" for a thread). An open
// window is focused and told which, so it switches in place (app.js handles the message) instead of reloading; with
// none open, a new one opens at that address.
self.addEventListener("notificationclick", (event) => {
	event.notification.close();
	const url = new URL(event.notification.data?.url || "/", self.location.origin).href;
	event.waitUntil(
		(async () => {
			const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
			const open = windows.find((client) => client.focused) ?? windows.find((client) => new URL(client.url).origin === self.location.origin);
			if (!open) return self.clients.openWindow(url);
			const focused = await open.focus().catch(() => open);
			(focused ?? open).postMessage({ type: "open", url });
		})(),
	);
});
