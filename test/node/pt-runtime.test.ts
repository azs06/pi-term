/**
 * `pt runtime` (cli/runtime.ts) with launchd and systemd played by this file. The real ones act on the logged-in user,
 * whatever the home folder: nothing here may reach them. What is run goes through `Fake.run`, which throws at anything
 * it doesn't know, and the one test that starts pt itself gives it a PATH of stand-ins only.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { createServer as createHttp, type Server as HttpServer } from "node:http";
import { type AddressInfo, createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { install, logsCommand, parseLogs, start, status, stop, uninstall } from "../../cli/runtime.ts";
import { type Host, LABEL, logFile, parseService, readService, releasePt, serviceFile, serviceText } from "../../cli/service.ts";
import { DEFAULT_URL } from "../../runner/pair.ts";
import type { HostPlatform } from "../../runner/platform.ts";
import { VERSION } from "../../runner/version.ts";

const MAC: HostPlatform = { os: "darwin" };
const LINUX: HostPlatform = { os: "linux" };
const WSL = (version: 1 | 2, systemd = { configured: true, running: true }): HostPlatform => ({
	os: "wsl",
	wsl: { version, distro: "Ubuntu", interop: true, systemd, automountRoot: "/mnt", roots: ["/mnt"], drives: ["/mnt/c"] },
});

let home: string;
let fakes: Fake[];
beforeEach(() => {
	home = realpathSync(mkdtempSync(join(tmpdir(), "pt-rt-")));
	fakes = [];
	mkdirSync(state(), { recursive: true, mode: 0o700 });
	writeFileSync(state("runner-token"), "ptr_x\n");
	writeFileSync(state("access.jsonc"), `{ "folders": [{ "path": "~/workspace", "access": "read-write" }] }`);
	release("0.2.0");
});
afterEach(async () => {
	for (const fake of fakes) await fake.end();
	rmSync(home, { recursive: true, force: true });
});

const state = (file = "") => join(home, ".config/pi-term", file);
const data = (path = "") => join(home, ".local/share/pi-term", path);
const paired = () => (existsSync(state("runner.json")) ? JSON.parse(readFileSync(state("runner.json"), "utf8")) : undefined);

/** A release that only says its version, with `current` leading to it. */
function release(version: string): void {
	const root = data(`versions/${version}`);
	mkdirSync(root, { recursive: true });
	writeFileSync(join(root, "release.json"), JSON.stringify({ version }));
	writeFileSync(join(root, "pt"), `#!/bin/sh\necho ${version}\n`, { mode: 0o755 });
	rmSync(data("current"), { force: true });
	symlinkSync(`versions/${version}`, data("current"));
}

/** What a started service does: a runner that answers this at its socket, or one that ends with this code. */
type Runs = object | "silent" | "busy" | number;

/** launchd or systemd, holding one service, and the runner it starts. */
class Fake {
	readonly calls: string[] = [];
	readonly said: string[] = [];
	loaded = false;
	ended: number | undefined;
	pid: number | undefined;
	enabled = false;
	/** systemd's: the unit as it was at the last daemon-reload, which is what it starts. */
	unit = "";
	/** The programs' answers that aren't the service manager's own. */
	answers: Record<string, { code: number; out: string }> = {};
	/** What a service with this text does when started. */
	runs: (text: string) => Runs = (text) => (text.includes("current/pt") ? this.current() : "silent");
	private pids = 100;
	private server: Server | undefined;
	private socket = state("runner.sock");
	readonly host: Host;

	constructor(platform: HostPlatform, env: Record<string, string> = {}, over: Partial<Host> = {}) {
		fakes.push(this);
		this.host = {
			platform,
			home,
			env: { PATH: "/opt/tools/bin:/usr/bin:/bin", ...env },
			uid: 501,
			user: "someone",
			say: (line) => void this.said.push(line),
			run: (command, args) => this.run(command, args),
			sleep: () => new Promise((done) => setTimeout(done, 1)),
			...over,
		};
	}

	current(): object {
		const root = realpathSync(data("current"));
		return { version: basename(root), root, connected: true, runnerId: "mac", url: DEFAULT_URL };
	}

	async listen(answer: object | "silent" | "busy", pid = ++this.pids): Promise<number> {
		this.server = createServer((peer) => answer === "busy" ? peer.on("error", () => {}) : peer.on("error", () => {}).end(answer === "silent" ? "" : JSON.stringify({ pid, ...answer })));
		await new Promise<void>((done) => this.server!.listen(this.socket, done));
		return pid;
	}
	async end(): Promise<void> {
		this.pid = undefined;
		const { server } = this;
		this.server = undefined;
		if (server !== undefined) await new Promise((done) => server.close(done));
	}
	private async begin(text = readFileSync(serviceFile(this.host), "utf8")): Promise<void> {
		// The PI_TERM_HOME a service names is where its runner listens.
		this.socket = join(parseService(this.host, text).env.PI_TERM_HOME ?? state(), "runner.sock");
		const runs = this.runs(text);
		this.loaded = true;
		this.ended = undefined;
		if (typeof runs === "number") this.ended = runs;
		else this.pid = await this.listen(runs);
	}

	async run(command: string, args: readonly string[]): Promise<{ code: number; out: string }> {
		const line = [command === releasePt(home) ? "current/pt" : basename(command), ...args].join(" ");
		if (command === releasePt(home)) {
			const { status: code, stdout, stderr } = spawnSync(command, args, { encoding: "utf8" });
			return { code: code!, out: stdout + stderr };
		}
		const { os } = this.host.platform;
		if (os === "darwin" && command === "/usr/bin/plutil") return process.platform === "darwin" ? { code: spawnSync(command, args).status!, out: "" } : { code: 0, out: "" };
		const target = `gui/501/${LABEL}`;
		if (!line.startsWith("launchctl print") && !line.includes(" show ") && command !== "journalctl") this.calls.push(line.replace(home, "~"));
		for (const [start, answer] of Object.entries(this.answers)) if (line.startsWith(start)) return answer;
		if (os === "darwin") {
			if (line === `launchctl print ${target}`) {
				if (!this.loaded) return { code: 113, out: "Could not find service" };
				return { code: 0, out: `${target} = {\n\tstate = running\n${this.pid ? `\tpid = ${this.pid}\n` : ""}\tlast exit code = ${this.ended ?? "(never exited)"}\n}` };
			}
			if (line === `launchctl bootout ${target}`) {
				if (!this.loaded) return { code: 3, out: "No such process" };
				await this.end();
				this.loaded = false;
				return { code: 0, out: "" };
			}
			if (line === `launchctl bootstrap gui/501 ${serviceFile(this.host)}`) {
				if (this.loaded) return { code: 5, out: "Bootstrap failed: 5: Input/output error" };
				await this.begin();
				return { code: 0, out: "" };
			}
		} else {
			if (line.startsWith("loginctl show-user")) return { code: 0, out: "no" };
			if (command === "loginctl" || command === "dpkg-query") return { code: command === "loginctl" ? 0 : 1, out: "" };
			const what = line.replace("systemctl --user ", "").replace(" pi-term-runner.service", "");
			if (what === "daemon-reload") this.unit = existsSync(serviceFile(this.host)) ? readFileSync(serviceFile(this.host), "utf8") : "";
			if (what === "enable" || what.startsWith("disable")) this.enabled = what === "enable";
			if (["show-environment", "daemon-reload", "enable", "disable"].includes(what)) return { code: 0, out: "" };
			if (what.startsWith("show ")) {
				const active = this.pid ? "active" : this.ended ? "failed" : "inactive";
				return { code: 0, out: `ActiveState=${active}\nSubState=x\nMainPID=${this.pid ?? 0}\nExecMainCode=${this.ended === undefined ? 0 : 1}\nExecMainStatus=${this.ended ?? 0}\nUnitFileState=${this.enabled ? "enabled" : "disabled"}\n` };
			}
			if (what === "restart") return await this.end(), await this.begin(this.unit || undefined), { code: 0, out: "" };
			if (what === "stop" || what === "disable --now") return await this.end(), { code: 0, out: "" };
		}
		throw new Error(`the test has no stand-in for: ${line}`);
	}
	output = () => this.said.join("\n");
}

const REPO = "/Users/someone/code/pi-term";
/** The service file runner/install.sh writes. */
function legacy(platform: HostPlatform, env: Record<string, string> = {}, repo = REPO): string {
	const all = { PATH: "/old/bin:/usr/bin", HOME: home, PI_TERM_URL: "https://pi.example.com", PI_TERM_RUNNER: "mac", ...env };
	const text =
		platform.os === "darwin"
			? `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0">\n<dict>\n\t<key>Label</key><string>${LABEL}</string>\n\t<key>ProgramArguments</key>\n\t<array>\n\t\t<string>/opt/node/bin/node</string>\n\t\t<string>${repo}/runner/main.ts</string>\n\t</array>\n\t<key>EnvironmentVariables</key>\n\t<dict>\n\t\t<!-- launchd starts with a bare PATH -->\n${Object.entries(all).map(([key, value]) => `\t\t<key>${key}</key><string>${value}</string>`).join("\n")}\n\t</dict>\n\t<key>RunAtLoad</key><true/>\n\t<key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>\n</dict>\n</plist>\n`
			: `[Unit]\nDescription=pi-term runner\n\n[Service]\nExecStart="/opt/node/bin/node" "${repo}/runner/main.ts"\nWorkingDirectory=${repo}\n${Object.entries(all).map(([key, value]) => `Environment="${key}=${value}"`).join("\n")}\nRestart=on-failure\n`;
	const file = serviceFile({ platform, home });
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, text);
	return text;
}
const file = (platform = MAC) => serviceFile({ platform, home });
const now = (platform = MAC) => readFileSync(file(platform), "utf8");

describe("the service's file", () => {
	const odd = `/home/a "b" <c> & 'd' 100% %h $HOME \\e`;

	it("survives odd paths, on macOS and Linux", () => {
		for (const platform of [MAC, LINUX]) {
			const host = { platform, home: odd };
			const env = { PATH: `${odd}/bin:/usr/bin`, HOME: odd };
			const text = serviceText(host, env);
			expect(parseService(host, text)).toEqual({ kind: "release", text, env });
		}
	});

	it("keeps to what systemd takes as a program: a quote only as an argument, a $ single in one and doubled in the other", () => {
		const exec = (home: string) => /^ExecStart=(.*)$/m.exec(serviceText({ platform: LINUX, home }, {}))![1];
		expect(exec("/home/a b%$c")).toBe(`"/home/a b%%$c/.local/share/pi-term/current/pt" runtime run`);
		expect(exec(`/home/a"b$c`)).toBe('/usr/bin/env "/home/a\\"b$$c/.local/share/pi-term/current/pt" runtime run');
	});

	it.runIf(process.platform === "darwin")("is a property list macOS reads the same", () => {
		const text = serviceText({ platform: MAC, home: odd }, { PATH: "/a&b:/c", HOME: odd });
		writeFileSync(join(home, "t.plist"), text);
		execFileSync("/usr/bin/plutil", ["-lint", join(home, "t.plist")]);
		const read = JSON.parse(execFileSync("/usr/bin/plutil", ["-convert", "json", "-o", "-", join(home, "t.plist")], { encoding: "utf8" }));
		expect(read).toEqual({
			Label: LABEL,
			ProgramArguments: [`${odd}/.local/share/pi-term/current/pt`, "runtime", "run"],
			WorkingDirectory: "/",
			EnvironmentVariables: { PATH: "/a&b:/c", HOME: odd },
			RunAtLoad: true,
			KeepAlive: { SuccessfulExit: false },
			ThrottleInterval: 10,
			StandardOutPath: logFile(odd),
			StandardErrorPath: logFile(odd),
		});
	});

	it("restarts the runner after a crash, never for a machine that isn't paired", () => {
		const text = serviceText({ platform: LINUX, home }, {});
		for (const line of ["Restart=on-failure", "RestartSec=10", "RestartPreventExitStatus=78", "WantedBy=default.target"]) expect(text).toContain(`\n${line}\n`);
	});

	it("is known for what it is: install.sh's, pt's own, or neither's", () => {
		for (const platform of [MAC, LINUX]) {
			expect(parseService({ platform, home }, legacy(platform))).toMatchObject({ kind: "checkout", checkout: REPO, env: { PI_TERM_RUNNER: "mac", PATH: "/old/bin:/usr/bin" } });
			for (const text of ["", "nonsense", legacy(platform).replace("main.ts", "other.ts"), legacy(platform).replaceAll(/\/opt\/node\/bin\/node/g, "").replace("runner/main.ts", "")]) expect(parseService({ platform, home }, text).kind).toBe("other");
		}
		// The very text install.sh writes.
		const script = readFileSync(join(import.meta.dirname, "../../runner/install.sh"), "utf8");
		const values: Record<string, string> = { LABEL, NODE: "/opt/node/bin/node", REPO, PATH: "/old/bin", HOME: home, URL: "https://pi.example.com", RUNNER: "mac", LOG: "/log" };
		const written = /<<PLIST\n([^]*?)\nPLIST/.exec(script)![1].replace(/\$([A-Z]+)/g, (_, name) => values[name]);
		expect(parseService({ platform: MAC, home }, written)).toMatchObject({ kind: "checkout", checkout: REPO, env: { PATH: "/old/bin", HOME: home, PI_TERM_URL: "https://pi.example.com", PI_TERM_RUNNER: "mac" } });
		expect(parseService({ platform: MAC, home }, legacy(MAC).replace(LABEL, "com.other")).kind).toBe("other");
		expect(parseService({ platform: LINUX, home }, `${legacy(LINUX)}EnvironmentFile=/etc/x\n`).kind).toBe("other");
		// A unit written by hand.
		expect(parseService({ platform: LINUX, home }, "ExecStart=/usr/bin/node %h/pi-term/runner/main.ts\nEnvironment=A=b 'C=d e' PI_TERM_RUNNER=box\n")).toMatchObject({ checkout: `${home}/pi-term`, env: { A: "b", C: "d e", PI_TERM_RUNNER: "box" } });
	});
});

describe("pt runtime install", () => {
	it("moves a Mac that install.sh set up, as the same machine: its id, address, PATH and settings", async () => {
		const old = legacy(MAC, { PI_TERM_RELAY: "openai", PI_TERM_AGENT: "home" });
		const fake = new Fake(MAC, { PI_TERM_URL: "https://elsewhere.example", PI_TERM_RUNNER: "wrong" });
		await fake.host.run("launchctl", ["bootstrap", "gui/501", file()]);
		fake.calls.length = 0;
		await install(fake.host);
		expect(paired()).toEqual({ id: "mac", url: "https://pi.example.com", agent: "home" });
		expect(statSync(state("runner.json")).mode & 0o777).toBe(0o600);
		expect(readService(fake.host)).toMatchObject({ kind: "release", env: { PATH: "/old/bin:/usr/bin:/opt/tools/bin:/bin", HOME: home, PI_TERM_RELAY: "openai" } });
		// Neither the repo, a version, nor an address.
		expect(now()).not.toMatch(/code\/pi-term|0\.2\.0|example\.com|PI_TERM_(URL|RUNNER|AGENT)/);
		expect(readFileSync(`${file()}.bak`, "utf8")).toBe(old);
		expect(fake.calls).toEqual([`launchctl bootout gui/501/${LABEL}`, `launchctl bootstrap gui/501 ~/Library/LaunchAgents/${LABEL}.plist`]);
		expect(fake.output()).toContain('pt 0.2.0 as "mac" for https://pi.example.com');
		expect(fake.output()).toContain(`from ${REPO} before`);
		expect(readdirSync(dirname(file()))).toEqual([basename(file()), `${basename(file())}.bak`]);

		// Again: nothing to do, so the runner isn't disturbed, and the way back stays.
		fake.calls.length = 0;
		await install(fake.host);
		expect(fake.calls).toEqual([]);
		expect(fake.said.at(-1)).toBe("Already installed and running.");
		// A new release behind `current`: restarted, from the same file.
		const before = now();
		release("0.3.0");
		await install(fake.host);
		expect(now()).toBe(before);
		expect(fake.said.at(-1)).toContain("pt 0.3.0");
		expect(readFileSync(`${file()}.bak`, "utf8")).toBe(old);
	});

	it("does the same for a unit on Linux, enables it and has it outlive the session", async () => {
		legacy(LINUX, { PI_TERM_RUNNER: "box" });
		const fake = new Fake(LINUX);
		await install(fake.host);
		expect(paired()).toEqual({ id: "box", url: "https://pi.example.com" });
		expect(readService(fake.host)?.kind).toBe("release");
		expect(fake.calls).toEqual(["systemctl --user show-environment", ...["daemon-reload", "enable pi-term-runner.service", "restart pi-term-runner.service"].map((each) => `systemctl --user ${each}`), "loginctl enable-linger someone"]);
		fake.answers["loginctl enable-linger"] = { code: 1, out: "" };
		await install(fake.host);
		expect(fake.said.at(-1)).toContain("sudo loginctl enable-linger someone");
	});

	it("installs a newly paired machine from runner.json, adding only what it lacks", async () => {
		writeFileSync(state("runner.json"), JSON.stringify({ id: "studio", name: "Studio", url: "https://pi.example.com", restricted: true, other: 1 }));
		const before = readFileSync(state("runner.json"), "utf8");
		const fake = new Fake(MAC, { PI_TERM_URL: "https://elsewhere.example", PI_TERM_RUNNER: "wrong" });
		await install(fake.host);
		expect(readFileSync(state("runner.json"), "utf8")).toBe(before);
		expect(existsSync(`${file()}.bak`)).toBe(false);
		await uninstall(fake.host);
		writeFileSync(state("runner.json"), JSON.stringify({ id: "studio", name: "Studio" }));
		await install(new Fake(MAC).host);
		expect(paired()).toEqual({ id: "studio", name: "Studio", url: DEFAULT_URL });
	});

	it("needs a credential, and off macOS a name for one that has none", async () => {
		await expect(install(new Fake(LINUX).host)).rejects.toThrow(/PI_TERM_RUNNER is not set/);
		await install(new Fake(LINUX, { PI_TERM_RUNNER: "box" }).host);
		expect(paired().id).toBe("box");
		await fakes.at(-1)!.end();
		rmSync(file(LINUX));
		rmSync(state("runner-token"));
		await expect(install(new Fake(LINUX).host)).rejects.toThrow(/is missing; pair it/);
		writeFileSync(state("runner-token"), "ptr_x\n");
		for (const broken of ["{", `{"name":"no id"}`, `{"id":"Not An Id"}`, "null"]) {
			writeFileSync(state("runner.json"), broken);
			await expect(install(new Fake(MAC).host), broken).rejects.toThrow(/runner\.json/);
		}
		expect([file(), file(LINUX)].some(existsSync)).toBe(false);
	});

	it("keeps a state folder of its own, and finds it again without the variable", async () => {
		const other = join(home, "s");
		mkdirSync(other);
		writeFileSync(join(other, "runner-token"), "ptr_y\n");
		legacy(MAC, { PI_TERM_HOME: other });
		const fake = new Fake(MAC);
		await install(fake.host);
		expect(readService(fake.host)?.env.PI_TERM_HOME).toBe(other);
		expect(JSON.parse(readFileSync(join(other, "runner.json"), "utf8")).id).toBe("mac");
		expect(paired()).toBeUndefined();
		expect(await status(fake.host)).toBe(true);
		await expect(install({ ...fake.host, env: { PI_TERM_HOME: state() } })).rejects.toThrow(/keeps its state in/);
	});

	it("stops where runner.json and the service there now name different machines", async () => {
		const old = legacy(MAC);
		for (const saved of [{ id: "studio" }, { id: "mac", url: "https://other.example" }]) {
			writeFileSync(state("runner.json"), JSON.stringify(saved));
			await expect(install(new Fake(MAC).host)).rejects.toThrow(/the service there now uses/);
		}
		expect(now()).toBe(old);
	});

	it("writes no service for a pt that isn't installed for good", async () => {
		const refused = async (why: RegExp) => {
			const fake = new Fake(MAC);
			await expect(install(fake.host)).rejects.toThrow(why);
			expect(fake.calls).toEqual([]);
			expect(existsSync(file())).toBe(false);
			expect(paired()).toBeUndefined();
		};
		rmSync(data("current"));
		await refused(/pt isn't installed here/);
		// An unpacked archive somewhere: the service would break when the folder goes.
		mkdirSync(join(home, "Downloads"));
		writeFileSync(join(home, "Downloads/release.json"), `{"version":"0.2.0"}`);
		writeFileSync(join(home, "Downloads/pt"), "");
		symlinkSync(join(home, "Downloads"), data("current"));
		await refused(/leads to no release/);
		release("0.2.0");
		writeFileSync(data("versions/0.2.0/pt"), "#!/bin/sh\necho broken >&2; exit 3\n");
		await refused(/current\/pt/);
		// The agent could replace a symlink on the way.
		release("0.2.0");
		execFileSync("mv", [join(home, ".local"), join(home, "dotfiles")]);
		symlinkSync(join(home, "dotfiles"), join(home, ".local"));
		await refused(/is a symlink/);
	});

	it("leaves a service file that isn't pt's alone", async () => {
		const own = legacy(MAC).replace("runner/main.ts", "my-own.ts");
		writeFileSync(file(), own);
		for (const what of [install, uninstall]) await expect(what(new Fake(MAC).host)).rejects.toThrow(/no service of pt's/);
		expect(now()).toBe(own);
	});

	it("puts the old service back when the new one doesn't start, or starts something else", async () => {
		for (const platform of [MAC, LINUX]) {
			const old = legacy(platform);
			const fake = new Fake(platform);
			await (platform === MAC ? fake.host.run("launchctl", ["bootstrap", "gui/501", file()]) : fake.host.run("systemctl", ["--user", "restart", "pi-term-runner.service"]));
			for (const runs of [1, { ...fake.current(), root: "/elsewhere" }]) {
				fake.runs = (text) => (text.includes("current/pt") ? runs : "silent");
				await expect(install(fake.host)).rejects.toThrow(runs === 1 ? /not installed: the runner stopped at once \(exit 1\).*The old service is back, and running/ : /not installed: the service runs \/elsewhere.*back, and running/);
				expect(now(platform)).toBe(old);
				expect(fake.pid).toBeDefined();
				expect(readdirSync(dirname(file(platform)))).toEqual([basename(file(platform))]);
			}
			// It says so when that fails too.
			fake.runs = () => 1;
			await expect(install(fake.host)).rejects.toThrow(/could not be started again either.*pt runtime restart/);
			expect(now(platform)).toBe(old);
			// Nor may a wrong id stay for the next try to go by.
			expect(paired()).toBeUndefined();
		}
	});

	it("waits for a runner that has its socket and is still trying its sandbox", async () => {
		const fake = new Fake(MAC);
		fake.runs = () => "busy";
		const installing = install(fake.host);
		await vi.waitFor(() => expect(fake.pid).toBeDefined());
		const { pid } = fake;
		expect(await status(fake.host)).toBe(true);
		expect(fake.output()).toContain("Runner: running. It doesn't answer: it may still be starting");
		await fake.end();
		fake.pid = await fake.listen(fake.current(), pid);
		await installing;
		expect(fake.said.at(-1)).toContain("Installed.");
	});

	it("puts back a unit that was off as it was: off, and with systemd knowing the old file", async () => {
		const old = legacy(LINUX);
		const fake = new Fake(LINUX);
		await fake.host.run("systemctl", ["--user", "daemon-reload"]);
		for (const running of [false, true]) {
			if (running) await fake.host.run("systemctl", ["--user", "restart", "pi-term-runner.service"]);
			fake.runs = (text) => (text.includes("current/pt") ? 3 : "silent");
			await expect(install(fake.host)).rejects.toThrow(running ? /back, and running/ : /back as it was/);
			expect(fake).toMatchObject({ enabled: false, unit: old });
			expect(fake.pid !== undefined).toBe(running);
		}
	});

	it("turns the start at login on again where only that is missing", async () => {
		const fake = new Fake(LINUX, { PI_TERM_RUNNER: "box" });
		await install(fake.host);
		const { pid } = fake;
		fake.enabled = false;
		await install(fake.host);
		expect(fake).toMatchObject({ enabled: true, pid });
	});

	it("leaves nothing of a first install that failed, or was interrupted", async () => {
		const fake = new Fake(MAC);
		fake.runs = () => 1;
		await expect(install(fake.host)).rejects.toThrow(/^not installed: the runner stopped at once \(exit 1\)\.$/);
		expect(fake.loaded).toBe(false);
		expect(readdirSync(dirname(file()))).toEqual([]);
		const stopped = new Fake(MAC, {}, { interrupted: () => true });
		await expect(install(stopped.host)).rejects.toThrow("not installed: interrupted");
		expect(stopped.loaded).toBe(false);
		expect(paired()).toBeUndefined();
		// What it lacked is taken out again.
		const had = `{ "id": "studio" }`;
		writeFileSync(state("runner.json"), had);
		await expect(install(fake.host)).rejects.toThrow(/not installed/);
		expect(readFileSync(state("runner.json"), "utf8")).toBe(had);
		// Interrupted while replacing: the old one still gets its time to come back.
		rmSync(state("runner.json"));
		legacy(MAC);
		const replacing = new Fake(MAC, {}, { interrupted: () => true });
		await replacing.host.run("launchctl", ["bootstrap", "gui/501", file()]);
		await expect(install(replacing.host)).rejects.toThrow(/interrupted\. The old service is back, and running/);
	});

	it("changes nothing while a runner runs by hand", async () => {
		const old = legacy(MAC);
		const fake = new Fake(MAC);
		for (const answer of ["silent", { root: "/x" }] as const) {
			await fake.listen(answer);
			await expect(install(fake.host)).rejects.toThrow(/a runner is running already, not as the service/);
			await expect(start(fake.host, true)).rejects.toThrow(/not as the service/);
			await fake.end();
		}
		expect(fake.calls).toEqual([]);
		expect(now()).toBe(old);
	});

	it("refuses values a service file can't hold", async () => {
		await expect(install(new Fake(MAC, { PATH: "/a\n/b" }).host)).rejects.toThrow(/PATH has a line break/);
	});

	it("warns when the workspace isn't granted, or nothing can be", async () => {
		writeFileSync(state("access.jsonc"), `{ "folders": [] }`);
		const fake = new Fake(MAC);
		await install(fake.host);
		expect(fake.output()).toContain("doesn't grant ~/workspace");
		writeFileSync(state("access.jsonc"), `{ "folders": 1 }`);
		await install(fake.host);
		expect(fake.output()).toContain("the agent can use nothing here until this is fixed");
	});
});

describe("pt runtime install, for a Mac from before ~/workspace", () => {
	const access = (text: string) => writeFileSync(state("access.jsonc"), text);
	const granting = `{\n  // mine\n  "folders": [{ "path": "~/notes", "access": "read-write" }],\n  "deny": ["~/notes/private", "~/notesbook"]\n}\n`;

	it("moves ~/notes and its grants while no runner runs, and back if the install fails", async () => {
		legacy(MAC);
		mkdirSync(join(home, "notes"));
		writeFileSync(join(home, "notes/a.md"), "a");
		access(granting);
		const fake = new Fake(MAC);
		await fake.host.run("launchctl", ["bootstrap", "gui/501", file()]);
		fake.runs = (text) => (text.includes("current/pt") ? 1 : "silent");
		await expect(install(fake.host)).rejects.toThrow(/back, and running/);
		expect(readFileSync(join(home, "notes/a.md"), "utf8")).toBe("a");
		expect(readFileSync(state("access.jsonc"), "utf8")).toBe(granting);

		fake.runs = () => {
			expect(existsSync(join(home, "workspace/a.md"))).toBe(true);
			return fake.current();
		};
		await install(fake.host);
		expect(existsSync(join(home, "notes"))).toBe(false);
		expect(readFileSync(state("access.jsonc"), "utf8")).toBe(granting.replace(`"~/notes"`, `"~/workspace"`).replace("~/notes/private", "~/workspace/private"));
		expect(readFileSync(state("access.jsonc.bak"), "utf8")).toBe(granting);
		expect(fake.output()).not.toContain("Warning");
	});

	it("stops if both folders exist, and leaves a ~/notes that is the user's own", async () => {
		mkdirSync(join(home, "notes"));
		mkdirSync(join(home, "workspace"));
		access(granting);
		await expect(install(new Fake(MAC).host)).rejects.toThrow("both ~/notes and ~/workspace exist");
		access(`{ "folders": [{ "path": "~/workspace", "access": "read-write" }, { "path": "~/notes", "access": "read" }] }`);
		await install(new Fake(MAC).host);
		await fakes.at(-1)!.end();
		rmSync(join(home, "workspace"), { recursive: true });
		access(granting);
		await install(new Fake(LINUX, { PI_TERM_RUNNER: "box" }).host);
		expect(existsSync(join(home, "notes"))).toBe(true);
	});
});

describe("pt runtime on WSL", () => {
	it("refuses WSL 1, and says how to get systemd", async () => {
		await expect(install(new Fake(WSL(1)).host)).rejects.toThrow("wsl.exe --set-version Ubuntu 2");
		for (const [systemd, why] of [
			[{ configured: true, running: false }, /not running yet: restart WSL/],
			[{ configured: false, running: false }, /printf '\[boot\]\\nsystemd=true\\n' \| sudo tee -a \/etc\/wsl\.conf/],
			[{ configured: true, running: true }, /not su or sudo/],
		] as const) {
			const fake = new Fake(WSL(2, systemd));
			fake.answers["systemctl --user show-environment"] = { code: 1, out: "" };
			await expect(install(fake.host)).rejects.toThrow(why);
		}
		expect(existsSync(file(LINUX))).toBe(false);
	});

	it("keeps Windows folders off the PATH, warns of grants on a drive, and says how to keep WSL up", async () => {
		writeFileSync(state("access.jsonc"), `{ "folders": [{ "path": "~/workspace", "access": "read-write" }, { "path": "/mnt/c/code", "access": "read" }] }`);
		const fake = new Fake(WSL(2), { PI_TERM_RUNNER: "box", PATH: "/usr/bin:/mnt/c/WINDOWS/system32:/bin" });
		await install(fake.host);
		expect(readService(fake.host)?.env.PATH).toBe("/usr/bin:/bin");
		expect(fake.output()).toContain("/mnt/c/code is on a Windows drive");
		for (const words of ["instanceIdleTimeout=-1", "vmIdleTimeout=-1", "wsl.exe -d Ubuntu --exec sleep infinity"]) expect(fake.output()).toContain(words);
	});
});

describe("pt runtime uninstall", () => {
	it("removes the service; keeps pairing, grants, pt itself and what it can't download again", async () => {
		for (const platform of [MAC, LINUX]) {
			const fake = new Fake(platform, { PI_TERM_RUNNER: "box" });
			legacy(platform);
			await install(fake.host);
			const download = data(platform === MAC ? "browser" : "sandbox-tools");
			mkdirSync(join(download, "x"), { recursive: true });
			writeFileSync(state("screenshot-browser"), "yes\n");
			await uninstall(fake.host);
			expect(readdirSync(dirname(file(platform)))).toEqual([]);
			expect(fake.pid).toBeUndefined();
			expect(existsSync(download)).toBe(true);
			expect(fake.output()).toContain(`Kept ${download}`);
			expect(existsSync(data("current/pt"))).toBe(true);
			for (const kept of ["runner-token", "runner.json", "access.jsonc", "screenshot-browser"]) expect(existsSync(state(kept)), kept).toBe(true);
			await uninstall(fake.host);
			expect(fake.output()).toContain("No service is installed.");
		}
	});

	it("names the package only sudo can remove, on Linux where it is there", async () => {
		for (const [platform, out, named] of [[LINUX, "install ok installed", true], [LINUX, "deinstall ok config-files", false], [MAC, "install ok installed", false]] as const) {
			const fake = new Fake(platform);
			fake.answers["dpkg-query"] = { code: 0, out };
			await uninstall(fake.host);
			expect(fake.output().includes("sudo apt remove pi-term-sandbox")).toBe(named);
		}
	});

	it("saves who an install.sh service was, so that the next install is the same machine", async () => {
		for (const platform of [MAC, LINUX]) {
			legacy(platform, { PI_TERM_RUNNER: "studio" });
			await uninstall(new Fake(platform).host);
			expect(paired()).toEqual({ id: "studio", url: "https://pi.example.com" });
			const fake = new Fake(platform);
			await install(fake.host);
			expect(fake.output()).toContain('as "studio" for https://pi.example.com');
			await uninstall(fake.host);
			rmSync(state("runner.json"));
		}
		// One that names another machine is right, and one that can't be read is the user's to mend.
		for (const [text, said] of [[`{"id":"other"}`, undefined], ["{", 'It was "studio" for https://pi.example.com, which is not saved']] as const) {
			writeFileSync(state("runner.json"), text);
			legacy(MAC, { PI_TERM_RUNNER: "studio" });
			const fake = new Fake(MAC);
			await uninstall(fake.host);
			expect(readFileSync(state("runner.json"), "utf8")).toBe(text);
			if (said !== undefined) expect(fake.output()).toContain(said);
		}
	});
});

describe("pt runtime start, stop and restart", () => {
	it("work on pt's service and on install.sh's, and say when nothing is installed", async () => {
		for (const what of [stop, (host: Host) => start(host, false)]) await expect(what(new Fake(MAC).host)).rejects.toThrow(/pt runtime install/);
		for (const platform of [MAC, LINUX]) {
			legacy(platform);
			const fake = new Fake(platform);
			await start(fake.host, false);
			const { pid } = fake;
			await start(fake.host, false);
			expect(fake.pid).toBe(pid);
			await start(fake.host, true);
			expect(fake.pid).not.toBe(pid);
			await stop(fake.host);
			expect(fake.pid).toBeUndefined();
			expect(fake.said).toEqual(["Started.", "Already running.", "Restarted.", "Stopped, until you next log in or run: pt runtime start"]);
			fake.runs = () => 78;
			await expect(start(fake.host, false)).rejects.toThrow("the runner stopped at once (exit 78)");
		}
	});

	it("says when launchd refuses, or the runner doesn't stop", async () => {
		legacy(MAC);
		const fake = new Fake(MAC);
		fake.answers["launchctl bootstrap"] = { code: 125, out: "Domain does not support specified action\n" };
		await expect(start(fake.host, false)).rejects.toThrow("launchctl bootstrap failed: Domain does not support specified action");
		fake.answers = {};
		await start(fake.host, false);
		fake.answers["launchctl bootout"] = { code: 0, out: "" };
		await expect(stop(fake.host)).rejects.toThrow("the runner did not stop");
	});
});

describe("pt runtime status", () => {
	const told = async (fake: Fake, extra: object = {}) => {
		fake.said.length = 0;
		const up = await status({ ...fake.host, ...extra });
		return { up, text: fake.output() };
	};

	it("tells every state apart", async () => {
		const fake = new Fake(MAC);
		expect(await told(fake)).toEqual({ up: false, text: `Service: not installed\nRunner: stopped\nMachine: mac at ${DEFAULT_URL}\nAccess: ~/workspace` });

		legacy(MAC);
		await start(fake.host, false);
		expect(await told(fake)).toMatchObject({ up: true, text: expect.stringMatching(/from the checkout \/Users\/someone\/code\/pi-term[^]*Runner: running\. It is from before[^]*mac at https:\/\/pi\.example\.com/) });
		await install(fake.host);
		expect((await told(fake)).text).toMatch(new RegExp(`^Service: installed, pt 0\\.2\\.0\nRunner: running, connected \\(pt 0\\.2\\.0, process ${fake.pid}\\)\n  This pt is ${VERSION}\n`));

		// `current` moved on, and the runner is still the old one.
		release("0.3.0");
		expect((await told(fake)).text).toMatch(/Service: installed, pt 0\.3\.0[^]*running, connected \(pt 0\.2\.0[^]*this one runs from .*versions\/0\.2\.0\. To switch: pt runtime restart/);

		fake.runs = () => ({ ...fake.current(), connected: false, trouble: "disconnected (1006)" });
		await start(fake.host, true);
		expect(await told(fake)).toMatchObject({ up: true, text: expect.stringContaining("running, not connected: disconnected (1006)") });

		await stop(fake.host);
		expect(await told(fake)).toMatchObject({ up: false, text: expect.stringContaining("Runner: stopped\n") });

		mkdirSync(dirname(logFile(home)), { recursive: true });
		// It only grows: past what a string can hold, its end can still be read.
		writeFileSync(logFile(home), "");
		truncateSync(logFile(home), 2 ** 30);
		appendFileSync(logFile(home), "first\nTypeError: it broke\n");
		for (const [code, words] of [
			[1, "Runner: failing (exit 1). launchd starts it again every 10 seconds\n  Its log ends: TypeError: it broke"],
			[78, "Runner: not running: this machine isn't paired"],
			[0, "Runner: stopped by itself"],
		] as const) {
			fake.runs = () => code;
			await expect(start(fake.host, false)).rejects.toThrow();
			expect(await told(fake)).toMatchObject({ up: false, text: expect.stringContaining(words) });
		}

		// Another one, run by hand, whatever launchd says of the service.
		await fake.listen({ ...fake.current(), root: REPO }, 4242);
		expect(await told(fake)).toMatchObject({ up: true, text: expect.stringContaining("process 4242, not as the service") });
		await fake.end();
		rmSync(data("current"));
		expect((await told(fake)).text).toContain("Service: broken: pt isn't installed here");
		writeFileSync(state("access.jsonc"), "{");
		rmSync(state("runner-token"));
		expect((await told(fake)).text).toMatch(/Machine: this machine was paired as "mac" but[^]*Access: .*access\.jsonc/);
	});

	it("reads systemd's words too: a crash, a restart on its way, and a stop", async () => {
		legacy(LINUX);
		const fake = new Fake(LINUX);
		for (const [out, words] of [
			["ActiveState=activating\nSubState=auto-restart\nMainPID=0\nExecMainCode=1\nExecMainStatus=1", "failing (exit 1). systemd"],
			["ActiveState=activating\nSubState=auto-restart\nMainPID=0\nExecMainCode=2\nExecMainStatus=9", "failing (signal 9)"],
			["ActiveState=failed\nSubState=failed\nMainPID=0\nExecMainCode=1\nExecMainStatus=78", "isn't paired"],
			["ActiveState=failed\nSubState=failed\nMainPID=0\nExecMainCode=1\nExecMainStatus=1", "failed (exit 1), and isn't started again"],
			["ActiveState=inactive\nSubState=dead\nMainPID=0\nExecMainCode=2\nExecMainStatus=15", "Runner: stopped\n"],
			["ActiveState=inactive\nSubState=dead\nMainPID=0\nExecMainCode=1\nExecMainStatus=1", "Runner: stopped\n"],
			["ActiveState=inactive\nSubState=dead\nMainPID=0\nExecMainCode=1\nExecMainStatus=0", "Runner: stopped by itself\n"],
			["ActiveState=active\nSubState=running\nMainPID=7\nExecMainCode=0\nExecMainStatus=0", "Runner: starting"],
		]) {
			fake.answers = { "systemctl --user show pi": { code: 0, out }, journalctl: { code: 0, out: "" } };
			expect((await told(fake)).text).toContain(words);
		}
	});

	it("doesn't take a systemd it can't ask for one that isn't running the service", async () => {
		legacy(LINUX);
		const fake = new Fake(LINUX);
		await start(fake.host, false);
		fake.answers = { "systemctl --user show": { code: 1, out: "Failed to connect to bus" } };
		const { text } = await told(fake);
		expect(text).toContain("systemd can't be asked: Failed to connect to bus");
		expect(text).not.toContain("not as the service");
		await expect(start(fake.host, true)).rejects.toThrow(/log in through a normal session/);
	});

	it("adds what PiTerm sees, only for the PiTerm this machine is for", async () => {
		let answer: unknown = [{ runnerId: "mac", online: true, version: "0.2.0", primary: true }];
		let asked = 0;
		const server: HttpServer = createHttp((_, response) => {
			asked++;
			response.writeHead(answer === 401 ? 401 : 200, { "content-type": "application/json" }).end(JSON.stringify(answer));
		});
		await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
		try {
			const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
			writeFileSync(state("runner.json"), JSON.stringify({ id: "mac", url }));
			writeFileSync(state("cli-token"), `ptc_${"1".repeat(16)}.${"2".repeat(64)}\n${url}\n`);
			const fake = new Fake(MAC, { PI_TERM_HOME: state() });
			expect((await told(fake)).text).toContain("PiTerm: Mac (mac)  online  primary, 0.2.0");
			answer = [];
			expect((await told(fake)).text).toContain("PiTerm: doesn't know this machine");
			answer = 401;
			expect((await told(fake)).text).toContain(`PiTerm: your login to ${url} has ended`);
			writeFileSync(state("runner.json"), JSON.stringify({ id: "mac", url: "https://pi.example.com" }));
			asked = 0;
			expect((await told(fake)).text).not.toContain("PiTerm:");
			expect(asked).toBe(0);
		} finally {
			server.close();
		}
	});
});

describe("pt runtime logs", () => {
	it("reads launchd's file or systemd's journal", () => {
		expect(() => logsCommand({ platform: MAC, home }, [])).toThrow("no log yet");
		mkdirSync(dirname(logFile(home)), { recursive: true });
		writeFileSync(logFile(home), "");
		expect(logsCommand({ platform: MAC, home }, ["-f", "-n", "5"])).toEqual(["tail", "-n", "5", "-F", logFile(home)]);
		expect(logsCommand({ platform: LINUX, home }, [])).toEqual(["journalctl", "--user", "-u", "pi-term-runner.service", "-n", "100", "--no-pager"]);
		for (const bad of [["-n"], ["-n", "x"], ["-n", "-1"], ["--output=/x"]]) expect(() => parseLogs(bad)).toThrow(/usage/);
	});
});

it("pt itself leaves the user's service alone when HOME isn't theirs", () => {
	// Were it to try, only these are on the PATH: they write down that they were asked.
	const stubs = join(home, "stubs");
	mkdirSync(stubs);
	for (const name of ["launchctl", "systemctl", "loginctl", "journalctl"]) {
		writeFileSync(join(stubs, name), `#!/bin/sh\necho "${name} $*" >> "${home}/asked"\n`);
		chmodSync(join(stubs, name), 0o755);
	}
	const pt = (...args: string[]) => spawnSync(process.execPath, [join(import.meta.dirname, "../../cli/pt.ts"), "runtime", ...args], { env: { HOME: home, PATH: stubs }, encoding: "utf8" });
	for (const command of ["install", "uninstall", "start", "stop", "restart"]) expect(pt(command)).toMatchObject({ status: 1, stderr: expect.stringContaining(`HOME is ${home}`) });
	expect(pt("status")).toMatchObject({ status: 1, stdout: expect.stringContaining("can't be asked: HOME is") });
	// The journal is the user's; on macOS the log is the folder's own.
	expect(pt("logs")).toMatchObject({ status: 1, stderr: expect.stringContaining(process.platform === "darwin" ? "no log yet" : `HOME is ${home}`) });
	for (const args of [[], ["what"], ["install", "now"]]) expect(pt(...args).stderr).toContain("usage: pt runtime");
	expect(existsSync(join(home, "asked"))).toBe(false);
});
