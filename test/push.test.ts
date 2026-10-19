import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { beforeEach, describe, expect, it } from "vitest";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { setAgentDepsFactory } from "../src/agent-do.ts";
import type { GitHubNotice } from "../src/github/webhook.ts";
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
		expect(JSON.parse(await decrypt(pushed[0].body, me))).toMatchObject({ title: "pi-term", tag: "test" });

		status = 410;
		expect((await call(stub, "/push/test", {})).body).toEqual({ sent: 0, dropped: 1, failed: 0 });
		expect((await call(stub, "/push")).body.devices).toBe(0);
	});

	it("pushes GitHub cards, and answers only while no app is connected", async () => {
		const stub = agent("push-events");
		const me = await browser();
		await call(stub, "/push/subscribe", { subscription: me.subscription });

		const notice: GitHubNotice = { repo: "azs06/pi-term", branch: "pi/x", title: "PR merged: Fix", text: "Your PR was merged.", url: "https://github.com/azs06/pi-term/pull/1" };
		await (stub as unknown as { githubNotice(n: GitHubNotice, id: string): Promise<void> }).githubNotice(notice, "d1");
		await until(() => pushed.length === 1);
		expect(JSON.parse(await decrypt(pushed[0].body, me))).toMatchObject({ title: "PR merged: Fix", body: "Your PR was merged." });

		main.setResponses([fauxAssistantMessage("Paris.")]);
		const { body } = await call(stub, "/submit", { text: "Capital of France?" });
		await stub.fetch(`https://agent/wait?submission=${body.submissionId}`);
		await until(() => pushed.length === 2);
		expect(JSON.parse(await decrypt(pushed[1].body, me))).toMatchObject({ title: "pi-term answered", body: "Paris.", tag: "answer" });

		// With the app open, the answer is on screen already.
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
		expect(JSON.parse(await decrypt(pushed[0].body, me))).toMatchObject({ title: "pi-term answered", body: "Madrid.", tag: `c${thread}:answer`, url: `/#c/${thread}` });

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
		expect(JSON.parse(await decrypt(pushed[0].body, me))).toMatchObject({ title: "pi-term answered", body: "Oslo.", tag: `c${thread}:answer`, url: `/#c/${thread}` });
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
		expect(JSON.parse(await decrypt(pushed[0].body, me))).toMatchObject({ title: "pi-term answered", body: "Rome.", tag: "answer", url: "/" });
	});
});
