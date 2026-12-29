/**
 * `pt onboard` against the real Worker, from the source and from a release's bundle: paired with a code approved as the
 * app does, its runner connects with what was saved and runs a command in the real sandbox. Always with --no-service: a
 * service would be the user's own.
 */
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { probeBubblewrap } from "../../runner/access.ts";
import { type DevWorker, programs, startWorker } from "./fixtures/dev-worker.ts";

const sandboxed = it.runIf(process.platform === "darwin" || (process.platform === "linux" && probeBubblewrap().ok));
let dir: string;
let worker: DevWorker;
beforeEach(async () => {
	// A PiTerm of its own for each: a chat stays with the machine it ran on. Under the home folder: every command may use the temp folders.
	dir = realpathSync(mkdtempSync(join(homedir(), ".pi-term-oe-")));
	worker = await startWorker(dir);
}, 120_000);
afterEach(async () => {
	await worker?.stop();
	rmSync(dir, { recursive: true, force: true });
}, 30_000);

for (const [name, program] of programs) {
	sandboxed(`onboards, connects, runs a command in the sandbox, and onboards again: ${name}`, async () => {
		const { url, app } = worker;
		const [command, ...before] = await program(dir);
		const home = mkdtempSync(join(dir, "user-"));
		for (const folder of ["code", "private"]) mkdirSync(join(home, folder));
		writeFileSync(join(home, "private/secret"), "the secret");
		const children: ChildProcess[] = [];
		const start = (...args: string[]) => {
			const child = spawn(command!, [...before, ...args], { cwd: "/", env: { HOME: home, PATH: "/usr/bin:/bin:/usr/sbin:/sbin", PI_TERM_NOTES_SYNC: "off", PI_TERM_RELAY: "" }, stdio: ["ignore", "pipe", "pipe"] });
			children.push(child);
			const run = { child, out: "", code: new Promise<number | null>((resolve) => child.once("close", resolve)) };
			for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => (run.out += chunk));
			return run;
		};
		const pt = async (...args: string[]) => {
			const run = start(...args);
			return { code: await run.code, out: run.out };
		};
		/** Runs it, and approves its code. */
		const approved = async (label: string, args: readonly string[], approve: (code: string) => Promise<unknown>) => {
			const run = start(...args);
			await expect.poll(() => run.out, { timeout: 30_000 }).toMatch(/ode: {2}\S{4}-\S{4}/);
			await approve(/ode: {2}(\S+)/.exec(run.out)![1]!);
			expect(await run.code, `${label}: ${run.out}`).toBe(0);
			return run.out;
		};
		const id = name === "the source" ? "from-source" : "from-release";
		const pair = (more: object) => (code: string) => app("/pairing/approve", "POST", { code, name: id, preset: "personal", ...more });
		const file = (path: string) => readFileSync(join(home, ".config/pi-term", path), "utf8");
		try {
			// Stopped while it waits: nothing is left, and the next run asks again.
			const stopped = start("onboard", url, "--no-service", "--grant", "~/code");
			await expect.poll(() => stopped.out, { timeout: 30_000 }).toContain("Pairing code:");
			stopped.child.kill("SIGINT");
			expect(await stopped.code).toBe(130);
			expect(stopped.out).toContain("not paired: interrupted");
			expect(existsSync(join(home, ".config/pi-term/runner-token"))).toBe(false);

			const said = await approved("onboard", ["onboard", url, "--no-service", "--grant", "~/code"], pair({}));
			expect(said).toContain(`This machine is "${id}" at ${url}.`);
			expect(said).toContain("To start its runner: pt runtime run");
			expect(said).toContain(`To chat from here too: pt login ${url}`);
			expect(existsSync(join(home, ".config/pi-term/cli-token"))).toBe(false);

			// The runner knows all it needs from what was saved.
			const runner = start("runtime", "run");
			await expect.poll(async () => (await pt("runtime", "status")).out, { timeout: 30_000 }).toContain("Runner: running, connected");
			await approved("login", ["login", url], (code) => app("/cli-logins/approve", "POST", { code }));
			expect((await pt("machines")).out).toContain(id);
			await pt("send", `use_machine ${JSON.stringify({ machine: id })}`);
			const ran = await pt("send", `bash ${JSON.stringify({ command: `echo made > "${home}/code/made"; cat "${home}/private/secret" || echo refused; echo x > "${home}/.config/pi-term/access.jsonc" || echo kept` })}`);
			expect(ran.out, runner.out).toMatch(/refused[^]*kept/);
			expect(ran.out).not.toContain("the secret");
			expect(readFileSync(join(home, "code/made"), "utf8")).toBe("made\n");

			// Again: the same machine, with nothing asked and nothing lost, and its runner left alone.
			const [token, access] = [file("runner-token"), file("access.jsonc")];
			const again = await pt("onboard", "--no-service");
			expect(again).toMatchObject({ code: 0, out: expect.not.stringContaining("Pairing code") });
			expect(again.out).not.toContain("pt login");
			expect([file("runner-token"), file("access.jsonc")]).toEqual([token, access]);
			expect(runner.child.exitCode).toBeNull();
			expect((await pt("onboard", "https://other.example", "--no-service")).out).toContain(`this machine is paired with ${url}`);

			// Paired again as the same machine: the runner that is up holds the old credential, and ends.
			await approved("re-pair", ["onboard", "--re-pair", "--yes", "--no-service"], pair({ replace: true }));
			expect(file("runner-token")).not.toBe(token);
			expect(await runner.code, runner.out).toBe(0);
			start("runtime", "run");
			await expect.poll(async () => (await pt("runtime", "status")).out, { timeout: 30_000 }).toContain("Runner: running, connected");
		} finally {
			await Promise.all(children.filter(({ exitCode, signalCode }) => exitCode === null && signalCode === null).map((child) => new Promise((done) => (child.once("close", done), child.kill()))));
		}
	}, 180_000);
}
