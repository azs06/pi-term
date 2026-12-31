import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { beforeEach, describe, expect, it } from "vitest";
import { cloudTiming, setAgentDepsFactory } from "../src/agent-do.ts";
import type { ServerToClient } from "../src/clients.ts";
import type { GitHubApp } from "../src/github/app.ts";
import type { CallFrame, RunnerHello } from "../src/runner/protocol.ts";
import { hello, mintRunnerToken, openRunnerSocket, waitForRunner, waitForRunnerGone } from "./helpers.ts";

/** `where` on a new coding session and a new chat (docs/where-it-runs.md, Contract). */

const faux = fauxProvider({ provider: "faux", models: [{ id: "tools" }] });
let starts: { token: string; home: string }[];
let hasSandbox: boolean;

const github = {
	api: async (path: string) => (path === "/repos/me/app" ? Response.json({ full_name: "me/app", default_branch: "main" }) : Response.json({ message: "Not Found" }, { status: 404 })),
} as unknown as GitHubApp;

beforeEach(() => {
	starts = [];
	hasSandbox = true;
	cloudTiming.startMs = 5_000;
	faux.setResponses([]);
	setAgentDepsFactory(() => {
		const models = createModels();
		models.setProvider(faux.provider);
		return {
			models,
			model: { provider: "faux", modelId: "tools" },
			github,
			...(hasSandbox && { cloud: { start: async (options: { token: string; home: string }) => void starts.push(options), touch: async () => {} } }),
		};
	});
});

const agent = (name: string) => env.AGENT.get(env.AGENT.idFromName(name));
const inside = runInDurableObject as unknown as <T>(stub: DurableObjectStub, fn: (instance: any, state: DurableObjectState) => T | Promise<T>) => Promise<T>;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function call(stub: DurableObjectStub, path: string, method = "GET", body?: unknown) {
	const response = await stub.fetch(`https://agent${path}`, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
	return { status: response.status, body: (await response.json()) as any };
}
const addRepo = async (stub: DurableObjectStub) => (await call(stub, "/projects", "POST", { kind: "github", repo: "me/app" })).body.project.id as string;
const start = (stub: DurableObjectStub, project: string, body: unknown) => call(stub, `/projects/${project}/sessions`, "POST", body);
const pref = (stub: DurableObjectStub, id: number) => inside(stub, (_instance, state) => state.storage.kv.get(`machine-pref:${id}`));
const settle = (stub: DurableObjectStub) =>
	inside(stub, async (instance) => {
		for (let i = 0; i < 3; i++) {
			await instance.harness.waitForIdle(BACKGROUND_CONTEXT);
			await instance.threads.settled();
			await sleep(30);
		}
	});

/** Everything a start could leave: chats and sessions of any kind, conversations, pins, and what a retry goes by. */
const kept = (stub: DurableObjectStub) =>
	inside(stub, async (instance, state) => ({
		chats: state.storage.sql.exec("SELECT COUNT(*) AS n FROM pt_conversations").one().n,
		sessions: state.storage.sql.exec("SELECT COUNT(*) AS n FROM pt_sessions").one().n,
		tasks: (await instance.harness.inspect(BACKGROUND_CONTEXT)).submissions.length,
		keys: ["machine-pref", "session-request:", "session-unnamed:", "clients.new-thread-opens"].flatMap((prefix) => [...state.storage.kv.list({ prefix })].map(([key]) => key)),
	}));

const FOLDERS = { access: { folders: [{ path: "~/code", access: "read-write" as const }] }, defaultCwd: "/Users/test/code" };

/** A fake runner: a checkout is answered with its `ready` line, any other command with "on <id>". */
async function runner(stub: DurableObjectStub, runnerId: string, extra: Partial<RunnerHello> = FOLDERS, token?: string) {
	const socket = await openRunnerSocket(stub, runnerId, token);
	const commands: string[] = [];
	socket.addEventListener("message", (event) => {
		if (event.data === "pong") return;
		const frame = JSON.parse(event.data as string) as CallFrame | { type: "check"; id: number };
		const answer = (value: Record<string, unknown>, output?: string) => {
			if (output !== undefined) socket.send(JSON.stringify({ type: "output", id: frame.id, text: output }));
			socket.send(JSON.stringify({ type: "result", id: frame.id, ...value }));
		};
		if (frame.type === "check") return answer({ ok: true, value: null });
		if (frame.type !== "call") return;
		const command = String(frame.args[0]);
		if (command.includes("git clone --quiet --filter=blob:none")) return answer({ ok: true, value: { exitCode: 0 } }, `ready ${/branch='([^']+)'/.exec(command)?.[1]} abc1234 - - 0\n`);
		if (/\.pi-term-|\.tmp-repos|find \/tmp\//.test(JSON.stringify(frame.args))) return answer({ ok: false, error: { message: "not in this test" } });
		commands.push(command);
		answer({ ok: true, value: { exitCode: 0 } }, `on ${runnerId}\n`);
	});
	const greeting = hello(runnerId, extra);
	socket.send(JSON.stringify(greeting));
	await waitForRunner(stub, greeting.hostname);
	const drop = async () => {
		socket.close(1001, "lid closed");
		await waitForRunnerGone(stub, greeting.hostname);
	};
	return { commands, drop };
}

const runsBash = () => faux.setResponses([fauxAssistantMessage([fauxToolCall("bash", { command: "git status" })], { stopReason: "toolUse" }), fauxAssistantMessage("done")]);

async function sandboxUp(stub: DurableObjectStub) {
	for (let i = 0; i < 300 && starts.length === 0; i++) await sleep(10);
	expect(starts).toHaveLength(1);
	return runner(stub, "cloud", { platform: "linux", home: starts[0]!.home, hostname: "cloud", defaultCwd: `${starts[0]!.home}/cloud` }, starts[0]!.token);
}

describe("a new coding session's `where`", () => {
	it("starts on the runner named, not the default one, pinned before its first run", async () => {
		const stub = agent("where-runner");
		const project = await addRepo(stub);
		const mac = await runner(stub, "mac");
		const pi = await runner(stub, "pi");
		runsBash();
		const started = await start(stub, project, { task: "Fix it", where: "runner:pi" });
		expect(started.status).toBe(201);
		await settle(stub);
		expect(await pref(stub, started.body.session.conversationId)).toMatchObject({ kind: "pin", machine: "pi" });
		expect(pi.commands).toEqual(["git status"]);
		expect(mac.commands).toEqual([]);
		expect(starts).toEqual([]);
	});

	it("pins the only runner too, when it is named", async () => {
		const stub = agent("where-only-runner");
		const project = await addRepo(stub);
		await runner(stub, "mac");
		const started = await start(stub, project, { where: "runner:mac" });
		expect(await pref(stub, started.body.session.conversationId)).toMatchObject({ kind: "pin", machine: "mac" });
	});

	it("starts in the sandbox though the default runner is awake, and early", async () => {
		const stub = agent("where-sandbox");
		const project = await addRepo(stub);
		const mac = await runner(stub, "mac");
		runsBash();
		const started = start(stub, project, { task: "Fix it", where: "sandbox" });
		const sandbox = await sandboxUp(stub);
		const id = (await started).body.session.conversationId;
		await settle(stub);
		expect(await pref(stub, id)).toMatchObject({ kind: "pin", machine: "cloud" });
		expect(sandbox.commands).toEqual(["git status"]);
		expect(mac.commands).toEqual([]);
	});

	it("starts the sandbox though its last start failed", async () => {
		const stub = agent("where-sandbox-failed");
		const project = await addRepo(stub);
		await inside(stub, (_instance, state) => state.storage.kv.put("cloud-unavailable", { at: Date.now(), reason: "it never connected" }));
		const started = await start(stub, project, { where: "sandbox" });
		expect(started.status).toBe(201);
		expect(await pref(stub, started.body.session.conversationId)).toMatchObject({ kind: "pin", machine: "cloud" });
		for (let i = 0; i < 50 && starts.length === 0; i++) await sleep(20);
		expect(starts).toHaveLength(1);
	});

	it("writes nothing for auto, nor when left out: each goes to the default runner as before", async () => {
		const stub = agent("where-auto");
		const project = await addRepo(stub);
		const mac = await runner(stub, "mac");
		for (const where of ["auto", undefined, null]) {
			const opened = await start(stub, project, { where });
			expect(opened.status).toBe(201);
			expect(await pref(stub, opened.body.session.conversationId)).toBeUndefined();
			runsBash();
			await start(stub, project, { task: "Fix it", where });
			await settle(stub);
		}
		expect(mac.commands).toEqual(["git status", "git status", "git status"]);
		expect(starts).toEqual([]);
	});

	it("refuses a place it can't start on, in the user's words, and leaves nothing behind", async () => {
		const stub = agent("where-refused");
		const project = await addRepo(stub);
		await runner(stub, "locked", FOLDERS, await mintRunnerToken(stub, "locked", { preset: "restricted", name: "Locked" }));
		await runner(stub, "bare", { access: { folders: [{ path: "~/workspace", access: "read-write" }] }, defaultCwd: "/Users/test/workspace" }, await mintRunnerToken(stub, "bare", { name: "Bare" }));
		await (await runner(stub, "pi", FOLDERS, await mintRunnerToken(stub, "pi", { name: "Pi" }))).drop();
		const before = await kept(stub);
		const refused = async (where: unknown) => {
			const { status, body } = await start(stub, project, { task: "Fix it", where, requestId: `r-${JSON.stringify(where)}` });
			expect(body.session).toBeUndefined();
			return [status, body.error];
		};
		for (const where of ["", "mac", "runner:", 7, {}, `runner:${"x".repeat(201)}`]) expect(await refused(where)).toEqual([400, expect.stringContaining("where must be")]);
		expect(await refused("runner:gone")).toEqual([404, expect.stringContaining("no such machine")]);
		// The sandbox's own id is not a runner's.
		expect((await refused("runner:cloud"))[0]).toBe(404);
		expect(await refused("runner:locked")).toEqual([409, expect.stringContaining("Locked is Restricted")]);
		expect(await refused("runner:bare")).toEqual([409, expect.stringContaining("Bare has no writable folder")]);
		expect(await refused("runner:pi")).toEqual([409, "Pi is asleep."]);
		expect(await kept(stub)).toEqual(before);
		expect(starts).toEqual([]);

		// Awake, the same request starts it.
		await runner(stub, "pi");
		const now = await start(stub, project, { where: "runner:pi", requestId: 'r-"runner:pi"' });
		expect(now.status).toBe(201);
		expect(now.body.resumed).toBe(false);
	});

	it("takes a runner whose one folder is the project's own local one", async () => {
		const stub = agent("where-local-folder");
		const project = await addRepo(stub);
		// Granted for that project, so no other session's checkout goes there.
		await runner(stub, "pi", { access: { folders: [{ path: "~/code/app", access: "read-write", note: "Project: me/app" }] }, defaultCwd: "/Users/test/workspace" });
		expect((await start(stub, project, { where: "runner:pi" })).status).toBe(409);
		expect((await call(stub, `/projects/${project}`, "PUT", { localPath: { runnerId: "pi", path: "~/code/app" } })).status).toBe(200);
		expect((await start(stub, project, { where: "runner:pi" })).status).toBe(201);
	});

	it("refuses the sandbox where there is none", async () => {
		hasSandbox = false;
		const stub = agent("where-no-sandbox");
		const project = await addRepo(stub);
		const before = await kept(stub);
		expect(await start(stub, project, { task: "Fix it", where: "sandbox" })).toEqual({ status: 409, body: { error: "There is no sandbox here." } });
		expect(await kept(stub)).toEqual(before);
	});

	it("a request sent again is the same session, not pinned again, though its runner sleeps now", async () => {
		const stub = agent("where-retry");
		const project = await addRepo(stub);
		const pi = await runner(stub, "pi");
		const body = { where: "runner:pi", requestId: "same" };
		const id = (await start(stub, project, body)).body.session.conversationId;
		// Moved since: the retry must not move it back.
		const moved = { kind: "pin", machine: "cloud", at: 1 };
		await inside(stub, (_instance, state) => state.storage.kv.put(`machine-pref:${id}`, moved));
		await pi.drop();
		const again = await start(stub, project, body);
		expect(again).toMatchObject({ status: 201, body: { resumed: true, session: { conversationId: id } } });
		expect(await pref(stub, id)).toEqual(moved);
	});

	it("a session resumed on its branch keeps its place, whatever `where` says", async () => {
		const stub = agent("where-resumed");
		const project = await addRepo(stub);
		await runner(stub, "pi");
		const id = (await start(stub, project, { branch: "feature/x", where: "runner:pi" })).body.session.conversationId;
		const place = await pref(stub, id);
		for (const where of ["sandbox", "runner:gone", "auto"]) {
			expect(await start(stub, project, { branch: "feature/x", where })).toMatchObject({ status: 201, body: { resumed: true, session: { conversationId: id } } });
		}
		expect((await start(stub, project, { branch: "feature/x", where: "nowhere" })).status).toBe(400);
		expect(await pref(stub, id)).toEqual(place);
	});
});

describe("a new chat's `where`", () => {
	async function client(stub: DurableObjectStub) {
		const socket = (await stub.fetch("https://agent/client", { headers: { upgrade: "websocket" } })).webSocket!;
		socket.accept();
		const received: ServerToClient[] = [];
		socket.addEventListener("message", (event) => void received.push(JSON.parse(event.data as string)));
		const next = async <T extends ServerToClient["type"]>(type: T, requestId: string) => {
			for (let i = 0; i < 300; i++) {
				const found = received.find((m) => m.type === type && (m as { requestId?: string }).requestId === requestId);
				if (found !== undefined) return found as Extract<ServerToClient, { type: T }>;
				await sleep(10);
			}
			throw new Error(`no ${type} for ${requestId}`);
		};
		const open = async (requestId: string, conversation: unknown) => {
			socket.send(JSON.stringify({ type: "open", conversation, requestId }));
			return next("opened", requestId);
		};
		return { open, next, received };
	}

	it("starts on each place, and asked again opens the same chat where it is", async () => {
		const stub = agent("where-thread");
		await runner(stub, "mac");
		await (await runner(stub, "pi")).drop();
		await runner(stub, "locked", FOLDERS, await mintRunnerToken(stub, "locked", { preset: "restricted" }));
		const app = await client(stub);
		const place = async (requestId: string, where?: string) => pref(stub, (await app.open(requestId, { new: "thread", where })).conversationId);
		expect(await place("none")).toBeUndefined();
		expect(await place("auto", "auto")).toBeUndefined();
		expect(await place("sandbox", "sandbox")).toMatchObject({ kind: "pin", machine: "cloud" });
		// Asleep or Restricted is fine for a chat.
		expect(await place("pi", "runner:pi")).toMatchObject({ kind: "pin", machine: "pi" });
		expect(await place("locked", "runner:locked")).toMatchObject({ kind: "pin", machine: "locked" });
		// Opening one starts no sandbox.
		expect(starts).toEqual([]);

		const { conversationId } = await app.next("opened", "pi");
		const moved = { kind: "pin", machine: "mac", at: 1 };
		await inside(stub, (_instance, state) => state.storage.kv.put(`machine-pref:${conversationId}`, moved));
		const other = await client(stub);
		expect((await other.open("pi", { new: "thread", where: "runner:pi" })).conversationId).toBe(conversationId);
		expect(await pref(stub, conversationId)).toEqual(moved);
	});

	it("runs its first message there", async () => {
		const stub = agent("where-thread-runs");
		const mac = await runner(stub, "mac");
		const pi = await runner(stub, "pi");
		const { conversationId } = await (await client(stub)).open("o", { new: "thread", where: "runner:pi" });
		runsBash();
		await call(stub, `/submit?conversation=${conversationId}`, "POST", { text: "go" });
		await settle(stub);
		expect(pi.commands).toEqual(["git status"]);
		expect(mac.commands).toEqual([]);
	});

	it("refused, answers an error, shows the main chat and makes none", async () => {
		const stub = agent("where-thread-refused");
		await runner(stub, "mac");
		const app = await client(stub);
		const before = await kept(stub);
		const refused = async (requestId: string, conversation: unknown) => {
			expect(await app.open(requestId, conversation)).toMatchObject({ conversationId: 1, kind: "main" });
			return (await app.next("error", requestId)).message;
		};
		expect(await refused("bad", { new: "thread", where: "nowhere" })).toContain("where must be");
		expect(await refused("gone", { new: "thread", where: "runner:gone" })).toContain("no such machine");
		expect(await refused("temp", { new: "temp", where: "runner:mac" })).toContain("temporary chat");
		await inside(stub, (instance) => instance.projects.open(instance.projects.create({ kind: "folder", name: "Notes" }).id));
		expect(await refused("project", { new: "thread", where: "runner:mac" })).toContain('"Notes" is open');
		expect(await kept(stub)).toEqual(before);
	});
});
