import { beforeEach, expect, it } from "vitest";
import { authorizeClient, clearAccessKeyCache, forUser, type JwksFetcher, USER_EMAIL_HEADER, verifyAccessJwt } from "../src/auth.ts";

const TEAM = "team.cloudflareaccess.com";
const AUD = "aud-123";
const config = { teamDomain: TEAM, aud: AUD };

const keys = (await crypto.subtle.generateKey(
	{ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
	true,
	["sign", "verify"],
)) as CryptoKeyPair;
const otherKeys = (await crypto.subtle.generateKey(
	{ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
	true,
	["sign", "verify"],
)) as CryptoKeyPair;
const publicJwk = { ...((await crypto.subtle.exportKey("jwk", keys.publicKey)) as JsonWebKey), kid: "k1" };

let fetches = 0;
const fetcher: JwksFetcher = async (url) => {
	fetches++;
	expect(url).toBe(`https://${TEAM}/cdn-cgi/access/certs`);
	return { keys: [publicJwk as JsonWebKey & { kid: string }] };
};

beforeEach(() => {
	clearAccessKeyCache();
	fetches = 0;
});

const b64url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const encodeJson = (value: unknown) => b64url(new TextEncoder().encode(JSON.stringify(value)));

async function sign(payload: Record<string, unknown>, { kid = "k1", key = keys.privateKey } = {}) {
	const now = Math.floor(Date.now() / 1000);
	const body = `${encodeJson({ alg: "RS256", kid })}.${encodeJson({ aud: [AUD], iss: `https://${TEAM}`, iat: now, exp: now + 3600, ...payload })}`;
	const signature = new Uint8Array(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(body)));
	return `${body}.${b64url(signature)}`;
}

it("accepts a valid user token and caches the key set", async () => {
	expect(await verifyAccessJwt(await sign({ email: "me@example.com" }), config, fetcher)).toEqual({
		ok: true,
		identity: { kind: "user", email: "me@example.com" },
	});
	await verifyAccessJwt(await sign({ email: "me@example.com" }), config, fetcher);
	expect(fetches).toBe(1);
});

it("accepts a service token", async () => {
	expect(await verifyAccessJwt(await sign({ email: "", common_name: "abc.access" }), config, fetcher)).toEqual({
		ok: true,
		identity: { kind: "service", name: "abc.access" },
	});
});

it.each([
	["wrong audience", { aud: ["other"] }, {}],
	["wrong issuer", { iss: "https://evil.cloudflareaccess.com" }, {}],
	["expired", { exp: Math.floor(Date.now() / 1000) - 600 }, {}],
	["bad signature", {}, { key: otherKeys.privateKey }],
	["unknown signing key", {}, { kid: "nope" }],
])("refuses a token with %s", async (reason, payload, options) => {
	const result = await verifyAccessJwt(await sign({ email: "me@example.com", ...payload }, options), config, fetcher);
	expect(result).toEqual({ ok: false, reason });
});

it("refuses garbage", async () => {
	expect(await verifyAccessJwt("not.a.jwt", config, fetcher)).toMatchObject({ ok: false });
	expect(await verifyAccessJwt("abc", config, fetcher)).toEqual({ ok: false, reason: "malformed token" });
});

it("requires the Access JWT once Access is configured, and ignores the bearer token then", async () => {
	const env = { ACCESS_TEAM_DOMAIN: TEAM, ACCESS_AUD: AUD, PI_TERM_TOKEN: "secret" };
	const bearer = new Request("https://x/", { headers: { authorization: "Bearer secret" } });
	expect(await authorizeClient(bearer, env, fetcher)).toBeUndefined();
	const viaAccess = new Request("https://x/", { headers: { "cf-access-jwt-assertion": await sign({ email: "me@example.com" }) } });
	expect(await authorizeClient(viaAccess, env, fetcher)).toEqual({ kind: "user", email: "me@example.com" });
});

it("uses the bearer token until Access is configured, and fails closed with neither", async () => {
	const bearer = new Request("https://x/", { headers: { authorization: "Bearer secret" } });
	expect(await authorizeClient(bearer, { PI_TERM_TOKEN: "secret" })).toEqual({ kind: "bearer" });
	expect(await authorizeClient(bearer, { PI_TERM_TOKEN: "other" })).toBeUndefined();
	expect(await authorizeClient(bearer, {})).toBeUndefined();
});

it("accepts the bearer token as a WebSocket subprotocol before Access is configured", async () => {
	const offered = (protocols: string) => new Request("https://x/client", { headers: { "sec-websocket-protocol": protocols } });
	expect(await authorizeClient(offered("pi-term, bearer.secret"), { PI_TERM_TOKEN: "secret" })).toEqual({ kind: "bearer" });
	expect(await authorizeClient(offered("pi-term, bearer.nope"), { PI_TERM_TOKEN: "secret" })).toBeUndefined();
	const env = { ACCESS_TEAM_DOMAIN: TEAM, ACCESS_AUD: AUD, PI_TERM_TOKEN: "secret" };
	expect(await authorizeClient(offered("pi-term, bearer.secret"), env, fetcher)).toBeUndefined();
});

it("tells the agent only the address Access vouched for", async () => {
	const claimed = new Request("https://x/submit", { method: "POST", body: "hi", headers: { [USER_EMAIL_HEADER]: "eve@example.org", authorization: "Bearer secret" } });
	expect(forUser(claimed.clone()).headers.get(USER_EMAIL_HEADER)).toBeNull();
	expect(forUser(claimed.clone(), { kind: "bearer" }).headers.get(USER_EMAIL_HEADER)).toBeNull();
	const signedIn = forUser(claimed, { kind: "user", email: "me@example.com" });
	expect(signedIn.headers.get(USER_EMAIL_HEADER)).toBe("me@example.com");
	expect(signedIn.headers.get("authorization")).toBe("Bearer secret");
	expect(await signedIn.text()).toBe("hi");
});
