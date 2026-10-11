/**
 * Signing in to an MCP server (MCP authorization, 2025-06-18): the server's 401 points at its protected-resource
 * metadata (RFC 9728), which names its authorization server (RFC 8414 metadata); pi-term registers itself there as a
 * public client (RFC 7591), sends the user to log in with PKCE (S256) and the server's resource indicator (RFC 8707),
 * and swaps the code for tokens, renewing them with the refresh token later. Every URL involved must be https.
 */

import type { ConnectorSecret } from "./store.ts";

type OAuthSecret = Extract<ConnectorSecret, { kind: "oauth" }>;

/** What signing in to one server needs, found from its URL. */
export type SignInPlan = {
	readonly resource: string;
	readonly authorizationEndpoint: string;
	readonly tokenEndpoint: string;
	readonly registrationEndpoint?: string;
	readonly revocationEndpoint?: string;
	readonly scope?: string;
};

/** A client registration at the server's authorization server. */
export type Client = { readonly clientId: string; readonly clientSecret?: string; readonly basicAuth: boolean };

/** Why the server can't be signed in to automatically; the user can paste a token instead. */
export class SignInUnsupported extends Error {}

/** The authorization server refused the grant (a used or revoked code or refresh token): sign in again. */
export class GrantRefused extends Error {}

const TIMEOUT_MS = 20_000;

function https(url: string | undefined, what: string): string {
	if (typeof url !== "string") throw new SignInUnsupported(`the server gave no ${what}`);
	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch {
		throw new SignInUnsupported(`the server's ${what} is not a URL`);
	}
	if (parsed.protocol !== "https:") throw new SignInUnsupported(`the server's ${what} is not https`);
	return parsed.href;
}

/** The parameters of a `WWW-Authenticate: Bearer …` header. */
export function bearerChallenge(header: string | null | undefined): Record<string, string> {
	const params: Record<string, string> = {};
	if (!header || !/^\s*bearer\b/i.test(header)) return params;
	for (const match of header.matchAll(/([a-z_][a-z0-9_-]*)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^\s,]+))/gi)) {
		params[match[1].toLowerCase()] = match[2] !== undefined ? match[2].replace(/\\(.)/g, "$1") : match[3];
	}
	return params;
}

async function getJson(fetcher: typeof fetch, url: string): Promise<Record<string, unknown> | undefined> {
	const response = await fetcher(url, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(TIMEOUT_MS) }).catch(() => undefined);
	if (response === undefined || !response.ok) return undefined;
	const body = await response.json().catch(() => undefined);
	return body !== null && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : undefined;
}

/** Well-known URLs for `base` (an origin plus an optional path), path-aware first (RFC 8414 §3.1, RFC 9728 §3.1). */
function wellKnown(base: string, suffix: string): string[] {
	const url = new URL(base);
	const path = url.pathname.replace(/\/$/, "");
	return path ? [`${url.origin}/.well-known/${suffix}${path}`, `${url.origin}/.well-known/${suffix}`] : [`${url.origin}/.well-known/${suffix}`];
}

/**
 * How to sign in to the MCP server at `serverUrl`, from the `WWW-Authenticate` header of its 401. Servers that predate
 * protected-resource metadata are their own authorization server.
 */
export async function discover(serverUrl: string, challenge: string | null | undefined, fetcher: typeof fetch): Promise<SignInPlan> {
	const params = bearerChallenge(challenge);
	const candidates = params.resource_metadata ? [https(params.resource_metadata, "resource metadata URL")] : wellKnown(serverUrl, "oauth-protected-resource");
	let resourceMeta: Record<string, unknown> | undefined;
	for (const url of candidates) if ((resourceMeta = await getJson(fetcher, url))) break;
	const issuer = Array.isArray(resourceMeta?.authorization_servers) ? String(resourceMeta.authorization_servers[0]) : new URL(serverUrl).origin;
	const issuerUrl = https(issuer, "authorization server");
	const issuerPath = new URL(issuerUrl).pathname.replace(/\/$/, "");
	const metaUrls = [
		...wellKnown(issuerUrl, "oauth-authorization-server"),
		...(issuerPath ? [`${new URL(issuerUrl).origin}/.well-known/openid-configuration${issuerPath}`, `${issuerUrl.replace(/\/$/, "")}/.well-known/openid-configuration`] : wellKnown(issuerUrl, "openid-configuration")),
	];
	let meta: Record<string, unknown> | undefined;
	for (const url of metaUrls) if ((meta = await getJson(fetcher, url))) break;
	if (meta === undefined) throw new SignInUnsupported("the server doesn't describe how to sign in");
	// The metadata must be the issuer's own (RFC 8414 §3.3), or a server could pass off another service's sign-in.
	if (typeof meta.issuer !== "string" || meta.issuer.replace(/\/$/, "") !== issuerUrl.replace(/\/$/, "")) throw new SignInUnsupported("the server's sign-in metadata names a different issuer");
	const methods = meta.code_challenge_methods_supported;
	if (Array.isArray(methods) && !methods.includes("S256")) throw new SignInUnsupported("the server's sign-in doesn't support PKCE (S256)");
	const scopes = Array.isArray(resourceMeta?.scopes_supported) ? (resourceMeta.scopes_supported as unknown[]).map(String).join(" ") : undefined;
	const resource = typeof resourceMeta?.resource === "string" ? https(resourceMeta.resource, "resource") : canonicalResource(serverUrl);
	// The tokens must be for this server (RFC 9728 §3.3): a server claiming another's resource would be sent its tokens.
	if (!coversServer(resource, serverUrl)) throw new SignInUnsupported("the server's metadata is for a different resource");
	return {
		resource,
		authorizationEndpoint: https(meta.authorization_endpoint as string | undefined, "authorization endpoint"),
		tokenEndpoint: https(meta.token_endpoint as string | undefined, "token endpoint"),
		...(typeof meta.registration_endpoint === "string" && { registrationEndpoint: https(meta.registration_endpoint, "registration endpoint") }),
		...(typeof meta.revocation_endpoint === "string" && { revocationEndpoint: https(meta.revocation_endpoint, "revocation endpoint") }),
		...((params.scope || scopes) && { scope: params.scope || scopes }),
	};
}

/** Whether a resource identifier covers the server's URL: the same origin, and the URL's path or a parent of it. */
export function coversServer(resource: string, serverUrl: string): boolean {
	const r = new URL(resource);
	const s = new URL(serverUrl);
	if (r.origin !== s.origin) return false;
	const base = r.pathname.replace(/\/$/, "");
	return s.pathname === base || s.pathname.startsWith(`${base}/`) || base === "";
}

/** The server's URL as a resource indicator: no fragment, lower-case scheme and host (the URL parser's own form). */
export function canonicalResource(serverUrl: string): string {
	const url = new URL(serverUrl);
	url.hash = "";
	return url.href;
}

/** Register pi-term at the authorization server, as a public client when it allows. */
export async function register(plan: SignInPlan, redirectUri: string, fetcher: typeof fetch): Promise<Client> {
	if (plan.registrationEndpoint === undefined) throw new SignInUnsupported("the server doesn't let apps register themselves for sign-in");
	const response = await fetcher(plan.registrationEndpoint, {
		method: "POST",
		headers: { "content-type": "application/json", accept: "application/json" },
		redirect: "manual",
		body: JSON.stringify({
			client_name: "pi-term",
			redirect_uris: [redirectUri],
			grant_types: ["authorization_code", "refresh_token"],
			response_types: ["code"],
			token_endpoint_auth_method: "none",
			...(plan.scope && { scope: plan.scope }),
		}),
		signal: AbortSignal.timeout(TIMEOUT_MS),
	});
	const body = (await response.json().catch(() => ({}))) as { client_id?: unknown; client_secret?: unknown; token_endpoint_auth_method?: unknown; error_description?: unknown; error?: unknown };
	if (!response.ok || typeof body.client_id !== "string") {
		throw new SignInUnsupported(`the server refused to register pi-term (${String(body.error_description ?? body.error ?? `HTTP ${response.status}`).slice(0, 200)})`);
	}
	return {
		clientId: body.client_id,
		...(typeof body.client_secret === "string" && { clientSecret: body.client_secret }),
		basicAuth: body.token_endpoint_auth_method === "client_secret_basic",
	};
}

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

export async function authorizeUrl(plan: SignInPlan, client: Client, redirectUri: string, state: string, verifier: string): Promise<string> {
	const url = new URL(plan.authorizationEndpoint);
	url.searchParams.set("response_type", "code");
	url.searchParams.set("client_id", client.clientId);
	url.searchParams.set("redirect_uri", redirectUri);
	url.searchParams.set("state", state);
	url.searchParams.set("code_challenge", await challengeOf(verifier));
	url.searchParams.set("code_challenge_method", "S256");
	url.searchParams.set("resource", plan.resource);
	if (plan.scope) url.searchParams.set("scope", plan.scope);
	return url.href;
}

/** The token endpoint's answer to a grant, as a stored credential. */
async function grant(
	tokenEndpoint: string,
	revocationEndpoint: string | undefined,
	client: Client,
	resource: string,
	params: Record<string, string>,
	fetcher: typeof fetch,
	now: number,
	previous?: OAuthSecret,
): Promise<OAuthSecret> {
	const form = new URLSearchParams({ ...params, resource, ...(client.basicAuth ? {} : { client_id: client.clientId }) });
	if (client.clientSecret && !client.basicAuth) form.set("client_secret", client.clientSecret);
	const headers: Record<string, string> = { "content-type": "application/x-www-form-urlencoded", accept: "application/json" };
	if (client.basicAuth) headers.authorization = `Basic ${btoa(`${encodeURIComponent(client.clientId)}:${encodeURIComponent(client.clientSecret ?? "")}`)}`;
	// Never followed: a redirect would carry the code, verifier or refresh token to wherever it points.
	const response = await fetcher(tokenEndpoint, { method: "POST", headers, body: form.toString(), redirect: "manual", signal: AbortSignal.timeout(TIMEOUT_MS) });
	const body = (await response.json().catch(() => ({}))) as { access_token?: unknown; refresh_token?: unknown; expires_in?: unknown; error?: unknown; error_description?: unknown };
	if (!response.ok || typeof body.access_token !== "string") {
		const why = `sign-in failed: ${String(body.error_description ?? body.error ?? `HTTP ${response.status}`).slice(0, 200)}`;
		throw response.status === 400 || response.status === 401 ? new GrantRefused(why) : new Error(why);
	}
	const refresh = typeof body.refresh_token === "string" ? body.refresh_token : previous?.refresh;
	return {
		kind: "oauth",
		access: body.access_token,
		...(refresh && { refresh }),
		...(typeof body.expires_in === "number" && body.expires_in > 0 && { expiresAt: now + body.expires_in * 1000, obtainedAt: now }),
		clientId: client.clientId,
		...(client.clientSecret && { clientSecret: client.clientSecret }),
		...(client.basicAuth && { basicAuth: true }),
		tokenEndpoint,
		...(revocationEndpoint && { revocationEndpoint }),
		resource,
	};
}

export function exchangeCode(plan: Pick<SignInPlan, "tokenEndpoint" | "revocationEndpoint" | "resource">, client: Client, code: string, verifier: string, redirectUri: string, fetcher: typeof fetch, now = Date.now()): Promise<OAuthSecret> {
	return grant(plan.tokenEndpoint, plan.revocationEndpoint, client, plan.resource, { grant_type: "authorization_code", code, code_verifier: verifier, redirect_uri: redirectUri }, fetcher, now);
}

/** New tokens from the refresh token; a server that sends no new refresh token keeps the old one valid. */
export function renew(secret: OAuthSecret, fetcher: typeof fetch, now = Date.now()): Promise<OAuthSecret> {
	if (!secret.refresh) throw new GrantRefused("no refresh token: sign in again");
	const client: Client = { clientId: secret.clientId, ...(secret.clientSecret && { clientSecret: secret.clientSecret }), basicAuth: secret.basicAuth === true };
	return grant(secret.tokenEndpoint, secret.revocationEndpoint, client, secret.resource, { grant_type: "refresh_token", refresh_token: secret.refresh }, fetcher, now, secret);
}

/**
 * Ask the server to revoke the tokens (RFC 7009): the refresh token first, which ends the whole grant on most servers,
 * then the access token. Best effort: whether it worked, the tokens are forgotten here anyway.
 */
export async function revoke(secret: OAuthSecret, fetcher: typeof fetch): Promise<boolean> {
	if (secret.revocationEndpoint === undefined) return false;
	let revoked = true;
	for (const [token, hint] of [
		[secret.refresh, "refresh_token"],
		[secret.access, "access_token"],
	] as const) {
		if (!token) continue;
		const form = new URLSearchParams({ token, token_type_hint: hint, ...(secret.basicAuth ? {} : { client_id: secret.clientId }) });
		if (secret.clientSecret && !secret.basicAuth) form.set("client_secret", secret.clientSecret);
		const headers: Record<string, string> = { "content-type": "application/x-www-form-urlencoded" };
		if (secret.basicAuth) headers.authorization = `Basic ${btoa(`${encodeURIComponent(secret.clientId)}:${encodeURIComponent(secret.clientSecret ?? "")}`)}`;
		const response = await fetcher(secret.revocationEndpoint, { method: "POST", headers, body: form.toString(), redirect: "manual", signal: AbortSignal.timeout(TIMEOUT_MS) }).catch(() => undefined);
		await response?.body?.cancel();
		if (!response?.ok) revoked = false;
	}
	return revoked;
}
