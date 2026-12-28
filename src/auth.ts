/**
 * Client authentication. Cloudflare Access sits in front of the Worker and injects a signed JWT
 * (`Cf-Access-Jwt-Assertion`) into every request it lets through. We verify that JWT here too, so a path that reached
 * the Worker without passing Access (a misconfigured app, a preview URL) is still refused.
 *
 * Until Access is configured (ACCESS_TEAM_DOMAIN and ACCESS_AUD unset) the legacy bearer token applies instead.
 */

export type AccessConfig = {
	/** e.g. `myteam.cloudflareaccess.com` */
	readonly teamDomain: string;
	/** The Access application's audience tag. */
	readonly aud: string;
};

export type Identity = { readonly kind: "user"; readonly email: string } | { readonly kind: "service"; readonly name: string } | { readonly kind: "bearer" } | CliIdentity;
/** A CLI login's request (src/cli-auth.ts): which login it presents. The AgentDO checks its token, and allows it only what /cli has. */
export type CliIdentity = { readonly kind: "cli"; readonly tokenId: string };

type Jwk = JsonWebKey & { kid?: string };
export type JwksFetcher = (url: string) => Promise<{ keys: Jwk[] }>;

const LEEWAY_SECONDS = 60;
/** Unknown key ids refetch the key set, at most this often, so a stream of forged tokens cannot hammer it. */
const JWKS_REFRESH_MS = 60_000;

const defaultFetcher: JwksFetcher = async (url) => {
	const response = await fetch(url);
	if (!response.ok) throw new Error(`fetching Access keys failed: ${response.status}`);
	return (await response.json()) as { keys: Jwk[] };
};

type KeyCache = { keys: Map<string, CryptoKey>; fetchedAt: number };
const caches = new Map<string, KeyCache>();

function base64UrlDecode(text: string): Uint8Array {
	const padded = text.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(text.length / 4) * 4, "=");
	const binary = atob(padded);
	const bytes = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
	return bytes;
}

function decodeJson(segment: string): Record<string, unknown> {
	return JSON.parse(new TextDecoder().decode(base64UrlDecode(segment)));
}

async function signingKey(teamDomain: string, kid: string, fetcher: JwksFetcher): Promise<CryptoKey | undefined> {
	let cache = caches.get(teamDomain);
	if (cache?.keys.has(kid)) return cache.keys.get(kid);
	if (cache !== undefined && Date.now() - cache.fetchedAt < JWKS_REFRESH_MS) return undefined;
	const { keys } = await fetcher(`https://${teamDomain}/cdn-cgi/access/certs`);
	cache = { keys: new Map(), fetchedAt: Date.now() };
	for (const jwk of keys) {
		if (jwk.kid === undefined || jwk.kty !== "RSA") continue;
		const key = await crypto.subtle.importKey("jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
		cache.keys.set(jwk.kid, key);
	}
	caches.set(teamDomain, cache);
	return cache.keys.get(kid);
}

export async function verifyAccessJwt(
	token: string,
	config: AccessConfig,
	fetcher: JwksFetcher = defaultFetcher,
): Promise<{ ok: true; identity: Identity } | { ok: false; reason: string }> {
	const parts = token.split(".");
	if (parts.length !== 3) return { ok: false, reason: "malformed token" };
	let header: Record<string, unknown>;
	let payload: Record<string, unknown>;
	try {
		header = decodeJson(parts[0]);
		payload = decodeJson(parts[1]);
	} catch {
		return { ok: false, reason: "malformed token" };
	}
	if (header.alg !== "RS256" || typeof header.kid !== "string") return { ok: false, reason: "unsupported token" };

	const key = await signingKey(config.teamDomain, header.kid, fetcher);
	if (key === undefined) return { ok: false, reason: "unknown signing key" };
	const signed = new TextEncoder().encode(`${parts[0]}.${parts[1]}`);
	const valid = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, base64UrlDecode(parts[2]), signed);
	if (!valid) return { ok: false, reason: "bad signature" };

	const now = Math.floor(Date.now() / 1000);
	const audiences = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
	if (!audiences.includes(config.aud)) return { ok: false, reason: "wrong audience" };
	if (payload.iss !== `https://${config.teamDomain}`) return { ok: false, reason: "wrong issuer" };
	if (typeof payload.exp !== "number" || payload.exp + LEEWAY_SECONDS < now) return { ok: false, reason: "expired" };
	if (typeof payload.nbf === "number" && payload.nbf - LEEWAY_SECONDS > now) return { ok: false, reason: "not yet valid" };

	if (typeof payload.email === "string" && payload.email !== "") return { ok: true, identity: { kind: "user", email: payload.email } };
	if (typeof payload.common_name === "string") return { ok: true, identity: { kind: "service", name: payload.common_name } };
	return { ok: false, reason: "token names no user or service" };
}

const encoder = new TextEncoder();

function constantTimeEqual(a: string, b: string): boolean {
	const given = encoder.encode(a);
	const expected = encoder.encode(b);
	return given.byteLength === expected.byteLength && crypto.subtle.timingSafeEqual(given, expected);
}

/** The subprotocol a browser offers to carry the bearer token, since browser WebSockets cannot set headers. */
export const BEARER_SUBPROTOCOL_PREFIX = "bearer.";

function bearerMatches(request: Request, token: string): boolean {
	if (constantTimeEqual(request.headers.get("authorization") ?? "", `Bearer ${token}`)) return true;
	const offered = (request.headers.get("sec-websocket-protocol") ?? "").split(",").map((p) => p.trim());
	return offered.some((p) => p.startsWith(BEARER_SUBPROTOCOL_PREFIX) && constantTimeEqual(p.slice(BEARER_SUBPROTOCOL_PREFIX.length), token));
}

export type AuthEnv = {
	readonly ACCESS_TEAM_DOMAIN?: string;
	readonly ACCESS_AUD?: string;
	readonly PI_TERM_TOKEN?: string;
};

export function accessConfigured(env: AuthEnv): boolean {
	return Boolean(env.ACCESS_TEAM_DOMAIN && env.ACCESS_AUD);
}

/** Fails closed when neither Access nor a bearer token is configured. */
export async function authorizeClient(request: Request, env: AuthEnv, fetcher?: JwksFetcher): Promise<Identity | undefined> {
	if (accessConfigured(env)) {
		const token = request.headers.get("cf-access-jwt-assertion");
		if (token === null) return undefined;
		const result = await verifyAccessJwt(token, { teamDomain: env.ACCESS_TEAM_DOMAIN!, aud: env.ACCESS_AUD! }, fetcher);
		return result.ok ? result.identity : undefined;
	}
	if (env.PI_TERM_TOKEN && bearerMatches(request, env.PI_TERM_TOKEN)) return { kind: "bearer" };
	return undefined;
}

/**
 * Whether a page of another origin opened this WebSocket. No CORS check guards one, and a browser sends the Access cookie
 * (SameSite=Lax) with one from any page of the same site, such as an app the agent published on the apps host. A browser
 * always says the page's Origin; `pt` and other programs send none.
 */
export function otherOrigin(request: Request): boolean {
	const origin = request.headers.get("origin");
	return origin !== null && origin !== new URL(request.url).origin;
}

export const USER_EMAIL_HEADER = "x-pi-user-email";
export const CLI_LOGIN_HEADER = "x-pi-cli-login";

/**
 * The request as the AgentDO should get it: never with a client's own USER_EMAIL_HEADER (it could claim to be anyone) or
 * CLI_LOGIN_HEADER, and with the user's Access address, or the CLI login, when that is who asks.
 */
export function forUser(request: Request, identity?: Identity): Request {
	const headers = new Headers(request.headers);
	headers.delete(USER_EMAIL_HEADER);
	headers.delete(CLI_LOGIN_HEADER);
	if (identity?.kind === "user") headers.set(USER_EMAIL_HEADER, identity.email);
	if (identity?.kind === "cli") headers.set(CLI_LOGIN_HEADER, identity.tokenId);
	return new Request(request, { headers });
}

/** Test hook: forget cached signing keys. */
export function clearAccessKeyCache(): void {
	caches.clear();
}
