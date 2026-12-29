import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PROTOCOL } from "../src/runner/protocol.ts";
import { accessHeaders, finishPairing, identity, pair, readPaired } from "./pair.ts";

let dir: string;
let children: ChildProcess[] = [];
let servers: Server[] = [];

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "pi-term-pair-"));
});

afterEach(() => {
	for (const child of children) child.kill("SIGKILL");
	for (const server of servers) server.close();
	children = [];
	servers = [];
	rmSync(dir, { recursive: true, force: true });
});

describe("which machine this runner is", () => {
	it("is the Mac, exactly as before, with a runner-token and no runner.json", () => {
		writeFileSync(join(dir, "runner-token"), "ptr_mac\n");
		expect(identity({ PI_TERM_URL: "https://pi.example.com" }, dir)).toEqual({ runnerId: "mac", url: "https://pi.example.com", agent: "root", token: "ptr_mac" });
		// The environment wins
		expect(identity({ PI_TERM_RUNNER: "work", PI_TERM_URL: "https://example.test/", PI_TERM_AGENT: "evals", PI_TERM_RUNNER_TOKEN: "ptr_env" }, dir)).toEqual({ runnerId: "work", url: "https://example.test", agent: "evals", token: "ptr_env" });
	});

	it("is what runner.json says once paired through the web, with no mac default", () => {
		writeFileSync(join(dir, "runner.json"), JSON.stringify({ id: "studio", name: "Studio", url: "https://self.example", pairedAt: 1 }));
		writeFileSync(join(dir, "runner-token"), "ptr_studio\n");
		expect(identity({}, dir)).toEqual({ runnerId: "studio", name: "Studio", url: "https://self.example", agent: "root", token: "ptr_studio" });
		// A PI_TERM_RUNNER left over from an old install is used, but said to be wrong for this credential.
		expect(identity({ PI_TERM_RUNNER: "mac" }, dir)).toMatchObject({ runnerId: "mac", warning: expect.stringContaining('says this machine is "studio"') });
	});

	it("is mac for a bare credential on macOS only: off macOS it needs PI_TERM_RUNNER or runner.json", () => {
		writeFileSync(join(dir, "runner-token"), "ptr_x\n");
		expect(identity({}, dir, { macDefault: false })).toEqual({ unpaired: expect.stringContaining("PI_TERM_RUNNER is not set") });
		const at = { PI_TERM_URL: "https://pi.example.com" };
		expect(identity({ ...at, PI_TERM_RUNNER: "laptop" }, dir, { macDefault: false })).toMatchObject({ runnerId: "laptop", token: "ptr_x" });
		writeFileSync(join(dir, "runner.json"), JSON.stringify({ id: "box" }));
		expect(identity(at, dir, { macDefault: false })).toMatchObject({ runnerId: "box", token: "ptr_x" });
	});

	it("has no default address: a machine whose pairing didn't save one says what to run", () => {
		const at = { PI_TERM_URL: "https://pi.example.com" };
		writeFileSync(join(dir, "runner-token"), "ptr_x\n");
		for (const saved of [undefined, JSON.stringify({ id: "studio", name: "Studio" })]) {
			if (saved !== undefined) writeFileSync(join(dir, "runner.json"), saved);
			for (const env of [{}, { PI_TERM_URL: " " }]) expect(identity(env, dir)).toEqual({ unpaired: expect.stringMatching(/address isn't saved here.*onboard --no-service https:\/\/pi\.example\.com/) });
			expect(identity(at, dir)).toMatchObject({ url: at.PI_TERM_URL });
		}
	});

	it("is unpaired with no credential, and never falls back to mac from a broken runner.json", () => {
		expect(identity({}, dir)).toEqual({ unpaired: expect.stringContaining("isn't paired") });
		expect(identity({}, dir)).toEqual({ unpaired: expect.stringContaining("--pair") });
		writeFileSync(join(dir, "runner.json"), JSON.stringify({ id: "studio" }));
		expect(identity({}, dir)).toEqual({ unpaired: expect.stringContaining('paired as "studio" but') });
		writeFileSync(join(dir, "runner-token"), "ptr_x\n");
		for (const broken of ["{", JSON.stringify({ id: "Not An Id" }), JSON.stringify({ name: "no id" })]) {
			writeFileSync(join(dir, "runner.json"), broken);
			expect(identity({}, dir), broken).toEqual({ unpaired: expect.stringContaining("runner.json") });
		}
		// Where something of a pairing is there, a new one has to replace it.
		expect(identity({}, dir)).toEqual({ unpaired: expect.stringContaining("remove runner-token and runner.json, then pair it") });
		expect(readPaired(join(dir, "nowhere"))).toEqual({});
	});
});

it("sends Access's service token only to the address saved with it, or PI_TERM_URL's", () => {
	const token = { clientId: "id", clientSecret: "secret" };
	const sent = { "cf-access-client-id": "id", "cf-access-client-secret": "secret" };
	const headers = (saved: object, env = {}) => {
		writeFileSync(join(dir, "access-service-token.json"), JSON.stringify(saved));
		return accessHeaders(env, dir, "https://b.example");
	};
	expect(headers(token)).toEqual({});
	expect(headers({ ...token, url: "https://a.example" })).toEqual({});
	expect(headers({ ...token, url: "https://b.example/" })).toEqual(sent);
	expect(headers(token, { PI_TERM_URL: "https://b.example/" })).toEqual(sent);
	expect(headers(token, { PI_TERM_URL: "https://a.example" })).toEqual({});
	// What the token says itself goes before what a shell happens to have.
	expect(headers({ ...token, url: "https://a.example" }, { PI_TERM_URL: "https://b.example" })).toEqual({});
});

/** A stand-in for the Worker's pairing routes: a claim, then "pending" until `approveAfter` asks, then the credential. */
function fakeWorker(answers: { approveAfter?: number; poll?: (count: number) => { status: number; body: unknown }; claim?: Record<string, unknown> } = {}) {
	const seen: { path: string; body: any; headers: IncomingMessage["headers"] }[] = [];
	let polls = 0;
	const respond = (path: string, body: any): { status: number; body: unknown } => {
		if (path.startsWith("/runner/pair/poll")) {
			polls++;
			if (answers.poll) return answers.poll(polls);
			if (body.secret !== "ptp_secret") return { status: 404, body: { status: "gone" } };
			return polls < (answers.approveAfter ?? 2) ? { status: 200, body: { status: "pending" } } : { status: 200, body: { status: "approved", runnerId: "studio-linux", name: "Studio Linux", preset: "restricted", token: "ptr_collected" } };
		}
		if (path.startsWith("/runner/pair")) return { status: 200, body: { code: "ABCD-2345", secret: "ptp_secret", expiresAt: Date.now() + 600_000, interval: 0.01, approveAt: "https://pi.example/#settings", ...answers.claim } };
		return { status: 404, body: {} };
	};
	const server = createServer((request, response) => {
		let text = "";
		request.on("data", (chunk) => (text += chunk));
		request.on("end", () => {
			const body = text ? JSON.parse(text) : {};
			seen.push({ path: request.url ?? "", body, headers: request.headers });
			const answer = respond(request.url ?? "", body);
			response.writeHead(answer.status, { "content-type": "application/json" });
			response.end(JSON.stringify(answer.body));
		});
	});
	servers.push(server);
	return new Promise<{ url: string; seen: typeof seen }>((resolve) => server.listen(0, "127.0.0.1", () => resolve({ url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen })));
}

const quiet = { say: () => {}, sleep: async () => {} };

describe("pairing this machine", () => {
	it("claims a code, prints it with where to approve it, and saves runner.json and the credential once approved", async () => {
		const worker = await fakeWorker({ approveAfter: 3 });
		const said: string[] = [];
		const paired = await pair({ url: worker.url, agent: "root", stateDir: join(dir, "state"), host: "studio", os: "linux", ...quiet, say: (line) => said.push(line) });
		expect(paired).toEqual({ id: "studio-linux", name: "Studio Linux", url: worker.url, restricted: true, pairedAt: expect.any(Number) });
		// The claim says only what the machine is: never an id, a name or what it may do.
		expect(worker.seen[0]).toMatchObject({ path: "/runner/pair", body: { host: "studio", os: "linux" } });
		expect(Object.keys(worker.seen[0].body).sort()).toEqual(["host", "os"]);
		expect(worker.seen.slice(1).map((ask) => ask.body)).toEqual([...Array(3)].map(() => ({ code: "ABCD-2345", secret: "ptp_secret" })));
		expect(said.join("\n")).toContain("Pairing code:  ABCD-2345");
		expect(said.join("\n")).toContain("https://pi.example/#settings");
		expect(said.join("\n")).toContain("pt pair ABCD-2345");
		expect(said.at(-1)).toContain("Restricted");
		// Both files are this user's only, and the runner now starts as the paired machine.
		expect(readFileSync(join(dir, "state/runner-token"), "utf8")).toBe("ptr_collected\n");
		expect(JSON.parse(readFileSync(join(dir, "state/runner.json"), "utf8"))).toMatchObject({ id: "studio-linux", name: "Studio Linux" });
		for (const file of ["runner-token", "runner.json"]) expect(statSync(join(dir, "state", file)).mode & 0o777).toBe(0o600);
		expect(identity({}, join(dir, "state"))).toMatchObject({ runnerId: "studio-linux", token: "ptr_collected", url: worker.url });
	});

	it("refuses to pair over a credential that is there already, as in a dotfile-synced folder", async () => {
		const worker = await fakeWorker();
		writeFileSync(join(dir, "runner-token"), "ptr_mac\n");
		await expect(pair({ url: worker.url, agent: "root", stateDir: dir, host: "h", os: "linux", ...quiet })).rejects.toThrow(/is there already/);
		expect(worker.seen).toEqual([]);
		expect(readFileSync(join(dir, "runner-token"), "utf8")).toBe("ptr_mac\n");
	});

	it("told to replace a pairing, keeps it until the new one is here, and never over one made meanwhile", async () => {
		const state = () => ["runner-token", "runner.json"].map((file) => readFileSync(join(dir, file), "utf8"));
		const old = ["ptr_old\n", `{"id":"old","url":"https://old.example"}`];
		writeFileSync(join(dir, "runner-token"), old[0]!);
		writeFileSync(join(dir, "runner.json"), old[1]!);
		const options = { agent: "root", stateDir: dir, host: "h", os: "linux", replace: true, say: () => {} };
		const refused = await fakeWorker({ poll: () => ({ status: 404, body: { status: "gone" } }) });
		await expect(pair({ ...options, url: refused.url, sleep: async () => {} })).rejects.toThrow(/expired or was refused/);
		expect(state()).toEqual(old);
		const worker = await fakeWorker();
		await expect(pair({ ...options, url: worker.url, sleep: async () => writeFileSync(join(dir, "runner-token"), "ptr_other\n") })).rejects.toThrow(/paired by another program meanwhile/);
		expect(state()).toEqual(["ptr_other\n", old[1]]);
		const next = await fakeWorker();
		await pair({ ...options, url: next.url, sleep: async () => void expect(state()).toEqual(["ptr_other\n", old[1]]) });
		expect(identity({}, dir)).toMatchObject({ runnerId: "studio-linux", url: next.url, token: "ptr_collected" });
		expect(readdirSync(dir).sort()).toEqual(["runner-token", "runner.json"]);
	});

	it("ends a pairing that stopped between its two files, rather than leave one machine's name with another's credential", () => {
		writeFileSync(join(dir, "runner-token"), "ptr_old\n");
		writeFileSync(join(dir, "runner.json"), JSON.stringify({ id: "new", url: "https://new.example" }));
		writeFileSync(join(dir, "pairing.json"), JSON.stringify({ paired: { id: "new", url: "https://new.example" }, token: "ptr_new" }));
		finishPairing(dir);
		expect(identity({}, dir)).toMatchObject({ runnerId: "new", url: "https://new.example", token: "ptr_new" });
		expect(existsSync(join(dir, "pairing.json"))).toBe(false);
	});

	it("gives up when the code expires or is refused, saving nothing, and slows down when asked", async () => {
		const gone = await fakeWorker({ poll: (count) => (count === 1 ? { status: 429, body: { status: "slow-down" } } : { status: 404, body: { status: "gone" } }) });
		const waits: number[] = [];
		await expect(pair({ url: gone.url, agent: "root", stateDir: dir, host: "h", os: "linux", say: () => {}, sleep: async (ms) => void waits.push(ms) })).rejects.toThrow(/expired or was refused/);
		expect(waits[1]).toBe(waits[0] + 5_000);
		expect(existsSync(join(dir, "runner-token"))).toBe(false);
		expect(existsSync(join(dir, "runner.json"))).toBe(false);
		const refused = await fakeWorker({ poll: () => ({ status: 409, body: { status: "refused", error: 'a machine was paired as "box" meanwhile; pair this one again' } }) });
		await expect(pair({ url: refused.url, agent: "root", stateDir: dir, host: "h", os: "linux", ...quiet })).rejects.toThrow(/meanwhile/);
	});

	it("times the code by how long it lives, on this machine's clock, however far it is off the Worker's", async () => {
		// The Worker's expiresAt is an hour behind this machine's clock (a fast clock): it still waits, and pairs.
		const worker = await fakeWorker({ approveAfter: 2, claim: { expiresIn: 600 } });
		let clock = Date.now() + 3_600_000;
		const paired = await pair({ url: worker.url, agent: "root", stateDir: join(dir, "fast"), host: "h", os: "linux", say: () => {}, sleep: async (ms) => void (clock += ms), now: () => clock });
		expect(paired.id).toBe("studio-linux");
		// A slow clock (a Pi without its time yet) gives up once the code's ten minutes pass here, as the Worker forgets it.
		const slow = await fakeWorker({ poll: (count) => (count > 200 ? { status: 404, body: { status: "gone" } } : { status: 200, body: { status: "pending" } }), claim: { expiresIn: 600 } });
		clock = 0;
		await expect(pair({ url: slow.url, agent: "root", stateDir: join(dir, "slow"), host: "h", os: "linux", say: () => {}, sleep: async () => void (clock += 5_000), now: () => clock })).rejects.toThrow(/expired before it was approved/);
		expect(clock).toBeLessThanOrEqual(600_000 + 10_000);
	});

	it("says the /runner Access bypass is missing when Access answers instead of pi-term", async () => {
		const server = createServer((_, response) => {
			response.writeHead(302, { location: "https://team.cloudflareaccess.com/cdn-cgi/access/login" });
			response.end();
		});
		servers.push(server);
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
		const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
		await expect(pair({ url, agent: "root", stateDir: dir, host: "h", os: "linux", ...quiet })).rejects.toThrow(/Access bypass for \/runner/);
	});
});

/** Run runner/main.ts in a throwaway home; resolves with how it exited and what it printed, or "running" after `within`. */
function runner(args: string[], env: Record<string, string>, within = 15_000) {
	const home = join(dir, "home");
	mkdirSync(home, { recursive: true });
	const child = spawn(process.execPath, [join(import.meta.dirname, "main.ts"), ...args], {
		env: { PATH: process.env.PATH ?? "", HOME: home, PI_TERM_HOME: join(dir, "state"), PI_TERM_NOTES_SYNC: "off", PI_TERM_RELAY: "", ...env },
		stdio: ["ignore", "pipe", "pipe"],
	});
	children.push(child);
	let out = "";
	child.stdout?.on("data", (chunk) => (out += chunk));
	child.stderr?.on("data", (chunk) => (out += chunk));
	return new Promise<{ code: number | "running"; out: string }>((resolve) => {
		const timer = setTimeout(() => resolve({ code: "running", out }), within);
		child.on("exit", (code) => {
			clearTimeout(timer);
			resolve({ code: code ?? -1, out });
		});
	});
}

describe("runner/main.ts", () => {
	it("pairs with --pair and exits, then says an unpaired machine needs pairing instead of connecting as mac", async () => {
		const worker = await fakeWorker();
		const unpaired = await runner([], { PI_TERM_URL: worker.url });
		// 78 (EX_CONFIG): the systemd unit doesn't restart it; restarting can't pair it.
		expect(unpaired.code, unpaired.out).toBe(78);
		expect(unpaired.out).toContain("isn't paired");
		expect(worker.seen).toEqual([]);
		expect(await runner(["--pair"], {})).toMatchObject({ code: 1, out: expect.stringContaining("Set its address: PI_TERM_URL=") });
		// The credential would cross the network in the clear.
		expect(await runner(["--pair"], { PI_TERM_URL: "http://pi.example.invalid" })).toMatchObject({ code: 1, out: expect.stringContaining("must be like https://") });

		const paired = await runner(["--pair"], { PI_TERM_URL: worker.url, PI_TERM_HOSTNAME: "studio" });
		expect(paired.code, paired.out).toBe(0);
		expect(paired.out).toContain("ABCD-2345");
		expect(worker.seen[0].body).toMatchObject({ host: "studio" });
		expect(JSON.parse(readFileSync(join(dir, "state/runner.json"), "utf8"))).toMatchObject({ id: "studio-linux" });
	}, 40_000);

	/** A Worker that records each runner's WebSocket upgrade, then drops it. */
	async function upgradesServer() {
		const upgrades: { url: string; authorization?: string; access?: unknown }[] = [];
		const server = createServer();
		server.on("upgrade", (request, socket) => {
			upgrades.push({ url: request.url ?? "", authorization: request.headers.authorization, ...("cf-access-client-id" in request.headers && { access: request.headers["cf-access-client-id"] }) });
			socket.destroy();
		});
		servers.push(server);
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
		return { upgrades, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
	}

	it("puts a pairing that stopped halfway in place, and keeps another address's Access token to itself", async () => {
		const { upgrades, url } = await upgradesServer();
		mkdirSync(join(dir, "state"), { recursive: true });
		writeFileSync(join(dir, "state/runner-token"), "ptr_old\n");
		writeFileSync(join(dir, "state/pairing.json"), JSON.stringify({ paired: { id: "new", url }, token: "ptr_new" }));
		writeFileSync(join(dir, "state/access-service-token.json"), JSON.stringify({ clientId: "id", clientSecret: "secret" }));
		const running = runner([], {}, 30_000);
		for (let i = 0; i < 300 && upgrades.length === 0; i++) await new Promise((resolve) => setTimeout(resolve, 100));
		for (const child of children) child.kill("SIGKILL");
		const { out } = await running;
		expect(upgrades[0], out).toEqual({ url: `/runner?agent=root&runner=new&protocol=${PROTOCOL}`, authorization: "Bearer ptr_new" });
		expect(out).toContain("access-service-token.json doesn't say it is for");
	}, 40_000);

	it.runIf(process.platform === "darwin")("connects as mac, as before, with a runner-token and no runner.json", async () => {
		const { upgrades, url } = await upgradesServer();
		mkdirSync(join(dir, "state"), { recursive: true });
		writeFileSync(join(dir, "state/runner-token"), "ptr_mac\n");
		const running = runner([], { PI_TERM_URL: url }, 30_000);
		for (let i = 0; i < 300 && upgrades.length === 0; i++) await new Promise((resolve) => setTimeout(resolve, 100));
		for (const child of children) child.kill("SIGKILL");
		const { out } = await running;
		expect(upgrades[0], out).toEqual({ url: `/runner?agent=root&runner=mac&protocol=${PROTOCOL}`, authorization: "Bearer ptr_mac" });
		expect(existsSync(join(dir, "state/runner.json"))).toBe(false);
	}, 40_000);

	// The Linux runner's rule (#127): off macOS a bare credential would connect as the user's Mac and evict it.
	it.skipIf(process.platform === "darwin")("off macOS, with a runner-token and no runner.json, needs PI_TERM_RUNNER rather than connect as mac", async () => {
		const { upgrades, url } = await upgradesServer();
		mkdirSync(join(dir, "state"), { recursive: true });
		writeFileSync(join(dir, "state/runner-token"), "ptr_laptop\n");
		const refused = await runner([], { PI_TERM_URL: url });
		expect(refused.code, refused.out).toBe(78);
		expect(refused.out).toContain("PI_TERM_RUNNER is not set");
		expect(upgrades).toEqual([]);
		const running = runner([], { PI_TERM_URL: url, PI_TERM_RUNNER: "laptop" }, 30_000);
		for (let i = 0; i < 300 && upgrades.length === 0; i++) await new Promise((resolve) => setTimeout(resolve, 100));
		for (const child of children) child.kill("SIGKILL");
		const { out } = await running;
		expect(upgrades[0], out).toEqual({ url: `/runner?agent=root&runner=laptop&protocol=${PROTOCOL}`, authorization: "Bearer ptr_laptop" });
	}, 40_000);
});
