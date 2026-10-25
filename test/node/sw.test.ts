import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// public/sw.js runs in a service worker; here it runs under a fake `self` whose clients are stubs, to check where a
// tapped notification lands.
const SOURCE = readFileSync("public/sw.js", "utf8");
const ORIGIN = "https://pi.example";

type Sent = { type: string; url: string; nonce: string };

/** A window as Clients.matchAll gives it: `answers` says whether its page acknowledges an `open` (the app does). */
function windowClient(url: string, { focused = false, answers = false } = {}) {
	const client = {
		url: `${ORIGIN}${url}`,
		focused,
		sent: [] as Sent[],
		focus: vi.fn(async () => client),
		navigate: vi.fn(async (to: string) => ({ ...client, url: to, focus: client.focus })),
		postMessage(message: Sent) {
			client.sent.push(message);
			if (answers) queueMicrotask(() => worker.listeners.message({ data: { type: "opened", nonce: message.nonce } }));
		},
	};
	return client;
}

let worker: ReturnType<typeof loadWorker>;

function loadWorker(windows: ReturnType<typeof windowClient>[]) {
	const listeners: Record<string, (event: unknown) => void> = {};
	const clients = { matchAll: vi.fn(async () => windows), openWindow: vi.fn(async (_url: string) => null), claim: async () => {} };
	const self = { location: { origin: ORIGIN }, clients, registration: {}, skipWaiting() {}, addEventListener: (type: string, listener: (event: unknown) => void) => (listeners[type] = listener) };
	// Timers through this realm's, so the fake ones below drive the worker's wait for an answer.
	runInNewContext(SOURCE, { self, URL, crypto, setTimeout: (...a: Parameters<typeof setTimeout>) => setTimeout(...a), clearTimeout: (t: ReturnType<typeof setTimeout>) => clearTimeout(t) });
	return { listeners, clients };
}

/** Tap a notification for `url`; resolves once the worker is done with it. */
async function tap(url: string) {
	let done: Promise<unknown> = Promise.resolve();
	worker.listeners.notificationclick({ notification: { close() {}, data: { url } }, waitUntil: (p: Promise<unknown>) => (done = p) });
	await vi.advanceTimersByTimeAsync(5_000);
	await done;
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("a tapped notification", () => {
	it("is shown in place by an app window that answers", async () => {
		const app = windowClient("/", { answers: true });
		worker = loadWorker([app]);
		await tap("/#c/7");
		expect(app.focus).toHaveBeenCalled();
		expect(app.sent).toEqual([{ type: "open", url: `${ORIGIN}/#c/7`, nonce: expect.any(String) }]);
		expect(app.navigate).not.toHaveBeenCalled();
		expect(worker.clients.openWindow).not.toHaveBeenCalled();
	});

	it("lands on the main chat for Main's (the thread UI off sends nothing else)", async () => {
		const app = windowClient("/#c/7", { answers: true });
		worker = loadWorker([app]);
		await tap("/");
		expect(app.sent).toEqual([{ type: "open", url: `${ORIGIN}/`, nonce: expect.any(String) }]);
		expect(app.navigate).not.toHaveBeenCalled();
	});

	it("navigates an app window that doesn't answer (a tab from before the message), then focuses it", async () => {
		const old = windowClient("/", { focused: true });
		worker = loadWorker([old]);
		await tap("/#c/7");
		expect(old.sent).toHaveLength(1);
		expect(old.navigate).toHaveBeenCalledWith(`${ORIGIN}/#c/7`);
		expect(old.focus).toHaveBeenCalledTimes(2);
		expect(worker.clients.openWindow).not.toHaveBeenCalled();
	});

	it("opens a window when one that doesn't answer can't be navigated", async () => {
		const old = windowClient("/");
		old.navigate.mockRejectedValue(new TypeError("not controlled"));
		worker = loadWorker([old]);
		await tap("/#c/7");
		expect(worker.clients.openWindow).toHaveBeenCalledWith(`${ORIGIN}/#c/7`);
	});

	it("passes over a focused window that isn't the app (a shared file) for the app's", async () => {
		const file = windowClient("/files/abc/report.pdf", { focused: true, answers: true });
		const app = windowClient("/", { answers: true });
		worker = loadWorker([file, app]);
		await tap("/#c/7");
		expect(file.sent).toEqual([]);
		expect(file.focus).not.toHaveBeenCalled();
		expect(file.navigate).not.toHaveBeenCalled();
		expect(app.sent).toHaveLength(1);
	});

	it("opens a window when only other pages are open", async () => {
		const file = windowClient("/files/abc/report.pdf", { focused: true, answers: true });
		worker = loadWorker([file]);
		await tap("/#c/7");
		expect(file.sent).toEqual([]);
		expect(file.navigate).not.toHaveBeenCalled();
		expect(worker.clients.openWindow).toHaveBeenCalledWith(`${ORIGIN}/#c/7`);
	});

	it("opens a window when none is open", async () => {
		worker = loadWorker([]);
		await tap("/#c/7");
		expect(worker.clients.openWindow).toHaveBeenCalledWith(`${ORIGIN}/#c/7`);
	});
});
