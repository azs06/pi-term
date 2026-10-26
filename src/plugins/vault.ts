/**
 * Secrets sealed for storage: AES-GCM under a key derived from the CONNECTORS_KEY Worker secret, each value bound to a
 * label (a connector's name, a sign-in's state), so the object's storage alone never holds a usable token and a sealed
 * value opens only under the label it was sealed with. Each use derives its own key from a domain, so values sealed for
 * one use can't be opened as another's.
 */

/** A sealed value as stored: its random IV and the ciphertext with its tag, both base64. */
export type Sealed = { readonly iv: string; readonly data: string };

const encoder = new TextEncoder();

function toBase64(bytes: Uint8Array): string {
	let text = "";
	for (const byte of bytes) text += String.fromCharCode(byte);
	return btoa(text);
}

function fromBase64(text: string): Uint8Array<ArrayBuffer> {
	return Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
}

export class Vault {
	private key: Promise<CryptoKey> | undefined;

	constructor(
		/** What the key is for (the connectors' is "pi-term connectors"): part of its derivation, never to change once used. */
		private readonly domain: string,
		/** The CONNECTORS_KEY secret: any long random string. Unset, nothing can be sealed, and nothing opens. */
		private readonly keyMaterial: string | undefined,
	) {}

	/** Whether values can be sealed (the CONNECTORS_KEY secret is set). */
	get canSeal(): boolean {
		return Boolean(this.keyMaterial);
	}

	/** Encrypt `value` (as JSON), bound to `label`: it opens only under the same label. */
	async seal(label: string, value: unknown): Promise<Sealed> {
		if (!this.keyMaterial) throw new Error("credentials need the CONNECTORS_KEY secret");
		const iv = crypto.getRandomValues(new Uint8Array(12));
		const data = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: encoder.encode(label) }, await this.cryptoKey(), encoder.encode(JSON.stringify(value)));
		return { iv: toBase64(iv), data: toBase64(new Uint8Array(data)) };
	}

	/** The value sealed under `label`; undefined when it doesn't open (another label, or the key is gone or changed). */
	async open(label: string, sealed: Sealed): Promise<unknown> {
		if (!this.keyMaterial) return undefined;
		try {
			const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: fromBase64(sealed.iv), additionalData: encoder.encode(label) }, await this.cryptoKey(), fromBase64(sealed.data));
			return JSON.parse(new TextDecoder().decode(plain));
		} catch {
			return undefined;
		}
	}

	private cryptoKey(): Promise<CryptoKey> {
		this.key ??= crypto.subtle
			.digest("SHA-256", encoder.encode(`${this.domain}\n${this.keyMaterial}`))
			.then((raw) => crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]));
		return this.key;
	}
}

/** One value kept by `OneTime`: when, and the value sealed under its key. */
type Kept = { readonly state: string; readonly at: number; readonly sealed: Sealed };

/**
 * Values kept under a one-time key (a sign-in's `state`) until taken, once, while fresh: sealed, since what a sign-in
 * keeps for its callback may hold a client secret or a PKCE verifier. The last ten are kept; older ones are dropped.
 */
export class OneTime {
	constructor(
		private readonly kv: SyncKvStorage,
		/** The storage key of the list. */
		private readonly key: string,
		private readonly vault: Vault,
		/** How long a value may wait to be taken. */
		private readonly ttlMs: number,
	) {}

	async put(state: string, data: unknown, now = Date.now()): Promise<void> {
		const sealed = await this.vault.seal(`sign-in ${state}`, data);
		// Read after the wait, so two kept together don't drop each other.
		const kept = (this.kv.get<Kept[]>(this.key) ?? []).filter((each) => now - each.at < this.ttlMs).slice(-9);
		this.kv.put(this.key, [...kept, { state, at: now, sealed }]);
	}

	/** The value kept under `state`: once only, and only while it is fresh. */
	async take<T>(state: string, now = Date.now()): Promise<T | undefined> {
		const all = this.kv.get<Kept[]>(this.key) ?? [];
		const found = all.find((each) => each.state === state);
		if (found === undefined) return undefined;
		this.kv.put(
			this.key,
			all.filter((each) => each !== found && now - each.at < this.ttlMs),
		);
		if (now - found.at >= this.ttlMs) return undefined;
		return (await this.vault.open(`sign-in ${state}`, found.sealed)) as T | undefined;
	}
}
