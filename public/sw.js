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

// A tap opens the chat the notification is about (`data.url`: "/" for the main chat, "/#c/<id>" for a thread, "/#temp"
// for the temporary chat, which the app holds by id in memory only). An open
// app window is focused and told which, so it switches in place (ui/pages/boot.ts handles the message and answers) instead of
// reloading. One that doesn't answer soon (a tab from before that message existed, kept by skipWaiting/claim through a
// deploy) is sent to the address; with no app window open (another page of this origin, say a shared file, is not
// one), a new one opens there.
const APP_PATHS = new Set(["/", "/index.html"]);
/** How long an app window has to answer an `open` before it is navigated instead. */
const ACK_MS = 1000;
/** The answers awaited, by the nonce their `open` carried. */
const acks = new Map();

self.addEventListener("message", (event) => {
	if (event.data?.type === "opened" && typeof event.data.nonce === "string") acks.get(event.data.nonce)?.();
});

self.addEventListener("notificationclick", (event) => {
	event.notification.close();
	const url = new URL(event.notification.data?.url || "/", self.location.origin).href;
	event.waitUntil(
		(async () => {
			const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
			const apps = windows.filter((client) => {
				const at = new URL(client.url);
				return at.origin === self.location.origin && APP_PATHS.has(at.pathname);
			});
			const open = apps.find((client) => client.focused) ?? apps[0];
			if (!open) return self.clients.openWindow(url);
			// Focused first, while the tap still lets a worker focus a window.
			const focused = (await open.focus().catch(() => open)) ?? open;
			const nonce = crypto.randomUUID();
			let timer;
			const answered = await new Promise((resolve) => {
				acks.set(nonce, () => resolve(true));
				timer = setTimeout(() => resolve(false), ACK_MS);
				focused.postMessage({ type: "open", url, nonce });
			}).finally(() => {
				clearTimeout(timer);
				acks.delete(nonce);
			});
			if (answered) return;
			const moved = await focused.navigate(url).catch(() => null);
			if (!moved) return self.clients.openWindow(url);
			await moved.focus().catch(() => {});
		})(),
	);
});
