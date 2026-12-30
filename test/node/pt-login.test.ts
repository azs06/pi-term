/** `pt login`, `pt logout` and what pt does with the login: the real program against a stand-in for the Worker's /cli. */
import { type ChildProcess, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LOGIN_CLOSED, saveLogin } from "../../cli/auth.ts";
import { workerAddress } from "../../runner/pair.ts";
import { login, type LoginIo, logout, parseLogin } from "../../cli/login.ts";
import { CLI_LOGIN_ENDED } from "../../src/cli-auth.ts";
import { DEVICE_REMOVED_CLOSE } from "../../src/clients.ts";

const TOKEN = (n: number) => `ptc_${String(n).repeat(16)}.${"a".repeat(64)}`;

let home: string;
let children: ChildProcess[] = [];
let servers: Server[] = [];
beforeEach(() => void (home = mkdtempSync(join(tmpdir(), "pt-login-"))));
afterEach(() => {
	for (const child of children) child.kill("SIGKILL");
	for (const server of servers) {
		server.close();
		server.closeAllConnections();
	}
	children = [];
	servers = [];
	rmSync(home, { recursive: true, force: true });
});

type Answer = { status?: number; body?: unknown; headers?: Record<string, string> } | "drop" | "hang";
type Asked = { method: string; path: string; body: any; headers: IncomingHttpHeaders };
/** An answer for a route, `undefined` for the Worker's usual one. */
type Route = (asked: Asked, count: number) => Answer | undefined;

const page = { status: 200, headers: { "content-type": "text/html" }, body: "<html>" };

/** Logins are approved at the second poll; `sockets` is how each /cli/client ends: a close code, or refused with 302. */
async function worker(routes: Record<string, Route> = {}, sockets: { close?: number; redirect?: string } = {}) {
	const seen: Asked[] = [];
	const live = new Set<string>();
	let made = 0;
	const usual = ({ path, headers }: Asked, count: number): Answer => {
		if (path === "/cli/login") return { body: { code: "ABCD-2345", secret: "ptlc_secret", expiresAt: 0, expiresIn: 600, interval: 0.01, approveAt: "https://pi.example/#settings" } };
		if (path === "/cli/login/poll") {
			if (count % 2 === 1) return { body: { status: "pending" } };
			const token = TOKEN(++made);
			live.add(token);
			return { body: { status: "approved", tokenId: token.slice(4, 20), token, label: `Studio ${made}`, createdAt: 1, expiresAt: 2 } };
		}
		if (!path.startsWith("/cli/")) return { body: [] };
		const token = headers.authorization?.slice("Bearer ".length) ?? "";
		if (!live.has(token)) return { status: 401, body: { error: "unauthorized" } };
		if (path === "/cli/logout") live.delete(token);
		return { body: path === "/cli/whoami" ? { label: `Studio ${token[4]}` } : path === "/cli/logout" ? { revoked: true } : [] };
	};
	const server = createServer((request, response) => {
		let text = "";
		request.on("data", (chunk) => (text += chunk));
		request.on("end", () => {
			const asked = { method: request.method ?? "", path: request.url ?? "", body: text ? JSON.parse(text) : undefined, headers: request.headers };
			seen.push(asked);
			const count = seen.filter((each) => each.path === asked.path).length;
			const answer = routes[asked.path]?.(asked, count) ?? usual(asked, count);
			if (answer === "drop") return void request.socket.destroy();
			if (answer === "hang") return;
			response.writeHead(answer.status ?? 200, { "content-type": "application/json", ...answer.headers }).end(typeof answer.body === "string" ? answer.body : JSON.stringify(answer.body ?? {}));
		});
	});
	server.on("upgrade", (request, socket: Socket) => {
		socket.on("error", () => {});
		seen.push({ method: "WS", path: request.url ?? "", body: undefined, headers: request.headers });
		if (sockets.redirect !== undefined) return void socket.end(`HTTP/1.1 302 Found\r\nLocation: ${sockets.redirect}\r\nContent-Length: 0\r\n\r\n`);
		if (sockets.close === undefined) return void socket.destroy();
		const accept = createHash("sha1").update(`${request.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
		socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
		socket.end(Buffer.from([0x88, 2, sockets.close >> 8, sockets.close & 0xff]));
	});
	servers.push(server);
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen, live, paths: () => seen.map((each) => `${each.method} ${each.path.split("?")[0]}`) };
}

function start(args: string[], env: Record<string, string> = {}) {
	// PATH without this machine's cloudflared.
	const child = spawn(process.execPath, [join(import.meta.dirname, "../../cli/pt.ts"), ...args], { env: { HOME: home, PATH: "/usr/bin:/bin", ...env }, stdio: ["pipe", "pipe", "pipe"] });
	children.push(child);
	const run = { child, out: "", code: undefined as unknown as Promise<number | null> };
	for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => (run.out += chunk));
	run.code = new Promise((resolve) => child.on("close", resolve));
	return run;
}
async function pt(args: string[], env?: Record<string, string>) {
	const run = start(args, env);
	const code = await run.code;
	// Whatever happens, no output has a token or a claim's secret in it.
	expect(run.out).not.toMatch(/ptl?c_/);
	return { code, out: run.out };
}
const state = (file = "") => join(home, ".config/pi-term", file);
const saved = (file: string) => (existsSync(state(file)) ? readFileSync(state(file), "utf8") : undefined);
/** Logged in, without going through `pt login`. */
function loggedIn(fake: { url: string; live: Set<string> }, n = 9) {
	mkdirSync(state(), { recursive: true, mode: 0o700 });
	writeFileSync(state("cli.json"), JSON.stringify({ url: fake.url, tokenId: String(n).repeat(16), label: `Studio ${n}` }));
	writeFileSync(state("cli-token"), `${TOKEN(n)}\n${fake.url}\n`);
	fake.live.add(TOKEN(n));
}

describe("pt login", () => {
	it("shows the code, waits for the approval and keeps the login, this user's only; pt then goes by it", async () => {
		const fake = await worker();
		mkdirSync(state(), { recursive: true, mode: 0o755 });
		const ran = await pt(["login", `${fake.url}/#settings`, "--label", "Work"]);
		expect(ran.code, ran.out).toBe(0);
		expect(ran.out).toContain("ABCD-2345");
		expect(ran.out).toContain("https://pi.example/#settings → Devices → Sign in CLI");
		expect(ran.out).toContain(`Logged in to ${fake.url} as Studio 1.`);
		expect(fake.seen[0]?.body).toEqual({ deviceId: saved("device-id")?.trim(), host: hostname(), os: expect.stringMatching(/^(darwin|linux|wsl)$/), label: "Work" });
		expect(fake.seen[1]?.body).toEqual({ code: "ABCD-2345", secret: "ptlc_secret" });
		expect(JSON.parse(saved("cli.json")!)).toEqual({ url: fake.url, tokenId: "1".repeat(16), label: "Studio 1", createdAt: 1, expiresAt: 2 });
		expect(saved("cli-token")).toBe(`${TOKEN(1)}\n${fake.url}\n`);
		expect(statSync(state()).mode & 0o777).toBe(0o700);
		for (const file of ["cli.json", "cli-token"]) expect(statSync(state(file)).mode & 0o777).toBe(0o600);
		expect(readdirSync(state()).sort()).toEqual(["cli-token", "cli.json", "device-id"]);

		const status = await pt(["status"]);
		expect(status, status.out).toMatchObject({ code: 0, out: "no runners connected\n" });
		expect(fake.seen.at(-1)).toMatchObject({ path: "/cli/runners", headers: { authorization: `Bearer ${TOKEN(1)}` } });
		// What the Worker refuses under /cli (src/cli-auth.ts cliRefusal).
		for (const { headers } of fake.seen) expect([headers.origin, headers.cookie, headers["sec-fetch-site"]]).toEqual([undefined, undefined, undefined]);
	});

	it("takes its address from the last login, the runner's pairing, then PI_TERM_URL, and has none of its own", async () => {
		const none = await pt(["login"]);
		expect(none).toEqual({ code: 1, out: "which PiTerm? Give its address: pt login https://pi.example.com\n" });
		const refuse = { "/cli/login": () => ({ status: 403, body: { error: "stop" } }) };
		const [last, paired, named] = [await worker(refuse), await worker(refuse), await worker(refuse)];
		const env = { PI_TERM_URL: named.url };
		// A machine paired with the default address has none in runner.json.
		mkdirSync(state(), { recursive: true });
		writeFileSync(state("runner.json"), JSON.stringify({ id: "box" }));
		expect((await pt(["login"])).out).toContain("which PiTerm?");
		await pt(["login"], env);
		writeFileSync(state("runner.json"), JSON.stringify({ id: "box", url: paired.url }));
		await pt(["login"], env);
		writeFileSync(state("cli.json"), JSON.stringify({ url: last.url }));
		await pt(["login"], env);
		expect([last, paired, named].map((fake) => fake.seen.length)).toEqual([1, 1, 1]);
	});

	it("takes https addresses, and http only for this machine", () => {
		expect(workerAddress("https://pi.example.com/x?y#settings")).toBe("https://pi.example.com");
		expect(workerAddress("http://localhost:8787")).toBe("http://localhost:8787");
		for (const bad of ["http://pi.example.com", "http://localhost.example.com", "https://me:pw@pi.example.com", "pi.example.com", "file:///etc", ""]) expect(() => workerAddress(bad), bad).toThrow(/like https/);
	});

	it("slows down when told, goes on through a lost network, and says when an approval may have been lost with it", async () => {
		const fake = await worker({ "/cli/login/poll": (_, count) => (count === 1 ? { status: 429, body: { status: "slow-down" } } : count === 2 ? "drop" : count === 3 ? { status: 502, body: "bad gateway" } : count === 4 ? { status: 404, body: { status: "gone" } } : undefined) });
		const waits: number[] = [];
		const said: string[] = [];
		const io: LoginIo = { env: { PI_TERM_HOME: state() }, say: (line) => said.push(line), sleep: async (ms) => void waits.push(ms) };
		await expect(login(parseLogin([fake.url]), io)).rejects.toThrow(/expired or was refused; run pt login again.*If you approved it, that login was lost/);
		expect(waits).toEqual([1000, 6000, 6000, 6000]);
		expect(said.filter((line) => line.includes("still trying"))).toHaveLength(1);
		expect(saved("cli-token")).toBeUndefined();
		await login(parseLogin([fake.url]), io);
		expect(saved("cli-token")).toContain("ptc_");
	});

	it("leaves nothing behind on Ctrl-C", async () => {
		const fake = await worker({ "/cli/login/poll": () => ({ body: { status: "pending" } }) });
		const run = start(["login", fake.url]);
		await expect.poll(() => fake.paths().includes("POST /cli/login/poll"), { timeout: 10_000 }).toBe(true);
		run.child.kill("SIGINT");
		expect(await run.code).toBe(130);
		expect(readdirSync(state())).toEqual(["device-id"]);
	});

	it("says on Ctrl-C while asking after the code that a login just approved would still stand", async () => {
		const fake = await worker({ "/cli/login/poll": () => "hang" });
		const run = start(["login", fake.url]);
		await expect.poll(() => fake.paths().at(-1), { timeout: 10_000 }).toBe("POST /cli/login/poll");
		run.child.kill("SIGINT");
		expect(await run.code).toBe(130);
		expect(run.out).toContain(`If you had just approved it, that login still stands. Revoke it in ${fake.url}/#settings → Devices`);
	});

	it("says nothing of one while it still asks for a code", async () => {
		const fake = await worker({ "/cli/login": () => "hang" });
		const run = start(["login", fake.url]);
		await expect.poll(() => fake.paths().at(-1), { timeout: 10_000 }).toBe("POST /cli/login");
		run.child.kill("SIGINT");
		expect(await run.code).toBe(130);
		expect(run.out).toBe("");
	});

	it("follows no redirect with the claim's secret", async () => {
		const other = await worker();
		const fake = await worker({ "/cli/login/poll": (_, count) => (count === 1 ? { status: 307, headers: { location: `${other.url}/cli/login/poll` }, body: "" } : { status: 404, body: { status: "gone" } }) });
		expect((await pt(["login", fake.url])).code).toBe(1);
		expect(other.seen).toEqual([]);
	});

	it("says what is in the way when PiTerm doesn't answer at /cli", async () => {
		for (const [answer, words] of [
			[{ status: 302, headers: { location: "https://team.cloudflareaccess.com/" }, body: "" }, /Cloudflare Access answered.*Run scripts\/setup-access\.ts again/],
			[page, /Cloudflare Access answered/],
			[{ ...page, status: 403 }, /Cloudflare Access answered/],
			[{ status: 401, headers: { "content-type": "text/plain" }, body: "unauthorized" }, /too old for pt login/],
			[{ ...page, status: 405 }, /too old for pt login/],
			[{ ...page, status: 502 }, /answered 502/],
			[{ status: 429, body: { error: "later" } }, /could not get a code: later/],
			["drop", /could not reach http/],
		] as [Answer, RegExp][]) {
			const fake = await worker({ "/cli/login": () => answer });
			const ran = await pt(["login", fake.url]);
			expect(ran.code).toBe(1);
			expect(ran.out).toMatch(words);
			expect(fake.seen).toHaveLength(1);
		}
	});

	it("keeps a login that stands unless forced, and ends it only once the new one is in place", async () => {
		const other = await worker();
		let atLogout: string | undefined;
		const fake = await worker({ "/cli/logout": () => void (atLogout = saved("cli-token")) });
		loggedIn(fake);
		const refused = await pt(["login", other.url]);
		expect(refused).toEqual({ code: 1, out: `already logged in to ${fake.url} as Studio 9. To replace that login: pt login ${other.url} --force\n` });
		expect(other.seen).toEqual([]);
		// One that gets no new login keeps the old.
		const gone = await worker({ "/cli/login/poll": () => ({ status: 404, body: { status: "gone" } }) });
		expect((await pt(["login", gone.url, "--force"])).code).toBe(1);
		expect(saved("cli-token")).toContain(TOKEN(9));
		expect(fake.live.has(TOKEN(9))).toBe(true);

		const forced = await pt(["login", other.url, "--force"]);
		expect(forced.code, forced.out).toBe(0);
		expect(atLogout).toBe(`${TOKEN(1)}\n${other.url}\n`);
		expect([...fake.live, ...other.live]).toEqual([TOKEN(1)]);
		// Neither PiTerm was shown the other's.
		expect(JSON.stringify(other.seen)).not.toContain(TOKEN(9));
		expect(JSON.stringify(fake.seen)).not.toContain(TOKEN(1));

		// One that ended isn't in the way.
		other.live.clear();
		const again = await pt(["login"]);
		expect(again.code, again.out).toBe(0);
		expect(saved("cli-token")).toContain(TOKEN(2));
		const limited = await worker({ "/cli/whoami": () => ({ status: 429, body: { error: "too many wrong tokens" } }) });
		loggedIn(limited);
		expect((await pt(["login"])).code).toBe(0);
	});

	it("keeps the old login when the new one can't be saved, and ends the new one", async () => {
		const fake = await worker();
		loggedIn(fake);
		rmSync(state("cli.json"));
		mkdirSync(state("cli.json"));
		await expect(login(parseLogin([fake.url, "--force"]), { env: { PI_TERM_HOME: state() }, say: () => {}, sleep: async () => {} })).rejects.toThrow(/cli\.json/);
		expect(saved("cli-token")).toContain(TOKEN(9));
		expect([...fake.live]).toEqual([TOKEN(9)]);
	});

	it("replaces the token's file in one step", () => {
		mkdirSync(state(), { recursive: true });
		writeFileSync(state("cli-token"), "old");
		linkSync(state("cli-token"), state("same-file"));
		saveLogin(state(), "https://pi.example.com", { tokenId: "1".repeat(16), token: TOKEN(1), label: "Studio", createdAt: 1, expiresAt: 2 });
		expect(saved("cli-token")).toContain(TOKEN(1));
		expect(saved("same-file")).toBe("old");
	});

	it("says when PI_TERM_URL still takes pt elsewhere", async () => {
		const fake = await worker();
		expect((await pt(["login", fake.url], { PI_TERM_URL: "https://other.example" })).out).toContain("PI_TERM_URL is https://other.example, so pt still goes there. Unset it");
		expect((await pt(["login", "--force"], { PI_TERM_URL: `${fake.url}/` })).out).not.toContain("PI_TERM_URL");
	});

	it("says so on Ctrl-C while ending the login it replaces", async () => {
		const fake = await worker({ "/cli/logout": () => "hang" });
		loggedIn(fake);
		const run = start(["login", "--force"]);
		await expect.poll(() => fake.paths().at(-1), { timeout: 10_000 }).toBe("POST /cli/logout");
		run.child.kill("SIGINT");
		expect(await run.code).toBe(130);
		expect(run.out).toContain("Logged in to");
		expect(run.out).toContain("Could not end the login this replaces (Studio 9). Revoke it in");
		expect(saved("cli-token")).toContain(TOKEN(1));
	});

	it("says so when the login it replaces could not be ended", async () => {
		const fake = await worker({ "/cli/logout": () => "drop" });
		loggedIn(fake);
		const ran = await pt(["login", "--force"]);
		expect(ran.code, ran.out).toBe(0);
		expect(ran.out).toContain(`Could not end the login this replaces (Studio 9). Revoke it in ${fake.url}/#settings → Devices`);
	});

	describe("on a machine paired as Restricted", () => {
		const io = (answer?: string) => {
			const said: string[] = [];
			return { said, env: { PI_TERM_HOME: state() }, say: (line: string) => void said.push(line), sleep: async () => {}, ...(answer !== undefined && { ask: async () => answer }) };
		};
		beforeEach(() => {
			mkdirSync(state(), { recursive: true });
			writeFileSync(state("runner-token"), "ptr_x\n");
		});

		it("warns and asks before a code is made, and without a terminal needs --yes", async () => {
			writeFileSync(state("runner.json"), JSON.stringify({ id: "box", restricted: true }));
			const fake = await worker();
			const unasked = await pt(["login", fake.url]);
			expect(unasked.code).toBe(1);
			expect(unasked.out).toMatch(/paired as Restricted.*approve what the agent asks[^]*pass --yes/);
			await expect(login(parseLogin([fake.url]), io(""))).rejects.toThrow("not logged in");
			expect(fake.seen).toEqual([]);
			await login(parseLogin([fake.url]), io("y"));
			expect(saved("cli-token")).toBeDefined();
		});

		it("asks PiTerm where runner.json doesn't say, and answered no, ends the login it had just been given", async () => {
			writeFileSync(state("runner.json"), JSON.stringify({ id: "box" }));
			const fake = await worker({ "/cli/runners": () => ({ body: [{ runnerId: "mac" }, { runnerId: "box", restricted: true }] }) });
			await expect(login(parseLogin([fake.url]), io("n"))).rejects.toThrow("not logged in");
			expect(fake.live.size).toBe(0);
			expect(saved("cli-token")).toBeUndefined();
			const agreed = io();
			await login(parseLogin([fake.url, "--yes"]), agreed);
			expect(agreed.said.join("\n")).toContain("paired as Restricted");
			expect(saved("cli-token")).toBeDefined();
		});

		it("ends the login it was given when interrupted before keeping it, or says that it stands", async () => {
			writeFileSync(state("runner.json"), JSON.stringify({ id: "box" }));
			const fake = await worker({ "/cli/runners": () => "hang", "/cli/logout": (_, count) => (count === 1 ? undefined : "hang") });
			const interrupted = async (...at: string[]) => {
				const run = start(["login", fake.url]);
				for (const path of at) {
					await expect.poll(() => fake.paths().at(-1), { timeout: 10_000 }).toBe(path);
					run.child.kill("SIGINT");
				}
				expect(await run.code).toBe(130);
				expect(saved("cli-token")).toBeUndefined();
				return run.out;
			};
			const ended = await interrupted("GET /cli/runners");
			expect(ended).toMatch(/\nnot logged in\n$/);
			expect(ended).not.toContain("still stands");
			expect(fake.live.size).toBe(0);
			expect(await interrupted("GET /cli/runners", "POST /cli/logout")).toContain(`The new login still stands. Revoke it in ${fake.url}/#settings → Devices\nnot logged in\n`);
		});

		it("still ends the login it was given when its terminal closes at the question", async () => {
			writeFileSync(state("runner.json"), JSON.stringify({ id: "box" }));
			const fake = await worker({ "/cli/runners": () => ({ body: [{ runnerId: "box", restricted: true }] }) });
			// Node has no terminals of its own to give a child.
			const terminal = `
import os, pty, sys
pid, fd = pty.fork()
if pid == 0: os.execv(sys.argv[1], sys.argv[1:])
seen = b""
while b"[y/N]" not in seen: seen += os.read(fd, 4096)
os.close(fd)
sys.exit(os.waitstatus_to_exitcode(os.waitpid(pid, 0)[1]))`;
			const child = spawn("python3", ["-c", terminal, process.execPath, join(import.meta.dirname, "../../cli/pt.ts"), "login", fake.url], { env: { HOME: home, PATH: process.env.PATH, TERM: "xterm" }, stdio: "ignore" });
			children.push(child);
			expect(await new Promise((resolve) => child.on("close", resolve))).toBe(129);
			expect(fake.live.size).toBe(0);
			expect(saved("cli-token")).toBeUndefined();
		});

		it("doesn't wait for ever to hear whether the machine is Restricted", async () => {
			writeFileSync(state("runner.json"), JSON.stringify({ id: "box" }));
			const fake = await worker({ "/cli/runners": () => "hang" });
			const timeout = AbortSignal.timeout.bind(AbortSignal);
			const soon = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => timeout(ms === 10_000 ? 1_000 : ms));
			try {
				await expect(login(parseLogin([fake.url]), io())).rejects.toThrow(/could not reach/);
			} finally {
				soon.mockRestore();
			}
			expect(fake.live.size).toBe(0);
		});
	});
});

describe("pt with a login", () => {
	it("never takes its token to another address: PI_TERM_URL, an edited cli.json, or a redirect", async () => {
		const other = await worker();
		const fake = await worker();
		loggedIn(fake);
		writeFileSync(state("token"), "old\n");
		await pt(["status"], { PI_TERM_URL: other.url });
		await pt([], { PI_TERM_URL: other.url });
		writeFileSync(state("cli.json"), JSON.stringify({ url: other.url, tokenId: "9".repeat(16) }));
		await pt(["status"]);
		await pt(["logout"]);
		const away = await worker({ "/cli/runners": () => ({ status: 307, headers: { location: `${other.url}/cli/runners` }, body: "" }), "/cli/logout": () => ({ status: 308, headers: { location: `${other.url}/cli/logout` }, body: "" }) }, { redirect: `${other.url}/cli/client` });
		loggedIn(away);
		await pt(["status"]);
		await pt(["send", "hi"]);
		await pt(["logout"]);
		expect(away.paths()).toEqual(["GET /cli/runners", "WS /cli/client", "GET /cli/whoami", "POST /cli/logout"]);
		expect(other.paths()).toEqual(["GET /runners", "WS /client"]);
		expect(JSON.stringify(other.seen)).not.toContain("ptc_");
	});

	it("signs in with an Access token from the environment first, then the login, then what was there before it", async () => {
		const fake = await worker();
		mkdirSync(state(), { recursive: true });
		writeFileSync(state("access-service-token.json"), JSON.stringify({ clientId: "id", clientSecret: "saved" }));
		writeFileSync(state("token"), "old\n");
		const env = { PI_TERM_URL: fake.url };
		const signedInAs = async (more = {}) => {
			await pt(["status"], { ...env, ...more });
			const { path, headers } = fake.seen.at(-1)!;
			return [path, headers.authorization ?? headers["cf-access-client-secret"]];
		};
		expect(await signedInAs()).toEqual(["/runners", "saved"]);
		writeFileSync(state("access-service-token.json"), JSON.stringify({ clientId: "id", clientSecret: "saved", url: "https://other.example" }));
		expect(await signedInAs()).toEqual(["/runners", "Bearer old"]);
		loggedIn(fake);
		expect(await signedInAs()).toEqual(["/cli/runners", `Bearer ${TOKEN(9)}`]);
		expect(await signedInAs({ CF_ACCESS_CLIENT_ID: "id", CF_ACCESS_CLIENT_SECRET: "env" })).toEqual(["/runners", "env"]);
		rmSync(state("cli-token"));
		rmSync(state("access-service-token.json"));
		expect(await signedInAs()).toEqual(["/runners", "Bearer old"]);
	});

	it("sends a sign-in that names no address only where PI_TERM_URL points", async () => {
		const fake = await worker();
		loggedIn(fake);
		const env = { CF_ACCESS_CLIENT_ID: "id", CF_ACCESS_CLIENT_SECRET: "env" };
		writeFileSync(state("access-service-token.json"), JSON.stringify({ clientId: "id", clientSecret: "saved" }));
		expect((await pt(["status"], env)).code).toBe(0);
		expect(fake.paths()).toEqual(["GET /cli/runners"]);
		expect(fake.seen[0]?.headers["cf-access-client-id"]).toBeUndefined();
		rmSync(state("cli-token"));
		expect((await pt(["status"], env)).out).toContain("not signed in");
		expect(fake.seen).toHaveLength(1);
	});

	it("does what a login can't with a stronger sign-in for that address, else says to use the app", async () => {
		const fake = await worker();
		loggedIn(fake);
		const commands = [["pair", "ABCD-2345", "--personal", "--yes"], ["runner-token", "box"], ["revoke-runner", "box"], ["machines", "primary", "box"]];
		for (const command of commands) {
			const ran = await pt(command);
			expect(ran.code).toBe(1);
			expect(ran.out).toMatch(/^a CLI login can't .*\. Do it in the app: http\S+\/#settings → Machines\n$/);
		}
		// The old token doesn't say whose it is, so it isn't sent to the login's address on a guess.
		writeFileSync(state("token"), "old\n");
		expect((await pt(commands[2]!)).out).toBe(`a CLI login can't revoke a machine's credential. Do it in the app: ${fake.url}/#settings → Machines, or set PI_TERM_URL=${fake.url} to use the other sign-in pt has\n`);
		expect(fake.seen).toEqual([]);
		for (const command of commands) await pt(command, { PI_TERM_URL: fake.url });
		// The first ends there: this Worker's answer names no machine.
		expect(fake.paths()).toEqual(["POST /pairing/check", "POST /runner-tokens", "DELETE /runner-tokens", "GET /runners"]);
		expect(new Set(fake.seen.map((each) => each.headers.authorization))).toEqual(new Set(["Bearer old"]));
	});

	it("doesn't send someone with a login to pt login when it is another sign-in that is refused", async () => {
		const no = () => ({ status: 302, headers: { location: "https://team.cloudflareaccess.com/" }, body: "" });
		const fake = await worker({ "/runners": no, "/runner-tokens?runner=box": no });
		loggedIn(fake);
		writeFileSync(state("token"), "old\n");
		const env = { PI_TERM_URL: fake.url };
		expect(await pt(["revoke-runner", "box"], env)).toEqual({ code: 1, out: `a CLI login can't revoke a machine's credential, and ${fake.url} refused the other sign-in pt has. Do it in the app: ${fake.url}/#settings → Machines\n` });
		expect((await pt(["status"], { ...env, CF_ACCESS_CLIENT_ID: "id", CF_ACCESS_CLIENT_SECRET: "bad" })).out).toMatch(/refused the service token in CF_ACCESS_CLIENT_ID .*unset them to use your CLI login\n$/);
		rmSync(state("cli-token"));
		expect((await pt(["status"], env)).out).toBe(`not signed in to ${fake.url}. Run: pt login ${fake.url}\n`);
	});

	it("tells someone whose Access variables are refused to correct them, never that a login would do what it can't", async () => {
		const fake = await worker({ "/runner-tokens?runner=x": () => ({ status: 403, body: "" }), "/runners": () => ({ status: 403, body: "" }) });
		loggedIn(fake);
		const env = { PI_TERM_URL: fake.url, CF_ACCESS_CLIENT_ID: "id", CF_ACCESS_CLIENT_SECRET: "wrong" };
		expect((await pt(["status"], env)).out).toContain("Correct them, or unset them to use your CLI login");
		const revoke = (await pt(["revoke-runner", "x"], env)).out;
		expect(revoke).toContain("Correct them: a CLI login can't revoke a machine's credential. Do it in the app");
		expect(revoke).not.toContain("unset");
		expect((await pt(["send", "hi"], env)).out).toContain("are CF_ACCESS_CLIENT_ID and CF_ACCESS_CLIENT_SECRET right?");
	});

	it("still asks a PiTerm that needs no sign-in when the login is for another", async () => {
		const [fake, open] = [await worker(), await worker()];
		loggedIn(fake);
		expect(await pt(["status"], { PI_TERM_URL: open.url })).toEqual({ code: 0, out: "no runners connected\n" });
		expect(open.seen[0]?.headers.authorization).toBeUndefined();
	});

	it("mints a machine's credential with another sign-in, and notes a Restricted one for pt login", async () => {
		const fake = await worker({ "/runner-tokens": () => ({ body: { token: "ptr_x", caps: { relay: false } } }) });
		loggedIn(fake);
		writeFileSync(state("token"), "old\n");
		writeFileSync(state("runner.json"), JSON.stringify({ id: "box" }));
		const ran = await pt(["runner-token", "box", "--restricted"], { PI_TERM_URL: fake.url });
		expect(ran.code, ran.out).toBe(0);
		expect(JSON.parse(saved("runner.json")!)).toEqual({ id: "box", restricted: true });
	});

	it("moves a chat over /cli", async () => {
		const fake = await worker({ "/cli/runners": () => ({ body: [{ runnerId: "box" }] }), "/cli/conversations/main/machine": () => ({ body: { moved: "box" } }) });
		loggedIn(fake);
		const ran = await pt(["machines", "move", "box"]);
		expect(ran.code, ran.out).toBe(0);
		expect(fake.seen.at(-1)).toMatchObject({ method: "POST", body: { machine: "box" }, headers: { "content-type": "application/json" } });
	});

	it("names the cloud workspace in the question for `auto`, so a late yes can't move the chat elsewhere", async () => {
		const fake = await worker({ "/cli/runners": () => ({ body: [] }), "/cli/conversations/main/machine": () => ({ body: { machine: { machine: "box", home: "box", work: "box", why: "home", place: "cloud" }, ask: { what: "Move?", detail: "" } } }) });
		loggedIn(fake);
		const ran = await pt(["machines", "move", "auto"]);
		expect(ran.out).toContain("machines move cloud.workspace --yes");
		expect(fake.seen.at(-1)).toMatchObject({ method: "POST", body: { machine: "cloud.workspace" } });
	});

	it("says a login that ended has, over HTTP and on the connection, and doesn't connect again", async () => {
		const ended = await worker();
		loggedIn(ended);
		ended.live.clear();
		expect(await pt(["status"])).toEqual({ code: 1, out: `your login to ${ended.url} has ended. Run: pt login\n` });
		const limited = await worker({ "/cli/runners": () => ({ status: 429, body: { error: "unauthorized: too many wrong tokens" } }) });
		loggedIn(limited);
		expect(await pt(["status"])).toMatchObject({ code: 1, out: expect.stringMatching(/doesn't know this login.*Run: pt login/) });
		expect(LOGIN_CLOSED).toEqual(new Set([DEVICE_REMOVED_CLOSE, CLI_LOGIN_ENDED]));
		for (const close of LOGIN_CLOSED) {
			for (const args of [[], ["send", "hi"]]) {
				const fake = await worker({}, { close });
				loggedIn(fake);
				expect(await pt(args)).toEqual({ code: 1, out: expect.stringContaining(`your login to ${fake.url} has ended. Run: pt login\n`) });
				expect(fake.paths()).toEqual(["WS /cli/client"]);
			}
		}
		// It is still there, so nothing is lost if the server was wrong.
		expect(saved("cli-token")).toBeDefined();
	});

	it("finds out why a connection never opened, and keeps the login through it", async () => {
		const access = await worker({ "/cli/whoami": () => page });
		loggedIn(access);
		expect((await pt(["send", "hi"])).out).toMatch(/Cloudflare Access answered.*; nothing was sent/);
		const flaky = await worker();
		loggedIn(flaky);
		expect((await pt(["send", "hi"])).out).toBe(`could not connect to ${flaky.url}; nothing was sent\n`);
		expect((await pt(["status"])).code).toBe(0);
	});
});

describe("pt logout", () => {
	it("ends the login and keeps the address, and twice is no harm", async () => {
		const fake = await worker();
		loggedIn(fake);
		expect(await pt(["logout"])).toEqual({ code: 0, out: `Logged out of ${fake.url}.\n` });
		expect(fake.live.size).toBe(0);
		expect(readdirSync(state())).toEqual(["cli.json"]);
		expect(JSON.parse(saved("cli.json")!)).toEqual({ url: fake.url });
		expect(await pt(["logout"])).toEqual({ code: 0, out: "Not logged in.\n" });
		expect(await pt(["status"])).toEqual({ code: 1, out: `not signed in to ${fake.url}. Run: pt login ${fake.url}\n` });
		expect((await pt(["login"])).code).toBe(0);
	});

	it("is a command after --chat too, never a message, and a login that had ended is no failure", async () => {
		const fake = await worker();
		loggedIn(fake);
		fake.live.clear();
		expect(await pt(["--chat", "Main", "logout"])).toEqual({ code: 0, out: `Logged out of ${fake.url}.\n` });
		expect(saved("cli-token")).toBeUndefined();
		expect((await pt(["--chat=Main", "login"])).code).toBe(0);
		expect(fake.paths()).not.toContain("WS /cli/client");
	});

	it("says the login still stands when interrupted while ending it", async () => {
		const fake = await worker({ "/cli/logout": () => "hang" });
		loggedIn(fake);
		const run = start(["logout"]);
		await expect.poll(() => fake.paths(), { timeout: 10_000 }).toEqual(["POST /cli/logout"]);
		run.child.kill("SIGINT");
		expect(await run.code).toBe(130);
		expect(run.out).toContain(`so it still stands. Revoke it in ${fake.url}/#settings → Devices`);
	});

	it("ends the login even when its files can't be changed, and says what is left here", async () => {
		const fake = await worker();
		loggedIn(fake);
		const said: string[] = [];
		const io: LoginIo = { env: { PI_TERM_HOME: state() }, say: (line) => said.push(line) };
		// Not a file, so it can't be written over: as on a full disk, the token goes all the same.
		rmSync(state("cli.json"));
		mkdirSync(state("cli.json"));
		await logout([], io);
		expect(said).toEqual([`Logged out of ${fake.url}.`]);
		expect(fake.live.size).toBe(0);
		expect(saved("cli-token")).toBeUndefined();

		rmSync(state("cli.json"), { recursive: true });
		loggedIn(fake);
		chmodSync(state(), 0o500);
		try {
			// Root may write anywhere.
			if (process.getuid?.() !== 0) await expect(logout([], io)).rejects.toThrow(/has ended, but pt could not delete .*cli-token/);
		} finally {
			chmodSync(state(), 0o700);
		}
		if (process.getuid?.() !== 0) expect(fake.live.size).toBe(0);
	});

	it("deletes the token when the server can't be reached, saying the login still stands, and with --local doesn't ask it", async () => {
		const fake = await worker({ "/cli/logout": () => "drop" });
		loggedIn(fake);
		expect(await pt(["logout"])).toEqual({ code: 1, out: `logged out here, but pt could not end the login at ${fake.url}, so it still stands. Revoke it in ${fake.url}/#settings → Devices\n` });
		expect(saved("cli-token")).toBeUndefined();
		loggedIn(fake);
		const local = await pt(["logout", "--local"]);
		expect(local).toEqual({ code: 0, out: `Logged out here only. The login still stands. Revoke it in ${fake.url}/#settings → Devices\n` });
		expect(saved("cli-token")).toBeUndefined();
		expect(fake.seen).toHaveLength(1);
		writeFileSync(state("cli-token"), "half");
		expect((await pt(["logout"])).code).toBe(0);
		expect(saved("cli-token")).toBeUndefined();
	});
});
