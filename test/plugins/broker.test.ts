import { describe, expect, it } from "vitest";
import { accessNow, authorizeUrl, challengeOf, exchangeCode, GrantRefused, type OAuthClient, refreshTokens, type Renewal, revokeTokens, TokenTurns, type Tokens } from "../../src/plugins/broker.ts";

const TOKEN_URL = "https://auth.example/token";

type Seen = { readonly url: string; readonly form: URLSearchParams; readonly auth: string | null; readonly redirect: RequestInit["redirect"] };

/**
 * A token endpoint that rotates refresh tokens: each refresh token works once, and each grant hands out a new pair.
 * `fail` answers the next request with that status instead.
 */
function rotatingServer() {
	const seen: Seen[] = [];
	const live = new Set(["refresh-0"]);
	let issued = 0;
	const server = {
		seen,
		live,
		fail: undefined as number | undefined,
		fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
			const form = new URLSearchParams(String(init?.body ?? ""));
			seen.push({ url: String(input), form, auth: new Headers(init?.headers).get("authorization"), redirect: init?.redirect });
			if (server.fail !== undefined) {
				const status = server.fail;
				server.fail = undefined;
				return Response.json({ error: "temporarily_unavailable" }, { status });
			}
			if (form.get("grant_type") === "refresh_token") {
				const refresh = form.get("refresh_token") ?? "";
				if (!live.delete(refresh)) return Response.json({ error: "invalid_grant" }, { status: 400 });
			}
			// Let a concurrent caller try to slip in while this one is being answered.
			await new Promise((resolve) => setTimeout(resolve, 5));
			issued++;
			live.add(`refresh-${issued}`);
			return Response.json({ access_token: `access-${issued}`, refresh_token: `refresh-${issued}`, expires_in: 3600 });
		}) as typeof fetch,
	};
	return server;
}

/** One sign-in's tokens kept in memory, renewed through `accessNow` in turns, as a plugin or connector would. */
function keeper(server: ReturnType<typeof rotatingServer>, client: OAuthClient) {
	let stored: Tokens = { access: "access-0", refresh: "refresh-0", expiresAt: Date.now() + 3_600_000, obtainedAt: Date.now() };
	const turns = new TokenTurns();
	const state = { signInNeeded: false, saves: 0, keep: true };
	const renewal: Renewal<Tokens> = {
		what: "test",
		renew: (tokens) => refreshTokens(TOKEN_URL, client, tokens.refresh ?? "", server.fetch, Date.now()),
		save: async (renewed) => {
			if (!state.keep) return false;
			stored = renewed;
			state.saves++;
			return true;
		},
		refusedGrant: () => {
			state.signInNeeded = true;
		},
	};
	return {
		state,
		stored: () => stored,
		set: (tokens: Tokens) => {
			stored = tokens;
		},
		token: (refused?: string) => turns.take("x", async () => accessNow(stored, refused, renewal)),
	};
}

describe("the OAuth broker", () => {
	it("sends the user to sign in with PKCE and the extra parameters in order", async () => {
		const url = new URL(await authorizeUrl("https://auth.example/authorize?prompt=consent", "client-1", "https://pi.example/cb", "state-1", "verifier-1", { resource: "https://mcp.example/", scope: undefined }));
		expect([...url.searchParams.keys()]).toEqual(["prompt", "response_type", "client_id", "redirect_uri", "state", "code_challenge", "code_challenge_method", "resource"]);
		expect(url.searchParams.get("code_challenge")).toBe(await challengeOf("verifier-1"));
		expect(url.searchParams.get("code_challenge_method")).toBe("S256");
	});

	it("swaps a code for tokens, authenticating the client in the form or with Basic, and never follows a redirect", async () => {
		const server = rotatingServer();
		const tokens = await exchangeCode(TOKEN_URL, { clientId: "c 1", clientSecret: "s:1", basicAuth: true }, "code-1", "verifier-1", "https://pi.example/cb", server.fetch, 1_000);
		expect(tokens).toEqual({ access: "access-1", refresh: "refresh-1", expiresAt: 1_000 + 3_600_000, obtainedAt: 1_000 });
		expect(server.seen[0].auth).toBe(`Basic ${btoa("c%201:s%3A1")}`);
		expect(server.seen[0].form.get("client_id")).toBeNull();
		expect(server.seen[0].form.get("code_verifier")).toBe("verifier-1");
		expect(server.seen[0].redirect).toBe("manual");

		await refreshTokens(TOKEN_URL, { clientId: "c-1", clientSecret: "s-1", basicAuth: false }, "refresh-1", server.fetch, 2_000, { resource: "https://mcp.example/" });
		expect(server.seen[1].auth).toBeNull();
		expect([...server.seen[1].form]).toEqual([
			["grant_type", "refresh_token"],
			["refresh_token", "refresh-1"],
			["resource", "https://mcp.example/"],
			["client_id", "c-1"],
			["client_secret", "s-1"],
		]);
	});

	it("keeps the refresh token when the server sends none, and refuses on a 400 or 401 only", async () => {
		const quiet = (async () => Response.json({ access_token: "a-2" })) as unknown as typeof fetch;
		expect(await refreshTokens(TOKEN_URL, { clientId: "c", basicAuth: false }, "r-1", quiet, 0)).toEqual({ access: "a-2", refresh: "r-1" });
		const answering = (status: number) => (async () => Response.json({ error: "nope" }, { status })) as unknown as typeof fetch;
		await expect(refreshTokens(TOKEN_URL, { clientId: "c", basicAuth: false }, "r-1", answering(400), 0)).rejects.toBeInstanceOf(GrantRefused);
		await expect(refreshTokens(TOKEN_URL, { clientId: "c", basicAuth: false }, "r-1", answering(401), 0)).rejects.toBeInstanceOf(GrantRefused);
		const failing = refreshTokens(TOKEN_URL, { clientId: "c", basicAuth: false }, "r-1", answering(503), 0);
		await expect(failing).rejects.toThrow("sign-in failed: nope");
		await expect(failing).rejects.not.toBeInstanceOf(GrantRefused);
	});

	it("renews once for callers refused together, with a server that rotates refresh tokens", async () => {
		const server = rotatingServer();
		const tokens = keeper(server, { clientId: "c", basicAuth: false });
		// Five callers refused with the same token: one renewal, and every caller gets its token.
		const answers = await Promise.all(Array.from({ length: 5 }, () => tokens.token("access-0")));
		expect(answers).toEqual(Array(5).fill("access-1"));
		expect(server.seen).toHaveLength(1);
		expect(server.seen[0].form.get("refresh_token")).toBe("refresh-0");
		// Reads queued behind a renewal see its tokens, never the spent refresh token.
		const mixed = await Promise.all([tokens.token("access-1"), tokens.token(), tokens.token("access-1")]);
		expect(mixed).toEqual(["access-2", "access-2", "access-2"]);
		expect(server.seen).toHaveLength(2);
		expect(server.seen[1].form.get("refresh_token")).toBe("refresh-1");
		expect(tokens.stored().refresh).toBe("refresh-2");
		expect(tokens.state).toMatchObject({ signInNeeded: false, saves: 2 });
	});

	it("renews early, before the token expires, and leaves a fresh one be", async () => {
		const server = rotatingServer();
		const tokens = keeper(server, { clientId: "c", basicAuth: false });
		expect(await tokens.token()).toBe("access-0");
		expect(server.seen).toHaveLength(0);
		// Thirty seconds left of an hour: within the minute it renews early.
		tokens.set({ ...tokens.stored(), expiresAt: Date.now() + 30_000, obtainedAt: Date.now() - 3_570_000 });
		expect(await Promise.all([tokens.token(), tokens.token()])).toEqual(["access-1", "access-1"]);
		expect(server.seen).toHaveLength(1);
		// A short-lived token renews at half its life, not on every call.
		tokens.set({ ...tokens.stored(), expiresAt: Date.now() + 40_000, obtainedAt: Date.now() - 10_000 });
		expect(await tokens.token()).toBe("access-1");
		expect(server.seen).toHaveLength(1);
	});

	it("keeps the old token when renewal fails, asks for a sign-in when it is refused, and drops tokens not wanted", async () => {
		const server = rotatingServer();
		const tokens = keeper(server, { clientId: "c", basicAuth: false });
		server.fail = 503;
		expect(await tokens.token("access-0")).toBe("access-0");
		expect(tokens.state.signInNeeded).toBe(false);
		// The next call tries again, with the refresh token the failure left unspent.
		expect(await tokens.token("access-0")).toBe("access-1");
		// A refresh token the server no longer takes (spent elsewhere): sign in again.
		tokens.set({ ...tokens.stored(), refresh: "refresh-0" });
		expect(await tokens.token("access-1")).toBe("access-1");
		expect(tokens.state.signInNeeded).toBe(true);
		// Signed out meanwhile: renewed tokens are not saved, and no token is the answer.
		tokens.set({ ...tokens.stored(), refresh: "refresh-1" });
		tokens.state.keep = false;
		expect(await tokens.token("access-1")).toBeUndefined();
	});

	it("turns run one at a time per key, and a failed turn doesn't stop the next", async () => {
		const turns = new TokenTurns();
		const order: string[] = [];
		const slow = turns.take("a", async () => {
			await new Promise((resolve) => setTimeout(resolve, 10));
			order.push("a1");
			throw new Error("boom");
		});
		const next = turns.take("a", async () => order.push("a2"));
		const other = turns.take("b", async () => order.push("b1"));
		await expect(slow).rejects.toThrow("boom");
		await Promise.all([next, other]);
		expect(order).toEqual(["b1", "a1", "a2"]);
	});

	it("revokes the refresh token, then the access token", async () => {
		const server = rotatingServer();
		const revoked = await revokeTokens("https://auth.example/revoke", { clientId: "c", basicAuth: false }, { access: "a", refresh: "r" }, server.fetch);
		expect(revoked).toBe(true);
		expect(server.seen.map((s) => [s.form.get("token"), s.form.get("token_type_hint")])).toEqual([
			["r", "refresh_token"],
			["a", "access_token"],
		]);
	});
});
