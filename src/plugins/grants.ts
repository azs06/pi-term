import { accessNow, authorizeUrl, GrantRefused, grant, type OAuthClient, randomToken, refreshTokens, revokeTokens, type Tokens, TokenTurns } from "./broker.ts";
import type { AuthSpec, Plugin, SecretRef } from "./types.ts";
import { OneTime, type Sealed, Vault } from "./vault.ts";

/**
 * Each plugin's sign-in, kept in this Durable Object's storage: OAuth 2 tokens, and secret settings (an API key, an app's
 * client secret), sealed under the CONNECTORS_KEY secret and bound to the plugin (`plugin:<id>`), so a sealed value
 * can't be moved to another plugin or opened as a connector's. In the open only what Settings shows: whether it is
 * connected, as which account, and the grant's generation, which every sign-in and sign-out moves on, so whatever was
 * approved under one sign-in can be held to it.
 *
 * Tokens are read, renewed, saved and dropped one turn at a time per plugin (`TokenTurns`): a refresh token may be good
 * for one use only (X rotates them), so nobody may read the tokens while a renewal is replacing them. When a renewal
 * fails for any reason but a refusal, the token in hand is used until it expires; a refused renewal asks for a sign-in,
 * and so does a 401 to a token whose renewal fails, for a server that rotates refresh tokens: the new refresh token
 * may have been lost after the server spent the old one, and only a new sign-in mends that.
 */

/** What a plugin's sign-in keeps in the open: never a credential. */
export type GrantRecord = {
	/** Moves on at every sign-in and sign-out (an account checked and found changed, too). */
	readonly generation: number;
	/** Signed in (OAuth 2) or connected (an API key), now. */
	readonly connected: boolean;
	/** When it was signed in or connected. */
	readonly at?: number;
	/** The signed-in account, as the plugin's `status` named it: `id` fills `{me}` in its endpoints. */
	readonly account?: { readonly id?: string; readonly handle?: string };
	/** The sign-in ran out or was refused: the user signs in again. */
	readonly signInNeeded?: boolean;
	/** The sign-in asked for the write scopes too. */
	readonly writes?: boolean;
	/** What `status` said last, when it wasn't ok, or gave a sunset. */
	readonly problem?: { readonly reason?: string; readonly sunset?: string };
};

/** The secret settings set, sealed together; `set` names them, so Settings can say which are set without opening them. */
type StoredSecrets = { readonly set: readonly string[]; readonly sealed: Sealed };

/**
 * A sign-in the user started, kept sealed until their browser comes back. `client`: a hash of the app's keys it was
 * started with, so one that comes back after they were changed isn't kept under the new ones.
 */
export type PendingPluginSignIn = { readonly plugin: string; readonly verifier: string; readonly redirectUri: string; readonly generation: number; readonly writes: boolean; readonly client?: string };

/** How long a sign-in may take, from leaving the app to coming back. */
export const PLUGIN_SIGN_IN_MS = 15 * 60_000;
/** Longest secret setting kept. */
export const MAX_SECRET_CHARS = 8_000;

const NONE: GrantRecord = { generation: 0, connected: false };

export type PluginGrantsDeps = {
	readonly kv: SyncKvStorage;
	/** The CONNECTORS_KEY secret; unset, nothing secret can be kept, so only plugins that need no credential work. */
	readonly keyMaterial: string | undefined;
	/** Requests to authorization servers (the token and revocation endpoints). */
	readonly fetch: typeof fetch;
	/** A Worker secret by name. */
	readonly env: (name: string) => string | undefined;
	/**
	 * The grant moved on to a new generation (signed in, signed out, or another account found): whatever was approved
	 * under the old one is dropped (src/approvals/approvals.ts `dropPlugin`).
	 */
	readonly changed?: (plugin: Plugin) => void;
	readonly now?: () => number;
};

export class PluginGrants {
	private readonly vault: Vault;
	private readonly pending: OneTime;
	private readonly turns = new TokenTurns();

	constructor(private readonly deps: PluginGrantsDeps) {
		this.vault = new Vault("pi-term plugins", deps.keyMaterial);
		this.pending = new OneTime(deps.kv, "plugin-sign-ins", this.vault, PLUGIN_SIGN_IN_MS);
	}

	private now(): number {
		return this.deps.now?.() ?? Date.now();
	}

	/** Whether secrets can be kept (the CONNECTORS_KEY secret is set). */
	get canSeal(): boolean {
		return this.vault.canSeal;
	}

	/** The plugin's sign-in as Settings shows it. */
	record(plugin: Plugin): GrantRecord {
		return this.deps.kv.get<GrantRecord>(`plugin:${plugin.id}:grant`) ?? NONE;
	}

	private change(plugin: Plugin, change: (record: GrantRecord) => GrantRecord): GrantRecord {
		const before = this.record(plugin);
		const next = change(before);
		this.deps.kv.put(`plugin:${plugin.id}:grant`, next);
		if (next.generation !== before.generation) this.deps.changed?.(plugin);
		return next;
	}

	/** Whether its kind of sign-in is one the host has: none, an API key, or OAuth 2. */
	static supported(auth: AuthSpec): boolean {
		return auth.kind === "none" || auth.kind === "api-key" || auth.kind === "oauth2";
	}

	/** Whether it can be used now: it needs nothing, or it is connected (signed in, or its API key checked). */
	ready(plugin: Plugin): boolean {
		if (plugin.auth.kind === "none") return true;
		if (!PluginGrants.supported(plugin.auth)) return false;
		return this.record(plugin).connected;
	}

	/** The signed-in account's own id, which `{me}` in the plugin's endpoints matches. */
	me(plugin: Plugin): string | undefined {
		const record = this.record(plugin);
		return record.connected ? record.account?.id : undefined;
	}

	/** The names of the plugin's secret settings that are set. */
	secretsSet(plugin: Plugin): readonly string[] {
		return this.deps.kv.get<StoredSecrets>(`plugin:${plugin.id}:secrets`)?.set ?? [];
	}

	private async secretSettings(plugin: Plugin): Promise<Record<string, string>> {
		const stored = this.deps.kv.get<StoredSecrets>(`plugin:${plugin.id}:secrets`);
		if (stored === undefined) return {};
		return ((await this.vault.open(`plugin:${plugin.id}:settings`, stored.sealed)) as Record<string, string> | undefined) ?? {};
	}

	/** Set secret settings (a string), or clear them (null). */
	async setSecrets(plugin: Plugin, changes: Readonly<Record<string, string | null>>): Promise<void> {
		if (Object.keys(changes).length === 0) return;
		if (!this.canSeal) throw new Error("secret settings need the CONNECTORS_KEY secret");
		const values = await this.secretSettings(plugin);
		for (const [key, value] of Object.entries(changes)) {
			if (value === null) delete values[key];
			else values[key] = value;
		}
		const key = `plugin:${plugin.id}:secrets`;
		if (Object.keys(values).length === 0) this.deps.kv.delete(key);
		else this.deps.kv.put(key, { set: Object.keys(values).sort(), sealed: await this.vault.seal(`plugin:${plugin.id}:settings`, values) } satisfies StoredSecrets);
	}

	/**
	 * Set or clear secret settings its sign-in reads (an app's keys), only while it isn't connected, one turn at a time
	 * with keeping a sign-in: one started with the keys before is refused when it comes back (`saveSignIn`).
	 */
	setSignInSecrets(plugin: Plugin, changes: Readonly<Record<string, string | null>>): Promise<void> {
		return this.turns.take(plugin.id, async () => {
			if (this.record(plugin).connected) fail(`sign out of ${plugin.displayName} first`);
			await this.setSecrets(plugin, changes);
		});
	}

	/**
	 * A secret the plugin's auth names: a Worker secret, or a secret setting, or the Worker secret when it is set and
	 * else the setting; undefined when it isn't set.
	 */
	async secret(plugin: Plugin, ref: SecretRef): Promise<string | undefined> {
		const fromEnv = "env" in ref ? this.deps.env(ref.env) || undefined : undefined;
		if (fromEnv !== undefined || !("setting" in ref)) return fromEnv;
		return (await this.secretSettings(plugin))[ref.setting] || undefined;
	}

	/** Whether a secret the plugin's auth names is set as a Worker secret (which wins over its setting). */
	fromEnv(ref: SecretRef): boolean {
		return "env" in ref && Boolean(this.deps.env(ref.env));
	}

	/**
	 * Connected with an API key, checked: its secret settings (`secrets`, those the check used) kept, onto the grant the
	 * check began from, unchanged since (not connected or disconnected meanwhile). The generation moves on.
	 */
	connect(plugin: Plugin, generation: number, secrets: Readonly<Record<string, string | null>>, account: GrantRecord["account"] | undefined, problem?: GrantRecord["problem"]): Promise<GrantRecord> {
		return this.turns.take(plugin.id, async () => {
			if (this.record(plugin).generation !== generation) throw new Error(`${plugin.displayName} was connected or disconnected meanwhile: start again`);
			await this.setSecrets(plugin, secrets);
			return this.change(plugin, (record) => ({ generation: record.generation + 1, connected: true, at: this.now(), ...(account && { account }), ...(problem && { problem }) }));
		});
	}

	/**
	 * What `status` says now, of a connected plugin, checked from `generation` (else it is someone else's sign-in, and
	 * this is dropped): an account found changed is a new grant (its generation moves on).
	 */
	checked(plugin: Plugin, generation: number, account: GrantRecord["account"] | undefined, problem: GrantRecord["problem"] | undefined): GrantRecord {
		return this.change(plugin, (record) => {
			if (!record.connected || record.generation !== generation) return record;
			const changed = account?.id !== undefined && record.account?.id !== undefined && account.id !== record.account.id;
			const { problem: _, account: __, ...rest } = record;
			return { ...rest, generation: record.generation + (changed ? 1 : 0), ...((account ?? record.account) && { account: account ?? record.account }), ...(problem && { problem }) };
		});
	}

	private oauth(plugin: Plugin): Extract<AuthSpec, { kind: "oauth2" }> {
		if (plugin.auth.kind !== "oauth2") throw new Error(`${plugin.displayName} doesn't sign in with OAuth 2`);
		return plugin.auth;
	}

	private async client(plugin: Plugin): Promise<OAuthClient> {
		const auth = this.oauth(plugin);
		const clientId = (await this.secret(plugin, auth.clientId)) ?? fail(`${plugin.displayName} has no client id: ${whereSet(plugin, auth.clientId)}`);
		const clientSecret = auth.clientSecret === undefined ? undefined : await this.secret(plugin, auth.clientSecret);
		if (auth.clientSecret !== undefined && clientSecret === undefined) fail(`${plugin.displayName} has no client secret: ${whereSet(plugin, auth.clientSecret)}`);
		return { clientId, ...(clientSecret && { clientSecret }), basicAuth: auth.clientAuth === "basic" };
	}

	/** Begin signing in: keep what the callback needs under a one-time state, and answer the page to open. */
	async startSignIn(plugin: Plugin, redirectUri: string, writes: boolean): Promise<string> {
		const auth = this.oauth(plugin);
		if (!this.canSeal) throw new Error("signing in needs the CONNECTORS_KEY secret, to keep the tokens encrypted");
		const client = await this.client(plugin);
		const state = randomToken();
		const verifier = randomToken();
		await this.pending.put(state, { plugin: plugin.id, verifier, redirectUri, generation: this.record(plugin).generation, writes, client: await clientHash(client) } satisfies PendingPluginSignIn, this.now());
		const scope = [...auth.scopes.read, ...(writes ? auth.scopes.write : [])].join(" ");
		const page = new URL(await authorizeUrl(auth.authorizeUrl, client.clientId, redirectUri, state, verifier, { ...(scope && { scope }), ...auth.extraAuthorize }));
		if (!auth.pkce) {
			page.searchParams.delete("code_challenge");
			page.searchParams.delete("code_challenge_method");
		}
		return page.href;
	}

	/** Take a started sign-in by its state: once, while fresh. */
	takeSignIn(state: string): Promise<PendingPluginSignIn | undefined> {
		return this.pending.take<PendingPluginSignIn>(state, this.now());
	}

	/** Swap the code the user came back with for tokens (in the callback's own request: some servers allow 30 s). */
	async exchange(plugin: Plugin, pending: PendingPluginSignIn, code: string): Promise<Tokens> {
		const auth = this.oauth(plugin);
		const params = { grant_type: "authorization_code", code, redirect_uri: pending.redirectUri, ...(auth.pkce && { code_verifier: pending.verifier }) };
		return grant(auth.tokenUrl, await this.client(plugin), params, this.deps.fetch, this.now());
	}

	/**
	 * Keep a finished sign-in's tokens: only onto the grant it was started from, unchanged since (not signed in or out
	 * meanwhile). The generation moves on.
	 */
	saveSignIn(plugin: Plugin, pending: PendingPluginSignIn, tokens: Tokens, account: GrantRecord["account"] | undefined, problem?: GrantRecord["problem"]): Promise<GrantRecord> {
		return this.turns.take(plugin.id, async () => {
			if (this.record(plugin).generation !== pending.generation) throw new Error(`${plugin.displayName} was signed in or out meanwhile: start again`);
			// Tokens are its app's: renewing and revoking them need the keys they were issued to.
			if (pending.client !== undefined && pending.client !== (await clientHash(await this.client(plugin).catch(() => undefined)))) throw new Error(`${plugin.displayName}'s app keys were changed meanwhile: start again`);
			const sealed = await this.vault.seal(`plugin:${plugin.id}`, tokens);
			if (this.record(plugin).generation !== pending.generation) throw new Error(`${plugin.displayName} was signed in or out meanwhile: start again`);
			this.deps.kv.put(`plugin:${plugin.id}:secret`, sealed);
			return this.change(plugin, (record) => ({ generation: record.generation + 1, connected: true, at: this.now(), writes: pending.writes, ...(account && { account }), ...(problem && { problem }) }));
		});
	}

	private async tokens(plugin: Plugin): Promise<Tokens | undefined> {
		const sealed = this.deps.kv.get<Sealed>(`plugin:${plugin.id}:secret`);
		return sealed === undefined ? undefined : ((await this.vault.open(`plugin:${plugin.id}`, sealed)) as Tokens | undefined);
	}

	private renewal(plugin: Plugin, generation: number) {
		const auth = this.oauth(plugin);
		return {
			what: `plugin ${plugin.id}`,
			renew: async (tokens: Tokens) => refreshTokens(auth.tokenUrl, await this.client(plugin), tokens.refresh ?? fail("no refresh token: sign in again", GrantRefused), this.deps.fetch, this.now()),
			// Signed out, or signed in afresh, meanwhile: these tokens are not wanted.
			save: async (renewed: Tokens) => {
				if (this.record(plugin).generation !== generation || !this.record(plugin).connected) return false;
				this.deps.kv.put(`plugin:${plugin.id}:secret`, await this.vault.seal(`plugin:${plugin.id}`, renewed));
				return true;
			},
			refusedGrant: () => this.markSignInNeeded(plugin, generation),
		};
	}

	private markSignInNeeded(plugin: Plugin, generation: number): void {
		this.change(plugin, (record) => (record.generation === generation && record.connected ? { ...record, signInNeeded: true } : record));
	}

	/**
	 * The access token to send now: renewed when it is about to expire. Once a sign-in is needed, the token in hand is
	 * used until it expires, and none after.
	 */
	accessToken(plugin: Plugin): Promise<string | undefined> {
		return this.turns.take(plugin.id, async () => {
			const record = this.record(plugin);
			if (!record.connected) return undefined;
			const tokens = await this.tokens(plugin);
			if (tokens === undefined) return undefined;
			if (record.signInNeeded) return tokens.expiresAt === undefined || tokens.expiresAt > this.now() ? tokens.access : undefined;
			return accessNow(tokens, undefined, this.renewal(plugin, record.generation));
		});
	}

	/**
	 * The server answered 401 to `sent`: renew, unless another caller has since. A refused renewal asks for a sign-in;
	 * so does any failed one for a server that rotates refresh tokens (a lost rotation would otherwise pass for a
	 * working sign-in until the token expires).
	 */
	unauthorized(plugin: Plugin, sent: string): Promise<void> {
		return this.turns.take(plugin.id, async () => {
			const record = this.record(plugin);
			if (!record.connected || record.signInNeeded) return;
			const tokens = await this.tokens(plugin);
			if (tokens === undefined || tokens.access !== sent) return;
			const now = await accessNow(tokens, sent, this.renewal(plugin, record.generation));
			if ((now === undefined || now === sent) && this.oauth(plugin).rotatingRefresh) this.markSignInNeeded(plugin, record.generation);
		});
	}

	/**
	 * Sign out, or disconnect an API key: what it kept is forgotten here first (a failed revocation can't leave it
	 * usable by pi-term), then the server is asked to revoke the tokens, best effort. The generation moves on. Whether
	 * the revocation went through, when there was one to ask.
	 */
	signOut(plugin: Plugin): Promise<boolean | undefined> {
		return this.turns.take(plugin.id, async () => {
			const tokens = plugin.auth.kind === "oauth2" ? await this.tokens(plugin) : undefined;
			this.deps.kv.delete(`plugin:${plugin.id}:secret`);
			if (plugin.auth.kind === "api-key") {
				const own = Object.values(plugin.auth.fields).flatMap((ref) => ("setting" in ref ? [ref.setting] : []));
				await this.setSecrets(plugin, Object.fromEntries(own.map((key) => [key, null]))).catch(() => undefined);
			}
			this.change(plugin, (record) => ({ generation: record.generation + 1, connected: false }));
			if (plugin.auth.kind !== "oauth2" || plugin.auth.revokeUrl === undefined || tokens === undefined) return undefined;
			const client = await this.client(plugin).catch(() => undefined);
			return client === undefined ? false : await revokeTokens(plugin.auth.revokeUrl, client, tokens, this.deps.fetch).catch(() => false);
		});
	}
}

/** A hash of an app's keys (its client id and secret), to tell whether they changed; never the keys. */
async function clientHash(client: OAuthClient | undefined): Promise<string> {
	if (client === undefined) return "";
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify([client.clientId, client.clientSecret ?? ""])));
	return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** Where the user sets a secret its auth names: in Settings when it may be pasted there, else as a Worker secret. */
function whereSet(plugin: Plugin, ref: SecretRef): string {
	return "setting" in ref ? `paste it under Settings → Connectors → ${plugin.displayName}` : `set the ${ref.env} secret`;
}

function fail(why: string, kind: new (message: string) => Error = Error): never {
	throw new kind(why);
}
