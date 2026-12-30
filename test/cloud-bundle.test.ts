/**
 * Worker-side cloud runner bundle route (/runner/cloud-bundle) and internal asset blocking (/_internal/*),
 * plus AgentDO passing the bundle URL+SHA to Box.start() and logging fallback hellos.
 */
import { env, SELF } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import { sanitizeHello } from "../src/agent-do.ts";
import type { RunnerHello } from "../src/runner/protocol.ts";

const FAKE_SHA = "a".repeat(64);
const FAKE_TGZ = new Uint8Array([0x1f, 0x8b, 0x08, 0x00, 0x01, 0x02, 0x03]);

/** Stub ASSETS returning `_internal/cloud-runner.json` and `_internal/cloud-runner.tgz` while delegating anything else. */
function installBundleAssets() {
	const original = env.ASSETS;
	const spy = vi.spyOn(original, "fetch").mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
		if (url.pathname === "/_internal/cloud-runner.json") {
			return Response.json({ version: "0.0.0-dev+bundle.aaaaaaaaaaaaaa", protocol: 1, sha256: FAKE_SHA, bytes: FAKE_TGZ.byteLength });
		}
		if (url.pathname === "/_internal/cloud-runner.tgz") {
			return new Response(FAKE_TGZ, { status: 200, headers: { "content-type": "application/gzip", "content-length": String(FAKE_TGZ.byteLength) } });
		}
		return new Response("not found", { status: 404 });
	});
	return () => spy.mockRestore();
}

describe("/runner/cloud-bundle authorization and /_internal blocking", () => {
	it("refuses direct requests to /_internal/* assets", async () => {
		const restore = installBundleAssets();
		try {
			for (const path of ["/_internal/cloud-runner.tgz", "/_internal/cloud-runner.json"]) {
				const res = await SELF.fetch(`https://pi.test${path}`);
				expect(res.status).toBe(404);
			}
		} finally {
			restore();
		}
	});

	it("authorizes /runner/cloud-bundle only with the cloud machine's current token, no redirects", async () => {
		const restore = installBundleAssets();
		const agentName = `bundle-auth-${crypto.randomUUID()}`;
		const url = `https://pi.test/runner/cloud-bundle?agent=${agentName}`;
		const stub = env.AGENT.get(env.AGENT.idFromName(agentName));
		try {
			// Mint a personal runner token ("mac") and a cloud runner token directly on this AgentDO.
			const { macToken, cloudToken1, cloudToken2 } = await (async () => {
				// Use runInDurableObject to mint credentials via the real RunnerTokens store.
				const { runInDurableObject } = await import("cloudflare:test");
				let macToken = "";
				let cloudToken1 = "";
				let cloudToken2 = "";
				await runInDurableObject(stub, async (instance) => {
					const tokens = (instance as unknown as { tokens: { mint(id: string): Promise<string>; mintReserved(id: string): Promise<string> } }).tokens;
					macToken = await tokens.mint("mac");
					cloudToken1 = await tokens.mintReserved("cloud");
				});
				return {
					macToken,
					cloudToken1,
					cloudToken2: async () => {
						await runInDurableObject(stub, async (instance) => {
							const tokens = (instance as unknown as { tokens: { mintReserved(id: string): Promise<string> } }).tokens;
							cloudToken2 = await tokens.mintReserved("cloud");
						});
						return cloudToken2;
					},
				};
			})();

			// Non-GET refused (405).
			expect((await stub.fetch(new Request(url, { method: "POST", headers: { authorization: `Bearer ${cloudToken1}` } }))).status).toBe(405);
			// Missing token refused (401).
			expect((await stub.fetch(new Request(url))).status).toBe(401);
			// Wrong token refused (401).
			expect((await stub.fetch(new Request(url, { headers: { authorization: "Bearer ptr_wrong" } }))).status).toBe(401);
			// Personal runner token refused (401): only `cloud` may fetch the cloud bundle.
			expect((await stub.fetch(new Request(url, { headers: { authorization: `Bearer ${macToken}` } }))).status).toBe(401);

			// Valid cloud token gets 200 with exact bytes and no redirect.
			const ok = await stub.fetch(new Request(url, { headers: { authorization: `Bearer ${cloudToken1}` }, redirect: "manual" }));
			expect(ok.status).toBe(200);
			expect(ok.headers.get("location")).toBeNull();
			expect(ok.headers.get("content-type")).toBe("application/gzip");
			expect(ok.headers.get("cache-control")).toBe("no-store");
			expect(new Uint8Array(await ok.arrayBuffer())).toEqual(FAKE_TGZ);

			// Re-minting the cloud token revokes the earlier one immediately.
			const nextToken = await cloudToken2();
			expect((await stub.fetch(new Request(url, { headers: { authorization: `Bearer ${cloudToken1}` } }))).status).toBe(401);
			expect((await stub.fetch(new Request(url, { headers: { authorization: `Bearer ${nextToken}` } }))).status).toBe(200);
		} finally {
			restore();
		}
	});

	it("routes /runner/cloud-bundle through the Worker bypass for root and refuses unlisted agents", async () => {
		const restore = installBundleAssets();
		const { runInDurableObject } = await import("cloudflare:test");
		const rootStub = env.AGENT.get(env.AGENT.idFromName("root"));
		try {
			let cloudToken = "";
			await runInDurableObject(rootStub, async (instance) => {
				const tokens = (instance as unknown as { tokens: { mintReserved(id: string): Promise<string> } }).tokens;
				cloudToken = await tokens.mintReserved("cloud");
			});
			// Unlisted agent name is refused at the Worker before waking a new DO.
			expect((await SELF.fetch("https://pi.test/runner/cloud-bundle?agent=unknown-agent", { headers: { authorization: `Bearer ${cloudToken}` } })).status).toBe(404);
			// Missing token on root gets 401 with no redirect (bypass route reaches AgentDO, never Access).
			const unauth = await SELF.fetch("https://pi.test/runner/cloud-bundle", { redirect: "manual" });
			expect(unauth.status).toBe(401);
			expect(unauth.headers.get("location")).toBeNull();
			// Valid root cloud token gets 200 with exact bundle bytes and no redirect.
			const ok = await SELF.fetch("https://pi.test/runner/cloud-bundle", { headers: { authorization: `Bearer ${cloudToken}` }, redirect: "manual" });
			expect(ok.status).toBe(200);
			expect(ok.headers.get("location")).toBeNull();
			expect(ok.headers.get("content-type")).toBe("application/gzip");
			expect(ok.headers.get("cache-control")).toBe("no-store");
			expect(new Uint8Array(await ok.arrayBuffer())).toEqual(FAKE_TGZ);
		} finally {
			restore();
		}
	});

	it("preserves and sanitizes bundleFallback on RunnerHello", () => {
		const raw: RunnerHello = {
			type: "hello",
			runnerId: "cloud",
			hostname: "cloud",
			platform: "linux",
			home: "/Users/me",
			version: "0.0.0-dev+image.0123456789abcdef",
			protocol: 1,
			bundleFallback: "download HTTP 404\n<script>bad</script>",
		};
		const clean = sanitizeHello(raw);
		expect(clean.bundleFallback).toBe("download HTTP 404scriptbad/script");
	});

	it("reads _internal/cloud-runner.json from ASSETS to build bundle start options", async () => {
		const restore = installBundleAssets();
		const { runInDurableObject } = await import("cloudflare:test");
		const agentName = `bundle-meta-${crypto.randomUUID()}`;
		const stub = env.AGENT.get(env.AGENT.idFromName(agentName));
		try {
			const bundle = await runInDurableObject(stub, async (instance) => {
				return await (instance as unknown as { cloudRunnerBundle(): Promise<{ url: string; sha256: string } | undefined> }).cloudRunnerBundle();
			});
			expect(bundle).toEqual({
				url: `https://pi.soikat.dev/runner/cloud-bundle?agent=${encodeURIComponent(agentName)}`,
				sha256: FAKE_SHA,
			});
		} finally {
			restore();
		}
	});

	it("retries cloudRunnerBundle() after a transient throw or 5xx, and caches only a valid answer or real 404", async () => {
		const { runInDurableObject } = await import("cloudflare:test");
		type BundleGetter = { cloudRunnerBundle(): Promise<{ url: string; sha256: string } | undefined> };

		// 1: throw -> 503 -> 200 (then cached on 4th call).
		let calls = 0;
		const spy = vi.spyOn(env.ASSETS, "fetch").mockImplementation(async () => {
			calls++;
			if (calls === 1) throw new Error("transient ASSETS outage");
			if (calls === 2) return new Response("unavailable", { status: 503 });
			return Response.json({ version: "0.0.0-dev+bundle.aaaaaaaaaaaaaa", protocol: 1, sha256: FAKE_SHA, bytes: FAKE_TGZ.byteLength });
		});
		try {
			const agentName = `bundle-retry-${crypto.randomUUID()}`;
			const stub = env.AGENT.get(env.AGENT.idFromName(agentName));
			const results = await runInDurableObject(stub, async (instance) => {
				const getter = instance as unknown as BundleGetter;
				return [await getter.cloudRunnerBundle(), await getter.cloudRunnerBundle(), await getter.cloudRunnerBundle(), await getter.cloudRunnerBundle()];
			});
			expect(results[0]).toBeUndefined();
			expect(results[1]).toBeUndefined();
			const expected = { url: `https://pi.soikat.dev/runner/cloud-bundle?agent=${encodeURIComponent(agentName)}`, sha256: FAKE_SHA };
			expect(results[2]).toEqual(expected);
			expect(results[3]).toEqual(expected);
			expect(calls).toBe(3);
		} finally {
			spy.mockRestore();
		}

		// 2: real 404 is cached (second call does not hit ASSETS again).
		let notFoundCalls = 0;
		const spy404 = vi.spyOn(env.ASSETS, "fetch").mockImplementation(async () => {
			notFoundCalls++;
			return new Response("not found", { status: 404 });
		});
		try {
			const stub = env.AGENT.get(env.AGENT.idFromName(`bundle-404-${crypto.randomUUID()}`));
			const results = await runInDurableObject(stub, async (instance) => {
				const getter = instance as unknown as BundleGetter;
				return [await getter.cloudRunnerBundle(), await getter.cloudRunnerBundle()];
			});
			expect(results).toEqual([undefined, undefined]);
			expect(notFoundCalls).toBe(1);
		} finally {
			spy404.mockRestore();
		}
	});
});
