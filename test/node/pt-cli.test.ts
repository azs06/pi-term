import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { PROTOCOL } from "../../src/runner/protocol.ts";

/**
 * A stand-in for the Worker's /client socket, just enough WebSocket (RFC 6455) for `pt`: text frames out, the client's
 * masked text frames in, and a clean close.
 */
type Fake = { url: string; paths: string[]; received: any[]; server: Server; listeners: Map<Client, (message: any) => void> };
type Client = { send: (message: unknown) => void; close: (code?: number, reason?: string) => void };

function frame(opcode: number, payload: Buffer): Buffer {
	const head = payload.length < 126 ? Buffer.from([0x80 | opcode, payload.length]) : Buffer.from([0x80 | opcode, 126, payload.length >> 8, payload.length & 0xff]);
	return Buffer.concat([head, payload]);
}

function fakeServer(onClient: (client: Client, fake: Fake) => void, refuse = false): Promise<Fake> {
	const server = createServer();
	const fake: Fake = { url: "", paths: [], received: [], server, listeners: new Map() };
	server.on("upgrade", (request, socket: Socket) => {
		fake.paths.push(request.url ?? "");
		// As Access answers a request not signed in.
		if (refuse) return void socket.end("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n");
		const accept = createHash("sha1").update(`${request.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
		socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
		const client: Client = {
			send: (message) => socket.write(frame(0x1, Buffer.from(JSON.stringify(message)))),
			close: (code = 1000, reason = "") => socket.end(frame(0x8, Buffer.concat([Buffer.from([code >> 8, code & 0xff]), Buffer.from(reason)]))),
		};
		let buffered = Buffer.alloc(0);
		socket.on("data", (chunk) => {
			buffered = Buffer.concat([buffered, chunk]);
			while (buffered.length >= 2) {
				const opcode = buffered[0] & 0x0f;
				let length = buffered[1] & 0x7f;
				let at = 2;
				if (length === 126) {
					if (buffered.length < 4) return;
					length = buffered.readUInt16BE(2);
					at = 4;
				}
				if (buffered.length < at + 4 + length) return;
				const mask = buffered.subarray(at, at + 4);
				const payload = Buffer.from(buffered.subarray(at + 4, at + 4 + length).map((byte: number, index: number) => byte ^ mask[index % 4]));
				buffered = buffered.subarray(at + 4 + length);
				if (opcode === 0x1) {
					const message = JSON.parse(payload.toString("utf8"));
					fake.received.push(message);
					fake.listeners.get(client)?.(message);
				} else if (opcode === 0x8) socket.end(frame(0x8, Buffer.alloc(0)));
			}
		});
		socket.on("error", () => {});
		onClient(client, fake);
	});
	return new Promise((resolve) =>
		server.listen(0, "127.0.0.1", () => {
			fake.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
			resolve(fake);
		}),
	);
}

function onMessage(fake: Fake, client: Client, listener: (message: any) => void): void {
	fake.listeners.set(client, listener);
}

const mainSnapshot = { type: "snapshot", conversationId: 1, snapshot: { type: "snapshot", entries: [] }, truncated: 0, runners: [], choices: [] };

let children: ChildProcess[] = [];
let servers: Server[] = [];

afterEach(() => {
	for (const child of children) child.kill();
	for (const server of servers) server.close();
	children = [];
	servers = [];
});

/** Run `pt` against the fake server: how it exited (or "hung" past `within`), and what it wrote. */
function pt(fake: Fake, args: string[], within = 5000) {
	servers.push(fake.server);
	const child = spawn(process.execPath, [join(import.meta.dirname, "../../cli/pt.ts"), ...args], {
		// A service token short-circuits the sign-in lookup (no cloudflared, no saved token).
		env: { ...process.env, PI_TERM_URL: fake.url, PI_TERM_HOME: mkdtempSync(join(tmpdir(), "pt-cli-test-")), CF_ACCESS_CLIENT_ID: "test", CF_ACCESS_CLIENT_SECRET: "test", PI_TERM_CHAT: "" },
		stdio: ["pipe", "pipe", "pipe"],
	});
	children.push(child);
	let out = "";
	let err = "";
	child.stdout?.on("data", (chunk) => (out += chunk));
	child.stderr?.on("data", (chunk) => (err += chunk));
	const exited = new Promise<{ code: number | "hung"; out: string; err: string }>((resolve) => {
		const timer = setTimeout(() => resolve({ code: "hung", out, err }), within);
		child.on("exit", (code) => {
			clearTimeout(timer);
			resolve({ code: code ?? -1, out, err });
		});
	});
	return { child, exited };
}

describe("pt send", () => {
	it("says it couldn't connect, and exits 1, when the socket never opens", async () => {
		const fake = await fakeServer(() => {}, true);
		const result = await pt(fake, ["send", "hi"]).exited;
		expect(result.code, result.err).toBe(1);
		expect(result.err).toContain("could not connect to");
	});

	it("exits 1, saying nothing was sent, when the socket closes before the chat asked for opens", async () => {
		const fake = await fakeServer((client) => client.close());
		const result = await pt(fake, ["--chat", "12", "send", "hi"]).exited;
		expect(result.code, result.err).toBe(1);
		expect(result.err).toContain("disconnected; nothing was sent");
		expect(fake.received.filter((message) => message.type === "submit")).toEqual([]);
	});

	it("exits 1 when the socket closes after the message is submitted but before its outcome", async () => {
		const fake = await fakeServer((client, server) => {
			client.send(mainSnapshot);
			onMessage(server, client, (message) => {
				if (message.type === "submit") client.close();
			});
		});
		const result = await pt(fake, ["send", "hi"]).exited;
		expect(result.code, result.err).toBe(1);
		expect(result.err).toContain("disconnected before the answer finished");
		expect(fake.received.filter((message) => message.type === "submit").map((message) => message.text)).toEqual(["hi"]);
	});
});

describe("pt attached", () => {
	it("says it couldn't connect, and exits 1, when the socket never opens", async () => {
		const fake = await fakeServer(() => {}, true);
		const result = await pt(fake, []).exited;
		expect(result.code, result.err).toBe(1);
		expect(result.out).toContain("could not connect to");
	});

	it("quits on /quit while a switch the server never answers is under way", async () => {
		let run!: ReturnType<typeof pt>;
		const fake = await fakeServer((client, server) => {
			client.send(mainSnapshot);
			// The `open` for chat 15 goes unanswered; /quit is typed only once it was asked.
			onMessage(server, client, (message) => {
				if (message.type === "open") run.child.stdin?.write("/quit\n");
			});
		});
		run = pt(fake, []);
		run.child.stdin?.write("/chat 15\n");
		const result = await run.exited;
		expect(result.code, result.err).toBe(0);
		expect(fake.received.map((message) => message.type)).toEqual(["open"]);
	});

	it("sends the lines piped in before the end of input, then exits", async () => {
		const fake = await fakeServer((client) => client.send(mainSnapshot));
		const run = pt(fake, []);
		run.child.stdin?.end("hello\n");
		const result = await run.exited;
		expect(result.code, result.err).toBe(0);
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(fake.received.filter((message) => message.type === "submit").map((message) => message.text)).toEqual(["hello"]);
	});
});

describe("pt too old for the Worker", () => {
	const reason = "this pt is too old for your PiTerm; run: pt update";
	for (const [name, args] of [["attached", []], ["sending", ["send", "hi"]]] as const) {
		it(`${name}: says its version as it connects, prints the reason and exits 1, without connecting again`, async () => {
			const fake = await fakeServer((client) => client.close(4004, reason));
			const result = await pt(fake, [...args]).exited;
			expect(result).toMatchObject({ code: 1, err: `${reason}\n` });
			expect(result.out).not.toContain("disconnected");
			expect(fake.paths).toHaveLength(1);
			expect(new URL(fake.paths[0]!, fake.url).searchParams.get("version")).toBe("0.0.0-dev");
		});
	}
});

it("pt status says which machine needs an update", async () => {
	const server = createServer((_request, response) => response.setHeader("content-type", "application/json").end(JSON.stringify([{ runnerId: "mac", hostname: "studio", state: "asleep", needsUpdate: true, primary: true, models: [] }])));
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	const result = await pt({ url, paths: [], received: [], server, listeners: new Map() }, ["status"]).exited;
	expect(result, result.err).toMatchObject({ code: 0, out: expect.stringContaining("mac  needs update, default  studio") });
});

describe("a runner too old for the Worker", () => {
	it("says so once, and asks again every 15 minutes only", async () => {
		let hellos = 0;
		const fake = await fakeServer((client, server) =>
			onMessage(server, client, (message) => {
				if (message.type !== "hello") return;
				hellos++;
				client.close(4004, "update required");
			}),
		);
		servers.push(fake.server);
		const home = mkdtempSync(join(tmpdir(), "pt-cli-test-"));
		// The 15 minutes pass in 10 ms here; a reconnect's own wait (half a second or more) never ends.
		const clock = "const wait = setTimeout; globalThis.setTimeout = (run, ms, ...args) => wait(run, ms === 900000 ? 10 : ms < 400 ? ms : 2 ** 30, ...args);";
		const child = spawn(process.execPath, ["--import", `data:text/javascript,${encodeURIComponent(clock)}`, join(import.meta.dirname, "../../cli/pt.ts"), "runtime", "run"], {
			env: { HOME: home, PATH: "/usr/bin:/bin", PI_TERM_HOME: home, PI_TERM_URL: fake.url, PI_TERM_RUNNER: "test", PI_TERM_RUNNER_TOKEN: "none", PI_TERM_RELAY: "", PI_TERM_NOTES_SYNC: "off" },
			stdio: ["ignore", "pipe", "pipe"],
		});
		children.push(child);
		let log = "";
		for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => (log += chunk));
		await expect.poll(() => hellos, { timeout: 15_000, message: log }).toBeGreaterThanOrEqual(3);
		expect(fake.received.find((message) => message.type === "hello")).toMatchObject({ version: "0.0.0-dev", protocol: PROTOCOL });
		expect(log.match(/too old/g)).toHaveLength(1);
		expect(log).toMatch(/this runner \(0\.0\.0-dev\) is too old for http:\S+; run: pt update\. Until then it tries again every 15 minutes/);
		expect(log).not.toContain("disconnected");
	});
});

describe("pt without PI_TERM_URL", () => {
	for (const value of [undefined, "   "]) {
		it(`exits 1 and says to set it when it is ${value === undefined ? "unset" : "blank"}`, async () => {
			const env: NodeJS.ProcessEnv = { ...process.env, PI_TERM_HOME: mkdtempSync(join(tmpdir(), "pt-cli-test-")), CF_ACCESS_CLIENT_ID: "test", CF_ACCESS_CLIENT_SECRET: "test" };
			if (value === undefined) delete env.PI_TERM_URL;
			else env.PI_TERM_URL = value;
			const child = spawn(process.execPath, [join(import.meta.dirname, "../../cli/pt.ts"), "status"], { env, stdio: ["ignore", "pipe", "pipe"] });
			children.push(child);
			let err = "";
			child.stderr?.on("data", (chunk) => (err += chunk));
			const code = await new Promise<number | "hung">((resolve) => {
				const timer = setTimeout(() => resolve("hung"), 5000);
				child.on("exit", (exitCode) => {
					clearTimeout(timer);
					resolve(exitCode ?? -1);
				});
			});
			expect(code, err).toBe(1);
			expect(err).toContain("PI_TERM_URL is not set");
		});
	}
});

describe("pt in a checkout, with nothing set up", () => {
	const run = (...args: string[]) => {
		const env: NodeJS.ProcessEnv = { ...process.env, PI_TERM_HOME: mkdtempSync(join(tmpdir(), "pt-cli-test-")) };
		for (const key of ["PI_TERM_URL", "PI_TERM_RUNNER_TOKEN"]) delete env[key];
		return spawnSync(process.execPath, [join(import.meta.dirname, "../../cli/pt.ts"), ...args], { env, encoding: "utf8", timeout: 10_000 });
	};

	it("prints its version", () => expect(run("--version")).toMatchObject({ status: 0, stdout: "0.0.0-dev\n" }));

	it("starts the runner, and only for `runtime run` exactly", () => {
		expect(run("runtime", "run")).toMatchObject({ status: 78, stderr: expect.stringContaining("isn't paired") });
		// `--pair` is an option of the runner's own: `pt` must not pass it on.
		expect(run("runtime", "run", "--pair")).toMatchObject({ status: 1, stderr: expect.stringMatching(/^usage: pt runtime run \|/) });
	});
});
