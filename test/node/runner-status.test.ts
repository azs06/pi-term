/** What the runner does with who connects to its socket (runner/status.ts). */
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { connect, createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { answerPeer, askRunner, type Control, type Drain, drainRunner, newSecret, RUNNER_SECRET, RUNNER_SOCK, type RunnerStatus, stopRunner } from "../../runner/status.ts";

const STATUS: RunnerStatus = { pid: 1, version: "1", root: "/r", runnerId: "mac", url: "https://pi.example.com", connected: true };

let dir: string;
let server: Server;
let busy: string[];
let log: string[];
let control: Control;
let drainMs: number | undefined;
beforeEach(async () => {
	dir = mkdtempSync(join(tmpdir(), "pt-st-"));
	[busy, log, drainMs] = [[], [], undefined];
	control = { secret: newSecret(), drain: () => (log.push("drain"), () => log.push("resume")), busy: () => busy, stop: () => log.push("stop") };
	writeFileSync(join(dir, RUNNER_SECRET), `${control.secret}\n`);
	server = createServer({ allowHalfOpen: true }, (peer) => answerPeer(peer, () => STATUS, control, drainMs));
	await new Promise<void>((done) => server.listen(join(dir, RUNNER_SOCK), done));
});
afterEach(() => {
	server.close();
	rmSync(dir, { recursive: true, force: true });
});

const open = () => new Promise<number>((done) => server.getConnections((_, count) => done(count)));
/** What a peer that sends `text`, and never hangs up by itself, is told. */
const told = (text?: string) =>
	new Promise<string>((done) => {
		const socket = connect({ path: join(dir, RUNNER_SOCK), allowHalfOpen: true });
		let out = "";
		if (text !== undefined) socket.write(text);
		socket.on("data", (chunk) => (out += chunk)).on("error", () => {}).on("end", () => done(out));
	});

it("tells its status, and keeps no connection open for one that doesn't hang up", async () => {
	expect(await askRunner(dir)).toEqual(STATUS);
	// As a pt from before there were requests asks: it says nothing, and waits.
	expect(await Promise.all(Array.from({ length: 5 }, () => told()))).toEqual(Array(5).fill(JSON.stringify(STATUS)));
	await vi.waitFor(async () => expect(await open()).toBe(0), 3_000);
});

it("keeps none open either for one that doesn't read its answer", async () => {
	const long = createServer({ allowHalfOpen: true }, (peer) => answerPeer(peer, () => ({ ...STATUS, trouble: "x".repeat(8e6) }), control));
	await new Promise<void>((done) => long.listen(join(dir, "long.sock"), done));
	const peer = connect(join(dir, "long.sock")).on("error", () => {});
	const count = () => new Promise<number>((done) => long.getConnections((_, open) => done(open)));
	await vi.waitFor(async () => expect(await count()).toBe(1), 3_000);
	await vi.waitFor(async () => expect(await count()).toBe(0), 3_000);
	peer.destroy();
	long.close();
});

it("does nothing but that for a peer without the secret, whatever it sends", async () => {
	const near = `${control.secret.slice(0, -1)}${control.secret.endsWith("0") ? "1" : "0"}`;
	for (const text of [`${near} drain\n`, `${near} stop\n`, "drain\n", " stop\n", `${control.secret.slice(1)} stop\n`, `${control.secret} other\n`, "\n", "x".repeat(5_000), "\0\xff\n", `${"é".repeat(32)} stop\n`]) {
		expect(await told(text), text.slice(0, 80)).toBe(JSON.stringify(STATUS));
	}
	const drip = connect(join(dir, RUNNER_SOCK)).on("error", () => {});
	const dripping = setInterval(() => drip.write("x"), 50);
	await vi.waitFor(async () => expect(await open()).toBe(0), 3_000);
	clearInterval(dripping);
	expect(log).toEqual([]);
});

it("is drained by who has the secret, for as long as they are there", async () => {
	busy = ["a command"];
	const drain = (await drainRunner(dir)) as Drain;
	expect([drain.busy(), drain.held(), log]).toEqual([["a command"], true, ["drain"]]);
	busy = [];
	await vi.waitFor(() => expect(drain.busy()).toEqual([]));
	// Longer than who has no secret may stay.
	await new Promise((done) => setTimeout(done, 1_200));
	expect(drain.held()).toBe(true);
	expect(await askRunner(dir)).toEqual(STATUS);
	drain.end();
	await vi.waitFor(() => expect(log).toEqual(["drain", "resume"]));
	expect(drain.held()).toBe(false);
});

it("takes work again when the pt that asked is there but does nothing", async () => {
	drainMs = 300;
	const drain = (await drainRunner(dir)) as Drain;
	await vi.waitFor(() => expect(log).toEqual(["drain", "resume"]));
	await vi.waitFor(() => expect(drain.held()).toBe(false));
});

it("stops for who has the secret", async () => {
	expect(await stopRunner(dir)).toBe(true);
	expect(log).toEqual(["stop"]);
	writeFileSync(join(dir, RUNNER_SECRET), newSecret());
	expect(await stopRunner(dir)).toBe(false);
	expect(await drainRunner(dir)).toBeUndefined();
	expect(log).toEqual(["stop"]);
});

it("is waited for a while when it takes no connection, as one whose queue is full", async () => {
	// As such a queue answers on macOS: a socket that nobody accepts on.
	const at = mkdtempSync(join(tmpdir(), "pt-st-"));
	try {
		writeFileSync(join(at, RUNNER_SECRET), control.secret);
		const listen = `require("node:net").createServer().listen(${JSON.stringify(join(at, RUNNER_SOCK))}, () => process.kill(process.pid, "SIGKILL"))`;
		spawnSync(process.execPath, ["-e", listen]);
		expect(await askRunner(at)).toBeUndefined();
		expect(await drainRunner(at, 100)).toBe("refused");
		const asked = [askRunner(at, 3_000), drainRunner(at)] as const;
		setTimeout(() => {
			rmSync(join(at, RUNNER_SOCK));
			symlinkSync(join(dir, RUNNER_SOCK), join(at, RUNNER_SOCK));
		}, 300);
		expect(await asked[0]).toEqual(STATUS);
		const drain = (await asked[1]) as Drain;
		expect(drain.held()).toBe(true);
		drain.end();
	} finally {
		rmSync(at, { recursive: true, force: true });
	}
});

it("can't be drained when it is from before that, or isn't there", async () => {
	server.close();
	const old = createServer((peer) => peer.end(JSON.stringify(STATUS)));
	await new Promise<void>((done) => old.listen(join(dir, "old.sock"), done));
	rmSync(join(dir, RUNNER_SOCK), { force: true });
	expect(await drainRunner(dir)).toBeUndefined();
	await new Promise<void>((done) => old.close(() => old.listen(join(dir, RUNNER_SOCK), done)));
	// The secret is one a newer runner left.
	expect(await drainRunner(dir)).toBeUndefined();
	expect(await stopRunner(dir)).toBe(false);
	expect(await askRunner(dir)).toEqual(STATUS);
	old.close();
});
