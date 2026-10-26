/**
 * OAuth 2 for whatever pi-term signs in to, MCP connectors among them (src/mcp/oauth.ts adds their discovery,
 * registration and resource indicators): the authorization-code grant with PKCE (S256), the refresh grant, revocation
 * (RFC 7009), and keeping a sign-in's access token current by renewing it one caller at a time.
 */

/** A client registration at an authorization server. */
export type OAuthClient = { readonly clientId: string; readonly clientSecret?: string; readonly basicAuth: boolean };

/** What a grant gives: the access token, and the refresh token and lifetime when the server sends them. */
export type Tokens = {
	readonly access: string;
	readonly refresh?: string;
	/** When `access` expires (ms since the epoch), if the server said. */
	readonly expiresAt?: number;
	/** When `access` was issued, so renewal can start a fair share of its lifetime early. */
	readonly obtainedAt?: number;
};

/**
 * The authorization server refused the grant (a used or revoked code or refresh token): sign in again. `code`: its
 * OAuth error code (`invalid_grant`, `invalid_client`), when it gave one.
 */
export class GrantRefused extends Error {
	constructor(
		message: string,
		readonly code?: string,
	) {
		super(message);
	}
}

const TIMEOUT_MS = 20_000;
/** How early tokens are renewed before they expire, at most. */
const RENEW_EARLY_MS = 60_000;

function base64Url(bytes: Uint8Array): string {
	let text = "";
	for (const byte of bytes) text += String.fromCharCode(byte);
	return btoa(text).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** A random URL-safe string with `bytes` bytes of entropy. */
export function randomToken(bytes = 32): string {
	return base64Url(crypto.getRandomValues(new Uint8Array(bytes)));
}

/** The PKCE challenge (S256) for a verifier. */
export async function challengeOf(verifier: string): Promise<string> {
	return base64Url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));
}

/**
 * Where to send the user to sign in: the authorization-code request with its PKCE challenge, then `params` (a resource
 * indicator, the scope) in order, leaving out those undefined.
 */
export async function authorizeUrl(authorizationEndpoint: string, clientId: string, redirectUri: string, state: string, verifier: string, params: Record<string, string | undefined> = {}): Promise<string> {
	const url = new URL(authorizationEndpoint);
	url.searchParams.set("response_type", "code");
	url.searchParams.set("client_id", clientId);
	url.searchParams.set("redirect_uri", redirectUri);
	url.searchParams.set("state", state);
	url.searchParams.set("code_challenge", await challengeOf(verifier));
	url.searchParams.set("code_challenge_method", "S256");
	for (const [name, value] of Object.entries(params)) if (value) url.searchParams.set(name, value);
	return url.href;
}

/** The client's credentials on a request to the authorization server: in the form, or as HTTP Basic. */
function authenticate(client: OAuthClient, form: URLSearchParams, headers: Record<string, string>): void {
	if (client.clientSecret && !client.basicAuth) form.set("client_secret", client.clientSecret);
	if (client.basicAuth) headers.authorization = `Basic ${btoa(`${encodeURIComponent(client.clientId)}:${encodeURIComponent(client.clientSecret ?? "")}`)}`;
}

/**
 * The token endpoint's answer to a grant. A server that sends no new refresh token keeps `previousRefresh` valid; one
 * that rotates them sends a new one, which replaces it.
 */
export async function grant(tokenEndpoint: string, client: OAuthClient, params: Record<string, string>, fetcher: typeof fetch, now: number, previousRefresh?: string): Promise<Tokens> {
	const form = new URLSearchParams({ ...params, ...(client.basicAuth ? {} : { client_id: client.clientId }) });
	const headers: Record<string, string> = { "content-type": "application/x-www-form-urlencoded", accept: "application/json" };
	authenticate(client, form, headers);
	// Never followed: a redirect would carry the code, verifier or refresh token to wherever it points.
	const response = await fetcher(tokenEndpoint, { method: "POST", headers, body: form.toString(), redirect: "manual", signal: AbortSignal.timeout(TIMEOUT_MS) });
	const body = (await response.json().catch(() => ({}))) as { access_token?: unknown; refresh_token?: unknown; expires_in?: unknown; error?: unknown; error_description?: unknown };
	if (!response.ok || typeof body.access_token !== "string") {
		const why = `sign-in failed: ${String(body.error_description ?? body.error ?? `HTTP ${response.status}`).slice(0, 200)}`;
		throw response.status === 400 || response.status === 401 ? new GrantRefused(why, typeof body.error === "string" ? body.error.slice(0, 64) : undefined) : new Error(why);
	}
	const refresh = typeof body.refresh_token === "string" ? body.refresh_token : previousRefresh;
	return {
		access: body.access_token,
		...(refresh && { refresh }),
		...(typeof body.expires_in === "number" && body.expires_in > 0 && { expiresAt: now + body.expires_in * 1000, obtainedAt: now }),
	};
}

/** Swap the code the user came back with for tokens; `params` adds to the request (a resource indicator). */
export function exchangeCode(tokenEndpoint: string, client: OAuthClient, code: string, verifier: string, redirectUri: string, fetcher: typeof fetch, now: number, params: Record<string, string> = {}): Promise<Tokens> {
	return grant(tokenEndpoint, client, { grant_type: "authorization_code", code, code_verifier: verifier, redirect_uri: redirectUri, ...params }, fetcher, now);
}

/** New tokens from the refresh token; `params` adds to the request (a resource indicator). */
export function refreshTokens(tokenEndpoint: string, client: OAuthClient, refresh: string, fetcher: typeof fetch, now: number, params: Record<string, string> = {}): Promise<Tokens> {
	return grant(tokenEndpoint, client, { grant_type: "refresh_token", refresh_token: refresh, ...params }, fetcher, now, refresh);
}

/**
 * Ask the server to revoke the tokens (RFC 7009): the refresh token first, which ends the whole grant on most servers,
 * then the access token. Best effort: whether it worked, the tokens are forgotten here anyway.
 */
export async function revokeTokens(revocationEndpoint: string, client: OAuthClient, tokens: Pick<Tokens, "access" | "refresh">, fetcher: typeof fetch): Promise<boolean> {
	let revoked = true;
	for (const [token, hint] of [
		[tokens.refresh, "refresh_token"],
		[tokens.access, "access_token"],
	] as const) {
		if (!token) continue;
		const form = new URLSearchParams({ token, token_type_hint: hint, ...(client.basicAuth ? {} : { client_id: client.clientId }) });
		const headers: Record<string, string> = { "content-type": "application/x-www-form-urlencoded" };
		authenticate(client, form, headers);
		const response = await fetcher(revocationEndpoint, { method: "POST", headers, body: form.toString(), redirect: "manual", signal: AbortSignal.timeout(TIMEOUT_MS) }).catch(() => undefined);
		await response?.body?.cancel();
		if (!response?.ok) revoked = false;
	}
	return revoked;
}

/**
 * Work on each sign-in's tokens one turn at a time, reading included: a refresh token may be good for one use only
 * (servers that rotate them), so nobody may read the tokens while a renewal is replacing them. Callers that queue
 * behind a renewal find its tokens when their turn comes, so callers refused together renew once between them.
 */
export class TokenTurns {
	private readonly turns = new Map<string, Promise<void>>();

	/** Run `work` once every earlier turn for `key` is over, whether it succeeded or not. */
	take<T>(key: string, work: () => Promise<T>): Promise<T> {
		const turn = (this.turns.get(key) ?? Promise.resolve()).then(work);
		this.turns.set(
			key,
			turn.then(
				() => undefined,
				() => undefined,
			),
		);
		return turn;
	}
}

/** What renewing one sign-in's tokens needs from whoever keeps them. */
export type Renewal<T extends Tokens> = {
	/** Whose tokens these are, for the log. */
	readonly what: string;
	readonly renew: (tokens: T) => Promise<T>;
	/** Keep renewed tokens; false when they are not wanted (signed out, or signed in afresh, meanwhile). */
	readonly save: (renewed: T) => Promise<boolean>;
	/** The authorization server refused the renewal: the user must sign in again. */
	readonly refusedGrant: () => void;
};

/**
 * The access token to use now, from `tokens` as stored: renewed when it is about to expire, or after the server
 * `refused` it. Call inside a turn of `TokenTurns`. When renewal fails for any other reason than a refusal, the old
 * token is the answer, and the next call tries again.
 */
export async function accessNow<T extends Tokens>(tokens: T, refused: string | undefined, renewal: Renewal<T>): Promise<string | undefined> {
	// Another caller renewed it since this one was refused: the new token is the answer.
	if (refused !== undefined && refused !== tokens.access) return tokens.access;
	// A minute early, or half the token's life for a short-lived one (else every request would renew it).
	const early = tokens.expiresAt === undefined ? 0 : Math.min(RENEW_EARLY_MS, (tokens.expiresAt - (tokens.obtainedAt ?? tokens.expiresAt - 2 * RENEW_EARLY_MS)) / 2);
	const expiring = tokens.expiresAt !== undefined && tokens.expiresAt - early < Date.now();
	if (refused === undefined && !expiring) return tokens.access;
	try {
		const renewed = await renewal.renew(tokens);
		if (!(await renewal.save(renewed))) return undefined;
		return renewed.access;
	} catch (error) {
		if (error instanceof GrantRefused) renewal.refusedGrant();
		else console.error(`renewing ${renewal.what}'s sign-in:`, error);
		return tokens.access;
	}
}
