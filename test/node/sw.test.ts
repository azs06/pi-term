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

describe("the app's code", () => {
	/** A Cache Storage of one cache, by URL. */
	function fakeCaches(store = new Map<string, Response>()) {
		const cache = {
			match: async (request: Request) => store.get(request.url)?.clone(),
			put: async (request: Request, response: Response) => void store.set(request.url, response),
			keys: async () => [...store.keys()].map((url) => new Request(url)),
			delete: async (request: Request) => store.delete(request.url),
		};
		return { store, caches: { open: async () => cache } };
	}

	/** The worker started afresh, over `kept` (the cache an earlier run of it left) if given. */
	function loadFetching(answer: (request: Request) => Response, kept?: Map<string, Response>) {
		const listeners: Record<string, (event: unknown) => void> = {};
		const { store, caches } = fakeCaches(kept);
		const fetched: string[] = [];
		const fetch = async (request: Request) => {
			fetched.push(request.url);
			return answer(request);
		};
		const self = { location: { origin: ORIGIN }, clients: { claim: async () => {} }, registration: {}, skipWaiting() {}, addEventListener: (type: string, listener: (event: unknown) => void) => (listeners[type] = listener) };
		runInNewContext(SOURCE, { self, URL, Headers, Response, Request, caches, fetch, Date, setTimeout, clearTimeout });
		/** A fetch through the worker: its answer, or undefined when the worker leaves it to the network. */
		const get = async (path: string, method = "GET") => {
			let answered: Promise<Response> | undefined;
			const waits: Promise<unknown>[] = [];
			listeners.fetch({ request: new Request(`${ORIGIN}${path}`, { method }), respondWith: (p: Promise<Response>) => (answered = p), waitUntil: (p: Promise<unknown>) => waits.push(p) });
			const response = await answered;
			await Promise.all(waits);
			return response;
		};
		return { get, fetched, store };
	}

	/** A same-origin answer, as fetch gives one ("basic"). */
	const basic = (body: string, init: ResponseInit = {}) => {
		const response = new Response(body, { ...init, headers: { "content-type": "text/javascript; charset=utf-8", ...(init.headers as Record<string, string> | undefined) } });
		Object.defineProperty(response, "type", { value: "basic" });
		return response;
	};

	it("keeps a hashed file and reads it from there next time", async () => {
		vi.useRealTimers();
		const worker = loadFetching(() => basic("code"));
		expect(await (await worker.get("/app/main-ABCD1234.js"))?.text()).toBe("code");
		expect(await (await worker.get("/app/main-ABCD1234.js"))?.text()).toBe("code");
		expect(worker.fetched).toHaveLength(1);
		expect(await (await worker.get("/app/chunks/later-WXYZ9876.js"))?.text()).toBe("code");
		expect(worker.store.size).toBe(2);
	});

	it("leaves the page, unhashed files, source maps and other methods to the network", async () => {
		vi.useRealTimers();
		const worker = loadFetching(() => basic("x"));
		for (const path of ["/", "/index.html", "/app/main.js", "/app/main-ABCD1234.js.map", "/sw.js", "/whoami", "/files/a-ABCD1234.js"]) expect(await worker.get(path), path).toBeUndefined();
		expect(await worker.get("/app/main-ABCD1234.js", "HEAD")).toBeUndefined();
		expect(worker.fetched).toEqual([]);
	});

	it("sweeps a replaced build's files on a hit too, once a run of the worker", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(new Date("2026-03-01"));
		const before = loadFetching(() => basic("code"));
		await before.get("/app/main-OLD00001.js");
		await before.get("/app/main-NEW00002.js");
		// Ten days on, the worker started again, and the current build's file read from what was kept.
		vi.setSystemTime(new Date("2026-03-11"));
		const worker = loadFetching(() => basic("code"), before.store);
		before.store.set(`${ORIGIN}/app/main-NEW00002.js`, basic("code", { headers: { "x-pi-term-used": String(Date.now()) } }));
		await worker.get("/app/main-NEW00002.js");
		expect([...worker.store.keys()]).toEqual([`${ORIGIN}/app/main-NEW00002.js`]);
		expect(worker.fetched).toEqual([]);
	});

	it("loads the file from the network when Cache Storage fails", async () => {
		vi.useRealTimers();
		const listeners: Record<string, (event: unknown) => void> = {};
		const self = { location: { origin: ORIGIN }, clients: { claim: async () => {} }, registration: {}, skipWaiting() {}, addEventListener: (type: string, listener: (event: unknown) => void) => (listeners[type] = listener) };
		const caches = { open: async () => Promise.reject(new Error("quota")) };
		runInNewContext(SOURCE, { self, URL, Headers, Response, Request, caches, fetch: async () => basic("net"), Date, setTimeout, clearTimeout });
		let answered: Promise<Response> | undefined;
		listeners.fetch({ request: new Request(`${ORIGIN}/app/main-ABCD1234.js`), respondWith: (p: Promise<Response>) => (answered = p), waitUntil() {} });
		expect(await (await answered)?.text()).toBe("net");
	});

	it("never keeps an error, a redirected answer or a page in a code file's place (a login page)", async () => {
		vi.useRealTimers();
		let status = 500;
		const worker = loadFetching(() => basic("no", { status }));
		expect((await worker.get("/app/main-ABCD1234.js"))?.status).toBe(500);
		status = 200;
		const redirected = loadFetching(() => {
			const response = basic("login");
			Object.defineProperty(response, "redirected", { value: true });
			return response;
		});
		await redirected.get("/app/main-ABCD1234.js");
		// A sign-in page answered as 200 at a code file's name.
		const page = loadFetching(() => basic("<html>", { headers: { "content-type": "text/html" } }));
		await page.get("/app/main-ABCD1234.js");
		// A stylesheet is kept as one.
		const css = loadFetching(() => basic("a{}", { headers: { "content-type": "text/css" } }));
		await css.get("/app/style-ABCD1234.css");
		expect(worker.store.size).toBe(0);
		expect(redirected.store.size).toBe(0);
		expect(page.store.size).toBe(0);
		expect(css.store.size).toBe(1);
	});

	it("drops a replaced build's files not asked for in a week, once, when a new one is fetched", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(new Date("2026-01-01"));
		const before = loadFetching(() => basic("code"));
		await before.get("/app/main-OLD00001.js");
		// The worker started again after the next deploy.
		vi.setSystemTime(new Date("2026-01-10"));
		const worker = loadFetching(() => basic("code"), before.store);
		await worker.get("/app/main-NEW00002.js");
		expect([...worker.store.keys()]).toEqual([`${ORIGIN}/app/main-NEW00002.js`]);
		// Swept once a run of the worker: a later new file sweeps nothing more.
		vi.setSystemTime(new Date("2026-01-30"));
		await worker.get("/app/main-NEW00003.js");
		expect(worker.store.size).toBe(2);
	});
});
