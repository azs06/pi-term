/**
 * Web Push from a Worker with WebCrypto alone: VAPID (RFC 8292) proves who sends, and the payload is encrypted for the
 * browser (RFC 8291, aes128gcm content coding of RFC 8188), so the push service (Apple, Google, Mozilla) carries it
 * without being able to read it.
 */

/** A browser's push subscription, as `PushSubscription.toJSON()` gives it. */
export type PushSubscriptionJSON = {
	readonly endpoint: string;
	readonly keys: { readonly p256dh: string; readonly auth: string };
};

/** The sender's VAPID key pair, kept as JWKs; the public key is what the browser subscribes with. */
export type VapidKeys = { readonly publicJwk: JsonWebKey; readonly privateJwk: JsonWebKey };

const encoder = new TextEncoder();

export function b64url(bytes: Uint8Array | ArrayBuffer): string {
	const array = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
	let binary = "";
	for (const byte of array) binary += String.fromCharCode(byte);
	return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

export function fromB64url(text: string): Uint8Array<ArrayBuffer> {
	const binary = atob(text.replaceAll("-", "+").replaceAll("_", "/") + "=".repeat((4 - (text.length % 4)) % 4));
	return Uint8Array.from(binary, (c) => c.charCodeAt(0));
}

function concat(...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
	const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
	let at = 0;
	for (const part of parts) {
		out.set(part, at);
		at += part.length;
	}
	return out;
}

const P256 = { name: "ECDSA", namedCurve: "P-256" } as const;

export async function generateVapidKeys(): Promise<VapidKeys> {
	const pair = (await crypto.subtle.generateKey(P256, true, ["sign", "verify"])) as CryptoKeyPair;
	return {
		publicJwk: (await crypto.subtle.exportKey("jwk", pair.publicKey)) as JsonWebKey,
		privateJwk: (await crypto.subtle.exportKey("jwk", pair.privateKey)) as JsonWebKey,
	};
}

/** The uncompressed point (65 bytes, base64url) browsers take as `applicationServerKey`. */
export function vapidPublicKey(keys: VapidKeys): string {
	return b64url(concat(new Uint8Array([4]), fromB64url(keys.publicJwk.x!), fromB64url(keys.publicJwk.y!)));
}

/** The `Authorization` header for one push service: a JWT for its origin, signed with the VAPID key, valid 12 h. */
export async function vapidAuthorization(keys: VapidKeys, endpoint: string, subject: string, now = Date.now()): Promise<string> {
	const header = b64url(encoder.encode(JSON.stringify({ typ: "JWT", alg: "ES256" })));
	const claims = b64url(encoder.encode(JSON.stringify({ aud: new URL(endpoint).origin, exp: Math.floor(now / 1000) + 12 * 3600, sub: subject })));
	const key = await crypto.subtle.importKey("jwk", keys.privateJwk, P256, false, ["sign"]);
	// WebCrypto's ECDSA signature is r || s, the form JWS wants.
	const signature = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, encoder.encode(`${header}.${claims}`));
	return `vapid t=${header}.${claims}.${b64url(signature)}, k=${vapidPublicKey(keys)}`;
}

async function hkdf(salt: Uint8Array, ikm: Uint8Array, info: Uint8Array, length: number): Promise<Uint8Array<ArrayBuffer>> {
	const key = await crypto.subtle.importKey("raw", ikm as Uint8Array<ArrayBuffer>, "HKDF", false, ["deriveBits"]);
	const params = { name: "HKDF", hash: "SHA-256", salt: salt as Uint8Array<ArrayBuffer>, info: info as Uint8Array<ArrayBuffer> };
	return new Uint8Array(await crypto.subtle.deriveBits(params, key, length * 8));
}

/** The record size written into the header; one record holds the whole (small) payload. */
const RECORD_SIZE = 4096;

/** Encrypt a payload for one subscription (RFC 8291): a single aes128gcm record, keyed by a fresh ECDH pair. */
export async function encryptPayload(subscription: PushSubscriptionJSON, payload: Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
	const uaPublic = fromB64url(subscription.keys.p256dh);
	const authSecret = fromB64url(subscription.keys.auth);
	const ecdh = { name: "ECDH", namedCurve: "P-256" } as const;
	const local = (await crypto.subtle.generateKey(ecdh, true, ["deriveBits"])) as CryptoKeyPair;
	const asPublic = new Uint8Array((await crypto.subtle.exportKey("raw", local.publicKey)) as ArrayBuffer);
	const browserKey = await crypto.subtle.importKey("raw", uaPublic, ecdh, false, []);
	const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: browserKey } as unknown as SubtleCryptoDeriveKeyAlgorithm, local.privateKey, 256));
	const ikm = await hkdf(authSecret, shared, concat(encoder.encode("WebPush: info\0"), uaPublic, asPublic), 32);
	const salt = crypto.getRandomValues(new Uint8Array(16));
	const cek = await hkdf(salt, ikm, encoder.encode("Content-Encoding: aes128gcm\0"), 16);
	const nonce = await hkdf(salt, ikm, encoder.encode("Content-Encoding: nonce\0"), 12);
	if (payload.length + 1 + 16 > RECORD_SIZE) throw new Error("push payload too large");
	const aes = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["encrypt"]);
	// 0x02 marks the last (only) record; no padding.
	const ciphertext = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, aes, concat(payload, new Uint8Array([2]))));
	const header = new Uint8Array(16 + 4 + 1 + asPublic.length);
	header.set(salt, 0);
	new DataView(header.buffer).setUint32(16, RECORD_SIZE);
	header[20] = asPublic.length;
	header.set(asPublic, 21);
	return concat(header, ciphertext);
}

export type PushMessage = {
	readonly title: string;
	readonly body: string;
	/** Notifications with the same tag replace each other on the device. */
	readonly tag?: string;
	/** Where a tap on the notification opens the app (a path of this site). */
	readonly url?: string;
};

/** Send one encrypted push; the push service's answer tells whether the subscription is still good. */
export async function sendPush(
	subscription: PushSubscriptionJSON,
	message: PushMessage,
	keys: VapidKeys,
	subject: string,
	fetcher: typeof fetch = (input, init) => fetch(input, init),
): Promise<Response> {
	const body = await encryptPayload(subscription, encoder.encode(JSON.stringify(message)));
	return fetcher(subscription.endpoint, {
		method: "POST",
		headers: {
			authorization: await vapidAuthorization(keys, subscription.endpoint, subject),
			"content-encoding": "aes128gcm",
			"content-type": "application/octet-stream",
			// A day: a phone that is off for longer gets nothing stale.
			ttl: "86400",
			urgency: "normal",
		},
		body,
	});
}
