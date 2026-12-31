import { beforeEach, expect, it, vi } from "vitest";

/*
 * store/connection.ts start(): the credential check and the socket at load, answered out of order. The module keeps
 * its socket and timers for the page's life, so each test loads it afresh, over stubbed browser globals.
 */

class FakeSocket {
	static CONNECTING = 0;
	static OPEN = 1;
	static made: FakeSocket[] = [];
	readyState = FakeSocket.CONNECTING;
	closed = false;
	sent: unknown[] = [];
	private listeners: Record<string, ((event: unknown) => void)[]> = {};
	constructor(
		readonly url: string,
		protocols: string[] = [],
	) {
		// As browsers do: a subprotocol must be a token, with no space in it.
		if (protocols.some((p) => /\s/.test(p))) throw new SyntaxError("invalid subprotocol");
		FakeSocket.made.push(this);
	}
	addEventListener(type: string, listener: (event: unknown) => void) {
		(this.listeners[type] ??= []).push(listener);
	}
	send(data: string) {
		this.sent.push(JSON.parse(data));
	}
	open() {
		this.readyState = FakeSocket.OPEN;
		for (const listener of this.listeners.open ?? []) listener({});
	}
	receive(data: string) {
		for (const listener of this.listeners.message ?? []) listener({ data });
	}
	close(code = 1005) {
		this.closed = true;
		this.readyState = 3;
		for (const listener of this.listeners.close ?? []) listener({ code });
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
	vi.stubGlobal("document", { visibilityState: "visible", hasFocus: () => true, addEventListener() {} });
	vi.stubGlobal("matchMedia", () => ({ matches: false }));
	vi.stubGlobal("WebSocket", FakeSocket);
});

it("opens the socket with the check at load, asking for split snapshots and drafts, as this device", async () => {
	items.set("pi-term-device", "laptop-0001");
	const { fetch, calls } = deferredFetch();
	vi.stubGlobal("fetch", fetch);
	const { start } = await import("../../public/app/store/connection.ts");
	void start({ early: true });
	expect(FakeSocket.made).toHaveLength(1);
	expect(FakeSocket.made[0]?.url).toBe("wss://pi.example/client?parts=1&drafts=1&device=laptop-0001&kind=web");
	calls[0]?.resolve(answer(200));
	await settle();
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

function page(state: { visible: boolean; focused: boolean }) {
	const on: Record<string, (() => void)[]> = {};
	const listen = (type: string, listener: () => void) => void (on[type] ??= []).push(listener);
	vi.stubGlobal("document", {
		get visibilityState() {
			return state.visible ? "visible" : "hidden";
		},
		hasFocus: () => state.focused,
		addEventListener: listen,
		// A second opening looks for a newer build (lib/version.ts), in the page's scripts.
		querySelectorAll: () => [],
	});
	vi.stubGlobal("addEventListener", listen);
	return (type: string) => {
		for (const listener of on[type] ?? []) listener();
	};
}

const presence = (socket: FakeSocket | undefined) => socket?.sent.filter((m) => (m as { type?: string }).type === "presence").map((m) => (m as { visible: boolean }).visible);

it("tells the agent whether the page is on screen: on opening, on blur and focus, hidden and shown, and as it goes, each change once", async () => {
	vi.useFakeTimers();
	const state = { visible: true, focused: true };
	const fire = page(state);
	const { fetch, calls } = deferredFetch();
	vi.stubGlobal("fetch", fetch);
	const { installConnection, start } = await import("../../public/app/store/connection.ts");
	installConnection();
	void start({ early: true });
	calls[0]?.resolve(answer(200));
	await vi.advanceTimersByTimeAsync(0);
	const socket = FakeSocket.made[0];
	socket?.open();
	expect(presence(socket)).toEqual([true]);
	// Another window in front: visible, but not what the user looks at.
	state.focused = false;
	fire("blur");
	state.focused = true;
	fire("focus");
	// Focus and visibilitychange together, or a tap on a page already seen, say nothing more.
	fire("visibilitychange");
	fire("pointerdown");
	expect(presence(socket)).toEqual([true, false, true]);
	state.visible = false;
	fire("visibilitychange");
	state.visible = true;
	fire("visibilitychange");
	fire("pagehide");
	expect(presence(socket)).toEqual([true, false, true, false, true, false]);
	// The platform's answer to a keepalive is no frame for the reducer.
	expect(() => socket?.receive("pong")).not.toThrow();
});

it("says so at once when it connects off screen", async () => {
	vi.useFakeTimers();
	page({ visible: false, focused: false });
	const { fetch, calls } = deferredFetch();
	vi.stubGlobal("fetch", fetch);
	const { start } = await import("../../public/app/store/connection.ts");
	void start({ early: true });
	calls[0]?.resolve(answer(200));
	await vi.advanceTimersByTimeAsync(0);
	FakeSocket.made[0]?.open();
	expect(presence(FakeSocket.made[0])).toEqual([false]);
});

it("stays off the line once removed in Settings on another device, until it is used again", async () => {
	vi.useFakeTimers();
	const state = { visible: false, focused: false };
	const fire = page(state);
	const { fetch, calls } = deferredFetch();
	vi.stubGlobal("fetch", fetch);
	const { installConnection, send, start } = await import("../../public/app/store/connection.ts");
	const { app } = await import("../../public/app/store/app.ts");
	installConnection();
	void start({ early: true });
	calls[0]?.resolve(answer(200));
	await vi.advanceTimersByTimeAsync(0);
	FakeSocket.made[0]?.open();
	FakeSocket.made[0]?.close(4010);
	expect(app.getState().session.removed).toBe(true);
	// No retry: an open tab would put itself back on the list at once.
	await vi.advanceTimersByTimeAsync(60_000);
	expect(FakeSocket.made).toHaveLength(1);
	fire("focus");
	fire("keydown");
	expect(FakeSocket.made).toHaveLength(1);
	// Back on screen, it connects again, and is listed again (it was never signed out).
	state.visible = true;
	state.focused = true;
	fire("visibilitychange");
	expect(FakeSocket.made).toHaveLength(2);
	expect(app.getState().session.removed).toBe(false);
	FakeSocket.made[1]?.open();
	FakeSocket.made[1]?.close(4010);
	send({ type: "status" } as never);
	expect(FakeSocket.made).toHaveLength(3);
});

it("puts a draft back in the box when the message sent from it is refused, as the server kept it", async () => {
	vi.useFakeTimers();
	page({ visible: true, focused: true });
	const { fetch, calls } = deferredFetch();
	vi.stubGlobal("fetch", fetch);
	vi.stubGlobal("crypto", { randomUUID: () => "r1" });
	const { start } = await import("../../public/app/store/connection.ts");
	const { app } = await import("../../public/app/store/app.ts");
	const { submit } = await import("../../public/app/ui/composer/compose.ts");
	void start({ early: true });
	calls[0]?.resolve(answer(200));
	await vi.advanceTimersByTimeAsync(0);
	const socket = FakeSocket.made[0];
	socket?.open();
	socket?.receive(JSON.stringify({ type: "draft", conversationId: 1, at: 5, draft: { text: "call the bank", device: "phone-0001" } }));
	expect(app.getState().composer.draft.text).toBe("call the bank");
	submit(false);
	expect(app.getState().composer.draft.text).toBe("");
	// Refused before it was in the chat: the server left the draft, and sends it after the error.
	socket?.receive(JSON.stringify({ type: "error", requestId: "r1", message: "unknown conversation" }));
	socket?.receive(JSON.stringify({ type: "draft", conversationId: 1, at: 5, draft: { text: "call the bank", device: "phone-0001" } }));
	expect(app.getState().composer.draft.text).toBe("call the bank");
});

it("says a chat deleted elsewhere in a toast, not as an error over the chat", async () => {
	page({ visible: true, focused: true });
	const { fetch, calls } = deferredFetch();
	vi.stubGlobal("fetch", fetch);
	const { start } = await import("../../public/app/store/connection.ts");
	const { app } = await import("../../public/app/store/app.ts");
	void start({ early: true });
	calls[0]?.resolve(answer(200));
	await settle();
	const socket = FakeSocket.made[0];
	socket?.open();
	socket?.receive(JSON.stringify({ type: "error", deleted: true, message: "that chat was deleted; showing the main chat" }));
	expect(app.getState().ui.toast).toMatchObject({ level: "info", text: "Chat deleted." });
	// Any other error is still shown there, and it alone (frames are taken in together, so both are in by then).
	socket?.receive(JSON.stringify({ type: "error", message: "unknown conversation" }));
	await vi.waitFor(() => expect(app.getState().conv.notices).toMatchObject([{ level: "error", text: "unknown conversation" }]));
});
