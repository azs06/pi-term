/**
 * `pt onboard` (cli/onboard.ts): a stand-in for PiTerm on this machine, and launchd and systemd played by
 * fixtures/service-manager.ts. Nothing here starts pt itself but to be refused its arguments: with a service, that would
 * reach the user's own. The real Worker and sandbox are in pt-onboard-e2e.test.ts, the real systemd in Docker only.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Host } from "../../cli/service.ts";
import type { Build } from "../../cli/browser.ts";
import { sandboxToolsManifest } from "../../runner/sandbox-tools.ts";

/** runner/access.ts reads the home folder as it loads, so all tests here share one path. Not in a temp folder, which every command may use. */
const home = await vi.hoisted(async () => {
	const { mkdtempSync } = await import("node:fs");
	const { userInfo } = await import("node:os");
	const at = mkdtempSync(`${userInfo().homedir}/.pi-term-on-`);
	process.env.HOME = at;
	delete process.env.PI_TERM_HOME;
	return at;
});
const { onboard, parseOnboard, pathWords } = await import("../../cli/onboard.ts");
const { status } = await import("../../cli/runtime.ts");
const { askRunner } = await import("../../runner/status.ts");
const { noteChange } = await import("../../cli/download.ts");
const { Fake, data, endHome, LINUX, MAC, newHome, paired, state, WSL } = await import("./fixtures/service-manager.ts");

type Asked = { path: string; headers: Record<string, unknown> };
type PiTerm = { url: string; asked: Asked[]; claims: () => number; poll: () => { status: number; body: unknown } | "hang" };
let piTerm: PiTerm;
const servers: Server[] = [];

async function newPiTerm(id = "studio"): Promise<PiTerm> {
	const asked: Asked[] = [];
	const server = createServer((request, response) => {
		asked.push({ path: request.url!, headers: request.headers });
		const claimed = { status: 200, body: { code: "ABCD-2345", secret: "s", expiresIn: 600, interval: 1, approveAt: "https://pi.example.com/#settings" } };
		const answer = request.url === "/runner/pair" ? claimed : self.poll();
		if (answer !== "hang") response.writeHead(answer.status, { "content-type": "application/json" }).end(JSON.stringify(answer.body));
	});
	servers.push(server);
	await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
	const self: PiTerm = {
		url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
		asked,
		claims: () => asked.filter(({ path }) => path === "/runner/pair").length,
		poll: () => ({ status: 200, body: { status: "approved", runnerId: id, name: "Studio", preset: "personal", token: `ptr_${id}` } }),
	};
	return self;
}

beforeEach(async () => {
	newHome(home);
	piTerm = await newPiTerm();
});
afterEach(async () => {
	for (const server of servers.splice(0)) {
		server.closeAllConnections();
		server.close();
	}
	await endHome();
});

/** The Linux machine's sandbox, as its probe would answer. */
const sandbox = (...lines: string[]) => ({ manifest: sandboxToolsManifest(), arch: "x64", restricted: false, apt: false, probe: () => lines });
const works = sandbox("bwrap=/usr/bin/bwrap", "bwrap_from=system", "pasta=/usr/bin/pasta", "pasta_from=system");
const access = () => readFileSync(state("access.jsonc"), "utf8");

function machine(platform = LINUX, env: Record<string, string> = {}, over: Partial<Host> = {}) {
	const fake = new Fake(platform, { PI_TERM_URL: "", ...env }, over);
	const run = (args: string[] = [], { ask, sandbox: found = works, build }: { ask?: (question: string) => string; sandbox?: typeof works; build?: Build } = {}) =>
		onboard(parseOnboard(args), fake.host, { machine: found, ...(build && { build }), ...(ask && { ask: async (question: string) => ask(question) }) });
	return { fake, run, said: fake.output };
}

describe("pt onboard", () => {
	for (const platform of [LINUX, MAC]) {
		it(`pairs the machine, grants its folders and starts its service; again, it changes nothing: ${platform.os}`, async () => {
			mkdirSync(join(home, "code"));
			const { fake, run, said } = machine(platform);
			await run([`${piTerm.url}/`, "--grant", "~/code", "--grant-read=~/docs"]);
			expect(paired()).toMatchObject({ id: "studio", url: piTerm.url });
			expect(statSync(state()).mode & 0o777).toBe(0o700);
			expect(access()).toMatch(/~\/workspace"[^]*~\/code"[^]*~\/docs"/);
			expect(existsSync(join(home, "workspace"))).toBe(true);
			for (const words of ["Pairing code:  ABCD-2345", 'as "studio"', `Connected to ${piTerm.url}.`]) expect(said()).toContain(words);
			expect(fake.said.at(-1)).toBe(`To chat from here too: pt login ${piTerm.url}`);

			const kept = `// Mine.\n${access()}`;
			writeFileSync(state("access.jsonc"), kept);
			const { pid } = fake;
			for (const args of [[], [piTerm.url, "--grant", "~/code"]]) await run(args);
			expect(piTerm.claims()).toBe(1);
			expect(access()).toBe(kept);
			expect(fake.pid).toBe(pid);
			expect(said()).toContain("Already installed and running.");
		});
	}

	it("takes the address of the argument, the pairing, the login or PI_TERM_URL, and without one says how to give it", async () => {
		await expect(machine().run(["--no-service"])).rejects.toThrow("Give its address: pt onboard https://pi.example.com");
		for (const bad of ["ftp://x", "nonsense url"]) await expect(machine().run([bad, "--no-service"])).rejects.toThrow();
		expect(existsSync(state("runner.json"))).toBe(false);
		await machine(LINUX, { PI_TERM_URL: piTerm.url }).run(["--no-service"]);
		expect(paired().url).toBe(piTerm.url);
		// Where this shell points matters no more, and another address is refused.
		const other = await newPiTerm("other");
		await machine(LINUX, { PI_TERM_URL: other.url }).run(["--no-service"]);
		await expect(machine().run([other.url, "--no-service"])).rejects.toThrow(`this machine is paired with ${piTerm.url}, not ${other.url}. To move it there: pt onboard ${other.url} --re-pair`);
		expect([paired().url, other.asked]).toEqual([piTerm.url, []]);
		rmSync(state("runner.json"));
		rmSync(state("runner-token"));
		writeFileSync(state("cli.json"), JSON.stringify({ url: other.url }));
		await machine(LINUX, { PI_TERM_URL: piTerm.url }).run(["--no-service"]);
		expect(paired()).toMatchObject({ id: "other", url: other.url });
	});

	it("saves the address of a machine that was paired before pairing did", async () => {
		mkdirSync(state(), { recursive: true });
		writeFileSync(state("runner-token"), "ptr_old\n");
		writeFileSync(state("runner.json"), JSON.stringify({ id: "old" }));
		// A login may be to another PiTerm, which must not get this machine's credential.
		writeFileSync(state("cli.json"), JSON.stringify({ url: "https://second.example" }));
		await expect(machine().run(["--no-service"])).rejects.toThrow("with which PiTerm isn't saved here. Give its address: pt onboard https://pi.example.com");
		expect(paired().url).toBeUndefined();
		await machine().run([piTerm.url, "--no-service"]);
		expect(paired()).toEqual({ id: "old", url: piTerm.url });
		expect(piTerm.asked).toEqual([]);
		// Where that failed before the address was saved, what to run next has it.
		writeFileSync(state("runner.json"), JSON.stringify({ id: "old" }));
		const { fake, run } = machine();
		fake.runs = () => 1;
		await expect(run([piTerm.url])).rejects.toThrow(new RegExp(`To go on from here: pt onboard ${piTerm.url}$`));
		expect(paired().url).toBeUndefined();
		await machine().run([piTerm.url, "--no-service"]);
		// It may have been mistyped.
		await expect(machine().run(["https://right.example", "--no-service"])).rejects.toThrow(`If it never was, correct "url" in ${state("runner.json")}`);
	});

	it("asks for no code on a machine that couldn't run", async () => {
		const refuses = async (words: string | RegExp, { run }: ReturnType<typeof machine>, args: string[] = [], io = {}) => {
			await expect(run([piTerm.url, ...args], io)).rejects.toThrow(words);
			expect(piTerm.asked, String(words)).toEqual([]);
			expect(existsSync(state("runner-token"))).toBe(false);
		};
		await refuses(/not paired: the agent couldn't run anything.*no user namespaces/, machine(), ["--sandbox-tools=system"], { sandbox: sandbox("bwrap_error=no user namespaces") });
		await refuses("--browser and --no-browser are for macOS", machine(), ["--no-browser"]);
		await refuses("--sandbox-tools is for Linux", machine(MAC), ["--sandbox-tools=auto"]);
		await refuses("macOS and Linux only", machine({ os: "other" }), ["--no-service"]);
		const foreign = machine();
		Object.assign(foreign.fake.host, { foreign: "HOME is /x, not yours" });
		await refuses("HOME is /x, not yours. Without the service: --no-service", foreign);
		const noSystemd = machine();
		noSystemd.fake.answers["systemctl --user show-environment"] = { code: 1, out: "" };
		await refuses(/no systemd user session.*Without the service: --no-service/, noSystemd);
		const noWslSystemd = machine(WSL(2, { configured: false, running: false }));
		noWslSystemd.fake.answers["systemctl --user show-environment"] = { code: 1, out: "" };
		await refuses("Until then: pt onboard <address> --no-service, then pt runtime run", noWslSystemd);
		await refuses(/--yes/, machine(), ["--grant", home]);
		await refuses("nothing granted", machine(), ["--grant", home], { ask: () => "" });
		await refuses(/pi-term/, machine(), ["--grant", state()]);
		// What it would have to make later.
		writeFileSync(join(home, "file"), "");
		await refuses(/could not make .*file\/x \(.*file is not a folder\)/, machine(), ["--grant", "~/file/x"]);
		mkdirSync(join(home, "closed"), { mode: 0o500 });
		await refuses(/could not make .*closed\/x \(.*EACCES\)/, machine(), ["--grant", "~/closed/x"]);
		writeFileSync(join(home, "workspace"), "");
		await refuses(/needs the folder ~\/workspace: .*workspace is not a folder/, machine());
		rmSync(join(home, "workspace"));
		for (const [platform, folder] of [[LINUX, ".config/systemd"], [MAC, "Library/LaunchAgents"], [MAC, "Library/Logs"]] as const) {
			mkdirSync(join(home, folder), { recursive: true });
			chmodSync(join(home, folder), 0o500);
			await refuses(/the service can't be installed: .*EACCES/, machine(platform));
			chmodSync(join(home, folder), 0o700);
		}
		writeFileSync(state("access.jsonc"), "{ not json");
		await refuses("the agent could use nothing here until this is fixed", machine());
		rmSync(state("access.jsonc"));
		rmSync(data("current"));
		await refuses("pt isn't installed here", machine());
	});

	it("asks what it needs to before the code, and takes no answer as the careful one", async () => {
		const asked: string[] = [];
		const ask = (question: string) => {
			expect(piTerm.asked).toEqual([]);
			asked.push(question);
			return asked.length === 1 ? "~/code '~/my work'" : "";
		};
		await machine(MAC).run([piTerm.url], { ask });
		expect(asked).toEqual([expect.stringContaining("Where is your code?"), expect.stringContaining("screenshots")]);
		expect([...access().matchAll(/"path": "([^"]+)"/g)].map(([, path]) => path)).toEqual(["~/workspace", "~/pi-term-sessions", "~/code", "~/my work"]);
		expect(existsSync(data("browser"))).toBe(false);
	});

	it("takes no word that isn't a path for a folder to make", async () => {
		for (const [answers, granted] of [[["n"], []], [["skip"], []], [["y", ""], []], [["~/mine code", "~/mine ~/other"], ["~/mine", "~/other"]]] as const) {
			const left: string[] = [...answers];
			const { run } = machine();
			await run([piTerm.url, "--no-service"], { ask: () => left.shift()! });
			expect([...access().matchAll(/"path": "([^"]+)"/g)].map(([, path]) => path)).toEqual(["~/workspace", "~/pi-term-sessions", ...granted]);
			expect(readdirSync(home).filter((each) => !each.startsWith("."))).toEqual([...granted.map((path) => path.slice(2)), "pi-term-sessions", "workspace"].sort());
			await endHome();
			newHome(home);
		}
	});

	it("takes folders apart as a shell does", () => {
		expect(pathWords(`~/code  "/a b/c" ~/my\\ work '~/x "y"' ~/it\\'s ~/a"b c"d`)).toEqual(["~/code", "/a b/c", "~/my work", '~/x "y"', "~/it's", "~/ab cd"]);
		expect(pathWords("~/it's")).toEqual(["~/it", "'", "s"]);
	});

	it("opens the folder for task copies by itself, says so, and not again once the user removed it", async () => {
		const { run, said } = machine();
		await run([piTerm.url, "--no-service"]);
		expect(said()).toContain("Granted ~/pi-term-sessions (read-write), for the copies that tasks work in.");
		writeFileSync(state("access.jsonc"), access().replace(/,\s*\{[^{}]*pi-term-sessions[^{}]*\}/, ""));
		expect(access()).not.toContain("pi-term-sessions");
		await run(["--no-service"]);
		expect(access()).not.toContain("pi-term-sessions");
	});

	it("only warns where a machine that is paired has no sandbox", async () => {
		await machine().run([piTerm.url, "--no-service"]);
		const { run, said } = machine();
		await run(["--no-service"], { sandbox: sandbox("bwrap_error=no user namespaces") });
		expect(said()).toMatch(/Warning: the agent can't run anything on this machine: .*no user namespaces/);
	});

	it("warns of a grant on a Windows drive without the service too", async () => {
		writeFileSync(join(home, "none"), "");
		mkdirSync(state(), { recursive: true });
		writeFileSync(state("access.jsonc"), `{ "folders": [{ "path": "/mnt/c/code", "access": "read" }] }`);
		const { run, said } = machine(WSL(2));
		await run([piTerm.url, "--no-service"]);
		expect(said()).toContain("/mnt/c/code is on a Windows drive");
		expect(said()).toContain("doesn't grant ~/workspace");
	});

	it("says how to go on with what was asked for and isn't kept yet", async () => {
		let stopped = false;
		const { run } = machine(MAC, {}, { interrupted: () => stopped });
		const { poll } = piTerm;
		piTerm.poll = () => ((stopped = true), poll());
		const error = await run([piTerm.url, "--grant", "~/my code", "--grant-read", "~/docs", "--browser", "--yes", "--no-service"]).catch(({ message }: Error) => message);
		expect(error).toMatch(/interrupted\nThis machine is paired, and stays so\. To go on from here: pt onboard --grant '~\/my code' --grant-read ~\/docs --yes --browser --no-service$/);
	});

	it("starts the runner again for tools that changed in a run that stopped before that", async () => {
		const { fake, run, said } = machine();
		await run([piTerm.url]);
		const { pid } = fake;
		let stopped = false;
		const stopping = machine(LINUX, {}, { interrupted: () => stopped });
		const { say } = stopping.fake.host;
		Object.assign(stopping.fake.host, { say: (line: string) => ((stopped ||= line.startsWith("Sandbox:")), say(line)), run: fake.host.run });
		await expect(stopping.run(["--sandbox-tools=system"])).rejects.toThrow("interrupted");
		expect(fake.pid).toBe(pid);
		const without = machine(LINUX, {}, { run: fake.host.run });
		await without.run(["--no-service"]);
		expect(without.said()).toContain("until it starts again: pt runtime restart");
		await run(["--sandbox-tools=system"]);
		expect(fake.pid).not.toBe(pid);
		const now = fake.pid;
		await run(["--sandbox-tools=system"]);
		expect([fake.pid, fake.said.includes("Already installed and running.")]).toEqual([now, true]);
		noteChange(state());
		await run();
		expect(fake.pid).not.toBe(now);
		expect(said()).toContain("Connected to");
	});

	// ditto, which unpacks it, is macOS's.
	it.runIf(process.platform === "darwin")("--browser installs the browser", async () => {
		const inside = "chrome-headless-shell-mac-arm64";
		mkdirSync(join(home, "zip", inside), { recursive: true });
		writeFileSync(join(home, "zip", inside, "chrome-headless-shell"), "#!/bin/sh\necho Headless 1.0\n", { mode: 0o755 });
		spawnSync("/usr/bin/ditto", ["-c", "-k", "--keepParent", join(home, "zip", inside), join(home, "b.zip")]);
		const build = { version: "1.0", folder: "mac_arm-1.0", inside, url: join(home, "b.zip"), sha256: createHash("sha256").update(readFileSync(join(home, "b.zip"))).digest("hex") };
		const { run, said } = machine(MAC);
		await run([piTerm.url, "--browser", "--no-service"], { build });
		expect(said()).toContain("Installed the screenshot browser: Headless 1.0.");
		expect(existsSync(data("browser/current/chrome-headless-shell"))).toBe(true);
	});

	it("goes on after a stop at any point: one code approved, one machine, no grant lost", async () => {
		// Stopped, one run after another, at each thing it does: at each line said and each program asked.
		let stops = 0;
		for (let at = 1; ; at++) {
			let seen = 0;
			let stopped = false;
			const stopping = new AbortController();
			const { fake, run } = machine(LINUX, {}, { interrupted: () => stopped, signal: stopping.signal });
			const step = () => {
				if (++seen !== at) return;
				stopped = true;
				stopping.abort();
			};
			const { say, run: program } = fake.host;
			Object.assign(fake.host, {
				say: (line: string) => (step(), say(line)),
				run: (command: string, args: readonly string[]) => (step(), program(command, args)),
			});
			const ended = await run([piTerm.url, "--grant", "~/code"]).then(
				() => undefined,
				(error: Error) => error.message,
			);
			const has = existsSync(state("runner-token"));
			if (has) expect(paired()).toMatchObject({ id: "studio", url: piTerm.url });
			if (ended !== undefined) {
				stops++;
				expect(ended).toContain("interrupted");
				if (has) expect(ended).toContain("This machine is paired, and stays so. To go on from here: pt onboard");
			}
			const claims = piTerm.claims();
			await fake.end();
			const again = machine();
			await again.run([piTerm.url, "--grant", "~/code"]);
			expect(piTerm.claims()).toBe(has ? claims : claims + 1);
			expect(again.fake.pid).toBeDefined();
			expect(access()).toMatch(/~\/workspace"[^]*~\/code"/);
			if (seen < at) break;
			await endHome();
			newHome(home);
		}
		expect(stops).toBeGreaterThan(8);
	}, 180_000);

	it("stopped while its answer is on the way, keeps an approval that still comes, and tells of one that didn't", async () => {
		const stopAt = (poll: PiTerm["poll"]) => {
			let stopped = false;
			const stopping = new AbortController();
			piTerm.poll = () => {
				stopped = true;
				stopping.abort();
				return poll();
			};
			return machine(LINUX, {}, { interrupted: () => stopped, signal: stopping.signal });
		};
		const approved = piTerm.poll;
		await expect(stopAt(() => "hang").run([piTerm.url, "--no-service"])).rejects.toThrow(/^not paired: interrupted\. If you had approved it/);
		expect(existsSync(state("runner-token"))).toBe(false);
		await expect(stopAt(approved).run([piTerm.url, "--no-service"])).rejects.toThrow(/interrupted\nThis machine is paired/);
		expect(paired()).toMatchObject({ id: "studio" });
	}, 20_000);

	it("goes on when the service didn't start", async () => {
		const { fake, run } = machine();
		fake.runs = () => 1;
		await expect(run([piTerm.url])).rejects.toThrow(/stopped at once[^]*This machine is paired, and stays so\. To go on from here: pt onboard$/);
		await machine().run();
		expect(piTerm.claims()).toBe(1);
	});

	it("ends well where the runner isn't connected yet", async () => {
		const { fake, run, said } = machine();
		fake.runs = () => ({ ...fake.current(), connected: false, trouble: "disconnected: refused" });
		await run([piTerm.url]);
		expect(said()).toContain("Its runner is up, but not connected yet: disconnected: refused.");
	}, 30_000);
});

describe("pt onboard --re-pair", () => {
	beforeEach(async () => {
		await machine().run([piTerm.url, "--no-service"]);
	});
	const pairing = () => [readFileSync(state("runner-token"), "utf8"), paired().id, paired().url];

	it("needs a yes, and keeps the old pairing until the new one is there", async () => {
		const old = pairing();
		const other = await newPiTerm("other");
		await expect(machine().run([other.url, "--no-service", "--re-pair"])).rejects.toThrow("nothing changed: pass --yes");
		await expect(machine().run([other.url, "--no-service", "--re-pair"], { ask: () => "" })).rejects.toThrow("nothing changed");
		expect(other.asked).toEqual([]);
		const approved = other.poll;
		let meanwhile: unknown;
		other.poll = () => {
			meanwhile = pairing();
			return { status: 404, body: { status: "gone" } };
		};
		await expect(machine().run([other.url, "--no-service", "--re-pair", "--yes"])).rejects.toThrow(/^not paired again: .*The pairing there was is as it was\.$/);
		expect([meanwhile, pairing()]).toEqual([old, old]);
		other.poll = approved;
		const { run, said } = machine();
		await run([other.url, "--no-service", "--re-pair"], { ask: (question) => (question.includes("again") ? "y" : "") });
		expect(pairing()).toEqual(["ptr_other\n", "other", other.url]);
		expect(said()).toContain(`"Studio" stays listed at ${piTerm.url}, in Settings → Machines.`);
		expect(readdirSync(state()).filter((file) => file.startsWith("pairing"))).toEqual([]);
	});

	it("starts the service again with the new credential of the same machine, also when that run stopped before it did", async () => {
		const { fake, run } = machine();
		await run([]);
		const { pid } = fake;
		let stopped = false;
		const { say } = fake.host;
		Object.assign(fake.host, { interrupted: () => stopped, say: (line: string) => (say(line), (stopped ||= line.startsWith("paired as"))) });
		const again = onboard(parseOnboard(["--re-pair", "--yes"]), fake.host, { machine: works });
		await expect(again).rejects.toThrow(/This machine is paired, and stays so\. To go on from here: pt onboard$/);
		expect(fake.pid).toBe(pid);
		stopped = false;
		await onboard(parseOnboard([]), fake.host, { machine: works });
		expect(fake.pid).not.toBe(pid);
		expect(piTerm.claims()).toBe(2);
	});

	it("starts the service again as the new machine, also where it was install.sh's and the first try stopped short", async () => {
		const { fake, run } = machine();
		await run([]);
		const { pid } = fake;
		const other = await newPiTerm("other");
		await run([other.url, "--re-pair", "--yes"]);
		expect(fake.pid).not.toBe(pid);
		expect(paired().id).toBe("other");

		const file = join(home, ".config/systemd/user/pi-term-runner.service");
		writeFileSync(file, `[Service]\nExecStart="/opt/node/bin/node" "${home}/repo/runner/main.ts"\nEnvironment="PATH=/usr/bin"\nEnvironment="HOME=${home}"\nEnvironment="PI_TERM_URL=${other.url}"\nEnvironment="PI_TERM_RUNNER=other"\n`);
		await expect(run([piTerm.url, "--re-pair", "--yes", "--no-service"])).rejects.toThrow("leave out --no-service");
		const { runs } = fake;
		fake.runs = (text) => (text.includes("current/pt") ? 1 : { version: "0.1.0", runnerId: "other", url: other.url, connected: true });
		await expect(run([piTerm.url, "--re-pair", "--yes"])).rejects.toThrow(/stopped at once.*The old service is back, but stopped: it is still the machine this was/);
		expect(paired()).toMatchObject({ id: "studio", url: piTerm.url });
		// It no longer says who this machine is.
		expect(readFileSync(file, "utf8")).toContain("PI_TERM_RUNNER=other");
		expect(fake.pid).toBeUndefined();
		await status(fake.host);
		expect(fake.said).toContain(`Machine: Studio (studio) at ${piTerm.url}`);
		fake.runs = runs;
		const claims = piTerm.claims();
		await run([]);
		expect(piTerm.claims()).toBe(claims);
		expect(await askRunner(state())).toMatchObject({ runnerId: "studio", url: piTerm.url });
	});
});

describe("a new pairing that can't be put in place", () => {
	/** A folder where the credential would be written first. */
	const inTheWay = () => state(`runner-token.${process.pid}.tmp`);

	it("is kept, said to be, and put in place by the next run", async () => {
		await machine().run([piTerm.url, "--no-service"]);
		const other = await newPiTerm("other");
		mkdirSync(inTheWay());
		const error = await machine().run([other.url, "--no-service", "--re-pair", "--yes"]).catch(({ message }: Error) => message);
		expect(error).toMatch(/^could not put the new pairing in place .*It is kept in .*pairing\.json[^]*To go on from here: pt onboard --no-service$/);
		expect(error).not.toMatch(/lost|as it was/);
		await expect(machine().run(["--no-service"])).rejects.toThrow("could not put the new pairing in place");
		rmSync(inTheWay(), { recursive: true });
		await machine().run(["--no-service"]);
		expect([paired().id, readFileSync(state("runner-token"), "utf8"), other.claims()]).toEqual(["other", "ptr_other\n", 1]);
	});

	it("doesn't call the old one intact when the answer was lost: approved as the same machine, that has ended", async () => {
		await machine().run([piTerm.url, "--no-service"]);
		let stopped = false;
		const stopping = new AbortController();
		piTerm.poll = () => {
			stopped = true;
			stopping.abort();
			return "hang";
		};
		const error = await machine(LINUX, {}, { interrupted: () => stopped, signal: stopping.signal }).run(["--no-service", "--re-pair", "--yes"]).catch(({ message }: Error) => message);
		expect(error).toMatch(/its credential was lost on the way.*If it was approved as this same machine, its old pairing has ended too: pt onboard --re-pair\.$/);
	}, 20_000);
});

describe("what pt onboard trusts", () => {
	it("sends Access's service token only where PI_TERM_URL points", async () => {
		mkdirSync(state(), { recursive: true });
		writeFileSync(state("access-service-token.json"), JSON.stringify({ clientId: "id", clientSecret: "secret" }));
		await machine(LINUX, { PI_TERM_URL: "https://pi.example.com" }).run([piTerm.url, "--no-service"]);
		expect(piTerm.asked[0]!.headers).not.toHaveProperty("cf-access-client-secret");
		await machine(LINUX, { PI_TERM_URL: "no address" }).run(["--no-service"]);
		// Neither shell named the PiTerm this machine is for.
		expect(JSON.parse(readFileSync(state("access-service-token.json"), "utf8"))).not.toHaveProperty("url");
		await machine(LINUX, { PI_TERM_URL: piTerm.url }).run([piTerm.url, "--no-service", "--re-pair", "--yes"]);
		expect(piTerm.asked.at(-1)!.headers).toMatchObject({ "cf-access-client-id": "id", "cf-access-client-secret": "secret" });
	});

	it("keeps with the token the address the service there names, which pt's own doesn't", async () => {
		mkdirSync(state(), { recursive: true });
		mkdirSync(join(home, ".config/systemd/user"), { recursive: true });
		writeFileSync(state("runner-token"), "ptr_x\n");
		writeFileSync(state("access-service-token.json"), JSON.stringify({ clientId: "id", clientSecret: "secret" }));
		writeFileSync(join(home, ".config/systemd/user/pi-term-runner.service"), `[Service]\nExecStart=/opt/node/bin/node ${home}/repo/runner/main.ts\nEnvironment=PI_TERM_URL=https://pi.example.com PI_TERM_RUNNER=box\n`);
		const { run } = machine();
		await run([]);
		expect(JSON.parse(readFileSync(state("access-service-token.json"), "utf8"))).toEqual({ clientId: "id", clientSecret: "secret", url: "https://pi.example.com" });
		await run([piTerm.url, "--re-pair", "--yes"]);
		expect(piTerm.asked.at(-1)!.headers).not.toHaveProperty("cf-access-client-secret");
	});

	it("follows no symlink the agent could have made", async () => {
		mkdirSync(state(), { recursive: true });
		for (const folder of ["granted", "elsewhere"]) mkdirSync(join(home, folder));
		writeFileSync(state("access.jsonc"), `{ "folders": [{ "path": "~/granted", "access": "read-write" }] }`);
		symlinkSync(join(home, "elsewhere"), join(home, "granted/state"));
		await expect(machine(LINUX, { PI_TERM_HOME: join(home, "granted/state") }).run([piTerm.url, "--no-service"])).rejects.toThrow(/symlink .*granted\/state, which the agent could have made/);
		// One of the user's own, where commands can't write, is fine.
		symlinkSync(join(home, "elsewhere"), join(home, "mine"));
		await machine(LINUX, { PI_TERM_HOME: join(home, "mine") }).run([piTerm.url, "--no-service"]);
		expect(existsSync(join(home, "elsewhere/runner-token"))).toBe(true);
		renameSync(data(), join(home, "granted/data"));
		symlinkSync(join(home, "granted/data"), join(home, ".local/share/pi-term"));
		await expect(machine().run([piTerm.url, "--no-service"])).rejects.toThrow(/symlink/);
		expect(piTerm.claims()).toBe(1);
	});
});

it("pt onboard says how it is used", () => {
	// Refused for their arguments, before anything else is looked at.
	const pt = (...args: string[]) => spawnSync(process.execPath, [join(import.meta.dirname, "../../cli/pt.ts"), "onboard", "--no-service", ...args], { env: { HOME: home, PATH: "/nowhere" }, encoding: "utf8" });
	for (const args of [["--what"], ["a", "b"]]) expect(pt(...args)).toMatchObject({ status: 1, stderr: expect.stringContaining("usage: pt onboard") });
	for (const args of [["--grant"], ["--grant", "--yes"], ["--sandbox-tools=all"], ["--browser", "--no-browser"]]) expect(() => parseOnboard(args)).toThrow();
});
