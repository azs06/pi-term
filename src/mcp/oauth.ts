/**
 * Signing in to an MCP server (MCP authorization, 2025-06-18): the server's 401 points at its protected-resource
 * metadata (RFC 9728), which names its authorization server (RFC 8414 metadata); pi-term registers itself there as a
 * public client (RFC 7591), sends the user to log in with PKCE (S256) and the server's resource indicator (RFC 8707),
 * and swaps the code for tokens, renewing them with the refresh token later. Every URL involved must be https. The
 * grants themselves are the generic ones in src/plugins/broker.ts. A server with no registration (Google's) signs in
 * with an OAuth client the user made and pasted (`ManualClient`); Google's own quirks are in src/mcp/google.ts.
 */

import { authorizeUrl as authorizeAt, exchangeCode as exchangeAt, GrantRefused, type OAuthClient, refreshTokens, revokeTokens, type Tokens } from "../plugins/broker.ts";
import { googleScope, isGoogleEndpoint } from "./google.ts";
import type { ConnectorSecret, ManualClient } from "./store.ts";

export { challengeOf, GrantRefused, randomToken } from "../plugins/broker.ts";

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
export type Client = OAuthClient;

/** Why the server can't be signed in to automatically; the user can paste a token instead. */
export class SignInUnsupported extends Error {}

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
	const authorizationEndpoint = https(meta.authorization_endpoint as string | undefined, "authorization endpoint");
	// Google lists every scope its server knows, full access included: asking for all of them is never what's wanted.
	const scopes = Array.isArray(resourceMeta?.scopes_supported) && !isGoogleEndpoint(authorizationEndpoint) ? (resourceMeta.scopes_supported as unknown[]).map(String).join(" ") : undefined;
	const resource = typeof resourceMeta?.resource === "string" ? https(resourceMeta.resource, "resource") : canonicalResource(serverUrl);
	// The tokens must be for this server (RFC 9728 §3.3): a server claiming another's resource would be sent its tokens.
	if (!coversServer(resource, serverUrl)) throw new SignInUnsupported("the server's metadata is for a different resource");
	return {
		resource,
		authorizationEndpoint,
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

/**
 * `plan` with the scope a sign-in asks for: `requested` (the user's own), else for one of Google's servers the
 * read-oriented set pi-term knows, else what the server advertises. Google's servers pi-term has no set for are refused
 * rather than asked for everything.
 */
export function withScope(plan: SignInPlan, serverUrl: string, requested?: string): SignInPlan {
	const scope = requested?.trim() || (isGoogleEndpoint(plan.authorizationEndpoint) ? googleScope(serverUrl) : undefined) || plan.scope;
	if (!scope && isGoogleEndpoint(plan.authorizationEndpoint)) throw new SignInUnsupported("pi-term doesn't know which Google permissions that server needs");
	const { scope: _advertised, ...rest } = plan;
	return { ...rest, ...(scope && { scope }) };
}

/** The OAuth client the user made at the authorization server, for servers that don't register apps. */
export function manualClient(client: ManualClient): Client {
	return { clientId: client.clientId, ...(client.clientSecret && { clientSecret: client.clientSecret }), basicAuth: false };
}

/** Register pi-term at the authorization server, as a public client when it allows. */
export async function register(plan: SignInPlan, redirectUri: string, fetcher: typeof fetch): Promise<Client> {
	if (plan.registrationEndpoint === undefined) throw new SignInUnsupported("the server doesn't let apps register themselves for sign-in. If you can make an OAuth client there yourself, add the connector with its client ID and secret (Add connector → OAuth client), removing it first if it is already added");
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

export function authorizeUrl(plan: SignInPlan, client: Client, redirectUri: string, state: string, verifier: string): Promise<string> {
	// Google: no resource indicator, and offline access with a consent screen every time, or no refresh token comes.
	const google = isGoogleEndpoint(plan.authorizationEndpoint);
	return authorizeAt(plan.authorizationEndpoint, client.clientId, redirectUri, state, verifier, {
		...(!google && { resource: plan.resource }),
		scope: plan.scope,
		...(google && { access_type: "offline", prompt: "consent" }),
	});
}

/** Tokens from a grant as a stored credential, with what renewing and revoking them needs. */
function secretOf(tokens: Tokens, tokenEndpoint: string, revocationEndpoint: string | undefined, client: Client, resource: string): OAuthSecret {
	return {
		kind: "oauth",
		...tokens,
		clientId: client.clientId,
		...(client.clientSecret && { clientSecret: client.clientSecret }),
		...(client.basicAuth && { basicAuth: true }),
		tokenEndpoint,
		...(revocationEndpoint && { revocationEndpoint }),
		resource,
	};
}

function clientOf(secret: OAuthSecret): Client {
	return { clientId: secret.clientId, ...(secret.clientSecret && { clientSecret: secret.clientSecret }), basicAuth: secret.basicAuth === true };
}

/** The resource indicator on a token request (RFC 8707), which Google's token endpoint is not sent. */
function resourceParams(tokenEndpoint: string, resource: string): Record<string, string> {
	return isGoogleEndpoint(tokenEndpoint) ? {} : { resource };
}

export async function exchangeCode(plan: Pick<SignInPlan, "tokenEndpoint" | "revocationEndpoint" | "resource">, client: Client, code: string, verifier: string, redirectUri: string, fetcher: typeof fetch, now = Date.now()): Promise<OAuthSecret> {
	const tokens = await exchangeAt(plan.tokenEndpoint, client, code, verifier, redirectUri, fetcher, now, resourceParams(plan.tokenEndpoint, plan.resource));
	return secretOf(tokens, plan.tokenEndpoint, plan.revocationEndpoint, client, plan.resource);
}

/** New tokens from the refresh token; a server that sends no new refresh token keeps the old one valid. */
export async function renew(secret: OAuthSecret, fetcher: typeof fetch, now = Date.now()): Promise<OAuthSecret> {
	if (!secret.refresh) throw new GrantRefused("no refresh token: sign in again");
	const client = clientOf(secret);
	const tokens = await refreshTokens(secret.tokenEndpoint, client, secret.refresh, fetcher, now, resourceParams(secret.tokenEndpoint, secret.resource));
	return secretOf(tokens, secret.tokenEndpoint, secret.revocationEndpoint, client, secret.resource);
}

/**
 * Ask the server to revoke the tokens (RFC 7009): the refresh token first, which ends the whole grant on most servers,
 * then the access token. Best effort: whether it worked, the tokens are forgotten here anyway.
 */
export async function revoke(secret: OAuthSecret, fetcher: typeof fetch): Promise<boolean> {
	if (secret.revocationEndpoint === undefined) return false;
	return revokeTokens(secret.revocationEndpoint, clientOf(secret), secret, fetcher);
}
