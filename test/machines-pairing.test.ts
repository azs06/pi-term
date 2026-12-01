import { runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { beforeEach, describe, expect, it } from "vitest";
import { setAgentDepsFactory } from "../src/agent-do.ts";
import worker, { type Env } from "../src/index.ts";
import { claimFacts, crossSiteRefusal, formatCode, normalCode, PAIR_LIMITS, PAIR_POLL_MS, PAIR_TTL_MS, Pairings, runnerIdFor } from "../src/runner/pairing.ts";
import { fakeRunner, mintRunnerToken } from "./helpers.ts";

/**
 * Web pairing (docs/multi-device.md, PR5): a machine's claim, the user's approval, and the machine collecting its
 * credential once. Each `it` in "the threat model" is one row of the PR's threat model.
 */
const faux = fauxProvider({ provider: "faux", models: [{ id: "tools" }] });

beforeEach(() => {
	faux.setResponses([]);
	setAgentDepsFactory(() => {
		const models = createModels();
		models.setProvider(faux.provider);
		return { models, model: { provider: "faux", modelId: "tools" }, cloud: { start: async () => {}, touch: async () => {} } };
	});
});

const agent = (name: string) => env.AGENT.get(env.AGENT.idFromName(name));

function inside<R>(stub: DurableObjectStub, fn: (instance: any, state: DurableObjectState) => R | Promise<R>): Promise<R> {
	const run = runInDurableObject as unknown as (stub: DurableObjectStub, fn: (instance: any, state: DurableObjectState) => unknown) => Promise<unknown>;
	return run(stub, fn) as Promise<R>;
}

async function post(stub: DurableObjectStub, path: string, body: unknown, headers: Record<string, string> = {}) {
	const response = await stub.fetch(`https://agent${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
	return { status: response.status, body: (await response.json()) as any };
}

type Claim = { code: string; secret: string; expiresAt: number; interval: number; approveAt: string };
const claim = async (stub: DurableObjectStub, body: unknown = { host: "studio", os: "linux" }, headers: Record<string, string> = {}) => (await post(stub, "/runner/pair", body, headers)).body as Claim;
const poll = (stub: DurableObjectStub, claimed: Pick<Claim, "code" | "secret">) => post(stub, "/runner/pair/poll", { code: claimed.code, secret: claimed.secret });
const approve = (stub: DurableObjectStub, body: Record<string, unknown>, headers: Record<string, string> = {}) => post(stub, "/pairing/approve", body, headers);
const check = (stub: DurableObjectStub, code: string, headers: Record<string, string> = {}) => post(stub, "/pairing/check", { code }, headers);
const tokens = async (stub: DurableObjectStub) => (await (await stub.fetch("https://agent/runner-tokens")).json()) as { runnerId: string; name?: string; caps: Record<string, boolean> }[];
const storedPairing = (stub: DurableObjectStub) => inside(stub, (_, state) => [...state.storage.kv.list({ prefix: "pair-" })]);

/** The machine waits out its interval between asks, as the runner does; tests skip the wait by forgetting the last ask. */
const unthrottle = (stub: DurableObjectStub) => inside(stub, (instance) => instance.pairings.polled.clear());

const RESTRICTED = { workspace: false, relay: false, github: false, instructions: false, claudeCode: false };
const PERSONAL = { workspace: true, relay: true, github: true, instructions: true, claudeCode: true };

describe("codes", () => {
	it("reads a code however it is typed, and refuses what can't be one", () => {
		expect(normalCode("abcd-2345")).toBe("ABCD2345");
		expect(normalCode(" ab cd 23 45 ")).toBe("ABCD2345");
		// Crockford's base32 has no O, I or L: they read as 0, 1 and 1.
		expect(normalCode("O1IL-0000")).toBe("01110000");
		for (const typed of ["ABCD-234", "ABCD-23456", "ABCD-234U", "", 12345678, undefined, null]) expect(normalCode(typed)).toBeUndefined();
		expect(formatCode("ABCD2345")).toBe("ABCD-2345");
	});

	it("gives a machine's name an id, and keeps only what a machine may say of itself", () => {
		expect(runnerIdFor("Studio Mac mini")).toBe("studio-mac-mini");
		expect(runnerIdFor("  Ünïcode -- box!! ")).toBe("unicode-box");
		expect(runnerIdFor("***")).toBe("");
		expect(runnerIdFor("x".repeat(80))).toHaveLength(63);
		expect(claimFacts({ host: "studio<script>", os: "linux", preset: "personal", caps: PERSONAL, runnerId: "mac" })).toEqual({ host: "studioscript", os: "linux" });
		expect(claimFacts({ os: "plan9" })).toEqual({});
		expect(claimFacts(null)).toEqual({});
	});
});

describe("pairing a machine through the web", () => {
	it("claims a code, shows it to the signed-in user, and hands the machine its credential once", async () => {
		const stub = agent("pair-flow");
		const claimed = await claim(stub, { host: "studio", os: "linux" }, { "cf-connecting-ip": "203.0.113.7", "cf-ipcountry": "BD" });
		expect(claimed).toEqual({ code: expect.stringMatching(/^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/), secret: expect.stringMatching(/^ptp_[0-9a-f]{64}$/), expiresAt: expect.any(Number), interval: PAIR_POLL_MS / 1000, approveAt: `${env.PUBLIC_URL}/#settings` });
		expect(claimed.expiresAt - Date.now()).toBeGreaterThan(PAIR_TTL_MS - 5_000);
		expect(claimed.expiresAt - Date.now()).toBeLessThanOrEqual(PAIR_TTL_MS);

		// Waiting: "pending", and nothing else.
		expect(await poll(stub, claimed)).toEqual({ status: 200, body: { status: "pending" } });

		// The user types it (any case, without its dash) and sees what the machine said and where it asked from.
		const seen = await check(stub, claimed.code.replace("-", "").toLowerCase(), { "cf-connecting-ip": "203.0.113.7", "cf-ipcountry": "BD" });
		expect(seen).toEqual({
			status: 200,
			body: { code: claimed.code, host: "studio", os: "linux", address: "203.0.113.7", country: "BD", createdAt: expect.any(Number), expiresAt: claimed.expiresAt, approved: false, you: { address: "203.0.113.7", country: "BD" } },
		});

		const approved = await approve(stub, { code: claimed.code, name: "Studio Linux", preset: "restricted" });
		expect(approved).toEqual({ status: 200, body: { approved: true, runnerId: "studio-linux", name: "Studio Linux", preset: "restricted", replaces: false } });
		// Approving mints nothing: the credential exists only once the machine collects it.
		expect(await tokens(stub)).toEqual([]);

		await unthrottle(stub);
		const collected = await poll(stub, claimed);
		expect(collected).toEqual({ status: 200, body: { status: "approved", runnerId: "studio-linux", name: "Studio Linux", preset: "restricted", token: expect.stringMatching(/^ptr_/) } });
		expect(await tokens(stub)).toEqual([expect.objectContaining({ runnerId: "studio-linux", name: "Studio Linux", caps: RESTRICTED })]);
		// It connects with it, and nothing of the claim is left.
		await fakeRunner(stub, { runnerId: "studio-linux", token: collected.body.token });
		expect(await storedPairing(stub)).toEqual([]);
		// A Personal machine gets every power.
		const second = await claim(stub);
		await approve(stub, { code: second.code, name: "Laptop", preset: "personal" });
		expect((await poll(stub, second)).body).toMatchObject({ status: "approved", runnerId: "laptop" });
		expect((await tokens(stub)).find((t) => t.runnerId === "laptop")?.caps).toEqual(PERSONAL);
	});

	it("refuses an approval with no preset or no name, and keeps the cloud machine's id", async () => {
		const stub = agent("pair-fields");
		const claimed = await claim(stub);
		expect(await approve(stub, { code: claimed.code, name: "Box" })).toMatchObject({ status: 400, body: { error: expect.stringContaining("preset") } });
		expect(await approve(stub, { code: claimed.code, name: "Box", preset: "admin" })).toMatchObject({ status: 400 });
		expect(await approve(stub, { code: claimed.code, name: " !! ", preset: "personal" })).toMatchObject({ status: 400, body: { error: expect.stringContaining("name") } });
		expect(await approve(stub, { code: claimed.code, name: "Cloud", preset: "personal" })).toMatchObject({ status: 400, body: { error: expect.stringContaining("pi-term's own machine") } });
		expect(await approve(stub, { code: claimed.code, name: "Box", runnerId: "cloud", preset: "personal" })).toMatchObject({ status: 400 });
		expect(await approve(stub, { code: claimed.code, name: "Box", runnerId: "Not An Id", preset: "personal" })).toMatchObject({ status: 400 });
		// None of those used the code up.
		expect(await approve(stub, { code: claimed.code, name: "Box", runnerId: "box-1", preset: "personal" })).toMatchObject({ status: 200, body: { runnerId: "box-1" } });
	});

	it("never evicts a paired machine silently: replacing one is asked for, and an id paired meanwhile is refused", async () => {
		const stub = agent("pair-guard");
		const mac = await fakeRunner(stub);
		const claimed = await claim(stub);
		const refused = await approve(stub, { code: claimed.code, name: "Mac", preset: "personal" });
		expect(refused).toMatchObject({ status: 409, body: { exists: true, connected: true, runnerId: "mac", error: expect.stringContaining("connected now") } });

		// Asked for, it replaces the Mac's credential when the machine collects it, and the old connection goes.
		expect(await approve(stub, { code: claimed.code, name: "Mac", preset: "personal", replace: true })).toMatchObject({ status: 200, body: { replaces: true } });
		await unthrottle(stub);
		const collected = await poll(stub, claimed);
		expect(collected.body).toMatchObject({ status: "approved", runnerId: "mac" });
		expect(await mac.closed).toBe(4003);
		await fakeRunner(stub, { token: collected.body.token });

		// Approved for a new id, which `pt runner-token` then pairs before the machine collects: that one stays.
		const other = await claim(stub);
		expect(await approve(stub, { code: other.code, name: "Box", preset: "personal" })).toMatchObject({ status: 200, body: { replaces: false } });
		const minted = await mintRunnerToken(stub, "box");
		await unthrottle(stub);
		expect(await poll(stub, other)).toMatchObject({ status: 409, body: { status: "refused" } });
		await fakeRunner(stub, { runnerId: "box", token: minted });
	});

	it("forgets a code ten minutes after its claim, approved or not, and the alarm is set to sweep it", async () => {
		const stub = agent("pair-expiry");
		const claimed = await claim(stub);
		await approve(stub, { code: claimed.code, name: "Late", preset: "personal" });
		// The alarm fires by the claim's expiry, and nextDue counts it.
		const { alarm, due } = await inside(stub, async (instance, state) => ({ alarm: await state.storage.getAlarm(), due: instance.nextDue() }));
		expect(alarm).not.toBeNull();
		expect(alarm).toBeLessThanOrEqual(claimed.expiresAt);
		expect(due).toBeLessThanOrEqual(claimed.expiresAt);

		// Past its expiry: the machine asking finds it gone, no credential is minted, and the sweep leaves nothing.
		await inside(stub, (_, state) => {
			for (const [key, value] of state.storage.kv.list<{ expiresAt: number }>({ prefix: "pair-claim:" })) state.storage.kv.put(key, { ...value, expiresAt: Date.now() - 1 });
		});
		await unthrottle(stub);
		expect(await poll(stub, claimed)).toEqual({ status: 404, body: { status: "gone" } });
		expect(await tokens(stub)).toEqual([]);
		const another = await claim(stub);
		await inside(stub, (_, state) => {
			for (const [key, value] of state.storage.kv.list<{ expiresAt: number }>({ prefix: "pair-claim:" })) state.storage.kv.put(key, { ...value, expiresAt: Date.now() - 1 });
		});
		await inside(stub, (instance) => instance.alarm());
		expect(await storedPairing(stub)).toEqual([]);
		expect((await check(stub, another.code)).status).toBe(404);
	});

	it("is refused once the user says the code isn't theirs", async () => {
		const stub = agent("pair-refuse");
		const claimed = await claim(stub);
		expect(await post(stub, "/pairing/refuse", { code: claimed.code })).toEqual({ status: 200, body: { refused: true } });
		expect(await poll(stub, claimed)).toEqual({ status: 404, body: { status: "gone" } });
		expect((await approve(stub, { code: claimed.code, name: "Box", preset: "personal" })).status).toBe(404);
		expect(await storedPairing(stub)).toEqual([expect.arrayContaining(["pair-misses"])]);
	});
});

describe("the Worker's routes", () => {
	it("lets a machine with no credential claim and ask, and keeps the approval behind the user's sign-in", async () => {
		// Before Access, the bearer token is the user's credential; the claim needs none.
		const claimed = await exports.default.fetch("https://agent/runner/pair", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
		expect(claimed.status).toBe(200);
		const { code, secret } = (await claimed.json()) as Claim;
		expect((await exports.default.fetch("https://agent/runner/pair/poll", { method: "POST", body: JSON.stringify({ code, secret }) })).status).toBe(200);
		for (const path of ["/pairing/check", "/pairing/approve", "/pairing/refuse"]) {
			const response = await exports.default.fetch(`https://agent${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code, name: "x", preset: "personal" }) });
			expect(response.status, path).toBe(401);
		}
	});

	it("reaches no object for an agent name it doesn't know, before any credential", async () => {
		const untouched = { get: () => expect.unreachable("AGENT.get"), idFromName: () => expect.unreachable("AGENT.idFromName") };
		const strict = { ...env, AGENT: untouched, RUNNER_AGENTS: "known" } as unknown as Env;
		for (const path of ["/runner/pair", "/runner/pair/poll"]) {
			const response = await worker.fetch(new Request(`https://agent${path}?agent=made-up`, { method: "POST", body: "{}" }), strict);
			expect(response.status, path).toBe(404);
		}
	});
});

describe("the threat model", () => {
	it("phishing a code: the user sees where the claim came from beside where they are, and no link carries a code", async () => {
		const stub = agent("threat-phish");
		const claimed = await claim(stub, { host: "your-laptop" }, { "cf-connecting-ip": "198.51.100.9", "cf-ipcountry": "RU" });
		// The page the machine points at is Settings, never a link with the code in it to approve in one tap.
		expect(claimed.approveAt).toBe(`${env.PUBLIC_URL}/#settings`);
		expect(claimed.approveAt).not.toContain(claimed.code);
		const seen = (await check(stub, claimed.code, { "cf-connecting-ip": "203.0.113.7", "cf-ipcountry": "BD" })).body;
		expect(seen).toMatchObject({ address: "198.51.100.9", country: "RU", you: { address: "203.0.113.7", country: "BD" } });
		// What a machine says of itself is only shown; the user names it, and must choose its preset (no default).
		expect((await approve(stub, { code: claimed.code, name: "your-laptop" })).status).toBe(400);
		// Refusing it ends the claim.
		expect((await post(stub, "/pairing/refuse", { code: claimed.code })).status).toBe(200);
		expect((await poll(stub, claimed)).body).toEqual({ status: "gone" });
	});

	it("brute force: a guess needs the 256-bit secret on the public side, and codes that match nothing are limited for the user", async () => {
		const stub = agent("threat-brute");
		const claimed = await claim(stub);
		// The public side: the right code without its secret is the same "gone" as a code that never was.
		const wrong = await poll(stub, { code: claimed.code, secret: `ptp_${"0".repeat(64)}` });
		const never = await poll(stub, { code: "0000-0000", secret: claimed.secret });
		expect(wrong).toEqual({ status: 404, body: { status: "gone" } });
		expect(never).toEqual(wrong);
		// Claims are capped per address and in all, so a flood stores little and a typo has little to land on.
		const from = (address: string) => ({ "cf-connecting-ip": address });
		for (let i = 1; i < PAIR_LIMITS.perAddress; i++) expect((await post(stub, "/runner/pair", {}, from("192.0.2.1"))).status).toBe(200);
		expect((await post(stub, "/runner/pair", {}, from("192.0.2.1"))).status).toBe(200);
		expect(await post(stub, "/runner/pair", {}, from("192.0.2.1"))).toMatchObject({ status: 429, body: { error: expect.stringContaining("this address") } });
		let address = 2;
		while ((await post(stub, "/runner/pair", {}, from(`192.0.2.${address}`))).status === 200) address++;
		expect(await post(stub, "/runner/pair", {}, from("198.51.100.1"))).toMatchObject({ status: 429, body: { error: expect.stringContaining("too many machines") } });
		expect((await storedPairing(stub)).filter(([key]) => key.startsWith("pair-claim:"))).toHaveLength(PAIR_LIMITS.live);
		// The signed-in side: after ten codes that match nothing, none is looked up, even a right one, until the window ends.
		for (let i = 0; i < PAIR_LIMITS.misses; i++) expect((await check(stub, `ZZZZ-ZZZ${i}`)).status).toBe(404);
		expect((await check(stub, claimed.code)).status).toBe(429);
		expect((await approve(stub, { code: claimed.code, name: "Box", preset: "personal" })).status).toBe(429);
		await inside(stub, (_, state) => state.storage.kv.put("pair-misses", { count: PAIR_LIMITS.misses, until: Date.now() - 1 }));
		await inside(stub, (instance) => instance.pairings.sweep());
		expect((await check(stub, claimed.code)).status).toBe(200);
	});

	it("replay: the credential is given out once, to one of two asks at the same moment, and a second approval is refused", async () => {
		const stub = agent("threat-replay");
		const claimed = await claim(stub);
		expect((await approve(stub, { code: claimed.code, name: "Box", preset: "personal" })).status).toBe(200);
		expect(await approve(stub, { code: claimed.code, name: "Other", preset: "personal" })).toMatchObject({ status: 409, body: { error: expect.stringContaining("approved already") } });
		await unthrottle(stub);
		const both = await Promise.all([poll(stub, claimed), poll(stub, claimed)]);
		expect(both.map((answer) => answer.body.status).sort()).toEqual(["approved", "gone"]);
		expect(await tokens(stub)).toHaveLength(1);
		// Later, replaying the ask or the approval finds nothing.
		expect(await poll(stub, claimed)).toEqual({ status: 404, body: { status: "gone" } });
		expect((await approve(stub, { code: claimed.code, name: "Box", preset: "personal" })).status).toBe(404);
		// And a machine asking too fast is told to slow down.
		const fast = await claim(stub);
		expect((await poll(stub, fast)).body.status).toBe("pending");
		expect(await poll(stub, fast)).toEqual({ status: 429, body: { status: "slow-down" } });
	});

	it("a Restricted machine asking for more: a claim can't name caps or an id, a runner's credential can't approve, and re-pairing it is the user's choice", async () => {
		const stub = agent("threat-caps");
		await mintRunnerToken(stub, "work", { preset: "restricted", name: "Work" });
		const runner = await fakeRunner(stub, { runnerId: "work", token: await mintRunnerToken(stub, "work", { replace: true }) });
		// A claim asking for every power under the Restricted machine's id (or the Mac's) asks for nothing at all.
		const claimed = await claim(stub, { host: "work", preset: "personal", caps: PERSONAL, runnerId: "mac", name: "Mac", replace: true });
		const stored = await inside(stub, (_, state) => [...state.storage.kv.list<Record<string, unknown>>({ prefix: "pair-claim:" })].map(([, value]) => Object.keys(value).sort()));
		expect(stored).toEqual([["createdAt", "expiresAt", "host", "secretHash"]]);
		// Approving it under the Restricted machine's name is refused unless the user replaces it, and keeps its preset only if chosen.
		expect(await approve(stub, { code: claimed.code, name: "Work", preset: "personal" })).toMatchObject({ status: 409, body: { runnerId: "work", connected: true } });
		expect((await tokens(stub)).find((t) => t.runnerId === "work")?.caps).toEqual(RESTRICTED);
		expect(runner.socket.readyState).toBe(WebSocket.OPEN);
		// The Restricted machine's own credential is no sign-in at the Worker's approval routes.
		const restrictedToken = await mintRunnerToken(stub, "work2", { preset: "restricted" });
		const asRunner = await exports.default.fetch("https://agent/pairing/approve", {
			method: "POST",
			headers: { "content-type": "application/json", authorization: `Bearer ${restrictedToken}` },
			body: JSON.stringify({ code: claimed.code, name: "Work", preset: "personal", replace: true }),
		});
		expect(asRunner.status).toBe(401);
		// Approved as Restricted, the credential collected is Restricted, whatever the claim asked.
		expect((await approve(stub, { code: claimed.code, name: "Spare", preset: "restricted" })).status).toBe(200);
		expect((await poll(stub, claimed)).body).toMatchObject({ status: "approved", runnerId: "spare", preset: "restricted" });
		expect((await tokens(stub)).find((t) => t.runnerId === "spare")?.caps).toEqual(RESTRICTED);
	});

	it("a stolen or reused code: without the secret it collects nothing, and once used it is gone", async () => {
		const stub = agent("threat-stolen");
		const mine = await claim(stub);
		const theirs = await claim(stub);
		expect((await approve(stub, { code: mine.code, name: "Mine", preset: "personal" })).status).toBe(200);
		// Someone who read the code off the screen, or holds another claim's secret, gets nothing; the machine still does.
		expect((await poll(stub, { code: mine.code, secret: theirs.secret })).body).toEqual({ status: "gone" });
		expect((await poll(stub, { code: mine.code, secret: "" })).body).toEqual({ status: "gone" });
		await unthrottle(stub);
		expect((await poll(stub, mine)).body).toMatchObject({ status: "approved", runnerId: "mine" });
		// Used, the code is no one's: not checked, approved or collected again, and a new claim never gets it back while it lives.
		expect((await check(stub, mine.code)).status).toBe(404);
		expect((await approve(stub, { code: mine.code, name: "Again", preset: "personal" })).status).toBe(404);
		expect((await poll(stub, mine)).body).toEqual({ status: "gone" });
		expect(theirs.code).not.toBe(mine.code);
		// Only its hash is kept: the secret isn't anywhere in storage.
		expect(JSON.stringify(await storedPairing(stub))).not.toContain(theirs.secret);
	});

	it("CSRF on the approval: only JSON from this origin, never a form or another site's page", async () => {
		const stub = agent("threat-csrf");
		const claimed = await claim(stub);
		const body = JSON.stringify({ code: claimed.code, name: "Box", preset: "personal" });
		const send = (headers: Record<string, string>, text = body) => stub.fetch("https://agent/pairing/approve", { method: "POST", headers, body: text });
		// A form posts text/plain, urlencoded or multipart: refused, whatever its body says.
		for (const type of ["text/plain", "application/x-www-form-urlencoded", "multipart/form-data; boundary=x", "application/jsonx"]) expect((await send({ "content-type": type })).status, type).toBe(403);
		expect((await send({})).status).toBe(403);
		// A page on the same site (the apps host) or another: refused by its Origin, or by Sec-Fetch-Site.
		expect((await send({ "content-type": "application/json", origin: "https://pi-artifacts.soikat.dev" })).status).toBe(403);
		expect((await send({ "content-type": "application/json", "sec-fetch-site": "same-site" })).status).toBe(403);
		expect((await send({ "content-type": "application/json", "sec-fetch-site": "cross-site" })).status).toBe(403);
		expect((await stub.fetch("https://agent/pairing/approve", { method: "GET" })).status).toBe(405);
		expect((await check(stub, claimed.code)).body.approved).toBe(false);
		// The app's own fetch, from this origin, is taken (and pt, which sends neither header).
		expect((await send({ "content-type": "application/json; charset=utf-8", origin: "https://agent", "sec-fetch-site": "same-origin" })).status).toBe(200);
		expect(crossSiteRefusal(new Request("https://agent/pairing/check", { method: "POST", headers: { "content-type": "application/json" } }))).toBeUndefined();
	});
});

describe("Pairings on its own clock", () => {
	it("expires codes, asks a machine to slow down, and lets the misses' window end", async () => {
		const stub = agent("pair-clock");
		await inside(stub, async (_, state) => {
			let now = 1_000_000;
			const pairings = new Pairings(state.storage.kv, () => now);
			const claimed = await pairings.claim({ host: "box" });
			if ("refused" in claimed) throw new Error(claimed.refused);
			expect(await pairings.poll(claimed.code, claimed.secret)).toEqual({ status: "pending" });
			now += 1_000;
			expect(await pairings.poll(claimed.code, claimed.secret)).toEqual({ status: "slow-down" });
			now += PAIR_POLL_MS;
			expect(await pairings.poll(claimed.code, claimed.secret)).toEqual({ status: "pending" });
			expect(pairings.nextExpiry()).toBe(1_000_000 + PAIR_TTL_MS);
			now = 1_000_000 + PAIR_TTL_MS;
			expect(pairings.check(claimed.code)).toBeUndefined();
			expect(pairings.approve(claimed.code, { runnerId: "box", name: "Box", preset: "personal", replace: false })).toBe("gone");
			expect(await pairings.poll(claimed.code, claimed.secret)).toEqual({ status: "gone" });
			// The misses counted meanwhile end with their window.
			expect(pairings.nextExpiry()).toBe(now + PAIR_LIMITS.windowMs);
			now += PAIR_LIMITS.windowMs;
			pairings.sweep();
			expect([...state.storage.kv.list({ prefix: "pair-" })]).toEqual([]);
			expect(pairings.nextExpiry()).toBeUndefined();
		});
	});
});
