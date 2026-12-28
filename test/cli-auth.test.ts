import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
// @ts-expect-error the source as text (vite's ?raw), to read every route it names
import agentSource from "../src/agent-do.ts?raw";
// @ts-expect-error as above
import workerSource from "../src/index.ts?raw";
import { setAgentDepsFactory } from "../src/agent-do.ts";
import { CLI_LOGIN_HEADER, USER_EMAIL_HEADER } from "../src/auth.ts";
import { BadTries, CLI_BAD_TRIES, CLI_IDLE_MS, CLI_LIVE_CLAIMS, CLI_LOGIN_ENDED, CLI_MAX_AGE_MS, CLI_ROUTES, CliClaims, cliRoute, CliTokens, MAX_CLI_LOGINS, newCliToken } from "../src/cli-auth.ts";
import type { ServerToClient } from "../src/clients.ts";
import { OWNER_EMAIL_KEY } from "../src/email/recipients.ts";
import worker, { type Env } from "../src/index.ts";
import { UPDATE_REQUIRED } from "../src/runner/protocol.ts";
import { PAIR_LIMITS, PAIR_TTL_MS } from "../src/runner/pairing.ts";
import { versions } from "../src/runner/versions.ts";

const faux = fauxProvider({ provider: "faux", models: [{ id: "chat" }] });
const shipped = { ...versions };

beforeEach(() => {
	faux.setResponses([]);
	setAgentDepsFactory(() => {
		const models = createModels();
		models.setProvider(faux.provider);
		return { models, model: { provider: "faux", modelId: "chat" }, cloud: { start: async () => {}, touch: async () => {} } };
	});
});
afterEach(() => void Object.assign(versions, shipped));

const agent = (name: string) => env.AGENT.get(env.AGENT.idFromName(name));
const inside = runInDurableObject as unknown as <T>(stub: DurableObjectStub, fn: (instance: any, state: DurableObjectState) => T | Promise<T>) => Promise<T>;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Through the Worker, as pt asks: `name` is the agent, which RUNNER_AGENTS lists. `extra`: the Worker's other settings. */
const through = (name: string, extra: Partial<Env> = {}) => ({ ...env, RUNNER_AGENTS: name, ...extra }) as unknown as Env;
const ACCESS = { ACCESS_TEAM_DOMAIN: "team.cloudflareaccess.com", ACCESS_AUD: "aud" };
/** A Worker whose AgentDO must not be reached at all. */
const asleep = () => ({ ...env, AGENT: { get: () => expect.unreachable("AGENT.get"), idFromName: () => expect.unreachable("AGENT.idFromName") } }) as unknown as Env;

type Init = { method?: string; body?: unknown; headers?: Record<string, string>; env?: Partial<Env> };
async function cli(name: string, path: string, { method, body, headers, env: extra }: Init = {}) {
	const at = `https://pi.example.com/cli${path}${path.includes("?") ? "&" : "?"}agent=${name}`;
	const response = await worker.fetch(
		new Request(at, { method: method ?? (body === undefined ? "GET" : "POST"), headers: { ...(body !== undefined && { "content-type": "application/json" }), ...headers }, ...(body !== undefined && { body: JSON.stringify(body) }) }),
		through(name, extra),
	);
	return { status: response.status, body: (await response.json()) as any };
}
/** The signed-in user's browser, past the Worker's sign-in. */
async function user(name: string, path: string, { method, body, headers }: Init = {}) {
	const response = await agent(name).fetch(`https://pi.example.com${path}`, { method: method ?? (body === undefined ? "GET" : "POST"), headers: { ...(body !== undefined && { "content-type": "application/json" }), ...headers }, ...(body !== undefined && { body: JSON.stringify(body) }) });
	return { status: response.status, body: (await response.json()) as any };
}

const DEVICE = "pt-install-0001";
const claim = async (name: string, body: object = {}, headers?: Record<string, string>) => (await cli(name, "/login", { body: { deviceId: DEVICE, host: "studio", os: "darwin", ...body }, headers })).body as { code: string; secret: string };
const poll = (name: string, { code, secret }: { code: string; secret: string }) => cli(name, "/login/poll", { body: { code, secret } });
async function login(name: string, body: object = {}): Promise<{ tokenId: string; token: string; bearer: Record<string, string> }> {
	const claimed = await claim(name, body);
	expect((await user(name, "/cli-logins/approve", { body: { code: claimed.code } })).status).toBe(200);
	const { body: got } = await poll(name, claimed);
	return { ...got, bearer: { authorization: `Bearer ${got.token}` } };
}

async function open(name: string, bearer: Record<string, string>, query = "") {
	const response = await worker.fetch(new Request(`https://pi.example.com/cli/client?agent=${name}&kind=pt&version=1.0.0${query}`, { headers: { upgrade: "websocket", ...bearer } }), through(name));
	expect(response.status).toBe(101);
	const socket = response.webSocket!;
	socket.accept();
	const received: ServerToClient[] = [];
	let closed: number | undefined;
	socket.addEventListener("message", (event) => void received.push(JSON.parse(event.data as string)));
	socket.addEventListener("close", (event) => void (closed = event.code));
	const until = async <T,>(read: () => T | undefined, what: string): Promise<T> => {
		for (let i = 0; i < 250; i++) {
			const value = read();
			if (value !== undefined) return value;
			await sleep(20);
		}
		throw new Error(`never: ${what}`);
	};
	return {
		socket,
		received,
		send: (message: unknown) => socket.send(JSON.stringify(message)),
		next: (match: (m: ServerToClient) => boolean) => until(() => received.find(match), "that message"),
		closed: () => until(() => closed, "closed"),
		isClosed: () => closed !== undefined,
	};
}

/** A login as if it was approved, or last used, that long ago. */
const age = (name: string, tokenId: string, change: { createdAt?: number; lastUsedAt?: number }) =>
	inside(agent(name), (_, state) => state.storage.kv.put(`cli-token:${tokenId}`, { ...state.storage.kv.get<object>(`cli-token:${tokenId}`), ...change }));

const card = (instance: any, id: string, more: object = {}) => instance.ctx.storage.kv.put(`approval:${id}`, { id, what: "Push to main", detail: "git push", conversationId: "1", at: Date.now(), ...more });

describe("logging in", () => {
	for (const [how, extra] of [["without Access", {}], ["with Access", ACCESS]] as const) {
		it(`claims a code, waits for the browser's approval and collects a token once, ${how}`, async () => {
			const name = `cli-flow-${how.replace(" ", "-")}`;
			const from = { "cf-connecting-ip": "198.51.100.9", "cf-ipcountry": "NL" };
			const claimed = await cli(name, "/login", { body: { deviceId: DEVICE, host: "studio", os: "darwin", label: "Work <b>" }, headers: from, env: extra });
			expect(claimed).toEqual({ status: 200, body: { code: expect.stringMatching(/^[0-9A-Z]{4}-[0-9A-Z]{4}$/), secret: expect.stringMatching(/^ptlc_[0-9a-f]{64}$/), expiresAt: expect.any(Number), expiresIn: 600, interval: 5, approveAt: `${env.PUBLIC_URL}/#settings` } });
			const { code, secret } = claimed.body;
			expect(await cli(name, "/login/poll", { body: { code, secret }, env: extra })).toEqual({ status: 200, body: { status: "pending" } });
			expect(await cli(name, "/login/poll", { body: { code, secret }, env: extra })).toEqual({ status: 429, body: { status: "slow-down" } });

			const seen = await user(name, "/cli-logins/check", { body: { code: code.toLowerCase() }, headers: { "cf-connecting-ip": "203.0.113.7", "cf-ipcountry": "DE" } });
			expect(seen.body).toMatchObject({ code, label: "Work b", host: "studio", os: "darwin", address: "198.51.100.9", country: "NL", approved: false, you: { address: "203.0.113.7", country: "DE" } });
			expect(await user(name, "/cli-logins/approve", { body: { code } })).toEqual({ status: 200, body: { approved: true, label: "Work b" } });
			expect((await user(name, "/cli-logins/approve", { body: { code } })).status).toBe(409);
			// Approved, there is still no login: it is made as pt collects it.
			expect((await user(name, "/cli-logins")).body).toEqual({ logins: [] });

			const got = await cli(name, "/login/poll", { body: { code, secret }, env: extra });
			expect(got).toEqual({ status: 200, body: { status: "approved", tokenId: expect.stringMatching(/^[0-9a-f]{16}$/), token: expect.stringMatching(/^ptc_[0-9a-f]{16}\.[0-9a-f]{64}$/), label: "Work b", createdAt: expect.any(Number), expiresAt: expect.any(Number) } });
			expect(got.body.expiresAt - got.body.createdAt).toBe(CLI_IDLE_MS);
			expect((await cli(name, "/login/poll", { body: { code, secret }, env: extra })).body).toEqual({ status: "gone" });

			const bearer = { authorization: `Bearer ${got.body.token}` };
			expect(await cli(name, "/whoami", { headers: bearer, env: extra })).toEqual({ status: 200, body: { kind: "cli", tokenId: got.body.tokenId, label: "Work b", deviceId: DEVICE, host: "studio", os: "darwin", address: "198.51.100.9", country: "NL", createdAt: expect.any(Number), lastUsedAt: expect.any(Number), expiresAt: expect.any(Number) } });
			expect((await user(name, "/devices")).body.devices).toMatchObject([{ id: DEVICE, kind: "pt", autoLabel: "pt on studio" }]);
			// Only hashes are kept, and neither they nor the token are listed.
			const stored = JSON.stringify(await inside(agent(name), (_, state) => [...state.storage.kv.list({ prefix: "cli-" })]));
			expect(stored).not.toContain(secret.slice(5));
			expect(stored).not.toContain(got.body.token.split(".")[1]);
			const listed = await user(name, "/cli-logins");
			expect(listed.body.logins).toMatchObject([{ tokenId: got.body.tokenId, label: "Work b", online: false }]);
			expect(JSON.stringify(listed.body)).not.toMatch(/hash|ptc_/);
		});
	}

	it("makes one token however many polls come at once, and none for a wrong secret, a refused or an expired approval", async () => {
		const name = "cli-once";
		const claimed = await claim(name);
		await user(name, "/cli-logins/approve", { body: { code: claimed.code } });
		expect((await poll(name, { ...claimed, secret: `ptlc_${"0".repeat(64)}` })).status).toBe(404);
		const answers = await Promise.all(Array.from({ length: 8 }, () => poll(name, claimed)));
		expect(answers.filter((a) => a.body.status === "approved")).toHaveLength(1);
		expect(answers.filter((a) => a.body.status === "gone" && a.status === 404)).toHaveLength(7);
		expect((await user(name, "/cli-logins")).body.logins).toHaveLength(1);

		const refused = await claim(name);
		expect((await user(name, "/cli-logins/refuse", { body: { code: refused.code } })).status).toBe(200);
		expect((await poll(name, refused)).status).toBe(404);

		const late = await claim(name);
		await user(name, "/cli-logins/approve", { body: { code: late.code } });
		await inside(agent(name), (_, state) => {
			const key = `cli-claim:${late.code.replace("-", "")}`;
			state.storage.kv.put(key, { ...state.storage.kv.get<object>(key), expiresAt: Date.now() - 1 });
		});
		expect((await poll(name, late)).status).toBe(404);
		expect((await user(name, "/cli-logins")).body.logins).toHaveLength(1);
	});

	it("keeps 20 logins at most, counting those approved and not yet collected", async () => {
		const name = "cli-cap";
		await inside(agent(name), async (instance) => {
			for (let i = 0; i < MAX_CLI_LOGINS - 1; i++) instance.cliTokens.add(await newCliToken(), { label: `pt ${i}`, deviceId: DEVICE });
		});
		const [last, over] = [await claim(name), await claim(name)];
		expect((await user(name, "/cli-logins/approve", { body: { code: last.code } })).status).toBe(200);
		expect(await user(name, "/cli-logins/approve", { body: { code: over.code } })).toMatchObject({ status: 409, body: { error: expect.stringContaining("revoke one") } });
		expect((await poll(name, last)).body.status).toBe("approved");
	});

	it("answers the browser's side only as JSON from the app's own origin", async () => {
		const name = "cli-csrf";
		const { code } = await claim(name);
		const { tokenId } = await login(name);
		for (const [headers, path, method] of [
			[{ "content-type": "text/plain" }, "/cli-logins/approve", "POST"],
			[{ "content-type": "application/json", origin: "https://apps.example.com" }, "/cli-logins/approve", "POST"],
			[{ "content-type": "application/json", "sec-fetch-site": "same-site" }, "/cli-logins/refuse", "POST"],
			[{}, `/cli-logins/${tokenId}`, "DELETE"],
			[{ "content-type": "application/json", origin: "https://apps.example.com" }, `/cli-logins/${tokenId}`, "DELETE"],
		] as [Record<string, string>, string, string][]) {
			expect((await agent(name).fetch(`https://pi.example.com${path}`, { method, headers, body: JSON.stringify({ code }) })).status, `${method} ${path}`).toBe(403);
		}
		expect((await user(name, "/cli-logins/check", { body: { code } })).body.approved).toBe(false);
		// Outside /cli, so behind the user's own sign-in: a CLI login's token is none.
		const { bearer } = await login(name);
		for (const [path, method] of [["/cli-logins", "GET"], ["/cli-logins/approve", "POST"], [`/cli-logins/${tokenId}`, "DELETE"], ["/runner-tokens", "GET"], ["/client", "GET"]]) {
			for (const extra of [{}, ACCESS]) expect((await worker.fetch(new Request(`https://pi.example.com${path}?agent=${name}`, { method, headers: bearer }), through(name, { PI_TERM_TOKEN: "user", ...extra }))).status, path).toBe(401);
		}
	});
});

describe("what the Worker lets through to /cli", () => {
	const good = `Bearer ptc_${"0".repeat(16)}.${"0".repeat(64)}`;
	const ask = async (path: string, init: RequestInit = {}, at = asleep()) => (await worker.fetch(new Request(`https://pi.example.com${path}`, init), at)).status;

	it("refuses a page, a cookie, a token anywhere but its header, and what is malformed or too long, without waking the agent", async () => {
		const json = { "content-type": "application/json" };
		const body = "{}";
		for (const extra of [{ origin: "https://evil.example" }, { origin: "https://pi.example.com" }, { origin: "null" }, { "sec-fetch-site": "cross-site" }, { "sec-fetch-site": "same-origin" }] as Record<string, string>[]) {
			expect(await ask("/cli/login", { method: "POST", body, headers: { ...json, ...extra } }), JSON.stringify(extra)).toBe(403);
			expect(await ask("/cli/client", { headers: { upgrade: "websocket", authorization: good, ...extra } })).toBe(403);
			expect(await ask("/cli/approvals/x", { method: "POST", body, headers: { ...json, authorization: good, ...extra } })).toBe(403);
		}
		expect(await ask("/cli/whoami", { headers: { authorization: good, cookie: "CF_Authorization=x" } })).toBe(400);
		expect(await ask("/cli/client", { headers: { upgrade: "websocket", "sec-websocket-protocol": `bearer.${good.slice(7)}` } })).toBe(400);
		for (const query of [`token=${good.slice(7)}`, "authorization=x", "drafts=1"]) expect(await ask(`/cli/client?${query}`, { headers: { upgrade: "websocket", authorization: good } }), query).toBe(400);
		expect(await ask("/cli/agents?q=1", { headers: { authorization: good } })).toBe(400);
		for (const authorization of ["", "Bearer", good.slice(7), `${good}0`, good.replace("ptc_", "ptr_"), good.toUpperCase(), `${good} x`, `Bearer ${"a".repeat(5000)}`]) expect(await ask("/cli/whoami", { headers: { authorization } }), authorization.slice(0, 40)).toBe(401);
		expect(await ask("/cli/login", { method: "POST", body })).toBe(415);
		expect(await ask("/cli/login", { method: "POST", headers: json, body: "x".repeat(5000) })).toBe(413);
		expect(await ask("/cli/login/poll", { method: "POST", headers: json, body: new ReadableStream({ start: (c) => (c.enqueue(new Uint8Array(5000)), c.close()) }) })).toBe(413);
		expect(await ask(`/cli/client?label=${"x".repeat(3000)}`, { headers: { upgrade: "websocket", authorization: good } })).toBe(414);
		expect(await ask("/cli/client", { headers: { authorization: good } })).toBe(426);
		expect(await ask("/cli/login?agent=made-up", { method: "POST", headers: json, body })).toBe(404);
		expect(await ask("/cli/whoami?agent=made-up", { headers: { authorization: good } })).toBe(404);
	});

	it("takes what Node's own fetch sends: no Origin and no Sec-Fetch-Site", async () => {
		const name = "cli-node-headers";
		expect((await cli(name, "/login", { body: { deviceId: DEVICE }, headers: { accept: "*/*", "accept-language": "*", "sec-fetch-mode": "cors", "user-agent": "node" } })).status).toBe(200);
		expect((await cli(name, "/login", { body: {} })).status).toBe(400);
	});
});

/** The allowlist itself, written out: a route added to it, or one made wider, is a decision, made here too. */
const CHAT = "(?:main|[1-9]\\d{0,14})";
const TABLE = [
	"POST ^/cli/login$ public",
	"POST ^/cli/login/poll$ public",
	"GET ^/cli/client$ login",
	"GET ^/cli/whoami$ login",
	"POST ^/cli/logout$ login",
	"GET ^/cli/agents$ login",
	"GET ^/cli/runners$ login",
	`GET ^/cli/conversations/${CHAT}/machine$ login`,
	`POST ^/cli/conversations/${CHAT}/machine$ login`,
	"GET ^/cli/approvals$ login",
	"POST ^/cli/approvals/[^/]{1,400}$ login",
];
/** Of the paths realPaths makes, those a CLI login may ask. */
const ALLOWED = ["GET /cli/agents", "GET /cli/approvals", "GET /cli/client", "GET /cli/conversations/1/machine", "GET /cli/conversations/main/machine", "GET /cli/runners", "GET /cli/whoami", "POST /cli/approvals/1", "POST /cli/approvals/x", "POST /cli/conversations/1/machine", "POST /cli/conversations/main/machine", "POST /cli/login", "POST /cli/login/poll", "POST /cli/logout"];
const METHODS = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"];

/**
 * Every path the two sources name as a route, so one added there is in this list by itself, each with what the AgentDO
 * matches below some of them by pattern. What those miss, TABLE catches.
 */
function realPaths(): string[] {
	const named = new Set<string>();
	for (const source of [agentSource, workerSource] as string[]) for (const [, path] of source.matchAll(/["'`](\/[a-z][a-z0-9/-]*)["'`]/g)) named.add(path!.replace(/\/$/, ""));
	return [...named].filter((path) => path !== "").flatMap((path) => [path, `${path}/x`, `${path}/1`, `${path}/1/machine`, `${path}/main/machine`, `${path}/x/folders`, `${path}/1/entries`, `${path}/x/brief`, `${path}/x/grants`]);
}

describe("the route scope", () => {
	it("allows the short list and nothing else of every route there is, under /cli and as the AgentDO names it", async () => {
		const paths = [...new Set(realPaths().flatMap((path) => [path, `/cli${path}`]).concat("/cli", "/cli/", "/cli/login/poll", "/cli//agents", "/cli/agents/", "/cli/conversations/0/machine", "/cli/conversations/1/machine/", "/cli/approvals/", "/cli/approvals/x/y"))];
		for (const known of ["/pairing", "/runner-tokens", "/cli-logins", "/machines", "/connectors", "/plugins", "/sandbox", "/git-policy", "/branch-rules", "/github-ci", "/devices", "/submit", "/approval-grants", "/agents", "/jobs"]) expect(paths, known).toContain(`/cli${known}`);
		const allowed = paths.flatMap((path) => METHODS.filter((method) => cliRoute(method, path) !== undefined).map((method) => `${method} ${path}`));
		expect(allowed.sort()).toEqual(ALLOWED);
		expect(CLI_ROUTES.map(([method, path, access]) => `${method} ${path.source.replaceAll("\\/", "/")} ${access}`)).toEqual(TABLE);
	});

	it("answers 404 at the Worker for the rest, and 403 at the AgentDO for a route wired by mistake", async () => {
		const name = "cli-scope";
		const { tokenId, bearer } = await login(name);
		const stub = agent(name);
		const paths = [...new Set(realPaths())].filter((path) => !path.startsWith("/cli"));
		const refused = paths.flatMap((path) => ["GET", "POST", "PATCH", "DELETE"].map((method) => [method, path] as const));
		expect(refused.length).toBeGreaterThan(400);
		const before = await inside(stub, (_, state) => [...state.storage.kv.list({ prefix: "runner-token:" })].length);
		for (const [method, path] of refused) {
			if (!ALLOWED.includes(`${method} /cli${path}`)) expect((await worker.fetch(new Request(`https://pi.example.com/cli${path}`, { method, headers: bearer }), asleep())).status, `${method} /cli${path}`).toBe(404);
		}
		// As if the Worker had sent it on: with the login's identity, the path as the app's own, and as /cli's. Asked inside
		// the object: thousands of requests to it one by one take longer than a test may on a busy machine.
		const wired = refused.flatMap(([method, path]) => [`${method} ${path}`, `${method} /cli${path}`]).filter((at) => !ALLOWED.includes(at));
		const answers = await inside(stub, async (instance) => {
			const statuses: string[] = [];
			for (const at of wired) {
				const [method, path] = at.split(" ");
				statuses.push(`${at} ${(await instance.fetch(new Request(`https://pi.example.com${path}`, { method, headers: { ...bearer, [CLI_LOGIN_HEADER]: tokenId } }))).status}`);
			}
			return statuses;
		});
		expect(answers).toEqual(wired.map((at) => `${at} 403`));
		expect(await inside(stub, (_, state) => [...state.storage.kv.list({ prefix: "runner-token:" })].length)).toBe(before);
	});

	it("answers what it does allow, as the app's own routes do", async () => {
		const name = "cli-allowed";
		const { bearer } = await login(name);
		expect((await cli(name, "/agents", { headers: bearer })).body).toMatchObject({ agents: [] });
		expect(await cli(name, "/runners", { headers: bearer })).toEqual({ status: 200, body: [] });
		expect((await cli(name, "/conversations/main/machine", { headers: bearer })).body).toHaveProperty("machines");
		expect((await cli(name, "/conversations/main/machine", { headers: bearer, body: { machine: "" } })).status).toBe(400);
		expect((await cli(name, "/conversations/77/machine", { headers: bearer })).status).toBe(404);
	});

	it("answers an approval once, never for good", async () => {
		const name = "cli-approvals";
		const { bearer } = await login(name);
		await inside(agent(name), (instance) => {
			card(instance, "push:1", { kind: "push" });
			card(instance, "push:2");
			card(instance, "ci:1", { ci: { repo: "me/app", workflows: [], trees: [] } });
		});
		const answer = (id: string, body: unknown) => cli(name, `/approvals/${encodeURIComponent(id)}`, { headers: bearer, body });
		expect((await cli(name, "/approvals", { headers: bearer })).body.pending).toHaveLength(3);
		for (const always of [true, "yes", 1]) expect((await answer("push:1", { approve: true, always })).status).toBe(403);
		expect((await answer("push:1", {})).status).toBe(400);
		// A repository's CI stays approved until it is revoked: yes is the app's to say, no is anyone's.
		expect((await answer("ci:1", { approve: true })).status).toBe(403);
		expect((await cli(name, "/approvals", { headers: bearer })).body.pending).toHaveLength(3);
		expect(await answer("push:1", { approve: true, always: false })).toEqual({ status: 200, body: { decided: true } });
		expect(await answer("push:2", { approve: false })).toEqual({ status: 200, body: { decided: true } });
		expect(await answer("ci:1", { approve: false })).toEqual({ status: 200, body: { decided: true } });
		expect((await user(name, "/approval-grants")).body).toEqual({ grants: [] });
		expect((await user(name, "/github-ci")).body).toEqual({ repositories: [] });
		expect((await cli(name, "/approvals/%FF", { headers: bearer, body: { approve: true } })).status).toBe(404);
	});
});

describe("the identity headers", () => {
	it("are the Worker's alone: a client's own are dropped on every route it sends on, the ones Access bypasses too", async () => {
		const seen: Record<string, [string | null, string | null]> = {};
		const AGENT = { idFromName: (n: string) => n, get: () => ({ fetch: async (request: Request) => ((seen[new URL(request.url).pathname] = [request.headers.get(CLI_LOGIN_HEADER), request.headers.get(USER_EMAIL_HEADER)]), Response.json({})) }) };
		const at = { ...env, PI_TERM_TOKEN: "user", AGENT } as unknown as Env;
		const forged = { [CLI_LOGIN_HEADER]: "f".repeat(16), [USER_EMAIL_HEADER]: "eve@example.org", "content-type": "application/json" };
		const own = `ptc_${"a".repeat(16)}.${"b".repeat(64)}`;
		const post = ["/runner/pair", "/runner/pair/poll", "/cli/login", "/cli/login/poll"];
		const bypass = ["/runner", "/runner/upload/t", "/runner/workspace/t", "/runner/project/t", "/runner/media", "/runner/media/t", "/runner/skills", "/connector-callback", "/plugins/x/callback", ...post];
		const signedIn = [...(workerSource as string).match(/const AGENT_PATHS = new Set\(\[(.*?)\]\)/)![1]!.matchAll(/"([^"]+)"/g)].map(([, path]) => path!).filter((path) => path !== "/runner");
		for (const path of [...bypass, ...signedIn]) {
			const method = post.includes(path) ? "POST" : "GET";
			await worker.fetch(new Request(`https://pi.example.com${path}`, { method, headers: { ...forged, authorization: "Bearer user" }, ...(method === "POST" && { body: "{}" }) }), at);
			expect(seen[path], path).toEqual([null, null]);
		}
		// Under /cli the login is the token's, whatever the client's header says.
		await worker.fetch(new Request("https://pi.example.com/cli/whoami", { headers: { ...forged, authorization: `Bearer ${own}` } }), at);
		expect(seen["/cli/whoami"]).toEqual(["a".repeat(16), null]);
	});

	it("name no login a token doesn't prove, and a CLI login never becomes the owner's email", async () => {
		const name = "cli-forged";
		const { tokenId, bearer } = await login(name);
		const other = await login(name);
		const direct = async (path: string, headers: Record<string, string>) => (await agent(name).fetch(`https://pi.example.com${path}`, { headers })).status;
		expect(await direct("/cli/whoami", { [CLI_LOGIN_HEADER]: tokenId })).toBe(401);
		expect(await direct("/cli/whoami", bearer)).toBe(401);
		expect(await direct("/cli/whoami", { ...other.bearer, [CLI_LOGIN_HEADER]: tokenId })).toBe(401);
		expect(await direct("/runners", { [CLI_LOGIN_HEADER]: "" })).toBe(401);
		await cli(name, "/whoami", { headers: { ...bearer, [USER_EMAIL_HEADER]: "eve@example.org" } });
		await cli(name, "/login", { body: { deviceId: DEVICE }, headers: { [USER_EMAIL_HEADER]: "eve@example.org" } });
		expect(await inside(agent(name), (_, state) => state.storage.kv.get(OWNER_EMAIL_KEY))).toBeUndefined();
	});
});

describe("the live connection", () => {
	/** Every message a client can send (src/clients.ts ClientToServer) that pt may not, and what is no message. */
	const REFUSED: unknown[] = [
		{ type: "create-agent", requestId: "r", name: "Eve", purpose: "x", model: { provider: "faux", modelId: "chat" }, extensions: [] },
		{ type: "draft", conversationId: 1, text: "x", requestId: "r" },
		{ type: "react", entry: 1, emoji: "👍", on: true, requestId: "r" },
		{ type: "ticker_stop", id: "t", requestId: "r" },
		{ type: "made-up", requestId: "r" },
		{ type: ["submit"], text: "x", requestId: "r" },
		{ requestId: "r" },
		null,
		7,
		"submit",
	];

	it("takes pt's messages and refuses the rest, before and after hibernation", async () => {
		const name = "cli-messages";
		const { tokenId, bearer } = await login(name);
		const pt = await open(name, bearer);
		await pt.next((m) => m.type === "snapshot");
		const errors = () => pt.received.filter((m) => m.type === "error").length;
		const refusesAll = async () => {
			for (const message of REFUSED) {
				const before = errors();
				pt.send(message);
				for (let i = 0; i < 100 && errors() === before; i++) await sleep(10);
				expect(pt.received.filter((m) => m.type === "error").at(-1), JSON.stringify(message)).toMatchObject({ message: expect.stringContaining("a CLI login can't do that") });
			}
			expect((await user(name, "/agents")).body.agents).toEqual([]);
		};
		await refusesAll();
		faux.setResponses([fauxAssistantMessage("Hello.")]);
		pt.send({ type: "submit", text: "hi", requestId: "s1" });
		await pt.next((m) => m.type === "ack" && m.requestId === "s1");
		// Moving to another chat rewrites the attachment: the login stays in it.
		pt.send({ type: "open", conversation: { new: "thread" }, requestId: "o1" });
		await pt.next((m) => m.type === "opened" && m.requestId === "o1");
		pt.send({ type: "presence", visible: true });

		await evictDurableObject(agent(name), { webSockets: "hibernate" });
		await refusesAll();
		expect(await inside(agent(name), (_, state) => state.getWebSockets("client").map((socket) => (socket.deserializeAttachment() as { cliLogin?: string }).cliLogin))).toEqual([tokenId]);
		pt.send({ type: "submit", text: "again", requestId: "s2" });
		await pt.next((m) => m.type === "ack" && m.requestId === "s2");
		expect((await user(name, "/cli-logins")).body.logins).toMatchObject([{ tokenId, online: true }]);
	});

	it("starts no schedule and forgets nothing, which revoking the login wouldn't undo, and leaves the user's draft alone", async () => {
		const name = "cli-lasting";
		const { bearer } = await login(name);
		const pt = await open(name, bearer);
		await pt.next((m) => m.type === "snapshot");
		const { code } = await inside(agent(name), (instance) => {
			instance.clients.drafts.put(1, { text: "my long draft" }, { device: "phone-0000001" });
			return instance.jobs.propose({ title: "t", prompt: "p", schedule: { every: 60 } });
		});
		const forgets = () => inside(agent(name), (_, state) => state.storage.kv.get<unknown[]>("forget-proposals"));
		await inside(agent(name), (_, state) => state.storage.kv.put("forget-proposals", [{ code: "abc234", from: 1, n: 1, at: Date.now() }]));
		for (const [requestId, text] of [["j1", `confirm schedule ${code}`], ["j2", " Approve. "], ["j3", " Confirm forget ABC234 "]]) {
			pt.send({ type: "submit", text, requestId, conversationId: 1 });
			expect(await pt.next((m) => m.type === "error" && m.requestId === requestId)).toMatchObject({ message: expect.stringContaining("do it in the app") });
		}
		faux.setResponses([fauxAssistantMessage("Hello.")]);
		pt.send({ type: "submit", text: "x", requestId: "d1", conversationId: 1, clearsDraft: 9e15 });
		await pt.next((m) => m.type === "ack" && m.requestId === "d1");
		expect(await inside(agent(name), (instance) => [instance.jobs.proposals().length, instance.clients.drafts.get(1).text])).toEqual([1, "my long draft"]);
		expect((await user(name, "/jobs")).body.jobs).toEqual([]);
		// Nor when the proposal comes between the check and the message being taken.
		await inside(agent(name), (instance) => instance.clients.afterSubmit("approve", "j3", false));
		await inside(agent(name), (instance) => instance.clients.afterSubmit("confirm forget abc234", "j3", false));
		expect(await forgets()).toHaveLength(1);
		expect((await user(name, "/jobs")).body.jobs).toEqual([]);
		// The app's own message still does.
		await inside(agent(name), (instance) => instance.clients.afterSubmit("approve", "j4", true));
		await inside(agent(name), (instance) => instance.clients.afterSubmit("confirm forget abc234", "j5", true));
		expect(await forgets()).toEqual([]);
		expect((await user(name, "/jobs")).body.jobs).toHaveLength(1);
	});

	it("says a login ended to a pt that comes back after it, however many wrong tokens its network sent", async () => {
		const name = "cli-came-back";
		const { tokenId, bearer } = await login(name);
		await user(name, `/cli-logins/${tokenId}`, { method: "DELETE", body: {} });
		for (let i = 0; i < CLI_BAD_TRIES; i++) await cli(name, "/whoami", { headers: bearer });
		const pt = await open(name, bearer);
		expect(await pt.closed()).toBe(CLI_LOGIN_ENDED);
		expect(pt.received).toEqual([]);
		expect((await cli(name, "/whoami", { headers: bearer })).status).toBe(429);
	});

	it("is the device the login was approved for, and is turned away when pt is too old, or doesn't say", async () => {
		const name = "cli-device";
		const { bearer } = await login(name);
		const pt = await open(name, bearer, "&device=someone-else-01&label=pt%20on%20studio");
		await pt.next((m) => m.type === "snapshot");
		expect((await user(name, "/devices")).body.devices.map((d: { id: string }) => d.id)).toEqual([DEVICE]);
		// One that names nothing is still "pt on studio", not a browser.
		await (await open(name, bearer)).next((m) => m.type === "snapshot");
		expect((await user(name, "/devices")).body.devices).toMatchObject([{ kind: "pt", autoLabel: "pt on studio" }]);
		versions.minPt = "2.0.0";
		expect(await (await open(name, bearer)).closed()).toBe(UPDATE_REQUIRED);
		const quiet = await worker.fetch(new Request(`https://pi.example.com/cli/client?agent=${name}`, { headers: { upgrade: "websocket", ...bearer } }), through(name));
		quiet.webSocket!.accept();
		expect(await new Promise((resolve) => quiet.webSocket!.addEventListener("close", (event) => resolve(event.code)))).toBe(UPDATE_REQUIRED);
	});

	it("closes at once when the login is revoked, logged out, or its device removed, and only then", async () => {
		const name = "cli-revoke";
		const [a, b, c] = [await login(name), await login(name), await login(name, { deviceId: "pt-install-0002" })];
		const [first, second, third] = [await open(name, a.bearer), await open(name, b.bearer), await open(name, c.bearer)];
		for (const pt of [first, second, third]) await pt.next((m) => m.type === "snapshot");
		expect((await user(name, `/cli-logins/${a.tokenId}`, { method: "DELETE", body: {} })).body).toEqual({ revoked: true });
		expect(await first.closed()).toBe(CLI_LOGIN_ENDED);
		expect((await cli(name, "/whoami", { headers: a.bearer })).status).toBe(401);
		expect((await user(name, `/cli-logins/${a.tokenId}`, { method: "DELETE", body: {} })).status).toBe(404);
		expect([second.isClosed(), third.isClosed()]).toEqual([false, false]);

		expect(await cli(name, "/logout", { headers: b.bearer, body: {} })).toEqual({ status: 200, body: { revoked: true } });
		expect(await second.closed()).toBe(CLI_LOGIN_ENDED);
		expect((await cli(name, "/logout", { headers: b.bearer, body: {} })).status).toBe(401);

		// A login approved for the device and not yet collected goes with it too.
		const waiting = await claim(name, { deviceId: "pt-install-0002" });
		await user(name, "/cli-logins/approve", { body: { code: waiting.code } });
		expect(third.isClosed()).toBe(false);
		expect((await user(name, "/devices/pt-install-0002", { method: "DELETE" })).status).toBe(200);
		await third.closed();
		expect((await cli(name, "/whoami", { headers: c.bearer })).status).toBe(401);
		expect((await poll(name, waiting)).status).toBe(404);
		expect((await user(name, "/cli-logins")).body.logins).toEqual([]);
	});

	it("ends with a login that expires under it: by the alarm, on its next message, or as the object wakes", async () => {
		const name = "cli-expiry";
		const past = { lastUsedAt: Date.now() - CLI_IDLE_MS - 1 };
		const a = await login(name);
		const byAlarm = await open(name, a.bearer);
		await byAlarm.next((m) => m.type === "snapshot");
		expect(await inside(agent(name), async (instance, state) => [(await state.storage.getAlarm()) !== null, instance.nextDue() <= Date.now() + CLI_IDLE_MS])).toEqual([true, true]);
		await age(name, a.tokenId, past);
		await inside(agent(name), (instance) => instance.alarm());
		expect(await byAlarm.closed()).toBe(CLI_LOGIN_ENDED);
		expect(await inside(agent(name), (_, state) => state.storage.kv.get(`cli-token:${a.tokenId}`))).toBeUndefined();

		const b = await login(name);
		const byMessage = await open(name, b.bearer);
		await byMessage.next((m) => m.type === "snapshot");
		// A year is the most, however recently it was used.
		await age(name, b.tokenId, { createdAt: Date.now() - CLI_MAX_AGE_MS - 1, lastUsedAt: Date.now() });
		byMessage.send({ type: "submit", text: "too late", requestId: "late" });
		expect(await byMessage.closed()).toBe(CLI_LOGIN_ENDED);
		expect(byMessage.received.some((m) => m.type === "ack")).toBe(false);
		expect((await cli(name, "/whoami", { headers: b.bearer })).status).toBe(401);

		const c = await login(name);
		const byWaking = await open(name, c.bearer);
		await byWaking.next((m) => m.type === "snapshot");
		await age(name, c.tokenId, past);
		const heard = byWaking.received.length;
		await evictDurableObject(agent(name), { webSockets: "hibernate" });
		await user(name, "/cli-logins");
		expect(await byWaking.closed()).toBe(CLI_LOGIN_ENDED);
		// Not attached again first: it hears nothing between waking and closing.
		expect(byWaking.received.slice(heard)).toEqual([]);
	});
});

describe("limits", () => {
	it("never keep the user out: a flood from another address makes way for a new code, and a code looked up stays through it", async () => {
		await inside(agent("cli-flood"), async (_, state) => {
			let now = 1_000_000;
			const claims = new CliClaims(state.storage.kv, () => now++);
			const ask = async (address: string) => {
				const made = await claims.claim({ host: "h", deviceId: DEVICE, address });
				if ("refused" in made) throw new Error("refused");
				return made;
			};
			const status = async (c: { code: string; secret: string }) => (await claims.poll(c.code, c.secret)).status;
			for (let i = 0; i < CLI_LIVE_CLAIMS; i++) await ask("203.0.113.5");
			// The user, on another network: taken though all is full, and the flood goes on making way for itself.
			const mine = await ask("198.51.100.1");
			// And one on the flooder's own network, at another address.
			const near = await ask("203.0.113.77");
			for (let i = 0; i < CLI_LIVE_CLAIMS * 2; i++) await ask("203.0.113.5");
			expect(await status(mine)).toBe("pending");
			expect(await status(near)).toBe("pending");
			// One /48 of IPv6 counts as one, whatever address each claim comes from.
			for (let i = 0; i < CLI_LIVE_CLAIMS * 2; i++) await ask(`2001:db8:1:${i.toString(16)}::1`);
			now += 10_000;
			expect(await status(mine)).toBe("pending");
			// Over IPv6: a neighbour in the user's /48 with a /64 of its own, then an operator with a /40 of /48s.
			const six = await ask("2001:db8:1:aaaa::1");
			for (let i = 0; i < CLI_LIVE_CLAIMS * 2; i++) await ask(`2001:db8:1:bbbb::${i.toString(16)}`);
			for (let i = 0; i < CLI_LIVE_CLAIMS * 2; i++) await ask(`2a00:1:${i.toString(16)}::1`);
			now += 10_000;
			expect(await status(six)).toBe("pending");
			expect(await status(mine)).toBe("pending");
			// Looked up in Settings, it stays even through a flood from its own address, or from everywhere.
			expect(claims.check(mine.code)).toBeDefined();
			for (let i = 0; i < CLI_LIVE_CLAIMS * 2; i++) await ask(i % 2 ? "198.51.100.1" : `10.${i}.0.1`);
			expect(claims.approve(mine.code, { label: "pt", deviceId: DEVICE })).toBe("ok");
			expect(await status(mine)).toBe("approved");
			expect([...state.storage.kv.list({ prefix: "cli-claim:" })].length).toBeLessThanOrEqual(CLI_LIVE_CLAIMS);
			now += PAIR_TTL_MS;
			claims.sweep();
			expect([...state.storage.kv.list({ prefix: "cli-" })]).toEqual([]);
		});
	});

	it("keep nothing of a claim past its ten minutes: the alarm is set for it and sweeps it", async () => {
		const name = "cli-swept";
		await claim(name);
		await inside(agent(name), async (instance, state) => {
			const [[key, stored]] = [...state.storage.kv.list<{ expiresAt: number }>({ prefix: "cli-claim:" })] as [[string, { expiresAt: number }]];
			expect(instance.nextDue()).toBe(stored.expiresAt);
			state.storage.kv.put(key, { ...stored, expiresAt: Date.now() - 1 });
			await instance.alarm();
			expect(state.storage.kv.get(key)).toBeUndefined();
		});
	});

	it("are pairing's and CLI logins' own: a flood or wrong codes in one leave the other open", async () => {
		const name = "cli-apart";
		const pair = () => agent(name).fetch("https://pi.example.com/runner/pair", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
		for (let i = 0; i < PAIR_LIMITS.live; i++) await pair();
		expect((await pair()).status).toBe(429);
		const claimed = await claim(name);
		expect(claimed.code).toBeDefined();
		for (let i = 0; i < PAIR_LIMITS.misses; i++) expect((await user(name, "/cli-logins/check", { body: { code: "0000-0000" } })).status).toBe(404);
		expect((await user(name, "/cli-logins/check", { body: { code: claimed.code } })).status).toBe(429);
		expect((await user(name, "/pairing/check", { body: { code: "0000-0000" } })).status).toBe(404);
		expect((await user(name, "/pairing/check", { body: { code: claimed.code } })).status).toBe(404);
	});

	it("say 429 to a network that keeps trying wrong tokens, and never turn a good one away for it", async () => {
		const name = "cli-tries";
		const { bearer, token } = await login(name);
		const from = { "cf-connecting-ip": "203.0.113.5" };
		const wrong = { ...from, authorization: `Bearer ${token.slice(0, -1)}${token.endsWith("0") ? "1" : "0"}` };
		const statuses: number[] = [];
		for (let i = 0; i <= CLI_BAD_TRIES; i++) statuses.push((await cli(name, "/whoami", { headers: wrong })).status);
		expect(statuses).toEqual([...Array<number>(CLI_BAD_TRIES).fill(401), 429]);
		expect((await cli(name, "/whoami", { headers: { ...bearer, ...from } })).status).toBe(200);
		expect((await claim(name, {}, from)).code).toBeDefined();
		let now = 0;
		const tries = new BadTries(() => now);
		for (let i = 0; i < CLI_BAD_TRIES; i++) expect(tries.add("2001:db8:1:1::1")).toBe(false);
		expect(tries.add("2001:db8:1:2::9")).toBe(true);
		expect(tries.add("2001:db8:2::1")).toBe(false);
		now += PAIR_LIMITS.windowMs;
		expect(tries.add("2001:db8:1:1::1")).toBe(false);
	});

	it("write a login's last use at most every five minutes, and count its 90 days from it", async () => {
		await inside(agent("cli-used"), async (_, state) => {
			let now = 1_000_000;
			const tokens = new CliTokens(state.storage.kv, () => now);
			const fresh = await newCliToken();
			tokens.add(fresh, { label: "pt", deviceId: DEVICE });
			const used = () => state.storage.kv.get<{ lastUsedAt: number }>(`cli-token:${fresh.tokenId}`)!.lastUsedAt;
			now += 299_999;
			tokens.use(fresh.tokenId);
			expect(used()).toBe(1_000_000);
			now += 1;
			expect(tokens.use(fresh.tokenId)?.expiresAt).toBe(now + CLI_IDLE_MS);
			expect(used()).toBe(now);
			now += CLI_IDLE_MS;
			expect(tokens.use(fresh.tokenId)).toBeUndefined();
			expect(tokens.list()).toEqual([]);
			expect(tokens.sweep()).toEqual([fresh.tokenId]);
			expect(tokens.nextExpiry()).toBeUndefined();
		});
	});
});
