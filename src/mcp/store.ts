/**
 * Connectors the user adds in the app's Settings (beside the ones in the MCP_SERVERS var): each server's name and URL,
 * and its credential encrypted (AES-GCM, keyed by the CONNECTORS_KEY Worker secret and bound to the server's name:
 * src/plugins/vault.ts), so the object's storage alone never holds a usable token. Only the app's routes change this list, never the agent: a
 * connector is a URL the agent may send data to.
 */

import { OneTime, type Sealed, Vault } from "../plugins/vault.ts";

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

/**
 * An OAuth client the user made themselves (Google gives apps no way to register): kept sealed with the connector, also
 * while it is signed out, so signing in again needs no retyping. `scope` overrides what the sign-in asks for.
 */
export type ManualClient = {
	readonly clientId: string;
	readonly clientSecret?: string;
	readonly scope?: string;
	/** The token endpoint the client was first used at: its secret is never sent to another (set by the sign-in, not the user). */
	readonly tokenEndpoint?: string;
};

export type StoredConnector = {
	readonly name: string;
	readonly url: string;
	readonly addedAt: number;
	/** Counts changes of URL or credential, so a cached client of an older revision is not reused. */
	readonly revision: number;
	readonly secret?: Sealed;
	/** What `secret` holds, so the app can show it without decrypting. */
	readonly credential?: ConnectorSecret["kind"];
	/** The user's own OAuth client (a `ManualClient`), sealed under `client:<name>`. */
	readonly client?: Sealed;
	/** Its sign-in ran out (the refresh token was refused): the user must sign in again. */
	readonly signInNeeded?: boolean;
};

const LIST_KEY = "connectors";
const PENDING_KEY = "connector-sign-ins";
/** How long a sign-in may take, from leaving the app to coming back. */
export const SIGN_IN_MS = 15 * 60_000;
export const MAX_CONNECTORS = 20;
export const MAX_TOKEN_CHARS = 8_000;

const clientLabel = (name: string) => `client:${name}`;

export class Connectors {
	private readonly vault: Vault;
	/** Sign-ins the user started and hasn't finished: what the callback needs, under its one-time `state`. */
	private readonly pending: OneTime;

	constructor(
		private readonly kv: SyncKvStorage,
		/** The CONNECTORS_KEY secret: any long random string. Unset, servers can be added only without a credential. */
		keyMaterial: string | undefined,
	) {
		this.vault = new Vault("pi-term connectors", keyMaterial);
		this.pending = new OneTime(kv, PENDING_KEY, this.vault, SIGN_IN_MS);
	}

	/** Whether credentials can be stored (the CONNECTORS_KEY secret is set). */
	get canStoreSecrets(): boolean {
		return this.vault.canSeal;
	}

	list(): StoredConnector[] {
		return this.kv.get<StoredConnector[]>(LIST_KEY) ?? [];
	}

	get(name: string): StoredConnector | undefined {
		return this.list().find((c) => c.name === name);
	}

	async add(name: string, url: string, secret: ConnectorSecret | undefined, now = Date.now(), client?: ManualClient): Promise<StoredConnector> {
		// Sealed first, then the list read and written with no wait between, so a change meanwhile isn't overwritten.
		const sealed = secret && (await this.seal(name, secret));
		const sealedClient = client && (await this.vault.seal(clientLabel(name), client));
		const list = this.list();
		if (list.some((c) => c.name === name)) throw new Error(`a connector named ${name} already exists`);
		if (list.length >= MAX_CONNECTORS) throw new Error(`at most ${MAX_CONNECTORS} connectors`);
		const connector: StoredConnector = { name, url, addedAt: now, revision: 1, ...(secret && sealed && { secret: sealed, credential: secret.kind }), ...(sealedClient && { client: sealedClient }) };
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
	putPending(state: string, data: unknown, now = Date.now()): Promise<void> {
		return this.pending.put(state, data, now);
	}

	/** Take a started sign-in by its `state`: once only, and only while it is fresh. */
	takePending<T>(state: string, now = Date.now()): Promise<T | undefined> {
		return this.pending.take<T>(state, now);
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
		return sealed === undefined ? undefined : ((await this.vault.open(name, sealed)) as ConnectorSecret | undefined);
	}

	/** The user's own OAuth client for the connector, decrypted; undefined when it has none. */
	async manualClient(name: string): Promise<ManualClient | undefined> {
		const sealed = this.get(name)?.client;
		return sealed === undefined ? undefined : ((await this.vault.open(clientLabel(name), sealed)) as ManualClient | undefined);
	}

	private seal(name: string, secret: ConnectorSecret): Promise<Sealed> {
		return this.vault.seal(name, secret);
	}
}
