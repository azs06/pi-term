/**
 * Connectors the user adds in the app's Settings (beside the ones in the MCP_SERVERS var): each server's name and URL,
 * and its credential encrypted (AES-GCM, keyed by the CONNECTORS_KEY Worker secret and bound to the server's name), so
 * the object's storage alone never holds a usable token. Only the app's routes change this list, never the agent: a
 * connector is a URL the agent may send data to.
 */

/** A server's credential: a token the user pasted, or (from signing in) OAuth tokens and how to renew them. */
export type ConnectorSecret =
	| { readonly kind: "token"; readonly token: string }
	| {
			readonly kind: "oauth";
			readonly access: string;
			readonly refresh?: string;
			/** When `access` expires (ms since the epoch), if the server said. */
			readonly expiresAt?: number;
			readonly clientId: string;
			readonly clientSecret?: string;
			readonly tokenEndpoint: string;
			/** The MCP server's resource identifier the tokens are for (RFC 8707). */
			readonly resource: string;
	  };

export type StoredConnector = {
	readonly name: string;
	readonly url: string;
	readonly addedAt: number;
	/** Counts changes of URL or credential, so a cached client of an older revision is not reused. */
	readonly revision: number;
	readonly secret?: { readonly iv: string; readonly data: string };
};

const LIST_KEY = "connectors";
export const MAX_CONNECTORS = 20;
export const MAX_TOKEN_CHARS = 8_000;

const encoder = new TextEncoder();

function toBase64(bytes: Uint8Array): string {
	let text = "";
	for (const byte of bytes) text += String.fromCharCode(byte);
	return btoa(text);
}

function fromBase64(text: string): Uint8Array<ArrayBuffer> {
	return Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
}

export class Connectors {
	private key: Promise<CryptoKey> | undefined;

	constructor(
		private readonly kv: SyncKvStorage,
		/** The CONNECTORS_KEY secret: any long random string. Unset, servers can be added only without a credential. */
		private readonly keyMaterial: string | undefined,
	) {}

	/** Whether credentials can be stored (the CONNECTORS_KEY secret is set). */
	get canStoreSecrets(): boolean {
		return Boolean(this.keyMaterial);
	}

	list(): StoredConnector[] {
		return this.kv.get<StoredConnector[]>(LIST_KEY) ?? [];
	}

	get(name: string): StoredConnector | undefined {
		return this.list().find((c) => c.name === name);
	}

	async add(name: string, url: string, secret: ConnectorSecret | undefined, now = Date.now()): Promise<StoredConnector> {
		const list = this.list();
		if (list.some((c) => c.name === name)) throw new Error(`a connector named ${name} already exists`);
		if (list.length >= MAX_CONNECTORS) throw new Error(`at most ${MAX_CONNECTORS} connectors`);
		const connector: StoredConnector = { name, url, addedAt: now, revision: 1, ...(secret && { secret: await this.seal(name, secret) }) };
		this.kv.put(LIST_KEY, [...list, connector]);
		return connector;
	}

	/** Replace a connector's credential (a new token, or renewed OAuth tokens). */
	async setSecret(name: string, secret: ConnectorSecret): Promise<void> {
		const sealed = await this.seal(name, secret);
		const list = this.list();
		if (!list.some((c) => c.name === name)) throw new Error(`no connector named ${name}`);
		this.kv.put(
			LIST_KEY,
			list.map((c) => (c.name === name ? { ...c, revision: c.revision + 1, secret: sealed } : c)),
		);
	}

	remove(name: string): boolean {
		const list = this.list();
		const kept = list.filter((c) => c.name !== name);
		if (kept.length === list.length) return false;
		this.kv.put(LIST_KEY, kept);
		return true;
	}

	/** The connector's credential, decrypted; undefined when it has none (or the key is gone or changed). */
	async secret(name: string): Promise<ConnectorSecret | undefined> {
		const sealed = this.get(name)?.secret;
		if (sealed === undefined || !this.keyMaterial) return undefined;
		try {
			const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: fromBase64(sealed.iv), additionalData: encoder.encode(name) }, await this.cryptoKey(), fromBase64(sealed.data));
			return JSON.parse(new TextDecoder().decode(plain)) as ConnectorSecret;
		} catch {
			return undefined;
		}
	}

	private async seal(name: string, secret: ConnectorSecret): Promise<{ iv: string; data: string }> {
		if (!this.keyMaterial) throw new Error("credentials need the CONNECTORS_KEY secret");
		const iv = crypto.getRandomValues(new Uint8Array(12));
		const data = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: encoder.encode(name) }, await this.cryptoKey(), encoder.encode(JSON.stringify(secret)));
		return { iv: toBase64(iv), data: toBase64(new Uint8Array(data)) };
	}

	private cryptoKey(): Promise<CryptoKey> {
		this.key ??= crypto.subtle
			.digest("SHA-256", encoder.encode(`pi-term connectors\n${this.keyMaterial}`))
			.then((raw) => crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]));
		return this.key;
	}
}
