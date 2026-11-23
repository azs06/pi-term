import { beforeEach, expect, it, vi } from "vitest";

/*
 * store/connection.ts start(): the credential check and the socket at load, answered out of order. The module keeps
 * its socket and timers for the page's life, so each test loads it afresh, over stubbed browser globals.
 */

/** A socket that only records: tests open and close it by hand. */
class FakeSocket {
	static CONNECTING = 0;
	static OPEN = 1;
	static made: FakeSocket[] = [];
	readyState = FakeSocket.CONNECTING;
	closed = false;
	private listeners: Record<string, (() => void)[]> = {};
	constructor(
		readonly url: string,
		protocols: string[] = [],
	) {
		// As browsers do: a subprotocol must be a token, with no space in it.
		if (protocols.some((p) => /\s/.test(p))) throw new SyntaxError("invalid subprotocol");
		FakeSocket.made.push(this);
	}
	addEventListener(type: string, listener: () => void) {
		(this.listeners[type] ??= []).push(listener);
	}
	send() {}
	close() {
		this.closed = true;
		this.readyState = 3;
		for (const listener of this.listeners.close ?? []) listener();
	}
}

/** A fetch whose answers the test gives, one per call, in any order. */
function deferredFetch() {
	const calls: { resolve: (response: Response | undefined) => void }[] = [];
	const fetch = vi.fn(
		() =>
			new Promise<Response | undefined>((resolve) => {
				calls.push({ resolve });
			}).then((response) => response ?? Promise.reject(new TypeError("offline"))),
	);
	return { fetch, calls };
}

const answer = (status: number, body: unknown = {}) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
/** What fetch gives for a redirect under `redirect: "manual"`: an opaque answer. */
const accessRedirect = () => {
	const response = new Response(null, { status: 200 });
	Object.defineProperty(response, "type", { value: "opaqueredirect" });
	return response;
};
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

let reload: ReturnType<typeof vi.fn>;

let items: Map<string, string>;

beforeEach(() => {
	vi.useRealTimers();
	vi.resetModules();
	FakeSocket.made = [];
	reload = vi.fn();
	items = new Map<string, string>();
	vi.stubGlobal("localStorage", { getItem: (k: string) => items.get(k) ?? null, setItem: (k: string, v: string) => void items.set(k, v), removeItem: (k: string) => void items.delete(k) });
	vi.stubGlobal("location", { origin: "https://pi.example", hash: "", reload });
	vi.stubGlobal("navigator", { onLine: true });
	vi.stubGlobal("document", { visibilityState: "visible", addEventListener() {} });
	vi.stubGlobal("WebSocket", FakeSocket);
});

it("opens the socket with the check at load, asking for split snapshots", async () => {
	const { fetch, calls } = deferredFetch();
	vi.stubGlobal("fetch", fetch);
	const { start } = await import("../../public/app/store/connection.ts");
	void start({ early: true });
	expect(FakeSocket.made).toHaveLength(1);
	expect(FakeSocket.made[0]?.url).toBe("wss://pi.example/client?parts=1");
	calls[0]?.resolve(answer(200));
	await settle();
	// The check passing opens no second socket.
	expect(FakeSocket.made).toHaveLength(1);
});

it("closes the socket and asks for a token when the check at load is refused, and opens none until one is entered", async () => {
	const { fetch, calls } = deferredFetch();
	vi.stubGlobal("fetch", fetch);
	const { start, submitToken } = await import("../../public/app/store/connection.ts");
	const { app } = await import("../../public/app/store/app.ts");
	void start({ early: true });
	calls[0]?.resolve(answer(401));
	await settle();
	expect(FakeSocket.made[0]?.closed).toBe(true);
	expect(app.getState().session.tokenAsk).toEqual({ refused: false });
	submitToken("next");
	expect(FakeSocket.made).toHaveLength(1);
	calls[1]?.resolve(answer(200));
	await settle();
	expect(FakeSocket.made).toHaveLength(2);
	expect(FakeSocket.made[1]?.closed).toBe(false);
});

it("lets a check overtaken by a newer one change nothing: no refusal, no reload, no addresses", async () => {
	const { fetch, calls } = deferredFetch();
	vi.stubGlobal("fetch", fetch);
	const { start } = await import("../../public/app/store/connection.ts");
	const { app } = await import("../../public/app/store/app.ts");
	void start({ early: true });
	// A token entered while the first check is out: its own check answers first.
	void start();
	calls[1]?.resolve(answer(200, { appsUrl: "https://apps.new" }));
	await settle();
	expect(app.getState().session.appsUrl).toBe("https://apps.new");
	// The first check answers late, refused: it was about the token no longer used.
	calls[0]?.resolve(answer(401));
	await settle();
	expect(app.getState().session.tokenAsk).toBeUndefined();
	expect(FakeSocket.made[0]?.closed).toBe(false);
});

it("doesn't reload for an overtaken check's sign-in redirect, nor keep its addresses", async () => {
	const { fetch, calls } = deferredFetch();
	vi.stubGlobal("fetch", fetch);
	const { start } = await import("../../public/app/store/connection.ts");
	const { app } = await import("../../public/app/store/app.ts");
	void start({ early: true });
	void start();
	calls[1]?.resolve(answer(200, { appsUrl: "https://apps.new" }));
	await settle();
	calls[0]?.resolve(accessRedirect());
	await settle();
	expect(reload).not.toHaveBeenCalled();
	expect(app.getState().session.appsUrl).toBe("https://apps.new");
});

it("asks for another token when the saved one can't open a socket (a space in it), instead of waiting on nothing", async () => {
	items.set("pi-term.token", "Bearer abc");
	const { fetch, calls } = deferredFetch();
	vi.stubGlobal("fetch", fetch);
	const { start } = await import("../../public/app/store/connection.ts");
	const { app } = await import("../../public/app/store/app.ts");
	void start({ early: true });
	expect(FakeSocket.made).toHaveLength(0);
	expect(app.getState().session.tokenAsk).toEqual({ refused: true });
	// The check's answer changes nothing of it.
	calls[0]?.resolve(answer(401));
	await settle();
	expect(app.getState().session.tokenAsk).toEqual({ refused: true });
	expect(FakeSocket.made).toHaveLength(0);
});

it("lets no try the socket queued before a refusal start the checking again", async () => {
	vi.useFakeTimers();
	const { fetch, calls } = deferredFetch();
	vi.stubGlobal("fetch", fetch);
	const { start } = await import("../../public/app/store/connection.ts");
	const { app } = await import("../../public/app/store/app.ts");
	void start({ early: true });
	// The handshake fails again and again, the check still out: by the fourth close, the next try is a fresh start.
	for (const wait of [500, 1000, 2000]) {
		FakeSocket.made.at(-1)?.close();
		await vi.advanceTimersByTimeAsync(wait);
	}
	FakeSocket.made.at(-1)?.close();
	const sockets = FakeSocket.made.length;
	calls[0]?.resolve(answer(401));
	await vi.advanceTimersByTimeAsync(0);
	expect(app.getState().session.tokenAsk).toEqual({ refused: false });
	await vi.advanceTimersByTimeAsync(30_000);
	expect(fetch).toHaveBeenCalledTimes(1);
	expect(FakeSocket.made).toHaveLength(sockets);
});
