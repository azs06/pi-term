/** A real runner asked to drain and to stop (runner/status.ts), with a call in flight and with its own commands trying the same. */
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { probeBubblewrap } from "../../runner/access.ts";
import { askRunner, type Drain, drainRunner, RUNNER_SECRET, RUNNER_SOCK, type RunnerStatus, stopRunner } from "../../runner/status.ts";

const { WebSocketServer } = createRequire(import.meta.url)("ws");

const sandboxed = process.platform === "darwin" || (process.platform === "linux" && probeBubblewrap().ok);
// Outside /tmp, which the sandbox shares on purpose.
const home = mkdtempSync(join(homedir(), ".pi-term-dr-"));
const state = join(home, ".config/pi-term");
const work = join(home, "work");
const worker = new WebSocketServer({ host: "127.0.0.1", port: 0 });
let socket: { send: (text: string) => void; close: () => void } | undefined;
const frames: any[] = [];
let runner: ChildProcess;
let log = "";
let nextId = 1;

/** Sends a call as the Worker does; its result, and what it printed. */
function call(method: string, ...args: unknown[]) {
	const id = nextId++;
	socket!.send(JSON.stringify({ type: "call", id, method, cwd: work, args }));
	return vi.waitFor(() => {
		const result = frames.find((frame) => frame.type === "result" && frame.id === id);
		expect(result, log).toBeDefined();
		return { ...result, out: frames.filter((frame) => frame.type === "output" && frame.id === id).map(({ text }) => text).join("") };
	}, 15_000);
}
const sh = (command: string) => call("exec", command, { streamOutput: true });

beforeAll(async () => {
	mkdirSync(state, { recursive: true });
	mkdirSync(work);
	mkdirSync(join(home, ".pi/agent"), { recursive: true });
	writeFileSync(join(home, ".pi/agent/auth.json"), JSON.stringify({ openai: { type: "api_key", key: "none" } }));
	writeFileSync(join(state, "access.jsonc"), JSON.stringify({ folders: [{ path: work, access: "read-write" }] }));
	worker.on("connection", (connection: any) => {
		socket = connection;
		connection.on("message", (data: Buffer) => (data.toString() === "ping" ? connection.send("pong") : frames.push(JSON.parse(data.toString()))));
	});
	runner = spawn(process.execPath, [join(import.meta.dirname, "../../runner/main.ts")], {
		// A key is all it takes to offer the provider's models.
		env: { PATH: process.env.PATH, HOME: home, PI_TERM_HOME: state, PI_TERM_URL: `http://127.0.0.1:${(worker.address() as AddressInfo).port}`, PI_TERM_RUNNER: "box", PI_TERM_RUNNER_TOKEN: "t", PI_TERM_RELAY: "openai", PI_TERM_NOTES_SYNC: "off" },
		stdio: ["ignore", "pipe", "pipe"],
	});
	for (const stream of [runner.stdout!, runner.stderr!]) stream.on("data", (chunk) => (log += chunk));
	await vi.waitFor(() => expect(frames.some(({ type }) => type === "hello"), log).toBe(true), 20_000);
}, 30_000);
afterAll(() => {
	runner.kill("SIGKILL");
	worker.close();
	rmSync(home, { recursive: true, force: true });
});

it.runIf(sandboxed)("waits for what runs, refuses what is new, and takes work again once pt is gone", async () => {
	const long = sh("sleep 2; echo done");
	await vi.waitFor(() => expect(log).toContain("call 1 exec"));
	const drain = (await drainRunner(state)) as Drain;
	expect(drain.busy()).toContain("a command");
	// It offers no model meanwhile, also when it connects again: work that waits for one is then held, not refused.
	const offered = () => frames.findLast(({ type }) => type === "hello" || type === "relay").models.length;
	expect(frames.find(({ type }) => type === "hello").models.length).toBeGreaterThan(0);
	await vi.waitFor(() => expect(offered()).toBe(0));
	// As something that passes.
	expect(await sh("echo no")).toMatchObject({ ok: false, error: { kind: "exec", code: "shell_unavailable", message: expect.stringMatching(/^Not run: .*restarting for an update.*again in a minute/) } });
	expect(await call("writeFile", "new.txt", "x")).toMatchObject({ ok: false, error: { kind: "file", message: expect.stringContaining("restarting for an update") } });
	expect(existsSync(join(work, "new.txt"))).toBe(false);
	socket!.send(JSON.stringify({ type: "model", id: 900, provider: "x", modelId: "y", options: {}, messages: [] }));
	await vi.waitFor(() => expect(frames.find(({ id }) => id === 900)?.thrown).toContain("restarting for an update"));

	expect(await long).toMatchObject({ ok: true, out: "done\n" });
	await vi.waitFor(() => expect(drain.busy()).toEqual([]), 5_000);
	// A runner that reconnects while it is drained takes no work either.
	const hellos = () => frames.filter(({ type }) => type === "hello").length;
	const before = hellos();
	socket!.close();
	await vi.waitFor(() => expect(hellos()).toBe(before + 1), 10_000);
	expect((await sh("echo no")).ok).toBe(false);
	expect(offered()).toBe(0);

	drain.end();
	await vi.waitFor(() => expect(log).toContain("taking work again"));
	await vi.waitFor(() => expect(offered()).toBeGreaterThan(0));
	expect(await sh("echo yes")).toMatchObject({ ok: true, out: "yes\n" });
});

it.runIf(sandboxed)("does nothing for its own commands, which can't read the secret", async () => {
	expect(statSync(join(state, RUNNER_SECRET)).mode & 0o777).toBe(0o600);
	const secret = readFileSync(join(state, RUNNER_SECRET), "utf8").trim();
	const { out } = await sh(`cat ${join(state, RUNNER_SECRET)} 2>&1; ls ${state} 2>&1; echo end`);
	expect(out).toContain("end");
	expect(out).not.toContain(secret);
	expect(out).not.toContain(RUNNER_SOCK);
	expect((await call("readTextFile", join(state, RUNNER_SECRET))).ok).toBe(false);

	// By its path, as Seatbelt may let a command connect; on Linux there is no such socket in the sandbox.
	writeFileSync(
		join(work, "ask.mjs"),
		`import { connect } from "node:net";
for (const text of ["drain\\n", "${"0".repeat(64)} drain\\n", "${"0".repeat(64)} stop\\n"]) await new Promise((done) => {
	const socket = connect(${JSON.stringify(join(state, RUNNER_SOCK))}, () => { console.log("connected"); socket.write(text); });
	socket.on("error", (error) => console.log(error.code)).on("close", done).resume();
});`,
	);
	const tried = await sh(`${JSON.stringify(process.execPath)} ask.mjs`);
	expect(tried).toMatchObject({ ok: true, value: { exitCode: 0 } });
	expect(tried.out.trim().split("\n")).toHaveLength(3);
	if (process.platform === "linux") expect(tried.out).toMatch(/^(ENOENT\n|EACCES\n|ECONNREFUSED\n)+$/);
	expect(log.match(/taking no new work/g)?.length ?? 0).toBe(1);
	expect(await sh("echo yes")).toMatchObject({ ok: true, out: "yes\n" });
});

it.runIf(sandboxed)("waits for a file that is being read to its end", async () => {
	writeFileSync(join(work, "read.txt"), "one\ntwo\n");
	const { value } = await call("openTextLineReader", join(work, "read.txt"));
	const drain = (await drainRunner(state)) as Drain;
	expect(drain.busy()).toContain("a file being read");
	expect((await call("reader.close", value)).ok).toBe(true);
	await vi.waitFor(() => expect(drain.busy()).toEqual([]), 5_000);
	drain.end();
});

it("waits for the syncs, and starts none meanwhile", async () => {
	const own = join(home, "own");
	mkdirSync(join(own, "workspace"), { recursive: true });
	mkdirSync(join(own, "state"));
	writeFileSync(join(own, "state/access.jsonc"), JSON.stringify({ folders: [{ path: join(own, "workspace"), access: "read-write" }] }));
	// PiTerm, which lets the syncs' requests wait.
	const asked: { url: string; response: ServerResponse }[] = [];
	const http = createServer((request, response) => void asked.push({ url: request.url!, response }));
	const sockets = new WebSocketServer({ server: http });
	const connected = new Promise<any>((done) => sockets.on("connection", (connection: any) => connection.on("message", (data: Buffer) => data.includes('"type":"hello"') && done(connection))));
	await new Promise<void>((done) => http.listen(0, "127.0.0.1", done));
	const url = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
	const syncing = spawn(process.execPath, [join(import.meta.dirname, "../../runner/main.ts")], {
		env: { PATH: process.env.PATH, HOME: home, PI_TERM_HOME: join(own, "state"), PI_TERM_NOTES: join(own, "workspace"), PI_TERM_URL: url, PI_TERM_RUNNER: "box", PI_TERM_RUNNER_TOKEN: "t", PI_TERM_RELAY: "" },
		stdio: "ignore",
	});
	try {
		const connection = await connected;
		const askBoth = () => {
			connection.send(JSON.stringify({ type: "notes", remote: `${url}/notes.git`, token: "t", expiresAt: new Date(Date.now() + 3_600_000).toISOString(), author: { name: "a", email: "a@example.com" }, sync: true }));
			connection.send(JSON.stringify({ type: "skills-sync" }));
		};
		const both = async () => {
			await vi.waitFor(() => expect(asked.map(({ url }) => (url.startsWith("/notes.git") ? "notes" : "skills")).sort()).toEqual(expect.arrayContaining(["notes", "skills"])), 10_000);
		};
		askBoth();
		await both();
		const drain = (await drainRunner(join(own, "state"))) as Drain;
		expect(drain.busy()).toEqual(expect.arrayContaining(["the workspace sync", "the skills sync"]));
		for (const { response } of asked.splice(0)) response.writeHead(404).end();
		await vi.waitFor(() => expect(drain.busy()).toEqual([]), 10_000);
		askBoth();
		await new Promise((done) => setTimeout(done, 500));
		expect([asked.length, drain.busy()]).toEqual([0, []]);
		drain.end();
		await both();
	} finally {
		syncing.kill("SIGKILL");
		sockets.close();
		http.closeAllConnections();
		http.close();
	}
}, 40_000);

it("stops when it is asked to, and what it ran with it", async () => {
	if (sandboxed) {
		socket!.send(JSON.stringify({ type: "call", id: nextId++, method: "exec", cwd: work, args: ["echo > began; sleep 2; echo > finished", {}] }));
		await vi.waitFor(() => expect(existsSync(join(work, "began")), log).toBe(true), 10_000);
	}
	const { pid } = (await askRunner(state)) as RunnerStatus;
	expect(pid).toBe(runner.pid);
	const ended = new Promise((done) => runner.once("exit", done));
	expect(await stopRunner(state)).toBe(true);
	// 0: launchd and systemd start it no more.
	expect(await ended).toBe(0);
	expect(await askRunner(state)).toBeUndefined();
	await new Promise((done) => setTimeout(done, 2_500));
	expect(existsSync(join(work, "finished"))).toBe(false);
});
