import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { beforeEach, describe, expect, it } from "vitest";
import { setAgentDepsFactory } from "../src/agent-do.ts";
import { DEVICE_REMOVED_CLOSE, type ServerToClient, VIEWING_MS } from "../src/clients.ts";
import type { GitHubNotice } from "../src/github/webhook.ts";
import { cleanLabel, deviceId, deviceKind, Devices, labelFromUserAgent, MAX_DEVICES } from "../src/push/devices.ts";
import { b64url } from "../src/push/webpush.ts";

/** A SyncKvStorage in memory that counts its writes. */
function memoryKv() {
	const map = new Map<string, unknown>();
	const kv = {
		writes: 0,
		get: (key: string) => structuredClone(map.get(key)),
		put: (key: string, value: unknown) => {
			kv.writes++;
			map.set(key, structuredClone(value));
		},
		delete: (key: string) => map.delete(key),
	};
	return kv;
}

describe("device ids and labels", () => {
	it("takes 8-64 characters of [A-Za-z0-9_-], and nothing else", () => {
		expect(deviceId("abcd1234")).toBe("abcd1234");
		expect(deviceId("a".repeat(64))).toBe("a".repeat(64));
		expect(deviceId("0f8c2d1e-5b7a-4c3d-9e2f-1a2b3c4d5e6f")).toBe("0f8c2d1e-5b7a-4c3d-9e2f-1a2b3c4d5e6f");
		for (const bad of [undefined, null, "", "short", "a".repeat(65), "has space1", "semi;colon", "slash/abcdef", "device:abc123", 12345678]) expect(deviceId(bad)).toBeUndefined();
	});

	it("knows pwa and pt, and takes anything else for a browser", () => {
		expect(deviceKind("pwa")).toBe("pwa");
		expect(deviceKind("pt")).toBe("pt");
		expect(deviceKind("web")).toBe("web");
		expect(deviceKind("toaster")).toBe("web");
		expect(deviceKind(null)).toBe("web");
	});

	it("labels a browser by its user agent", () => {
		expect(labelFromUserAgent("Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1")).toBe("iPhone · Safari");
		expect(labelFromUserAgent("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36")).toBe("Mac · Chrome");
		expect(labelFromUserAgent("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36 Edg/140.0.0.0")).toBe("Windows · Edge");
		expect(labelFromUserAgent("Mozilla/5.0 (Android 15; Mobile; rv:140.0) Gecko/140.0 Firefox/140.0")).toBe("Android · Firefox");
		expect(labelFromUserAgent("")).toBe("Browser");
	});

	it("cleans a label: control characters out, trimmed, cut to length", () => {
		expect(cleanLabel("  Work\u0000 laptop\n ", 60)).toBe("Work laptop");
		expect(cleanLabel("x".repeat(100), 60)).toHaveLength(60);
		expect(cleanLabel(42, 60)).toBe("");
	});
});

describe("the device store", () => {
	it("writes a new device at once, then its last-seen time at most every five minutes", () => {
		const kv = memoryKv();
		const devices = new Devices(kv as unknown as SyncKvStorage);
		devices.touch("phone-0001", "pwa", "iPhone · Safari", 1_000);
		expect(devices.get("phone-0001")).toEqual({ id: "phone-0001", kind: "pwa", autoLabel: "iPhone · Safari", firstSeenAt: 1_000, lastSeenAt: 1_000 });
		expect(kv.writes).toBe(1);

		devices.touch("phone-0001", "pwa", "iPhone · Safari", 1_000 + 4 * 60_000);
		expect(kv.writes).toBe(1);
		expect(devices.get("phone-0001")?.lastSeenAt).toBe(1_000);

		devices.touch("phone-0001", "pwa", "iPhone · Safari", 1_000 + 5 * 60_000);
		expect(kv.writes).toBe(2);
		expect(devices.get("phone-0001")).toMatchObject({ firstSeenAt: 1_000, lastSeenAt: 1_000 + 5 * 60_000 });

		// A changed kind or label is written at once (the tab was added to the Home Screen).
		devices.touch("phone-0001", "web", "iPhone · Safari", 1_000 + 5 * 60_000 + 1);
		expect(kv.writes).toBe(3);
		expect(devices.get("phone-0001")?.kind).toBe("web");
	});

	it("keeps the 30 most recently seen, dropping the least recently seen", () => {
		const devices = new Devices(memoryKv() as unknown as SyncKvStorage);
		for (let i = 0; i <= MAX_DEVICES; i++) devices.touch(`device-${String(i).padStart(4, "0")}`, "web", "Browser", 1_000 + i);
		expect(MAX_DEVICES).toBe(30);
		expect(devices.list()).toHaveLength(30);
		expect(devices.get("device-0000")).toBeUndefined();
		expect(devices.get("device-0030")).toBeDefined();
		// Seen again, an old device moves to the front and is kept.
		devices.touch("device-0001", "web", "Browser", 10 * 60_000);
		devices.touch("device-0099", "web", "Browser", 10 * 60_000 + 1);
		expect(devices.get("device-0001")).toBeDefined();
		expect(devices.get("device-0002")).toBeUndefined();
	});

	it("renames (cleaned, at most 60 characters; empty goes back to the label) and removes", () => {
		const devices = new Devices(memoryKv() as unknown as SyncKvStorage);
		devices.touch("laptop-01", "web", "Mac · Chrome", 1_000);
		expect(devices.rename("laptop-01", "  Work\u0007 Mac\t ")?.name).toBe("Work Mac");
		expect(devices.rename("laptop-01", "y".repeat(80))?.name).toHaveLength(60);
		expect(devices.rename("laptop-01", "   ")).not.toHaveProperty("name");
		expect(devices.get("laptop-01")).not.toHaveProperty("name");
		expect(devices.rename("nobody-123", "x")).toBeUndefined();

		expect(devices.remove("laptop-01")).toBe(true);
		expect(devices.remove("laptop-01")).toBe(false);
		expect(devices.list()).toEqual([]);
	});
});

const faux = fauxProvider({ provider: "faux", models: [{ id: "chat" }] });
let pushed: { endpoint: string }[];

beforeEach(() => {
	pushed = [];
	faux.setResponses([]);
	setAgentDepsFactory(() => {
		const models = createModels();
		models.setProvider(faux.provider);
		return {
			models,
			model: { provider: "faux", modelId: "chat" },
			pushFetch: (async (input: string) => {
				pushed.push({ endpoint: input });
				return new Response(null, { status: 201 });
			}) as unknown as typeof fetch,
		};
	});
});

const agent = (name: string) => env.AGENT.get(env.AGENT.idFromName(name));
const run = runInDurableObject as unknown as <T>(stub: DurableObjectStub, fn: (instance: any, state: DurableObjectState) => T | Promise<T>) => Promise<T>;

async function call(stub: DurableObjectStub, path: string, init?: { method?: string; body?: unknown }) {
	const method = init?.method ?? (init?.body === undefined ? "GET" : "POST");
	const response = await stub.fetch(`https://agent${path}`, { method, ...(init?.body !== undefined && { body: JSON.stringify(init.body) }) });
	return { status: response.status, body: (await response.json()) as any };
}

/** A client socket on `/client` with the given query; `presence` waits until the server has handled it. */
async function openClient(stub: DurableObjectStub, query = "", headers: Record<string, string> = {}) {
	const response = await stub.fetch(`https://agent/client${query}`, { headers: { upgrade: "websocket", ...headers } });
	const socket = response.webSocket!;
	socket.accept();
	const received: (ServerToClient | string)[] = [];
	let closed: { code: number; reason: string } | undefined;
	socket.addEventListener("message", (event) => {
		const text = event.data as string;
		try {
			received.push(JSON.parse(text) as ServerToClient);
		} catch {
			received.push(text);
		}
	});
	socket.addEventListener("close", (event) => {
		closed = { code: event.code, reason: event.reason };
	});
	const until = async (check: () => boolean) => {
		for (let i = 0; i < 100 && !check(); i++) await new Promise((resolve) => setTimeout(resolve, 20));
		expect(check()).toBe(true);
	};
	// The server handles one socket's messages in order: once a status request is answered, what came before it was handled.
	const settle = async () => {
		const before = received.filter((m) => typeof m !== "string" && m.type === "runners").length;
		socket.send(JSON.stringify({ type: "status" }));
		await until(() => received.filter((m) => typeof m !== "string" && m.type === "runners").length > before);
	};
	await until(() => received.some((m) => typeof m !== "string" && m.type === "snapshot"));
	return {
		socket,
		received,
		closed: () => closed,
		until,
		presence: async (visible: boolean) => {
			socket.send(JSON.stringify({ type: "presence", visible }));
			await settle();
		},
	};
}

const viewing = (stub: DurableObjectStub, at?: number) => run(stub, (instance) => [...(instance.clients.viewingDevices(at === undefined ? undefined : Date.now() + at) as Set<string | undefined>)]);

/** A browser's push subscription; the keys need only be well formed (the fake push service doesn't decrypt). */
async function subscription(endpoint: string) {
	const pair = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"])) as CryptoKeyPair;
	const p256dh = new Uint8Array((await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer);
	return { endpoint, keys: { p256dh: b64url(p256dh), auth: b64url(crypto.getRandomValues(new Uint8Array(16))) } };
}

async function settled() {
	await new Promise((resolve) => setTimeout(resolve, 200));
}

describe("presence and viewing", () => {
	it("counts a device viewing while it is visible and was heard from within 90s", async () => {
		const stub = agent("devices-viewing");
		const phone = await openClient(stub, "?device=phone-0001&kind=pwa");
		// Visible until it says otherwise.
		expect(await viewing(stub)).toEqual(["phone-0001"]);
		await phone.presence(false);
		expect(await viewing(stub)).toEqual([]);
		await phone.presence(true);
		expect(await viewing(stub)).toEqual(["phone-0001"]);
		// Not heard from in 90s: a tab that was closed without a word, or a phone that slept.
		expect(await viewing(stub, VIEWING_MS - 1_000)).toEqual(["phone-0001"]);
		expect(await viewing(stub, VIEWING_MS + 1)).toEqual([]);
	});

	it("keeps an old client without a device id working, counted as viewing while fresh", async () => {
		const stub = agent("devices-old-client");
		const old = await openClient(stub);
		expect(old.received.some((m) => typeof m !== "string" && m.type === "snapshot")).toBe(true);
		expect(await viewing(stub)).toEqual([undefined]);
		expect(await viewing(stub, VIEWING_MS + 1)).toEqual([]);
		// A bad id is no id: the client works as an old one, and no device is recorded.
		await openClient(stub, "?device=bad%20id&kind=web");
		expect(await run(stub, (_instance, state) => state.getTags(state.getWebSockets("client").at(-1)!))).toEqual(["client"]);
		expect((await call(stub, "/devices")).body.devices).toEqual([]);
	});

	it("answers a ping with pong without waking the agent's message handler", async () => {
		const stub = agent("devices-ping");
		const client = await openClient(stub, "?device=phone-0002&kind=web");
		client.socket.send("ping");
		await client.until(() => client.received.includes("pong"));
		expect(client.received.some((m) => typeof m !== "string" && m.type === "error")).toBe(false);
	});
});

describe("notifications by device", () => {
	it("pushes a finished answer while the only open tab is hidden, but not while a device is viewing", async () => {
		const stub = agent("devices-answer");
		await call(stub, "/push/subscribe", { body: { subscription: await subscription("https://push.example/phone"), deviceId: "phone-0001" } });
		const laptop = await openClient(stub, "?device=laptop-001&kind=web");
		await laptop.presence(false);

		faux.setResponses([fauxAssistantMessage("Paris.")]);
		const first = await call(stub, "/submit", { body: { text: "Capital of France?" } });
		await stub.fetch(`https://agent/wait?submission=${first.body.submissionId}`);
		await laptop.until(() => pushed.length === 1);

		await laptop.presence(true);
		faux.setResponses([fauxAssistantMessage("Berlin.")]);
		const again = await call(stub, "/submit", { body: { text: "Capital of Germany?" } });
		await stub.fetch(`https://agent/wait?submission=${again.body.submissionId}`);
		await settled();
		expect(pushed).toHaveLength(1);
	});

	it("sends other notifications to every device but those viewing", async () => {
		const stub = agent("devices-skip");
		await call(stub, "/push/subscribe", { body: { subscription: await subscription("https://push.example/laptop"), deviceId: "laptop-001" } });
		await call(stub, "/push/subscribe", { body: { subscription: await subscription("https://push.example/phone"), deviceId: "phone-0001" } });
		// From before devices had ids: nothing says it is in use, so it is always pushed.
		await call(stub, "/push/subscribe", { body: { subscription: await subscription("https://push.example/legacy") } });
		await openClient(stub, "?device=laptop-001&kind=web");

		// CI failing needs the user, so it is pushed (a merge is only Today's news).
		const notice: GitHubNotice = { repo: "azs06/pi-term", branch: "pi/x", title: "CI failed: tests", text: "tests failed on pi/x.", url: "https://github.com/azs06/pi-term/actions/runs/1", ci: { key: "azs06/pi-term|pi/x|tests", failed: true } };
		await (stub as unknown as { githubNotice(n: GitHubNotice, id: string): Promise<void> }).githubNotice(notice, "d1");
		await settled();
		expect(pushed.map((p) => p.endpoint).sort()).toEqual(["https://push.example/legacy", "https://push.example/phone"]);

		pushed = [];
		expect((await call(stub, "/push/test", { body: {} })).body).toEqual({ sent: 2, dropped: 0, failed: 0 });
		expect(pushed.map((p) => p.endpoint).sort()).toEqual(["https://push.example/legacy", "https://push.example/phone"]);
	});

	it("keeps one subscription per device, and tests one device on request, even one in use", async () => {
		const stub = agent("devices-subscribe");
		await call(stub, "/push/subscribe", { body: { subscription: await subscription("https://push.example/old"), deviceId: "phone-0001" } });
		// The browser renewed its subscription: the new one replaces the old.
		expect((await call(stub, "/push/subscribe", { body: { subscription: await subscription("https://push.example/new"), deviceId: "phone-0001" } })).body).toEqual({ devices: 1 });
		await call(stub, "/push/subscribe", { body: { subscription: await subscription("https://push.example/laptop"), deviceId: "laptop-001" } });
		await openClient(stub, "?device=phone-0001&kind=pwa");

		expect((await call(stub, "/push/test?device=phone-0001", { body: {} })).body).toEqual({ sent: 1, dropped: 0, failed: 0 });
		expect(pushed).toEqual([{ endpoint: "https://push.example/new" }]);
		expect((await call(stub, "/push/test?device=nobody-123", { body: {} })).body).toEqual({ sent: 0, dropped: 0, failed: 0 });
		expect((await call(stub, "/push/test?device=no", { body: {} })).status).toBe(400);
	});
});

describe("devices and chats", () => {
	it("counts a chat as viewed only while a socket showing it is on screen, and keeps the device through a switch", async () => {
		const stub = agent("devices-focus");
		const thread = (await call(stub, "/conversations", { body: { kind: "thread" } })).body.id as number;
		const laptop = await openClient(stub, `?c=${thread}&device=laptop-001&kind=web`);
		const viewed = (id: number) => run(stub, (instance) => instance.clients.viewing(id) as boolean);
		expect(await viewed(thread)).toBe(true);
		expect(await viewed(1)).toBe(false);
		// Watching it in a tab in the background is not viewing it.
		await laptop.presence(false);
		expect(await viewed(thread)).toBe(false);
		await laptop.presence(true);
		laptop.socket.send(JSON.stringify({ type: "open", conversation: "main", requestId: "to-main" }));
		await laptop.until(() => laptop.received.some((m) => typeof m !== "string" && m.type === "opened" && m.requestId === "to-main"));
		expect(await viewed(1)).toBe(true);
		expect(await viewed(thread)).toBe(false);
		// The switch kept what the socket said of its device.
		expect(await viewing(stub)).toEqual(["laptop-001"]);
		expect(await run(stub, (_instance, state) => state.getWebSockets("client")[0]!.deserializeAttachment())).toMatchObject({ deviceId: "laptop-001", kind: "web", visible: true });
	});

	it("pushes a thread's answer only to the devices not viewing, and none while one on screen shows the thread", async () => {
		const stub = agent("devices-thread");
		await call(stub, "/push/subscribe", { body: { subscription: await subscription("https://push.example/laptop"), deviceId: "laptop-001" } });
		await call(stub, "/push/subscribe", { body: { subscription: await subscription("https://push.example/phone"), deviceId: "phone-0001" } });
		const thread = (await call(stub, "/conversations", { body: { kind: "thread" } })).body.id as number;
		// On screen, showing the main chat: the thread's answer isn't in sight, but the user is at the laptop.
		const laptop = await openClient(stub, "?device=laptop-001&kind=web");

		faux.setResponses([fauxAssistantMessage("Madrid.")]);
		const first = await call(stub, `/submit?conversation=${thread}`, { body: { text: "Capital of Spain?" } });
		await stub.fetch(`https://agent/wait?submission=${first.body.submissionId}`);
		await laptop.until(() => pushed.length === 1);
		await settled();
		expect(pushed).toEqual([{ endpoint: "https://push.example/phone" }]);

		pushed = [];
		laptop.socket.send(JSON.stringify({ type: "open", conversation: thread }));
		await laptop.until(() => laptop.received.some((m) => typeof m !== "string" && m.type === "opened" && m.conversationId === thread));
		faux.setResponses([fauxAssistantMessage("Lisbon.")]);
		const again = await call(stub, `/submit?conversation=${thread}`, { body: { text: "And Portugal?" } });
		await stub.fetch(`https://agent/wait?submission=${again.body.submissionId}`);
		await settled();
		expect(pushed).toEqual([]);
	});
});

describe("last seen", () => {
	it("records a device as seen when its socket closes, so a long session doesn't read as long gone", async () => {
		const stub = agent("devices-closed");
		const term = await openClient(stub, "?device=pt-host-01&kind=pt&label=pt%20on%20studio");
		// Hours attached with no presence: the record still says when it connected.
		const hoursAgo = Date.now() - 6 * 3_600_000;
		await run(stub, (_instance, state) => {
			const [record] = state.storage.kv.get("devices") as { lastSeenAt: number }[];
			state.storage.kv.put("devices", [{ ...record, firstSeenAt: hoursAgo, lastSeenAt: hoursAgo }]);
		});
		term.socket.close(1000, "done");
		await settled();
		const [device] = (await call(stub, "/devices")).body.devices;
		expect(device).toMatchObject({ id: "pt-host-01", online: false });
		expect(Date.now() - device.lastSeenAt).toBeLessThan(60_000);
	});
});

describe("/devices", () => {
	it("lists, renames and removes devices; removing drops its notifications and closes its sockets", async () => {
		const stub = agent("devices-route");
		const iphone = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1";
		const phone = await openClient(stub, "?device=phone-0001&kind=pwa", { "user-agent": iphone });
		await phone.presence(false);
		const term = await openClient(stub, `?device=pt-host-01&kind=pt&label=${encodeURIComponent("pt on studio")}`);
		await call(stub, "/push/subscribe", { body: { subscription: await subscription("https://push.example/phone"), deviceId: "phone-0001" } });

		const { body } = await call(stub, "/devices");
		expect(body.devices).toHaveLength(2);
		expect(body.devices.map((d: { id: string }) => d.id)).toEqual(expect.arrayContaining(["phone-0001", "pt-host-01"]));
		const byId = Object.fromEntries(body.devices.map((d: { id: string }) => [d.id, d]));
		expect(byId["phone-0001"]).toMatchObject({ kind: "pwa", name: null, autoLabel: "iPhone · Safari", viewing: false, online: true, alerts: true });
		expect(byId["pt-host-01"]).toMatchObject({ kind: "pt", name: null, autoLabel: "pt on studio", viewing: true, online: true, alerts: false });
		expect(body.devices[0].lastSeenAt).toBeGreaterThanOrEqual(body.devices[1].lastSeenAt);

		expect((await call(stub, "/devices/phone-0001", { method: "PATCH", body: { name: " My\u0000 phone " } })).body).toEqual({ id: "phone-0001", name: "My phone" });
		expect((await call(stub, "/devices")).body.devices.find((d: { id: string }) => d.id === "phone-0001").name).toBe("My phone");
		expect((await call(stub, "/devices/nobody-123", { method: "PATCH", body: { name: "x" } })).status).toBe(404);
		expect((await call(stub, "/devices", { method: "POST", body: {} })).status).toBe(404);

		expect((await call(stub, "/devices/phone-0001", { method: "DELETE" })).body).toEqual({ deleted: true });
		await phone.until(() => phone.closed() !== undefined);
		expect(phone.closed()).toEqual({ code: DEVICE_REMOVED_CLOSE, reason: "device removed" });
		expect(term.closed()).toBeUndefined();
		// Its socket's close doesn't write the record back.
		await settled();
		expect((await call(stub, "/devices")).body.devices.map((d: { id: string }) => d.id)).toEqual(["pt-host-01"]);
		expect((await call(stub, "/push")).body.devices).toBe(0);
		expect((await call(stub, "/devices/phone-0001", { method: "DELETE" })).status).toBe(404);
		// Removed, its browser starting again doesn't subscribe it again (the app's `renew`); turning alerts on there does.
		const again = { subscription: await subscription("https://push.example/phone"), deviceId: "phone-0001" };
		expect((await call(stub, "/push/subscribe", { body: { ...again, renew: true } })).body).toEqual({ devices: 0, removed: true });
		expect((await call(stub, "/push")).body.devices).toBe(0);
		expect((await call(stub, "/push/subscribe", { body: again })).body).toEqual({ devices: 1 });
		expect((await call(stub, "/push/subscribe", { body: { ...again, renew: true } })).body).toEqual({ devices: 1 });
		await call(stub, "/push/unsubscribe", { body: { endpoint: "https://push.example/phone" } });

		// Not signed out: connecting again lists it again, as new.
		await openClient(stub, "?device=phone-0001&kind=pwa", { "user-agent": iphone });
		expect((await call(stub, "/devices")).body.devices.find((d: { id: string }) => d.id === "phone-0001")).toMatchObject({ name: null, alerts: false });
	});
});
