import { runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { beforeEach, describe, expect, it } from "vitest";
import { setAgentDepsFactory } from "../src/agent-do.ts";
import worker, { type Env } from "../src/index.ts";
import { addressPrefix, claimFacts, crossSiteRefusal, formatCode, normalCode, PAIR_LIMITS, PAIR_POLL_MS, PAIR_TTL_MS, Pairings, readCapped, runnerIdFor } from "../src/runner/pairing.ts";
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
		expect(claimed).toEqual({ code: expect.stringMatching(/^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/), secret: expect.stringMatching(/^ptp_[0-9a-f]{64}$/), expiresAt: expect.any(Number), expiresIn: PAIR_TTL_MS / 1000, interval: PAIR_POLL_MS / 1000, approveAt: `${env.PUBLIC_URL}/#settings` });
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

		// Approved for a new id, which `pt runner-token` then pairs before the machine collects: that one stays, and the
		// code approved before it is gone.
		const other = await claim(stub);
		expect(await approve(stub, { code: other.code, name: "Box", preset: "personal" })).toMatchObject({ status: 200, body: { replaces: false } });
		const minted = await mintRunnerToken(stub, "box");
		await unthrottle(stub);
		expect(await poll(stub, other)).toEqual({ status: 404, body: { status: "gone" } });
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
		expect((await exports.default.fetch("https://agent/runner/pair/poll", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code, secret }) })).status).toBe(200);
		for (const path of ["/pairing/check", "/pairing/approve", "/pairing/refuse"]) {
			const response = await exports.default.fetch(`https://agent${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code, name: "x", preset: "personal" }) });
			expect(response.status, path).toBe(401);
		}
	});

	it("reaches no object for an agent name it doesn't know, before any credential", async () => {
		const untouched = { get: () => expect.unreachable("AGENT.get"), idFromName: () => expect.unreachable("AGENT.idFromName") };
		const strict = { ...env, AGENT: untouched, RUNNER_AGENTS: "known" } as unknown as Env;
		for (const path of ["/runner/pair", "/runner/pair/poll"]) {
			const response = await worker.fetch(new Request(`https://agent${path}?agent=made-up`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }), strict);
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
		for (let i = 1; i < PAIR_LIMITS.perNetwork; i++) expect((await post(stub, "/runner/pair", {}, from("192.0.2.1"))).status).toBe(200);
		expect((await post(stub, "/runner/pair", {}, from("192.0.2.1"))).status).toBe(200);
		expect(await post(stub, "/runner/pair", {}, from("192.0.2.1"))).toMatchObject({ status: 429, body: { error: expect.stringContaining("this network") } });
		let network = 0;
		while ((await post(stub, "/runner/pair", {}, from(`198.18.${network}.1`))).status === 200) network++;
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

describe("review fixes (PR #319)", () => {
	/** A body with no Content-Length, `chunks` KB long, that counts how much of it was read. */
	function longBody(chunks = 1024) {
		const read = { chunks: 0 };
		const stream = new ReadableStream<Uint8Array>({
			pull(controller) {
				if (read.chunks === chunks) return controller.close();
				read.chunks++;
				controller.enqueue(new TextEncoder().encode(" ".repeat(1024)));
			},
		});
		return { stream, read };
	}
	const untouched = () => ({ ...env, AGENT: { get: () => expect.unreachable("AGENT.get"), idFromName: () => expect.unreachable("AGENT.idFromName") } }) as unknown as Env;

	it("reads no more than 4 KB of a public pairing request's body, and refuses a long one at the Worker without waking the object", async () => {
		const unread = longBody();
		expect(await readCapped(new Request("https://agent/runner/pair", { method: "POST", body: unread.stream }))).toBeUndefined();
		expect(unread.read.chunks).toBeLessThan(16);
		expect(await readCapped(new Request("https://agent/runner/pair", { method: "POST", body: "{}" }))).toBe("{}");
		for (const path of ["/runner/pair", "/runner/pair/poll"]) {
			const long = longBody();
			const response = await worker.fetch(new Request(`https://agent${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: long.stream }), untouched());
			expect(response.status, path).toBe(413);
			expect(long.read.chunks, path).toBeLessThan(16);
			// A Content-Length too long, or not a length at all, is refused before any of the body is read.
			for (const length of ["5000", "-1", "abc", "1e9"]) {
				const declared = await worker.fetch(new Request(`https://agent${path}`, { method: "POST", headers: { "content-type": "application/json", "content-length": length }, body: "{}" }), untouched());
				expect(declared.status, `${path} ${length}`).toBe(413);
			}
		}
		// The AgentDO reads its own the same way, should a long one reach it.
		const stub = agent("fix-body");
		const direct = longBody();
		const response = await stub.fetch("https://agent/runner/pair", { method: "POST", headers: { "content-type": "application/json" }, body: direct.stream });
		expect(response.status).toBe(413);
		expect(direct.read.chunks).toBeLessThan(1024);
		expect(await storedPairing(stub)).toEqual([]);
	});

	it("says a long approval is too long, rather than read it as no code and count a miss", async () => {
		const stub = agent("fix-approve-413");
		const claimed = await claim(stub);
		const long = await post(stub, "/pairing/approve", { code: claimed.code, name: "Box", preset: "personal", padding: "x".repeat(5000) });
		expect(long.status).toBe(413);
		expect(await storedPairing(stub)).not.toContainEqual([expect.stringMatching(/^pair-misses/), expect.anything()]);
	});

	it("takes the runner's JSON POST only: another method, a form's body or any browser page is refused at the Worker, and by the object", async () => {
		const browser: [RequestInit, number][] = [
			[{ method: "GET" }, 405],
			[{ method: "OPTIONS" }, 405],
			[{ method: "POST", headers: { "content-type": "text/plain" }, body: "{}" }, 415],
			[{ method: "POST", body: "{}" }, 415],
			[{ method: "POST", headers: { "content-type": "application/json", origin: "https://evil.example" }, body: "{}" }, 403],
			[{ method: "POST", headers: { "content-type": "application/json", origin: "https://pi.soikat.dev" }, body: "{}" }, 403],
			[{ method: "POST", headers: { "content-type": "application/json", "sec-fetch-site": "cross-site" }, body: "{}" }, 403],
			[{ method: "POST", headers: { "content-type": "application/json", "sec-fetch-site": "same-origin" }, body: "{}" }, 403],
		];
		for (const path of ["/runner/pair", "/runner/pair/poll"]) {
			for (const [init, status] of browser) expect((await worker.fetch(new Request(`https://agent${path}`, init), untouched())).status, `${path} ${JSON.stringify(init)}`).toBe(status);
		}
		// A page's no-cors POSTs from the owner's browser use up nothing of the claims allowed from the owner's address.
		const stub = agent("fix-browser");
		for (let i = 0; i < PAIR_LIMITS.perNetwork + 1; i++) {
			const response = await stub.fetch("https://agent/runner/pair", { method: "POST", headers: { "content-type": "text/plain", "cf-connecting-ip": "203.0.113.7", "sec-fetch-site": "cross-site", "sec-fetch-mode": "no-cors" }, body: "{}" });
			expect(response.status).toBe(415);
		}
		expect(await storedPairing(stub)).toEqual([]);
		expect((await post(stub, "/runner/pair", {}, { "cf-connecting-ip": "203.0.113.7" })).status).toBe(200);
	});

	it("counts claims from IPv6 by their /48 and from IPv4 by their /24, so four networks, not four addresses, fill every slot", async () => {
		expect(addressPrefix("2001:db8:1:2::a")).toBe("2001:db8:1::/48");
		expect(addressPrefix("2001:0db8:0001:0002:ffff:0:0:1")).toBe("2001:db8:1::/48");
		expect(addressPrefix("2001:db8::1")).toBe("2001:db8:0::/48");
		expect(addressPrefix("::1")).toBe("0:0:0::/48");
		expect(addressPrefix("::ffff:192.0.2.1")).toBe("192.0.2.0/24");
		expect(addressPrefix("192.0.2.1")).toBe("192.0.2.0/24");
		expect(addressPrefix("not:an::add::ress")).toBe("not:an::add::ress");
		const stub = agent("fix-ipv6");
		// Five /64s of one /48 (an ordinary home's or server's), as five machines: the sixth from another /64 is refused.
		for (let i = 1; i <= PAIR_LIMITS.perNetwork; i++) expect((await post(stub, "/runner/pair", {}, { "cf-connecting-ip": `2001:db8:1:${i.toString(16)}::1` })).status).toBe(200);
		expect(await post(stub, "/runner/pair", {}, { "cf-connecting-ip": "2001:db8:1:ff:dead:beef:0:1" })).toMatchObject({ status: 429, body: { error: expect.stringContaining("this network") } });
		expect((await post(stub, "/runner/pair", {}, { "cf-connecting-ip": "2001:db8:2::1" })).status).toBe(200);
		// Five addresses of one IPv4 /24 the same.
		for (let i = 1; i <= PAIR_LIMITS.perNetwork; i++) expect((await post(stub, "/runner/pair", {}, { "cf-connecting-ip": `198.51.100.${i}` })).status).toBe(200);
		expect(await post(stub, "/runner/pair", {}, { "cf-connecting-ip": "198.51.100.200" })).toMatchObject({ status: 429, body: { error: expect.stringContaining("this network") } });
		expect((await post(stub, "/runner/pair", {}, { "cf-connecting-ip": "198.51.101.1" })).status).toBe(200);
		// The user still sees the address it asked from, whole.
		const addresses = await inside(stub, (_, state) => [...state.storage.kv.list<{ address: string }>({ prefix: "pair-claim:" })].map(([, value]) => value.address));
		expect(addresses).toContain("2001:db8:1:3::1");
		expect(addresses).toContain("198.51.100.4");
	});

	it("never undoes a revoke or a mint since the approval: the collection is refused, and the credential the user made stays", async () => {
		const stub = agent("fix-toctou");
		await mintRunnerToken(stub, "box", { name: "Box" });
		// Approved to replace box, which the user then mints again (pt runner-token) before the machine collects.
		const replacing = await claim(stub);
		expect(await approve(stub, { code: replacing.code, name: "Box", preset: "personal", replace: true })).toMatchObject({ status: 200, body: { replaces: true } });
		const minted = await mintRunnerToken(stub, "box", { replace: true });
		await unthrottle(stub);
		expect(await poll(stub, replacing)).toEqual({ status: 404, body: { status: "gone" } });
		await fakeRunner(stub, { runnerId: "box", token: minted });

		// Approved to replace box, which the user then removes: the code goes with it, and box stays removed.
		const revoked = await claim(stub);
		expect((await approve(stub, { code: revoked.code, name: "Box", preset: "personal", replace: true })).status).toBe(200);
		expect((await (await stub.fetch("https://agent/runner-tokens?runner=box", { method: "DELETE" })).json()) as unknown).toMatchObject({ revoked: true });
		await unthrottle(stub);
		expect(await poll(stub, revoked)).toEqual({ status: 404, body: { status: "gone" } });
		expect((await tokens(stub)).map((t) => t.runnerId)).not.toContain("box");

		// A claim approved to replace a machine that is revoked as it collects (its approval left in place) is refused too.
		const late = await claim(stub);
		await mintRunnerToken(stub, "box");
		expect((await approve(stub, { code: late.code, name: "Box", preset: "personal", replace: true })).status).toBe(200);
		await inside(stub, (instance) => instance.tokens.revoke("box"));
		await unthrottle(stub);
		expect(await poll(stub, late)).toMatchObject({ status: 409, body: { status: "refused" } });
		expect((await tokens(stub)).map((t) => t.runnerId)).not.toContain("box");
	});

	it("lets the newer of two approvals as one machine win, and of two collections at once for one new id, mints one credential", async () => {
		const stub = agent("fix-same-id");
		const first = await claim(stub);
		const second = await claim(stub);
		expect((await approve(stub, { code: first.code, name: "Box", preset: "personal" })).status).toBe(200);
		// The first machine's pairing stopped before it collected; the same machine, paired again, shows a new code.
		expect(await approve(stub, { code: second.code, name: "Box", preset: "personal" })).toMatchObject({ status: 200, body: { runnerId: "box" } });
		await unthrottle(stub);
		expect(await poll(stub, first)).toEqual({ status: 404, body: { status: "gone" } });
		// Both approved anyway (as by two requests whose checks ran before either wrote): both collect at the same moment.
		const third = await claim(stub);
		await inside(stub, (_, state) => {
			const key = `pair-claim:${normalCode(third.code)}`;
			state.storage.kv.put(key, { ...state.storage.kv.get<object>(key), approval: { runnerId: "box", name: "Box", preset: "personal", replace: false } });
		});
		const ask = (claimed: Claim) => new Request("https://agent/runner/pair/poll", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code: claimed.code, secret: claimed.secret }) });
		await unthrottle(stub);
		const answers = await inside(stub, async (instance) => {
			const both: Response[] = await Promise.all([instance.collectPairing(ask(second)), instance.collectPairing(ask(third))]);
			return Promise.all(both.map(async (response) => ({ status: response.status, body: (await response.json()) as any })));
		});
		expect(answers.map((answer) => answer.status).sort()).toEqual([200, 409]);
		const won = answers.find((answer) => answer.status === 200)!;
		await fakeRunner(stub, { runnerId: "box", token: won.body.token });
	});

	it("checks the expected credential and mints in one step, so a revoke while the credential is hashed holds", async () => {
		const stub = agent("fix-tokens");
		await inside(stub, async (instance) => {
			const store = instance.tokens;
			await store.mint("box");
			const stamp = store.stamp("box");
			// The revoke runs while the mint waits for its hash, as another request would.
			const minting = store.mintIf("box", stamp);
			store.revoke("box");
			expect(await minting).toBeUndefined();
			expect(store.stamp("box")).toBeUndefined();
			// Two mints for a new id at once: one wins, and its token is the one stored.
			const [a, b] = await Promise.all([store.mintIf("new", undefined), store.mintIf("new", undefined)]);
			expect([a, b].filter(Boolean)).toHaveLength(1);
			expect(await store.verify("new", a ?? b)).toBe(store.stamp("new"));
			// An unguarded mint reads the credential it replaces after its hash: a revoke meanwhile isn't kept as the previous one.
			await store.mint("named", { name: "Named" });
			const remint = store.mint("named");
			store.revoke("named");
			await remint;
			expect(store.list().find((t: { runnerId: string }) => t.runnerId === "named")?.name).toBeUndefined();
		});
	});

	it("drops the primary when a Restricted machine replaces it, and tells the clients once", async () => {
		const stub = agent("fix-primary");
		await mintRunnerToken(stub, "studio", { name: "Studio" });
		await stub.fetch("https://agent/runner-tokens", { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ runnerId: "studio", primary: true }) });
		const claimed = await claim(stub);
		expect((await approve(stub, { code: claimed.code, name: "Studio", preset: "restricted", replace: true })).status).toBe(200);
		await unthrottle(stub);
		await inside(stub, (instance) => {
			const clients = instance.clients;
			const broadcast = clients.broadcastRunners.bind(clients);
			instance.broadcasts = 0;
			clients.broadcastRunners = () => {
				instance.broadcasts++;
				broadcast();
			};
		});
		expect((await poll(stub, claimed)).body).toMatchObject({ status: "approved", preset: "restricted" });
		const { primary, broadcasts } = await inside(stub, (instance, state) => ({ primary: state.storage.kv.get("primary-runner"), broadcasts: instance.broadcasts }));
		expect(primary).toBeUndefined();
		expect(broadcasts).toBe(1);
		// Made Personal again, it doesn't come back as primary on its own.
		await stub.fetch("https://agent/runner-tokens", { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ runnerId: "studio", preset: "personal" }) });
		expect(await inside(stub, (_, state) => state.storage.kv.get("primary-runner"))).toBeUndefined();
	});

	it("gives the machine how long its code lives, so a clock off the Worker's times it right", async () => {
		const claimed = (await post(agent("fix-expires-in"), "/runner/pair", {})).body as Claim & { expiresIn: number };
		expect(claimed.expiresIn).toBe(PAIR_TTL_MS / 1000);
	});

	it("routes through the Worker under Access: the claim with no sign-in, the approval only with one", async () => {
		const bearerEnv = { ...env, PI_TERM_TOKEN: "test-token" } as unknown as Env;
		const accessEnv = { ...bearerEnv, ACCESS_TEAM_DOMAIN: "team.cloudflareaccess.com", ACCESS_AUD: "aud-123" } as unknown as Env;
		const claimed = await worker.fetch(new Request("https://agent/runner/pair", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ host: "box" }) }), accessEnv);
		expect(claimed.status).toBe(200);
		const { code, secret } = (await claimed.json()) as Claim;
		const asked = await worker.fetch(new Request("https://agent/runner/pair/poll", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code, secret }) }), accessEnv);
		expect(await asked.json()).toEqual({ status: "pending" });
		// Under Access the bearer token is no sign-in, and neither is nothing.
		for (const headers of [{}, { authorization: "Bearer test-token" }] as Record<string, string>[]) {
			const response = await worker.fetch(new Request("https://agent/pairing/check", { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify({ code }) }), accessEnv);
			expect(response.status).toBe(401);
		}
		// Before Access, the bearer token signs the user in: the code is checked and approved through the Worker.
		const bearer = { "content-type": "application/json", authorization: "Bearer test-token" };
		const mine = (await (await worker.fetch(new Request("https://agent/runner/pair", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }), bearerEnv)).json()) as Claim;
		const seen = await worker.fetch(new Request("https://agent/pairing/check", { method: "POST", headers: bearer, body: JSON.stringify({ code: mine.code }) }), bearerEnv);
		expect(await seen.json()).toMatchObject({ code: mine.code, approved: false });
		const approved = await worker.fetch(new Request("https://agent/pairing/approve", { method: "POST", headers: bearer, body: JSON.stringify({ code: mine.code, name: "Worker Box", preset: "restricted" }) }), bearerEnv);
		expect(await approved.json()).toMatchObject({ approved: true, runnerId: "worker-box" });
	});
});

describe("round 2 review fixes (PR #319): an approval not yet collected gives way to the user's later change", () => {
	const patch = (stub: DurableObjectStub, body: unknown) => stub.fetch("https://agent/runner-tokens", { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
	const remove = async (stub: DurableObjectStub, runnerId: string) => (await stub.fetch(`https://agent/runner-tokens?runner=${runnerId}`, { method: "DELETE" })).json();

	it("takes back an approval as a new machine when the user removes that machine before it collects, and frees its name", async () => {
		const stub = agent("fix2-remove-new");
		const claimed = await claim(stub);
		expect(await approve(stub, { code: claimed.code, name: "Work", preset: "personal" })).toMatchObject({ status: 200, body: { runnerId: "work", replaces: false } });
		// Nothing was paired as work yet, so nothing is revoked; the approval is what is taken back.
		expect(await remove(stub, "work")).toEqual({ runnerId: "work", revoked: false, cancelled: true });
		await unthrottle(stub);
		expect(await poll(stub, claimed)).toEqual({ status: 404, body: { status: "gone" } });
		expect(await tokens(stub)).toEqual([]);
		// The same machine, pairing again, is approved as work at once.
		const again = await claim(stub);
		expect((await approve(stub, { code: again.code, name: "Work", preset: "personal" })).status).toBe(200);
		expect((await poll(stub, again)).body).toMatchObject({ status: "approved", runnerId: "work" });
		// A removal that takes back nothing says so as before.
		expect(await remove(stub, "nothing")).toEqual({ runnerId: "nothing", revoked: false });
	});

	it("frees a machine's name for a new approval once a mint (pt runner-token) supersedes the one before", async () => {
		const stub = agent("fix2-mint");
		await mintRunnerToken(stub, "box", { name: "Box" });
		const stale = await claim(stub);
		expect((await approve(stub, { code: stale.code, name: "Box", preset: "personal", replace: true })).status).toBe(200);
		await mintRunnerToken(stub, "box", { replace: true });
		const fresh = await claim(stub);
		expect(await approve(stub, { code: fresh.code, name: "Box", preset: "restricted", replace: true })).toMatchObject({ status: 200, body: { replaces: true } });
		await unthrottle(stub);
		expect(await poll(stub, stale)).toEqual({ status: 404, body: { status: "gone" } });
		expect((await poll(stub, fresh)).body).toMatchObject({ status: "approved", runnerId: "box", preset: "restricted" });
		expect((await tokens(stub)).find((t) => t.runnerId === "box")?.caps).toEqual(RESTRICTED);
	});

	it("keeps a preset or name changed after the approval: the code approved to replace that machine goes", async () => {
		const stub = agent("fix2-patch");
		await mintRunnerToken(stub, "box", { name: "Box" });
		const claimed = await claim(stub);
		expect((await approve(stub, { code: claimed.code, name: "Box", preset: "personal", replace: true })).status).toBe(200);
		expect((await patch(stub, { runnerId: "box", preset: "restricted", name: "Locked Box" })).status).toBe(200);
		await unthrottle(stub);
		expect(await poll(stub, claimed)).toEqual({ status: 404, body: { status: "gone" } });
		expect((await tokens(stub)).find((t) => t.runnerId === "box")).toMatchObject({ name: "Locked Box", caps: RESTRICTED });
		// A refused change (a Restricted machine made primary) changes nothing, so it takes nothing back.
		const kept = await claim(stub);
		expect((await approve(stub, { code: kept.code, name: "Box", preset: "personal", replace: true })).status).toBe(200);
		expect((await patch(stub, { runnerId: "box", primary: true })).status).toBe(400);
		expect((await poll(stub, kept)).body).toMatchObject({ status: "approved", runnerId: "box", preset: "personal" });
	});

	it("stores only the fields a claim has, whatever its caller passes", async () => {
		const stored = await inside(agent("fix2-facts"), async (_, state) => {
			const pairings = new Pairings(state.storage.kv);
			const made = await pairings.claim({ host: "box", approval: { runnerId: "mac", name: "Mac", preset: "personal", replace: true }, secretHash: "0" } as never);
			if ("refused" in made) throw new Error(made.refused);
			return state.storage.kv.get<Record<string, unknown>>(`pair-claim:${made.code}`);
		});
		expect(Object.keys(stored ?? {}).sort()).toEqual(["createdAt", "expiresAt", "host", "secretHash"]);
		expect(stored?.secretHash).not.toBe("0");
	});

	it("answers a pairing route that throws with the JSON error every other route gives", async () => {
		const stub = agent("fix2-throw");
		await inside(stub, (instance) => {
			instance.pairings.limited = () => {
				throw new Error("boom");
			};
		});
		const response = await stub.fetch("https://agent/pairing/check", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code: "ABCD-2345" }) });
		expect(response.status).toBe(500);
		expect(await response.json()).toEqual({ error: "Error: boom" });
	});
});
