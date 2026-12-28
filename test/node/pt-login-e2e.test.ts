/**
 * pt against the real Worker (`wrangler dev --local`, with a model that answers by itself): log in, approve as the app
 * does, chat, be revoked while connected, log in again and out. From the source and from a release's bundle. Nothing
 * outside this machine is asked, and every home is the test's own.
 */
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { type AddressInfo, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { buildBundle } from "../../scripts/build-pt.ts";
import { PROTOCOL } from "../../src/runner/protocol.ts";

const ROOT = join(import.meta.dirname, "../..");
let dir: string;
let url: string;
let wrangler: ChildProcess;
let log = "";

const freePort = () =>
	new Promise<number>((resolve) => {
		const server = createServer().listen(0, "127.0.0.1", () => {
			const { port } = server.address() as AddressInfo;
			server.close(() => resolve(port));
		});
	});

/** wrangler.jsonc without what needs an account, a container or a build. */
function config(): string {
	const text = readFileSync(join(ROOT, "wrangler.jsonc"), "utf8").replace(/("(?:[^"\\]|\\.)*")|\/\/[^\n]*/g, (_match, string) => string ?? "");
	const all = JSON.parse(text);
	for (const key of ["$schema", "build", "containers", "routes", "observability", "artifacts", "ai", "browser", "send_email", "vars"]) delete all[key];
	all.durable_objects.bindings = all.durable_objects.bindings.filter((binding: { name: string }) => binding.name !== "BOX");
	all.migrations = [{ tag: "v1", new_sqlite_classes: ["AgentDO", "StorageProbeDO"] }];
	all.main = join(import.meta.dirname, "fixtures/worker.ts");
	all.assets.directory = join(ROOT, "public");
	const path = join(dir, "wrangler.json");
	writeFileSync(path, JSON.stringify(all));
	return path;
}

/** The signed-in user's browser. */
async function app(path: string, method = "GET", body?: unknown): Promise<any> {
	const response = await fetch(`${url}${path}`, { method, headers: { authorization: "Bearer user", origin: url, "content-type": "application/json" }, ...(body !== undefined && { body: JSON.stringify(body) }) });
	expect(response.status, path).toBe(200);
	return response.json();
}

beforeAll(async () => {
	dir = mkdtempSync(join(tmpdir(), "pt-e2e-"));
	const [port, inspector] = [await freePort(), await freePort()];
	url = `http://127.0.0.1:${port}`;
	writeFileSync(join(dir, "none.env"), "");
	mkdirSync(join(dir, "home"));
	wrangler = spawn(
		join(ROOT, "node_modules/.bin/wrangler"),
		["dev", "-c", config(), "--local", "--ip", "127.0.0.1", "--port", String(port), "--inspector-port", String(inspector), "--persist-to", join(dir, "state"), "--env-file", join(dir, "none.env"), "--show-interactive-dev-session=false", "--var", "PI_TERM_TOKEN:user", "--var", `PUBLIC_URL:${url}`],
		{ cwd: dir, env: { PATH: process.env.PATH, HOME: join(dir, "home"), CI: "1", WRANGLER_SEND_METRICS: "false" }, stdio: ["ignore", "pipe", "pipe"] },
	);
	for (const stream of [wrangler.stdout!, wrangler.stderr!]) stream.on("data", (chunk) => (log += chunk));
	const up = () => fetch(`${url}/whoami`, { headers: { authorization: "Bearer user" } }).then((response) => response.ok, () => false);
	while (!(await up())) {
		if (wrangler.exitCode !== null) throw new Error(`wrangler dev stopped:\n${log}`);
		await new Promise((resolve) => setTimeout(resolve, 300));
	}
}, 120_000);

afterAll(async () => {
	const exited = new Promise((resolve) => wrangler.once("exit", resolve));
	if (wrangler.exitCode === null && wrangler.kill("SIGTERM")) await exited;
	rmSync(dir, { recursive: true, force: true });
}, 30_000);

const programs: [string, () => Promise<string[]>][] = [
	["the source", async () => [process.execPath, join(ROOT, "cli/pt.ts")]],
	[
		"a release",
		async () => {
			const release = join(dir, "release");
			await buildBundle(release, { version: "0.0.0", commit: "none", protocol: PROTOCOL, platform: "test" });
			mkdirSync(join(release, "node/bin"), { recursive: true });
			symlinkSync(process.execPath, join(release, "node/bin/node"));
			return [join(release, "pt")];
		},
	],
];

for (const [name, program] of programs) {
	it(`logs in, chats, is revoked while connected, and logs out: ${name}`, async () => {
		const [command, ...before] = await program();
		const home = mkdtempSync(join(dir, "user-"));
		const children: ChildProcess[] = [];
		const start = (...args: string[]) => {
			const child = spawn(command!, [...before, ...args], { env: { HOME: home, PATH: "/usr/bin:/bin" }, stdio: ["pipe", "pipe", "pipe"] });
			children.push(child);
			const run = { child, out: "", code: new Promise<number | null>((resolve) => child.once("close", resolve)) };
			for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => (run.out += chunk));
			return run;
		};
		const pt = async (...args: string[]) => {
			const run = start(...args);
			return { code: await run.code, out: run.out };
		};
		const says = (run: { readonly out: string }, words: string | RegExp) => expect.poll(() => run.out, { timeout: 20_000 }).toMatch(words);
		const token = () => readFileSync(join(home, ".config/pi-term/cli-token"), "utf8");
		const login = async (...args: string[]) => {
			const run = start("login", ...args);
			await says(run, /Code: {2}\S{4}-\S{4}/);
			const code = /Code: {2}(\S+)/.exec(run.out)![1];
			expect(await app("/cli-logins/check", "POST", { code })).toMatchObject({ code, approved: false });
			await app("/cli-logins/approve", "POST", { code });
			expect(await run.code, run.out).toBe(0);
			return run.out;
		};
		try {
			expect(await login(url, "--label", "Desk")).toContain(`Logged in to ${url} as Desk.`);
			const { logins } = await app("/cli-logins");
			expect(logins).toMatchObject([{ label: "Desk", tokenId: token().slice(4, 20), online: false }]);

			const sent = await pt("send", "Hi");
			expect(sent, sent.out + log).toMatchObject({ code: 0, out: expect.stringContaining("Hello from the agent.") });
			expect(await pt("status")).toEqual({ code: 0, out: "no runners connected\n" });
			expect((await pt("machines")).code).toBe(0);
			expect(await pt("pair", "ABCD-2345", "--personal", "--yes")).toMatchObject({ code: 1, out: expect.stringContaining("Do it in the app") });

			// Attached: another chat, the agents, a message; then revoked under it.
			const attached = start();
			await says(attached, /Main › /);
			attached.child.stdin.write("/agents\n/chat temp\nHi again\n");
			await says(attached, /no agents yet/);
			await says(attached, /Temp chat[^]*Hello from the agent\./);
			await app(`/cli-logins/${logins[0].tokenId}`, "DELETE");
			expect(await attached.code).toBe(1);
			expect(attached.out).toContain(`your login to ${url} has ended. Run: pt login`);
			for (const args of [["status"], ["send", "x"], []]) expect(await pt(...args)).toMatchObject({ code: 1, out: expect.stringContaining("has ended. Run: pt login") });

			// Ended, it is in no one's way; and one that stands is replaced only when asked.
			await login();
			const first = token();
			expect((await pt("login")).out).toContain("already logged in");
			await login("--force");
			expect(token()).not.toBe(first);
			expect((await app("/cli-logins")).logins).toMatchObject([{ tokenId: token().slice(4, 20) }]);

			expect(await pt("logout")).toEqual({ code: 0, out: `Logged out of ${url}.\n` });
			expect((await app("/cli-logins")).logins).toEqual([]);
			expect(existsSync(join(home, ".config/pi-term/cli-token"))).toBe(false);
		} finally {
			for (const child of children) child.kill("SIGKILL");
		}
	}, 120_000);
}
