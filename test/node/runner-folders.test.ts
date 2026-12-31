/** What a real runner tells the server of its folders, and what it lets the server change: it may take one away, never open one. */
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { userInfo } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { probeBubblewrap } from "../../runner/access.ts";

const { WebSocketServer } = createRequire(import.meta.url)("ws");
const sandboxed = process.platform === "darwin" || (process.platform === "linux" && probeBubblewrap().ok);
const home = realpathSync(mkdtempSync(join(userInfo().homedir, ".pi-term-rf-")));
const access = join(home, ".config/pi-term/access.jsonc");
const worker = new WebSocketServer({ host: "127.0.0.1", port: 0 });
let socket: { send: (text: string) => void };
const frames: any[] = [];
let runner: ChildProcess;
let log = "";
let nextId = 1;

const hello = () => frames.findLast(({ type }) => type === "hello");
function ask(frame: object) {
	const id = nextId++;
	socket.send(JSON.stringify({ id, ...frame }));
	return vi.waitFor(() => {
		const result = frames.find((each) => each.type === "result" && each.id === id);
		expect(result, log).toBeDefined();
		return result;
	}, 15_000);
}

beforeAll(async () => {
	for (const path of [".config/pi-term", "workspace", "app/.git/hooks", "app/fixed", "other"]) mkdirSync(join(home, path), { recursive: true });
	writeFileSync(join(home, "app/.git/config"), "[core]\n");
	writeFileSync(access, `// Mine.
{ "folders": [
  { "path": "~/workspace", "access": "read-write" },
  { "path": "~/app", "access": "read-write" },
  { "path": "~/app/fixed", "access": "read" },
  { "path": "~/other", "access": "read" }
] }
`);
	worker.on("connection", (connection: any) => {
		socket = connection;
		connection.on("message", (data: Buffer) => (data.toString() === "ping" ? connection.send("pong") : frames.push(JSON.parse(data.toString()))));
	});
	runner = spawn(process.execPath, [join(import.meta.dirname, "../../runner/main.ts")], {
		env: { PATH: process.env.PATH, HOME: home, PI_TERM_URL: `http://127.0.0.1:${(worker.address() as AddressInfo).port}`, PI_TERM_RUNNER: "box", PI_TERM_RUNNER_TOKEN: "t", PI_TERM_RELAY: "", PI_TERM_NOTES_SYNC: "off" },
		stdio: ["ignore", "pipe", "pipe"],
	});
	for (const stream of [runner.stdout!, runner.stderr!]) stream.on("data", (chunk) => (log += chunk));
	await vi.waitFor(() => expect(hello(), log).toBeDefined(), 20_000);
}, 30_000);
afterAll(() => {
	runner.kill("SIGKILL");
	worker.close();
	rmSync(home, { recursive: true, force: true });
});

it("opens a folder for task copies as it starts, and says what each folder is for", () => {
	expect(existsSync(join(home, "pi-term-sessions"))).toBe(true);
	expect(readFileSync(access, "utf8")).toMatch(/^\/\/ Mine\./);
	expect(hello().access).toEqual({
		folders: [
			{ path: "~/workspace", access: "read-write", use: "notes" },
			{ path: "~/app", access: "read-write", projects: 1 },
			{ path: "~/app/fixed", access: "read" },
			{ path: "~/other", access: "read" },
			{ path: "~/pi-term-sessions", access: "read-write", use: "copies" },
		],
	});
	expect([hello().guardsGit, hello().gitGuard]).toEqual(sandboxed ? [true, undefined] : [undefined, { off: "sandbox" }]);
});

it("opens no folder for the server, nor one kept read-only, and takes one away", async () => {
	const before = readFileSync(access, "utf8");
	for (const path of ["~/new", "~/other", "/"]) {
		expect(await ask({ type: "access-grant", action: "add", path, access: "read-write" })).toMatchObject({ ok: false, error: { message: "Open folders on the device: pt grant <folder>" } });
	}
	expect(await ask({ type: "access-grant", action: "remove", path: "~/app/fixed" })).toMatchObject({ ok: false, error: { message: expect.stringContaining("~/app/fixed is kept read-only inside ~/app") } });
	expect(readFileSync(access, "utf8")).toBe(before);
	expect(await ask({ type: "access-grant", action: "remove", path: "~/other" })).toMatchObject({ ok: true, value: { removed: "~/other" } });
	expect(hello().access.folders.map(({ path }: { path: string }) => path)).toEqual(["~/workspace", "~/app", "~/app/fixed", "~/pi-term-sessions"]);
});

it.runIf(sandboxed)("tells of a repo made since, before the next command runs", async () => {
	expect(await ask({ type: "call", method: "exec", cwd: join(home, "app"), args: ["true"] })).toMatchObject({ ok: true });
	mkdirSync(join(home, "app/new/.git"), { recursive: true });
	mkdirSync(join(home, "app/group/lib/.git"), { recursive: true });
	await vi.waitFor(async () => {
		await ask({ type: "call", method: "exec", cwd: join(home, "app"), args: ["true"] });
		// Those in a repo are no projects of their own, but in one that is opened itself.
		expect(hello().access.folders[1].projects).toBe(3);
	}, { timeout: 45_000, interval: 1_000 });
}, 60_000);
