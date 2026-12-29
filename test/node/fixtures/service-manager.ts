/**
 * A home folder of a test's own, and launchd and systemd played by this file, for `pt runtime` and `pt onboard`. The real
 * ones act on the logged-in user, whatever the home folder: nothing in a test may reach them. What is run goes through
 * `Fake.run`, which throws at anything it doesn't know.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { type Host, LABEL, parseService, releasePt, serviceFile } from "../../../cli/service.ts";
import type { HostPlatform } from "../../../runner/platform.ts";

export const URL = "https://pi.example.com";
export const MAC: HostPlatform = { os: "darwin" };
export const LINUX: HostPlatform = { os: "linux" };
export const WSL = (version: 1 | 2, systemd = { configured: true, running: true }): HostPlatform => ({
	os: "wsl",
	wsl: { version, distro: "Ubuntu", interop: true, systemd, automountRoot: "/mnt", roots: ["/mnt"], drives: ["/mnt/c"] },
});

export let home: string;
export let fakes: Fake[];
/** `at`: where the home folder is made, for code that has read HOME already. */
export function newHome(at = mkdtempSync(join(tmpdir(), "pt-rt-"))): void {
	mkdirSync(at, { recursive: true });
	const made = realpathSync(at);
	// It is deleted afterwards: only ever a folder mkdtemp named for a test.
	if (!/^(pt-rt-|\.pi-term-on-)\w{6}$/.test(basename(made))) throw new Error(`not a test's home folder: ${made}`);
	home = made;
	fakes = [];
	release("0.2.0");
}
export async function endHome(): Promise<void> {
	for (const fake of fakes) await fake.end();
	rmSync(home, { recursive: true, force: true });
}

export const state = (file = "") => join(home, ".config/pi-term", file);
export const data = (path = "") => join(home, ".local/share/pi-term", path);
export const paired = () => (existsSync(state("runner.json")) ? JSON.parse(readFileSync(state("runner.json"), "utf8")) : undefined);

/** A release that only says its version, with `current` leading to it. */
export function release(version: string): void {
	const root = data(`versions/${version}`);
	mkdirSync(root, { recursive: true });
	writeFileSync(join(root, "release.json"), JSON.stringify({ version }));
	writeFileSync(join(root, "pt"), `#!/bin/sh\necho ${version}\n`, { mode: 0o755 });
	rmSync(data("current"), { force: true });
	symlinkSync(`versions/${version}`, data("current"));
}

/** What a started service does: a runner that answers this at its socket, or one that ends with this code. */
export type Runs = object | "silent" | "busy" | number;

/** launchd or systemd, holding one service, and the runner it starts. */
export class Fake {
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
			env: { PATH: "/opt/tools/bin:/usr/bin:/bin", PI_TERM_URL: URL, ...env },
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
		return { ...JSON.parse(readFileSync(join(root, "release.json"), "utf8")), root, connected: true, runnerId: paired()?.id ?? "mac", url: paired()?.url ?? URL };
	}

	async listen(answer: object | "silent" | "busy", pid = ++this.pids): Promise<number> {
		this.server = createServer({ allowHalfOpen: answer === "busy" }, (peer) => {
			peer.on("error", () => {});
			// It doesn't even hang up on who did, for longer than anybody waits.
			if (answer === "busy") setTimeout(() => peer.destroy(), 2_500);
			else peer.end(answer === "silent" ? "" : JSON.stringify({ pid, ...answer }));
		});
		await new Promise<void>((done) => this.server!.listen(this.socket, done));
		return pid;
	}
	async end(): Promise<void> {
		this.pid = undefined;
		const { server } = this;
		this.server = undefined;
		// The socket is gone at once. One that asked a busy runner still waits.
		server?.close();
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
			if (line === `launchctl kickstart -k ${target}`) {
				if (!this.loaded) return { code: 113, out: "Could not find service" };
				await this.end();
				await this.begin();
				return { code: 0, out: "" };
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
