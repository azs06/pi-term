/**
 * `pt update` as a process of its own, that a test can kill: `node pt-update.ts <home> <releases> <arguments>`. systemd is
 * played here: a service is a process whose number is in <home>/service. With HANG=<step> it leaves <home>/mark at that
 * step and waits to be killed: `rename<n>`, after its nth rename, or `restart` and `restarted`, around that.
 */
import { spawn } from "node:child_process";
import fs, { existsSync, readFileSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import type { Host } from "../../../cli/service.ts";

const [, , home, releases, ...args] = process.argv as [string, string, string, string, ...string[]];
const reached = (step: string) => {
	if (process.env.HANG !== step) return;
	writeFileSync(join(home, "mark"), "");
	return new Promise(() => setInterval(() => {}, 1_000));
};
const rename = fs.renameSync;
let renames = 0;
fs.renameSync = (from, to) => {
	rename(from, to);
	if (process.env.HANG !== `rename${++renames}`) return;
	writeFileSync(join(home, "mark"), "");
	// Only SIGKILL ends this: nothing else runs meanwhile.
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
};
syncBuiltinESMExports();

const { run } = await import("../../../cli/update.ts");
const service = join(home, "service");
const alive = (pid: number) => {
	try {
		return pid > 0 && process.kill(pid, 0);
	} catch {
		return false;
	}
};
let lines = 0;
async function systemctl(what: string): Promise<{ code: number; out: string }> {
	const pid = existsSync(service) ? Number(readFileSync(service, "utf8")) : 0;
	if (what === "show") return { code: 0, out: `ActiveState=${alive(pid) ? "active" : pid === 0 ? "inactive" : "activating"}\nSubState=${alive(pid) ? "running" : "auto-restart"}\nMainPID=${alive(pid) ? pid : 0}\nExecMainCode=1\nExecMainStatus=1\nUnitFileState=enabled\n` };
	if (what !== "restart") throw new Error(`no stand-in for ${what}`);
	await reached("restart");
	if (alive(pid)) process.kill(pid, "SIGKILL");
	while (alive(pid)) await new Promise((done) => setTimeout(done, 5));
	const child = spawn(join(home, ".local/share/pi-term/current/pt"), ["runtime", "run"], { detached: true, stdio: "ignore", env: { PATH: process.env.PATH, PI_TERM_HOME: join(home, ".config/pi-term") } });
	writeFileSync(service, String(child.pid));
	child.unref();
	await reached("restarted");
	return { code: 0, out: "" };
}

await run(
	args,
	(say, interrupted, signal): Host => ({
		platform: { os: "linux" },
		home,
		env: { PATH: process.env.PATH },
		uid: 501,
		user: "someone",
		say,
		run: async (command, given) => {
			if (command === "systemctl") return systemctl(given[1]!);
			if (command === "journalctl") return { code: 0, out: `line ${++lines} of its log\n` };
			throw new Error(`no stand-in for ${command}`);
		},
		// Faster than it is.
		sleep: (ms) => new Promise((done) => setTimeout(done, ms / 5)),
		interrupted,
		signal,
	}),
	{ repo: "example/pt", keys: JSON.parse(readFileSync(join(releases, "keys.json"), "utf8")), newest: () => join(releases, "newest.json"), release: (_, version) => (process.env.FROM ?? `${releases}/<version>`).replace("<version>", version), ...(process.env.WAIT_MS !== undefined && { waitMs: Number(process.env.WAIT_MS) }) },
	"",
);
