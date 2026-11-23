/*
 * pi-term's service worker: shows the notifications the agent pushes (src/push/), and a tap opens the app. It also keeps
 * the app's code: the files named by their content's hash (/app/…-<HASH>.js|css, scripts/build.ts), which never change
 * at a name, so a start reads them from here, not the network (a phone's home-screen app loses its HTTP cache often).
 * The page itself (index.html, which names them) and everything else always come from the network.
 */

/** Where the app's hashed files are kept. */
const CODE_CACHE = "pi-term-code-v1";
/**
 * A build's file not asked for in this long is from a build since replaced: it goes, swept once each time the worker
 * starts, on the first code file it serves. Builds ship often, so a week, not more.
 */
const CODE_KEPT_MS = 7 * 24 * 60 * 60 * 1000;
/** Whether this run of the worker has swept already. */
let swept = false;
/** The same names src/app-shell.ts caches for good. Source maps are left to the browser. */
const HASHED = /^\/app\/(?:chunks\/)?[^/]+-[A-Z0-9]{8}\.(?:js|css)$/;

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));

self.addEventListener("fetch", (event) => {
	const request = event.request;
	if (request.method !== "GET") return;
	const url = new URL(request.url);
	if (url.origin !== self.location.origin || !HASHED.test(url.pathname)) return;
	event.respondWith(codeFile(request, event));
});

/**
 * A hashed file: kept, else fetched and kept (only a good, whole answer; never a login page or an error). Cache Storage
 * failing (full, or blocked) never keeps the app from loading: the file comes from the network as without the worker.
 */
async function codeFile(request, event) {
	let cache;
	let kept;
	try {
		cache = await caches.open(CODE_CACHE);
		kept = await cache.match(request);
	} catch {
		return fetch(request);
	}
	if (kept) {
		// A worker started after a deploy may serve only files it kept: it sweeps the replaced build's on a hit too.
		event.waitUntil(
			touch(cache, request, kept)
				.then(() => sweep(cache))
				.catch(() => {}),
		);
		return kept;
	}
	const response = await fetch(request);
	if (response.ok && response.type === "basic" && !response.redirected && isCode(request, response)) {
		event.waitUntil(
			cache
				.put(request, stamped(response.clone()))
				.then(() => sweep(cache))
				.catch(() => {}),
		);
	}
	return response;
}

/** An answer that is what its name says: script for .js, a stylesheet for .css (not a sign-in page served as 200). */
function isCode(request, response) {
	const type = response.headers.get("content-type") ?? "";
	return new URL(request.url).pathname.endsWith(".css") ? type.startsWith("text/css") : /^(?:text|application)\/javascript/.test(type);
}

/** A copy of an answer with when it was last asked for, which sweep reads. */
function stamped(response, at = Date.now()) {
	const headers = new Headers(response.headers);
	headers.set("x-pi-term-used", String(at));
	return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

/** Asked for again: its stamp moved on, at most once a day (each move rewrites the file in the cache). */
async function touch(cache, request, kept) {
	const used = Number(kept.headers.get("x-pi-term-used") ?? 0);
	if (Date.now() - used < 24 * 60 * 60 * 1000) return;
	await cache.put(request, stamped(kept.clone()));
}

/** Files of builds since replaced: not asked for in CODE_KEPT_MS. */
async function sweep(cache) {
	if (swept) return;
	swept = true;
	const now = Date.now();
	for (const request of await cache.keys()) {
		const kept = await cache.match(request);
		const used = Number(kept?.headers.get("x-pi-term-used") ?? 0);
		if (now - used > CODE_KEPT_MS) await cache.delete(request);
	}
}

self.addEventListener("push", (event) => {
	let message = {};
	try {
		message = event.data?.json() ?? {};
	} catch {
		message = { body: event.data?.text() ?? "" };
	}
	// Every push must show a notification: browsers (Safari above all) stop delivering to a worker that shows none.
	event.waitUntil(
		self.registration.showNotification(message.title || "PiTerm", {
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
