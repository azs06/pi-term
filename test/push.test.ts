import { abortAllDurableObjects, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { beforeEach, describe, expect, it } from "vitest";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { setAgentDepsFactory } from "../src/agent-do.ts";
import type { GitHubNotice } from "../src/github/webhook.ts";
import type { ServerToClient } from "../src/clients.ts";
import { b64url, encryptPayload, fromB64url, generateVapidKeys, vapidAuthorization, vapidPublicKey } from "../src/push/webpush.ts";

const encoder = new TextEncoder();
const ecdh = { name: "ECDH", namedCurve: "P-256" } as const;

/** A browser's side of a subscription: its key pair and auth secret. */
async function browser(endpoint = "https://push.example/sub/1") {
	const pair = (await crypto.subtle.generateKey(ecdh, true, ["deriveBits"])) as CryptoKeyPair;
	const p256dh = new Uint8Array((await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer);
	const auth = crypto.getRandomValues(new Uint8Array(16));
	return { pair, p256dh, auth, subscription: { endpoint, keys: { p256dh: b64url(p256dh), auth: b64url(auth) } } };
}

async function hkdf(salt: Uint8Array, ikm: Uint8Array, info: Uint8Array, length: number) {
	const key = await crypto.subtle.importKey("raw", ikm as Uint8Array<ArrayBuffer>, "HKDF", false, ["deriveBits"]);
	const params = { name: "HKDF", hash: "SHA-256", salt: salt as Uint8Array<ArrayBuffer>, info: info as Uint8Array<ArrayBuffer> };
	return new Uint8Array(await crypto.subtle.deriveBits(params, key, length * 8));
}

/** What the browser does with a push body (RFC 8291 receiver side, RFC 8188 header). */
async function decrypt(body: Uint8Array, me: Awaited<ReturnType<typeof browser>>): Promise<string> {
	const salt = body.slice(0, 16);
	const recordSize = new DataView(body.buffer, body.byteOffset).getUint32(16);
	const idLength = body[20];
	const senderPublic = body.slice(21, 21 + idLength);
	const ciphertext = body.slice(21 + idLength);
	expect(recordSize).toBeGreaterThanOrEqual(ciphertext.length);
	const sender = await crypto.subtle.importKey("raw", senderPublic, ecdh, false, []);
	const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: sender } as unknown as SubtleCryptoDeriveKeyAlgorithm, me.pair.privateKey, 256));
	const info = new Uint8Array([...encoder.encode("WebPush: info\0"), ...me.p256dh, ...senderPublic]);
	const ikm = await hkdf(me.auth, shared, info, 32);
	const cek = await hkdf(salt, ikm, encoder.encode("Content-Encoding: aes128gcm\0"), 16);
	const nonce = await hkdf(salt, ikm, encoder.encode("Content-Encoding: nonce\0"), 12);
	const key = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["decrypt"]);
	const plain = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: nonce }, key, ciphertext));
	expect(plain.at(-1)).toBe(2); // the last record's delimiter
	return new TextDecoder().decode(plain.slice(0, -1));
}

describe("web push encryption", () => {
	it("encrypts a payload only the subscribed browser can read", async () => {
		const me = await browser();
		const body = await encryptPayload(me.subscription, encoder.encode('{"title":"hi"}'));
		expect(await decrypt(body, me)).toBe('{"title":"hi"}');
		const other = await browser();
		await expect(decrypt(body, { ...other, p256dh: me.p256dh, auth: me.auth })).rejects.toThrow();
	});

	it("signs a VAPID token for the push service's origin", async () => {
		const keys = await generateVapidKeys();
		const header = await vapidAuthorization(keys, "https://web.push.apple.com/abc", "https://pi-term.example", Date.UTC(2026, 9, 10));
		const [, token, k] = header.match(/^vapid t=([^,]+), k=(.+)$/)!;
		expect(k).toBe(vapidPublicKey(keys));
		expect(fromB64url(k)).toHaveLength(65);
		const [h, c, s] = token.split(".");
		const claims = JSON.parse(new TextDecoder().decode(fromB64url(c)));
		expect(claims).toMatchObject({ aud: "https://web.push.apple.com", sub: "https://pi-term.example", exp: Date.UTC(2026, 9, 10) / 1000 + 12 * 3600 });
		const verifyKey = await crypto.subtle.importKey("raw", fromB64url(k), { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
		expect(await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, verifyKey, fromB64url(s), encoder.encode(`${h}.${c}`))).toBe(true);
	});
});

describe("notifications from the agent", () => {
	const main = fauxProvider({ provider: "faux", models: [{ id: "tools" }] });
	let pushed: { endpoint: string; body: Uint8Array; headers: Headers }[];
	let status: number;

	beforeEach(() => {
		pushed = [];
		status = 201;
		main.setResponses([]);
		setAgentDepsFactory(() => {
			const models = createModels();
			models.setProvider(main.provider);
			return {
				models,
				model: { provider: "faux", modelId: "tools" },
				pushFetch: (async (input: string, init: RequestInit) => {
					pushed.push({ endpoint: input, body: new Uint8Array(init.body as Uint8Array), headers: new Headers(init.headers) });
					return new Response(null, { status });
				}) as unknown as typeof fetch,
			};
		});
	});

	const agent = (name: string) => env.AGENT.get(env.AGENT.idFromName(name));
	async function call(stub: DurableObjectStub, path: string, body?: unknown) {
		const response = await stub.fetch(`https://agent${path}`, body === undefined ? undefined : { method: "POST", body: JSON.stringify(body) });
		return { status: response.status, body: (await response.json()) as any };
	}
	async function until(check: () => boolean) {
		for (let i = 0; i < 100 && !check(); i++) await new Promise((resolve) => setTimeout(resolve, 20));
	}

	it("subscribes a device, keeps one key, and drops a device the push service says is gone", async () => {
		const stub = agent("push-subscribe");
		const first = (await call(stub, "/push")).body;
		expect(fromB64url(first.publicKey)).toHaveLength(65);
		expect((await call(stub, "/push")).body.publicKey).toBe(first.publicKey);
		expect((await call(stub, "/push/subscribe", { subscription: { endpoint: "http://insecure", keys: { p256dh: "x", auth: "y" } } })).status).toBe(400);

		const me = await browser();
		expect((await call(stub, "/push/subscribe", { subscription: me.subscription })).body).toEqual({ devices: 1 });
		expect((await call(stub, "/push/subscribe", { subscription: me.subscription })).body).toEqual({ devices: 1 });
		expect((await call(stub, "/push/test", {})).body).toEqual({ sent: 1, dropped: 0, failed: 0 });
		expect(pushed[0].endpoint).toBe(me.subscription.endpoint);
		expect(pushed[0].headers.get("content-encoding")).toBe("aes128gcm");
		expect(JSON.parse(await decrypt(pushed[0].body, me))).toMatchObject({ title: "PiTerm", tag: "test" });

		status = 410;
		expect((await call(stub, "/push/test", {})).body).toEqual({ sent: 0, dropped: 1, failed: 0 });
		expect((await call(stub, "/push")).body.devices).toBe(0);
	});

	it("pushes what GitHub says needs the user (not a merge), and answers only while no app is viewing", async () => {
		const stub = agent("push-events");
		const me = await browser();
		await call(stub, "/push/subscribe", { subscription: me.subscription });

		const listener = stub as unknown as { githubNotice(n: GitHubNotice, id: string): Promise<void> };
		// A merge is Today's news, not a push.
		await listener.githubNotice({ repo: "azs06/pi-term", branch: "pi/x", title: "PR #1 merged", text: "Your PR was merged.", url: "https://github.com/azs06/pi-term/pull/1", closed: true, merged: true }, "d0");
		const notice: GitHubNotice = { repo: "azs06/pi-term", branch: "pi/x", title: "CI failed: tests", text: "tests failed on pi/x.", url: "https://github.com/azs06/pi-term/actions/runs/1", ci: { key: "azs06/pi-term|pi/x|tests", failed: true } };
		await listener.githubNotice(notice, "d1");
		await until(() => pushed.length === 1);
		expect(JSON.parse(await decrypt(pushed[0].body, me))).toMatchObject({ title: "CI failed: tests", body: "tests failed on pi/x.", url: "/#today" });

		main.setResponses([fauxAssistantMessage("Paris.")]);
		const { body } = await call(stub, "/submit", { text: "Capital of France?" });
		await stub.fetch(`https://agent/wait?submission=${body.submissionId}`);
		await until(() => pushed.length === 2);
		expect(JSON.parse(await decrypt(pushed[1].body, me))).toMatchObject({ title: "PiTerm answered", body: "Paris.", tag: "answer" });

		// With the app on screen (a socket from before devices counts as viewing), the answer is there already.
		const run = runInDurableObject as unknown as (stub: DurableObjectStub, fn: (instance: any, state: DurableObjectState) => unknown) => Promise<unknown>;
		await run(stub, (_instance, state) => {
			const [, server] = Object.values(new WebSocketPair());
			state.acceptWebSocket(server, ["client"]);
		});
		main.setResponses([fauxAssistantMessage("Berlin.")]);
		const again = await call(stub, "/submit", { text: "Capital of Germany?" });
		await stub.fetch(`https://agent/wait?submission=${again.body.submissionId}`);
		await new Promise((resolve) => setTimeout(resolve, 200));
		expect(pushed).toHaveLength(2);
	});

	it("pushes a thread's answer when no app watches the thread, with a link to it, and not when one does", async () => {
		const stub = agent("push-thread");
		const me = await browser();
		await call(stub, "/push/subscribe", { subscription: me.subscription });
		const thread = (await call(stub, "/conversations", { kind: "thread" })).body.id as number;
		// An app open on the main chat doesn't see the thread's answer.
		const run = runInDurableObject as unknown as (stub: DurableObjectStub, fn: (instance: any, state: DurableObjectState) => unknown) => Promise<unknown>;
		await run(stub, (_instance, state) => {
			const [, server] = Object.values(new WebSocketPair());
			state.acceptWebSocket(server, ["client"]);
		});
		main.setResponses([fauxAssistantMessage("Madrid.")]);
		const { body } = await call(stub, `/submit?conversation=${thread}`, { text: "Capital of Spain?" });
		await stub.fetch(`https://agent/wait?submission=${body.submissionId}`);
		await until(() => pushed.length === 1);
		expect(JSON.parse(await decrypt(pushed[0].body, me))).toMatchObject({ title: "PiTerm answered", body: "Madrid.", tag: `c${thread}:answer`, url: `/#c/${thread}` });

		// With an app open on the thread, the answer is on screen already.
		await run(stub, (_instance, state) => {
			const [, server] = Object.values(new WebSocketPair());
			state.acceptWebSocket(server, ["client"]);
			server.serializeAttachment({ focus: thread });
		});
		main.setResponses([fauxAssistantMessage("Lisbon.")]);
		const again = await call(stub, `/submit?conversation=${thread}`, { text: "Capital of Portugal?" });
		await stub.fetch(`https://agent/wait?submission=${again.body.submissionId}`);
		await new Promise((resolve) => setTimeout(resolve, 200));
		expect(pushed).toHaveLength(1);
	});

	it("pushes a thread's answer from a run that ended before its watcher opened", async () => {
		const stub = agent("push-thread-fast");
		const me = await browser();
		await call(stub, "/push/subscribe", { subscription: me.subscription });
		const thread = (await call(stub, "/conversations", { kind: "thread" })).body.id as number;
		// The run is over by the time its thread is followed.
		const run = runInDurableObject as unknown as (stub: DurableObjectStub, fn: (instance: any, state: DurableObjectState) => unknown) => Promise<unknown>;
		await run(stub, (instance) => {
			const submitted = instance.submitted.bind(instance);
			instance.submitted = async (id: number) => {
				await instance.harness.waitForIdle(BACKGROUND_CONTEXT);
				return submitted(id);
			};
		});
		main.setResponses([fauxAssistantMessage("Oslo.")]);
		await call(stub, `/submit?conversation=${thread}`, { text: "Capital of Norway?" });
		await until(() => pushed.length === 1);
		expect(pushed).toHaveLength(1);
		expect(JSON.parse(await decrypt(pushed[0].body, me))).toMatchObject({ title: "PiTerm answered", body: "Oslo.", tag: `c${thread}:answer`, url: `/#c/${thread}` });
	});

	it("pushes an answer when no open app watches its conversation, even with one open on another", async () => {
		const stub = agent("push-focus");
		const me = await browser();
		await call(stub, "/push/subscribe", { subscription: me.subscription });
		// An app open on another chat doesn't see the main chat's answer.
		const run = runInDurableObject as unknown as (stub: DurableObjectStub, fn: (instance: any, state: DurableObjectState) => unknown) => Promise<unknown>;
		await run(stub, (_instance, state) => {
			const [, server] = Object.values(new WebSocketPair());
			state.acceptWebSocket(server, ["client"]);
			server.serializeAttachment({ focus: 7 });
		});
		main.setResponses([fauxAssistantMessage("Rome.")]);
		const { body } = await call(stub, "/submit", { text: "Capital of Italy?" });
		await stub.fetch(`https://agent/wait?submission=${body.submissionId}`);
		await until(() => pushed.length === 1);
		expect(JSON.parse(await decrypt(pushed[0].body, me))).toMatchObject({ title: "PiTerm answered", body: "Rome.", tag: "answer", url: "/" });
	});

	/** A client socket of the app's, with the frames it got. */
	async function openClient(stub: DurableObjectStub) {
		const response = await stub.fetch("https://agent/client", { headers: { upgrade: "websocket" } });
		const socket = response.webSocket!;
		socket.accept();
		const received: ServerToClient[] = [];
		socket.addEventListener("message", (event) => {
			received.push(JSON.parse(event.data as string) as ServerToClient);
		});
		return { socket, received, send: (message: unknown) => socket.send(JSON.stringify(message)) };
	}
	const agentBody = { name: "Reddit scout", purpose: "Find app ideas", model: { provider: "faux", modelId: "tools" }, extensions: [] };

	it("pushes an agent's answer with its name and a link to its chat, unless the user is viewing it", async () => {
		const stub = agent("push-agent");
		const me = await browser();
		await call(stub, "/push/subscribe", { subscription: me.subscription });
		const made = (await call(stub, "/agents", agentBody)).body as { conversationId: number };
		const chat = made.conversationId;
		// An app open on the main chat isn't looking at the agent.
		const run = runInDurableObject as unknown as (stub: DurableObjectStub, fn: (instance: any, state: DurableObjectState) => unknown) => Promise<unknown>;
		await run(stub, (_instance, state) => {
			const [, server] = Object.values(new WebSocketPair());
			state.acceptWebSocket(server, ["client"]);
		});
		main.setResponses([fauxAssistantMessage("Three ideas today.")]);
		const { body } = await call(stub, `/submit?conversation=${chat}`, { text: "Anything new?" });
		await stub.fetch(`https://agent/wait?submission=${body.submissionId}`);
		await until(() => pushed.length === 1);
		expect(JSON.parse(await decrypt(pushed[0].body, me))).toMatchObject({ title: "Reddit scout", body: "Three ideas today.", tag: `c${chat}:answer`, url: `/#c/${chat}` });

		// Viewing it (an app's socket watches it): the answer is on screen already.
		expect(await run(stub, (instance) => instance.clients.viewing(chat))).toBe(false);
		await run(stub, (_instance, state) => {
			const [, server] = Object.values(new WebSocketPair());
			state.acceptWebSocket(server, ["client"]);
			server.serializeAttachment({ focus: chat });
		});
		expect(await run(stub, (instance) => instance.clients.viewing(chat))).toBe(true);
		main.setResponses([fauxAssistantMessage("Nothing since.")]);
		const again = await call(stub, `/submit?conversation=${chat}`, { text: "And now?" });
		await stub.fetch(`https://agent/wait?submission=${again.body.submissionId}`);
		await new Promise((resolve) => setTimeout(resolve, 200));
		expect(pushed).toHaveLength(1);
	});

	it("keeps the newest entry the user saw in each chat, for every device's unread, and drops it with the chat", async () => {
		const stub = agent("push-seen");
		const made = (await call(stub, "/agents", agentBody)).body as { id: string; conversationId: number };
		const chat = made.conversationId;
		main.setResponses([fauxAssistantMessage("Hello.")]);
		const { body } = await call(stub, `/submit?conversation=${chat}`, { text: "Hi" });
		await stub.fetch(`https://agent/wait?submission=${body.submissionId}`);
		// The main chat has entries too, for a marker of its own.
		main.setResponses([fauxAssistantMessage("Hello there.")]);
		const inMain = await call(stub, "/submit", { text: "Hi" });
		await stub.fetch(`https://agent/wait?submission=${inMain.body.submissionId}`);
		const phone = await openClient(stub);
		const laptop = await openClient(stub);
		const rowOf = (frames: ServerToClient[]) => {
			const lists = frames.filter((f): f is Extract<ServerToClient, { type: "summaries" }> => f.type === "summaries");
			return lists.at(-1)?.list.find((r) => r.id === chat);
		};
		await until(() => rowOf(laptop.received)?.last !== undefined);
		const last = rowOf(laptop.received)!.last!.entryId;
		const mainLast = (laptop.received.filter((f) => f.type === "summaries").at(-1) as any).list[0].last.entryId as number;
		expect(rowOf(laptop.received)?.seen).toBeUndefined();

		// The phone showed it: the laptop is told, so it counts nothing there as unread.
		phone.send({ type: "seen", conversationId: chat, entryId: last, requestId: "s1" });
		await until(() => rowOf(laptop.received)?.seen === last);
		expect(rowOf(laptop.received)?.seen).toBe(last);
		expect(phone.received).toContainEqual({ type: "ack", conversationId: chat, requestId: "s1" });
		// An older marker (a slow device) doesn't move it back; the main chat keeps one too.
		phone.send({ type: "seen", conversationId: chat, entryId: last - 1, requestId: "s2" });
		phone.send({ type: "seen", conversationId: 1, entryId: mainLast - 1, requestId: "s3" });
		await until(() => phone.received.some((f) => f.type === "ack" && f.requestId === "s3"));
		const run = runInDurableObject as unknown as (stub: DurableObjectStub, fn: (instance: any, state: DurableObjectState) => unknown) => Promise<unknown>;
		expect(await run(stub, (instance) => [instance.conversations.seen(chat), instance.conversations.seen(1)])).toEqual([last, mainLast - 1]);
		await until(() => rowOf(laptop.received) !== undefined && (laptop.received.filter((f) => f.type === "summaries").at(-1) as any).list[0].seen === mainLast - 1);

		// Nothing is kept for a chat the user doesn't have, or with no entry id.
		phone.send({ type: "seen", conversationId: 999, entryId: 1, requestId: "s4" });
		phone.send({ type: "seen", conversationId: chat, entryId: "x", requestId: "s5" });
		await until(() => phone.received.filter((f) => f.type === "error").length === 2);
		expect(phone.received.filter((f) => f.type === "error").map((f) => (f as { requestId?: string }).requestId)).toEqual(["s4", "s5"]);

		// The marker goes with the chat: deleted, the purge at the next start removes its key.
		phone.socket.close();
		laptop.socket.close();
		expect((await stub.fetch(`https://agent/agents/${made.id}`, { method: "DELETE" })).status).toBe(200);
		expect(await run(stub, (_instance, state) => state.storage.kv.get(`seen:${chat}`))).toBe(last);
		await abortAllDurableObjects();
		const restarted = agent("push-seen");
		expect((await call(restarted, "/agents")).body.agents).toEqual([]);
		expect(await run(restarted, (_instance, state) => [state.storage.kv.get(`seen:${chat}`), state.storage.kv.get("seen:1")])).toEqual([undefined, mainLast - 1]);
	});

	it("takes a marker past a chat's newest entry as that entry, and mends one kept past it, by the next marker or the next start", async () => {
		const stub = agent("push-seen-range");
		const made = (await call(stub, "/agents", agentBody)).body as { id: string; conversationId: number };
		const chat = made.conversationId;
		main.setResponses([fauxAssistantMessage("Hello.")]);
		const first = await call(stub, `/submit?conversation=${chat}`, { text: "Hi" });
		await stub.fetch(`https://agent/wait?submission=${first.body.submissionId}`);
		const run = runInDurableObject as unknown as (stub: DurableObjectStub, fn: (instance: any, state: DurableObjectState) => unknown) => Promise<unknown>;
		const newest = async () => (await run(stub, async (instance) => (await (await instance.harness.conversation(chat, BACKGROUND_CONTEXT)).entries({}, 1, undefined, BACKGROUND_CONTEXT)).items[0].id)) as number;
		const phone = await openClient(stub);
		const rowOf = (frames: ServerToClient[]) => {
			const lists = frames.filter((f): f is Extract<ServerToClient, { type: "summaries" }> => f.type === "summaries");
			return lists.at(-1)?.list.find((r) => r.id === chat);
		};

		// A marker far past the chat's entries is kept as its newest entry: no device can mark replies yet to come.
		phone.send({ type: "seen", conversationId: chat, entryId: Number.MAX_SAFE_INTEGER, requestId: "s1" });
		await until(() => phone.received.some((f) => f.type === "ack" && f.requestId === "s1"));
		const before = await newest();
		expect(await run(stub, (instance) => instance.conversations.seen(chat))).toBe(before);

		// One kept past them (stored before markers were checked) counts as none: an ordinary marker replaces it.
		await run(stub, (_instance, state) => state.storage.kv.put(`seen:${chat}`, Number.MAX_SAFE_INTEGER));
		phone.send({ type: "seen", conversationId: chat, entryId: before - 1, requestId: "s2" });
		await until(() => phone.received.some((f) => f.type === "ack" && f.requestId === "s2"));
		expect(await run(stub, (instance) => instance.conversations.seen(chat))).toBe(before - 1);

		// And the next start lowers one to the chat's newest entry: a reply after that is unread again. One on a chat with
		// nothing in it yet goes, so that chat's first reply is unread too.
		const empty = ((await call(stub, "/agents", { ...agentBody, name: "Empty one" })).body as { conversationId: number }).conversationId;
		phone.socket.close();
		await run(stub, (_instance, state) => {
			state.storage.kv.put(`seen:${chat}`, Number.MAX_SAFE_INTEGER);
			state.storage.kv.put(`seen:${empty}`, Number.MAX_SAFE_INTEGER);
			state.storage.kv.delete("seen-checked");
		});
		await abortAllDurableObjects();
		const restarted = agent("push-seen-range");
		const laptop = await openClient(restarted);
		expect(await run(restarted, (instance) => instance.conversations.seen(chat))).toBe(before);
		expect(await run(restarted, (_instance, state) => state.storage.kv.get(`seen:${empty}`))).toBeUndefined();
		main.setResponses([fauxAssistantMessage("Again.")]);
		const second = await call(restarted, `/submit?conversation=${chat}`, { text: "More" });
		await restarted.fetch(`https://agent/wait?submission=${second.body.submissionId}`);
		await until(() => (rowOf(laptop.received)?.last?.entryId ?? 0) > before);
		expect(rowOf(laptop.received)?.seen).toBe(before);
		expect(rowOf(laptop.received)!.last!.entryId).toBeGreaterThan(before);
	});
});
