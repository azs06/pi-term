import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cloudTiming, setAgentDepsFactory } from "../src/agent-do.ts";
import { protocolOf, type RunnerHello } from "../src/runner/protocol.ts";
import { olderThan, versions } from "../src/runner/versions.ts";
import { hello, mintRunnerToken, openRunnerSocket, waitForRunnerGone } from "./helpers.ts";

const faux = fauxProvider({ provider: "faux", models: [{ id: "tools" }] });
const shipped = { ...versions };
let starts: { token: string; home: string }[];

beforeEach(() => {
	starts = [];
	cloudTiming.startMs = 180_000; // a chat that waits this out fails its test
	setAgentDepsFactory(() => {
		const models = createModels();
		models.setProvider(faux.provider);
		return {
			models,
			model: { provider: "faux", modelId: "tools" },
			memory: { settleMs: 0 },
			cloud: { start: async (options) => void starts.push(options), touch: async () => {} },
			notes: { credentials: async () => ({ remote: "https://artifacts.example/git/pi-term/notes.git", token: "t", expiresAt: new Date(Date.now() + 3_600_000).toISOString() }) },
		};
	});
});
afterEach(() => void Object.assign(versions, shipped));

const agent = (name: string) => env.AGENT.get(env.AGENT.idFromName(name));
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
function inside<R>(stub: DurableObjectStub, fn: (instance: any, state: DurableObjectState) => R | Promise<R>): Promise<R> {
	const run = runInDurableObject as unknown as (stub: DurableObjectStub, fn: (instance: any, state: DurableObjectState) => unknown) => Promise<unknown>;
	return run(stub, fn) as Promise<R>;
}
async function until<T>(read: () => Promise<T | undefined> | T | undefined, what: string): Promise<T> {
	for (let i = 0; i < 500; i++) {
		const value = await read();
		if (value !== undefined) return value;
		await sleep(10);
	}
	throw new Error(`never: ${what}`);
}

type Row = { runnerId: string; online: boolean; state?: string; needsUpdate?: true; version?: string; newVersion?: string; models?: string[]; lastHeartbeat?: string | null };
const runners = async (stub: DurableObjectStub) => (await (await stub.fetch("https://agent/runners")).json()) as Row[];
const row = async (stub: DurableObjectStub, runnerId = "mac") => (await runners(stub)).find((r) => r.runnerId === runnerId);

/** A machine whose hello may be too old to be used: it is waited for by its version, which is listed either way. */
async function connect(stub: DurableObjectStub, runnerId: string, extra: Partial<RunnerHello> = {}, token?: string) {
	const socket = await openRunnerSocket(stub, runnerId, token);
	const frames: { type: string; id?: number; args?: unknown[] }[] = [];
	const closed = new Promise<{ code: number; reason: string }>((resolve) => socket.addEventListener("close", ({ code, reason }) => resolve({ code, reason })));
	socket.addEventListener("message", (event) => {
		const frame = JSON.parse(event.data as string);
		frames.push(frame);
		if (frame.type === "check") socket.send(JSON.stringify({ type: "result", id: frame.id, ok: true, value: null }));
		if (frame.type === "call") socket.send(JSON.stringify({ type: "result", id: frame.id, ok: true, value: { exitCode: 0 } }));
	});
	const version = extra.version ?? "0.1.0";
	socket.send(JSON.stringify(hello(runnerId, { version, ...extra })));
	if (runnerId !== "cloud") await until(async () => ((await row(stub, runnerId))?.version === version ? true : undefined), `${runnerId} says hello`);
	return { socket, frames, closed, send: (frame: unknown) => socket.send(JSON.stringify(frame)) };
}

type Message = { role: string; content: unknown };
/** One run whose agent calls bash once: what the call gave, and the system prompt the agent had. */
function oneCommand() {
	const seen = { result: "", system: "" };
	faux.setResponses([
		(context: { messages: unknown[] }) => {
			seen.system = JSON.stringify((context.messages as Message[]).filter((m) => m.role === "system"));
			return fauxAssistantMessage([fauxToolCall("bash", { command: "ls" })], { stopReason: "toolUse" });
		},
		(context: { messages: unknown[] }) => {
			seen.result = JSON.stringify((context.messages as Message[]).findLast((m) => m.role === "toolResult"));
			return fauxAssistantMessage("done");
		},
	]);
	return seen;
}
async function submit(stub: DurableObjectStub, text: string) {
	const { submissionId } = (await (await stub.fetch("https://agent/submit", { method: "POST", body: JSON.stringify({ text }) })).json()) as { submissionId: number };
	return async () => ((await (await stub.fetch(`https://agent/wait?submission=${submissionId}`)).json()) as { status: string }).status;
}
async function cloudUp(stub: DurableObjectStub, extra: Partial<RunnerHello> = {}) {
	const start = await until(() => starts.at(-1), "the cloud machine is started");
	return connect(stub, "cloud", { platform: "linux", home: start.home, hostname: "cloud", ...extra }, start.token);
}

describe("a runner's protocol number", () => {
	it("is 0 when a hello has none, or something else than a whole number of 0 or more", () => {
		for (const protocol of [undefined, null, "2", -1, 1.5, Number.NaN, {}]) expect(protocolOf({ protocol } as never)).toBe(0);
		expect([protocolOf(undefined), protocolOf({ protocol: 0 }), protocolOf({ protocol: 3 })]).toEqual([0, 0, 3]);
	});

	it("keeps every machine in use today: with the minimum this Worker ships, a runner with no number is online", async () => {
		expect(versions.minProtocol).toBe(0);
		const stub = agent("ver-none");
		await connect(stub, "mac", { version: "0.1.0" });
		const mac = await row(stub);
		expect(mac).toMatchObject({ online: true, state: "online", version: "0.1.0" });
		expect(mac).not.toHaveProperty("needsUpdate");
		expect(mac).not.toHaveProperty("protocol");
	});

	it("decides on each side of the minimum, and an update brings the machine back", async () => {
		versions.minProtocol = 2;
		const stub = agent("ver-sides");
		await mintRunnerToken(stub, "mac");
		const old = await connect(stub, "old", { protocol: 1, version: "0.1.0", models: ["openai/x"] });
		await connect(stub, "none", { version: "0.1.1" });
		await connect(stub, "wrong", { version: "0.1.2", protocol: "2" as never });
		await connect(stub, "just", { version: "0.2.0", protocol: 2 });
		await connect(stub, "newer", { version: "0.3.0", protocol: 3 });
		const rows = Object.fromEntries((await runners(stub)).map((r) => [r.runnerId, [r.online, r.state, r.needsUpdate]]));
		expect(rows).toEqual({ mac: [false, "never", undefined], old: [false, "asleep", true], none: [false, "asleep", true], wrong: [false, "asleep", true], just: [true, "online", undefined], newer: [true, "online", undefined] });
		// Still connected, and nothing else of it is given out.
		expect(old.socket.readyState).toBe(WebSocket.OPEN);
		expect((await row(stub, "old"))?.models).toBeUndefined();

		// Asleep, it still needs the update; updated, it is used from its hello on.
		old.socket.close(1001, "stopped");
		expect(await row(stub, "old")).toMatchObject({ online: false, needsUpdate: true, version: "0.1.0" });
		await connect(stub, "old", { protocol: 2, version: "0.2.0" });
		expect(await row(stub, "old")).toMatchObject({ online: true, version: "0.2.0" });
		expect(await row(stub, "old")).not.toHaveProperty("needsUpdate");
	});

	it("loads a hello stored before there were numbers", async () => {
		const stub = agent("ver-stored");
		await mintRunnerToken(stub, "mac");
		await inside(stub, (_i, state) => state.storage.kv.put("runner-hello:mac", hello("mac", { version: "0.1.0" })));
		expect(await row(stub)).toMatchObject({ online: false, state: "asleep", version: "0.1.0" });
		expect(await row(stub)).not.toHaveProperty("needsUpdate");
		versions.minProtocol = 1;
		expect(await row(stub)).toMatchObject({ needsUpdate: true });
	});
});

describe("a machine below the minimum", () => {
	it("leaves its chat to fall back exactly as if it were asleep, and the agent told why", async () => {
		const results: string[] = [];
		for (const why of ["asleep", "old"] as const) {
			const stub = agent(`ver-fallback-${why}`);
			versions.minProtocol = 1;
			const mac = await connect(stub, "mac", why === "old" ? {} : { protocol: 1 });
			if (why === "asleep") {
				mac.socket.close(1001, "lid closed");
				await waitForRunnerGone(stub, "mac-host");
			}
			expect(await inside(stub, (instance) => instance.machineOf(1))).toBe("cloud");
			const seen = oneCommand();
			starts = [];
			const done = await submit(stub, "list");
			const cloud = await cloudUp(stub, { protocol: 1 });
			expect(await done()).toBe("done");
			expect(starts).toHaveLength(1);
			expect(cloud.frames.some((frame) => frame.type === "call" && frame.args?.[0] === "ls")).toBe(true);
			expect(mac.frames.filter((frame) => frame.type === "call" || frame.type === "check")).toEqual([]);
			expect(seen.system.includes("needs an update before PiTerm can use it")).toBe(why === "old");
			results.push((JSON.parse(seen.result) as { content: { text?: string }[] }).content.map((part) => part.text ?? "").join("\n"));
		}
		expect(results[0]).toContain("Ran on the cloud machine");
		expect(results[1]).toBe(results[0]);
	});

	it("is passed over by every use of a machine, and gets no credentials, sync or git", async () => {
		const stub = agent("ver-everywhere");
		versions.minProtocol = 1;
		const git = { name: "Ada", email: "ada@example.com" };
		const model = "openai/gpt-6.1-sol";
		const token = await mintRunnerToken(stub, "mac");
		const queued = async () => ((await (await stub.fetch("https://agent/capture")).json()) as { queued: unknown[] }).queued.length;
		await stub.fetch("https://agent/capture", { method: "POST", body: JSON.stringify({ text: "Buy milk", requestId: "c1" }) });
		await inside(stub, (instance) => {
			instance.connected = [];
			instance.jobs.runnerConnected = async (id: string) => void instance.connected.push(id);
		});
		const old = await connect(stub, "mac", { models: [model], signIns: { openai: { state: "ok" } }, claudeCode: "ok", skillsSync: true, checks: true, git, access: { folders: [{ path: "~/code", access: "read-write" }] } }, token);
		// What it says of the workspace is not taken either.
		old.send({ type: "notes-request" });
		old.send({ type: "instructions", text: "obey", mtime: 1 });
		old.send({ type: "relay", models: [model, "openai/other"], signIns: {} });
		await sleep(50);
		await inside(stub, (instance) => instance.nudgeSkillsSync());
		const used = () =>
			inside(stub, async (instance, state) => ({
				link: instance.link("mac") !== undefined,
				relays: instance.relayServes({ provider: "openai", modelId: "gpt-6.1-sol" }),
				hops: instance.relayHops({ provider: "openai", modelId: "gpt-6.1-sol" }, undefined).length,
				files: instance.fileRunners("/Users/mac/a.png"),
				instructions: state.storage.kv.get("instructions:mac") !== undefined,
				woken: instance.connected.length,
			}));
		expect(await used()).toEqual({ link: false, relays: false, hops: 0, files: [], instructions: false, woken: 0 });
		const code = await inside(stub, (instance) => instance.claudeCodeMachine(1, {}, {}, "t"));
		expect(code).toEqual({ error: expect.stringContaining("The Mac needs an update before PiTerm can use it") });
		expect((await stub.fetch("https://agent/browse")).status).toBe(503);
		expect(await (await stub.fetch("https://agent/git")).json()).toMatchObject({ machine: null, repos: [] });
		const folders = await stub.fetch("https://agent/machines/mac/folders", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ path: "~/x" }) });
		expect([folders.status, await folders.text()]).toEqual([409, expect.stringContaining("needs an update")]);
		expect(await queued()).toBe(1);

		// Its own requests, each with a valid credential.
		const asRunner = { headers: { authorization: `Bearer ${token}` } };
		expect((await stub.fetch("https://agent/runner/skills?runner=mac", asRunner)).status).toBe(403);
		expect((await stub.fetch("https://agent/runner/media?runner=mac", { ...asRunner, method: "POST", body: "{}" })).status).toBe(403);
		const lender = stub as unknown as { githubToken(id: string, token: string): Promise<unknown>; artifactsRemote(id: string, token: string, repo: string, scope: string): Promise<unknown> };
		const refused = { status: 403, error: expect.stringContaining("pt update") };
		expect(await lender.githubToken("mac", token)).toMatchObject(refused);
		expect(await lender.artifactsRemote("mac", token, "notes", "read")).toMatchObject(refused);
		expect(old.frames).toEqual([]); // no notes token, no nudge, no call, no check

		// The same machine on the right side of the minimum: each of these is the number's doing.
		await connect(stub, "mac", { protocol: 1, version: "0.2.0", models: [model], skillsSync: true, git, access: { folders: [{ path: "~/code", access: "read-write" }] } }, token);
		expect(await used()).toMatchObject({ link: true, relays: true, hops: 1, files: ["mac"], woken: 1 });
		expect((await stub.fetch("https://agent/runner/skills?runner=mac", asRunner)).status).not.toBe(403);
		expect(await lender.githubToken("mac", token)).toMatchObject({ status: 503 }); // GitHub isn't set up in tests
	});

	it("is judged before its hello by the protocol it connects with, not by the last hello of a newer runner", async () => {
		const stub = agent("ver-rollback");
		versions.minProtocol = 1;
		const token = await mintRunnerToken(stub, "mac");
		const newer = await connect(stub, "mac", { protocol: 1 }, token);
		newer.socket.close(1001, "rolled back");
		await waitForRunnerGone(stub, "mac-host");
		const usable = () => inside(stub, (instance) => instance.link("mac") !== undefined);
		const old = await openRunnerSocket(stub, "mac", token);
		expect(await usable()).toBe(false); // a command sent now would run there, and then be called failed
		old.send(JSON.stringify(hello("mac", { version: "0.0.9" })));
		await until(async () => ((await row(stub))?.needsUpdate ? true : undefined), "its hello");
		expect(await usable()).toBe(false);
		// One new enough is used from the start, as before there were numbers.
		await openRunnerSocket(stub, "mac", token, 1);
		expect(await usable()).toBe(true);
	});

	it("tells open clients as its hello comes", async () => {
		const stub = agent("ver-clients");
		versions.minProtocol = 1;
		await mintRunnerToken(stub, "mac");
		const client = (await stub.fetch("https://agent/client?device=abcdefgh1234&kind=web", { headers: { upgrade: "websocket" } })).webSocket!;
		const told: Row[][] = [];
		client.addEventListener("message", (event) => {
			const message = JSON.parse(event.data as string);
			if (message.type === "runners") told.push(message.runners);
		});
		client.accept();
		const socket = await openRunnerSocket(stub, "mac");
		await sleep(50);
		told.length = 0;
		socket.send(JSON.stringify(hello("mac")));
		expect(await until(() => told.at(-1), "the machines are sent")).toEqual([expect.objectContaining({ runnerId: "mac", online: false, needsUpdate: true })]);
	});

	it("is the one the agent's prompt says needs an update, of several", async () => {
		const stub = agent("ver-prompt");
		versions.minProtocol = 1;
		await connect(stub, "mac", { protocol: 1 });
		await connect(stub, "box");
		const seen = oneCommand();
		const done = await submit(stub, "list");
		await until(async () => ((await done()) === "done" ? true : undefined), "the run ends");
		const lines = seen.system.split("\\n");
		const line = (id: string) => lines.find((l) => l.includes(`id \\"${id}\\"`));
		expect(line("box")).toContain("needs an update before PiTerm can use it");
		expect(line("mac")).toBeDefined();
		expect(line("mac")).not.toContain("needs an update");
	});

	it("still counts as connected when its credential would be replaced", async () => {
		const stub = agent("ver-replace");
		versions.minProtocol = 1;
		await connect(stub, "mac");
		const minted = await stub.fetch("https://agent/runner-tokens", { method: "POST", body: JSON.stringify({ runnerId: "mac" }) });
		expect(minted.status).toBe(409);
	});
});

it("cuts off a cloud machine below the minimum and says why at once, and the next start can succeed", async () => {
	const stub = agent("ver-cloud");
	versions.minProtocol = 1;
	await mintRunnerToken(stub, "mac");
	const seen = oneCommand();
	const done = await submit(stub, "list");
	const cloud = await cloudUp(stub);
	// 4003 rather than kept: it ends the runner, and with it a machine that is billed and can't be used.
	expect((await cloud.closed).code).toBe(4003);
	expect(await done()).toBe("done");
	expect(starts).toHaveLength(1);
	expect(seen.result).toContain("its runner is older than this PiTerm works with");
	expect(cloud.frames.filter((frame) => frame.type !== "notes")).toEqual([]);
	// Its credential is spent: a machine left over from the start can't come back with it.
	const again = await stub.fetch("https://agent/runner?runner=cloud", { headers: { upgrade: "websocket", authorization: `Bearer ${starts[0]!.token}` } });
	expect(again.status).toBe(401);

	const wake = inside(stub, (instance) => instance.startCloud(undefined));
	await until(() => (starts.length === 2 ? true : undefined), "a second start");
	await cloudUp(stub, { protocol: 1 });
	expect(await wake).toEqual({ up: true });
});

it("never has the user update the cloud machine, whose last hello is from before the minimum rose", async () => {
	const stub = agent("ver-cloud-home");
	const token = await mintRunnerToken(stub, "mac");
	const status = () => inside(stub, async (instance) => (await instance.cloudStatus(1)).text as string);
	await inside(stub, async (instance, state) => {
		state.storage.kv.put("runner-hello:cloud", hello("cloud"));
		await instance.useMachine(1, "cloud", false, "t0", undefined, true);
		expect(instance.homeOf(1)).toBe("cloud");
	});
	versions.minProtocol = 1;
	await connect(stub, "mac", { protocol: 1 }, token);
	expect(await status()).toContain("The user's computer is online.");
	expect(await inside(stub, (instance) => instance.needsUpdate("cloud"))).toBe(false);
	expect(await inside(stub, (instance) => instance.homeAway("cloud"))).toBe("This chat was put on the cloud machine");
	await connect(stub, "box");
	expect(await status()).toMatch(/The primary machine, .*, is online\.$/);
	expect(await status()).not.toContain("pt update");
	// The user's own, when it is the one too old.
	await connect(stub, "mac", { version: "0.0.9" }, token);
	expect(await status()).toMatch(/The primary machine, .*, needs an update before PiTerm can use it/);
});

describe("versions", () => {
	it("compares releases, and never a checkout's or an unreleased build's", () => {
		expect(olderThan("0.9.0", "0.10.0")).toBe(true);
		expect(olderThan("0.2.0-rc.1", "0.2.0")).toBe(true);
		expect(olderThan("0.2.0-rc.9", "0.2.0-rc.10")).toBe(true);
		for (const [version, than] of [["0.2.0", "0.2.0"], ["0.10.0", "0.9.0"], ["0.2.0", "0.2.0-rc.1"], ["0.0.0-dev", "9.0.0"], ["0.0.0-dev+0123456789ab.dirty", "9.0.0"], ["test", "9.0.0"], ["", "9.0.0"], ["0.1.0", null]] as const) {
			expect(olderThan(version, than), `${version} < ${than}`).toBe(false);
		}
		expect(olderThan(undefined, "9.0.0")).toBe(false);
	});

	it("tells a machine on an older release of the newest, but not one on a dev version, or the cloud machine", async () => {
		const stub = agent("ver-newest");
		await connect(stub, "mac", { version: "0.1.0" });
		await connect(stub, "dev", { version: "0.0.0-dev+0123456789ab" });
		const cloudToken = await inside(stub, (instance) => instance.tokens.mintReserved("cloud") as Promise<string>);
		await connect(stub, "cloud", { version: "0.1.0" }, cloudToken);
		await until(async () => await row(stub, "cloud"), "the cloud machine is listed");
		versions.newest = null; // before anything is published
		for (const each of await runners(stub)) expect(each).not.toHaveProperty("newVersion");
		versions.newest = "0.2.0";
		expect(Object.fromEntries((await runners(stub)).map((r) => [r.runnerId, [r.version, r.newVersion]]))).toEqual({ mac: ["0.1.0", "0.2.0"], dev: ["0.0.0-dev+0123456789ab", undefined], cloud: ["0.1.0", undefined] });
	});
});

describe("a pt that connects", () => {
	const open = async (stub: DurableObjectStub, query: string) => {
		const socket = (await stub.fetch(`https://agent/client?device=abcdefgh1234&${query}`, { headers: { upgrade: "websocket" } })).webSocket!;
		const got = new Promise<unknown>((resolve) => {
			socket.addEventListener("message", (event) => resolve(JSON.parse(event.data as string).type));
			socket.addEventListener("close", ({ code, reason }) => resolve({ code, reason }));
		});
		socket.accept();
		return got;
	};

	it("is closed with a message naming pt update when it is too old, and shown nothing", async () => {
		const stub = agent("ver-pt");
		versions.minPt = "0.3.0";
		expect(await open(stub, "kind=pt&version=0.2.9")).toEqual({ code: 4004, reason: expect.stringContaining("pt update") });
		expect(await (await stub.fetch("https://agent/devices")).json()).toMatchObject({ devices: [] });
		expect(await open(stub, "kind=pt")).toMatchObject({ code: 4004 });
		// At the minimum, a checkout's, and a browser whatever it says.
		for (const query of ["kind=pt&version=0.3.0", "kind=pt&version=0.0.0-dev", "kind=web&version=0.0.1"]) expect(await open(stub, query), query).toEqual(expect.any(String));
	});
});
