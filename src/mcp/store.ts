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
			/** When `access` was issued, so renewal can start a fair share of its lifetime early. */
			readonly obtainedAt?: number;
			readonly clientId: string;
			readonly clientSecret?: string;
			/** The client authenticates at the token endpoint with HTTP Basic rather than in the form. */
			readonly basicAuth?: boolean;
			readonly tokenEndpoint: string;
			/** Where to revoke the tokens on signing out (RFC 7009), if the server has one. */
			readonly revocationEndpoint?: string;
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
	/** What `secret` holds, so the app can show it without decrypting. */
	readonly credential?: ConnectorSecret["kind"];
	/** Its sign-in ran out (the refresh token was refused): the user must sign in again. */
	readonly signInNeeded?: boolean;
};

/** A sign-in the user started and hasn't finished: what the callback needs, sealed, under its one-time `state`. */
type Pending = { readonly state: string; readonly at: number; readonly sealed: { readonly iv: string; readonly data: string } };

const LIST_KEY = "connectors";
const PENDING_KEY = "connector-sign-ins";
/** How long a sign-in may take, from leaving the app to coming back. */
export const SIGN_IN_MS = 15 * 60_000;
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
		// Sealed first, then the list read and written with no wait between, so a change meanwhile isn't overwritten.
		const sealed = secret && (await this.seal(name, secret));
		const list = this.list();
		if (list.some((c) => c.name === name)) throw new Error(`a connector named ${name} already exists`);
		if (list.length >= MAX_CONNECTORS) throw new Error(`at most ${MAX_CONNECTORS} connectors`);
		const connector: StoredConnector = { name, url, addedAt: now, revision: 1, ...(secret && sealed && { secret: sealed, credential: secret.kind }) };
		this.kv.put(LIST_KEY, [...list, connector]);
		return connector;
	}

	/**
	 * Replace a connector's credential: a new token or a new sign-in (a new revision: clients made for the old one are
	 * dropped), or OAuth tokens `renewed` from those of `revision` (the MCP session carries on). Renewed tokens are not
	 * saved (false) when the connector changed meanwhile: signed out, or signed in afresh.
	 */
	async setSecret(name: string, secret: ConnectorSecret, renewed?: { revision: number }, signedInFrom?: { addedAt: number; revision: number }): Promise<boolean> {
		const sealed = await this.seal(name, secret);
		const list = this.list();
		const current = list.find((c) => c.name === name);
		if (current === undefined) throw new Error(`no connector named ${name}`);
		if (renewed !== undefined && (current.revision !== renewed.revision || current.secret === undefined)) return false;
		// A sign-in saves only onto the connector it was started for, unchanged since (not signed out or replaced).
		if (signedInFrom !== undefined && (current.addedAt !== signedInFrom.addedAt || current.revision !== signedInFrom.revision)) return false;
		this.kv.put(
			LIST_KEY,
			list.map((c) => {
				if (c.name !== name) return c;
				const { signInNeeded: _, ...rest } = c;
				return { ...rest, revision: renewed ? c.revision : c.revision + 1, secret: sealed, credential: secret.kind };
			}),
		);
		return true;
	}

	/**
	 * Forget a connector's credential (signing out): the connector stays, with its tool choices, and asks for a sign-in.
	 * A new revision, so no client keeps a session made with the old tokens.
	 */
	clearSecret(name: string): void {
		this.kv.put(
			LIST_KEY,
			this.list().map((c) => {
				if (c.name !== name) return c;
				const { secret: _secret, signInNeeded: _needed, ...rest } = c;
				return { ...rest, revision: c.revision + 1 };
			}),
		);
	}

	/** Mark that the connector's sign-in ran out, so the app asks the user to sign in again. */
	markSignInNeeded(name: string): void {
		this.kv.put(
			LIST_KEY,
			this.list().map((c) => (c.name === name ? { ...c, signInNeeded: true } : c)),
		);
	}

	/** Keep a started sign-in under its `state` (sealed: it may hold a client secret) until the user comes back. */
	async putPending(state: string, data: unknown, now = Date.now()): Promise<void> {
		const kept = (this.kv.get<Pending[]>(PENDING_KEY) ?? []).filter((p) => now - p.at < SIGN_IN_MS).slice(-9);
		this.kv.put(PENDING_KEY, [...kept, { state, at: now, sealed: await this.sealWith(`sign-in ${state}`, data) }]);
	}

	/** Take a started sign-in by its `state`: once only, and only while it is fresh. */
	async takePending<T>(state: string, now = Date.now()): Promise<T | undefined> {
		const all = this.kv.get<Pending[]>(PENDING_KEY) ?? [];
		const found = all.find((p) => p.state === state);
		if (found === undefined) return undefined;
		this.kv.put(
			PENDING_KEY,
			all.filter((p) => p !== found && now - p.at < SIGN_IN_MS),
		);
		if (now - found.at >= SIGN_IN_MS) return undefined;
		return (await this.openWith(`sign-in ${state}`, found.sealed)) as T | undefined;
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
		return sealed === undefined ? undefined : ((await this.openWith(name, sealed)) as ConnectorSecret | undefined);
	}

	private seal(name: string, secret: ConnectorSecret): Promise<{ iv: string; data: string }> {
		return this.sealWith(name, secret);
	}

	/** Encrypt `value`, bound to `label` (a connector's name): it opens only under the same label. */
	private async sealWith(label: string, value: unknown): Promise<{ iv: string; data: string }> {
		if (!this.keyMaterial) throw new Error("credentials need the CONNECTORS_KEY secret");
		const iv = crypto.getRandomValues(new Uint8Array(12));
		const data = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: encoder.encode(label) }, await this.cryptoKey(), encoder.encode(JSON.stringify(value)));
		return { iv: toBase64(iv), data: toBase64(new Uint8Array(data)) };
	}

	private async openWith(label: string, sealed: { iv: string; data: string }): Promise<unknown> {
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
			.digest("SHA-256", encoder.encode(`pi-term connectors\n${this.keyMaterial}`))
			.then((raw) => crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]));
		return this.key;
	}
}
