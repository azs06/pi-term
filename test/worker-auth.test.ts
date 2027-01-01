import { env, exports } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { expect, it } from "vitest";
import { setAgentDepsFactory } from "../src/agent-do.ts";
import { USER_EMAIL_HEADER } from "../src/auth.ts";
import worker, { type Env } from "../src/index.ts";
import { OWNER_EMAIL_KEY } from "../src/email/recipients.ts";
import { mintRunnerToken } from "./helpers.ts";

it("rejects requests without the bearer token", async () => {
	expect((await exports.default.fetch("https://agent/inspect")).status).toBe(401);
	const wrong = await exports.default.fetch("https://agent/inspect", { headers: { authorization: "Bearer nope" } });
	expect(wrong.status).toBe(401);
	// The sidebar's lists are data too: no token, no list.
	for (const path of ["/helpers", "/apps", "/conversations", "/conversations/2"]) expect((await exports.default.fetch(`https://agent${path}`)).status).toBe(401);
});

it("keeps connectors behind the token, but lets a sign-in come back without it", async () => {
	for (const path of ["/connectors", "/connectors/mail/refresh"]) expect((await exports.default.fetch(`https://agent${path}`)).status).toBe(401);
	// The one-time state is the callback's credential: a made-up one goes back to the app with an error, no data.
	const back = await exports.default.fetch("https://agent/connector-callback?state=made-up&code=x", { redirect: "manual" });
	expect(back.status).toBe(302);
	expect(new URL(back.headers.get("location")!).searchParams.get("connector-error")).toContain("expired");
});

it("reaches no object for an agent name the runner paths don't know, before any credential check", async () => {
	// Any use of the namespace would throw: a refused name never creates (or even looks up) an AgentDO.
	const untouched = { get: () => expect.unreachable("AGENT.get"), idFromName: () => expect.unreachable("AGENT.idFromName") };
	const strict = { ...env, AGENT: untouched, RUNNER_AGENTS: "known" } as unknown as Env;
	for (const path of ["/runner?runner=mac", "/runner/upload/t", "/runner/workspace/t", "/runner/project/t", "/runner/media", "/runner/media/t", "/runner/github/me/repo.git/info/refs?service=git-upload-pack", "/runner/artifacts/dumps/info/refs?service=git-upload-pack"]) {
		const response = await worker.fetch(new Request(`https://agent${path}${path.includes("?") ? "&" : "?"}agent=made-up-${path.length}`), strict);
		expect(response.status, path).toBe(404);
		expect(await response.text(), path).toBe("PiTerm: no such agent\n");
	}
	// An empty name, with the var unset or with stray commas in it, names no listed agent either.
	for (const RUNNER_AGENTS of [undefined, "", ",", "known,,", " , known"]) {
		for (const query of ["?agent=", "?agent=%20", "?agent=&runner=mac"]) {
			const response = await worker.fetch(new Request(`https://agent/runner/upload/t${query}`), { ...strict, RUNNER_AGENTS } as Env);
			expect(response.status, `${RUNNER_AGENTS} ${query}`).toBe(404);
		}
	}
	// A listed name and the default still reach their object (which then checks the runner's credential).
	const seen: string[] = [];
	const recording = { idFromName: (name: string) => name, get: (name: string) => (seen.push(name), { fetch: async () => new Response("reached") }) };
	const listed = { ...env, AGENT: recording, RUNNER_AGENTS: " known , other" } as unknown as Env;
	for (const query of ["?agent=known", "?agent=other", ""]) expect(await (await worker.fetch(new Request(`https://agent/runner/upload/t${query}`), listed)).text()).toBe("reached");
	expect(seen).toEqual(["known", "other", "root"]);
});

it("connects a client from the app's own origin or with none (pt), and never wakes the agent for another page's", async () => {
	const seen: string[] = [];
	const AGENT = { idFromName: (name: string) => name, get: () => ({ fetch: async (request: Request) => (seen.push(request.url), new Response("reached")) }) };
	const open = async (origin?: string, path = "/client") => {
		const headers = { upgrade: "websocket", authorization: "Bearer test-token", ...(origin !== undefined && { origin }) };
		return (await worker.fetch(new Request(`https://pi.example.com${path}`, { headers }), { ...env, PI_TERM_TOKEN: "test-token", AGENT } as unknown as Env)).status;
	};
	for (const origin of [undefined, "https://pi.example.com"]) expect(await open(origin), origin).toBe(200);
	expect(seen).toHaveLength(2);
	// A sibling (the apps host is one), a sandboxed frame, another port or scheme.
	for (const origin of ["https://apps.example.com", "https://evil.example", "null", "https://pi.example.com:8443", "http://pi.example.com", ""]) expect(await open(origin), origin).toBe(403);
	expect(seen).toHaveLength(2);
	// Runners go through their own credential's check, not this one.
	expect(await open("https://apps.example.com", "/runner?runner=mac")).toBe(200);
});

it("answers a Telegram update the agent failed 500, so Telegram sends it again; one that isn't JSON 200", async () => {
	const update = (body: string) =>
		worker.fetch(new Request("https://agent/telegram/webhook", { method: "POST", headers: { "x-telegram-bot-api-secret-token": "s3cret" }, body }), { ...env, TELEGRAM_WEBHOOK_SECRET: "s3cret", AGENT: failing } as unknown as Env);
	const calls: unknown[] = [];
	const failing = { idFromName: (name: string) => name, get: () => ({ telegramSecretSetHere: async () => undefined, telegramUpdate: async (u: unknown) => (calls.push(u), Promise.reject(new Error("Durable Object reset because its code was updated."))) }) };
	expect((await update(JSON.stringify({ update_id: 1 }))).status).toBe(500);
	expect(calls).toEqual([{ update_id: 1 }]);
	expect((await update("not json")).status).toBe(200);
	expect(calls).toHaveLength(1);
});

it("passes a runner's WebSocket through to the AgentDO, without a client's claim to be the user", async () => {
	const faux = fauxProvider({ provider: "faux", models: [{ id: "tools" }] });
	setAgentDepsFactory(() => {
		const models = createModels();
		models.setProvider(faux.provider);
		return { models, model: { provider: "faux", modelId: "tools" } };
	});
	const stub = env.AGENT.get(env.AGENT.idFromName("email-forged"));
	const token = await mintRunnerToken(stub, "mac");
	const response = await exports.default.fetch("https://agent/runner?runner=mac&agent=email-forged", {
		headers: { upgrade: "websocket", authorization: `Bearer ${token}`, [USER_EMAIL_HEADER]: "eve@example.org" },
	});
	expect(response.status).toBe(101);
	response.webSocket!.accept();
	response.webSocket!.close();
	await runInDurableObject(stub, (_instance, state) => {
		expect(state.storage.kv.get(OWNER_EMAIL_KEY)).toBeUndefined();
	});
});
