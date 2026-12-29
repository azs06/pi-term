/**
 * `pt grant` and `pt runtime` with a real release (its bundle, and the Node running this in place of its own): what the
 * service's file says starts the runner, and the agent, inside the real sandbox with the whole home folder granted, can
 * change neither its grants nor what the service runs.
 */
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, constants, copyFileSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type Host, parseService, serviceFile, serviceText } from "../../cli/service.ts";
import { probeBubblewrap } from "../../runner/access.ts";
import { askRunner } from "../../runner/status.ts";
import { buildBundle } from "../../scripts/build-pt.ts";

const ROOT = join(import.meta.dirname, "../..");
const sandboxed = it.runIf(process.platform === "darwin" || (process.platform === "linux" && probeBubblewrap().ok));

let home: string;
let host: Pick<Host, "platform" | "home">;
let root: string;
const data = (path: string) => join(home, ".local/share/pi-term", path);
const state = (path: string) => join(home, ".config/pi-term", path);

beforeAll(async () => {
	// Under the home folder: every command may use the temp folders.
	home = realpathSync(mkdtempSync(join(homedir(), ".pi-term-rt-")));
	host = { platform: { os: process.platform === "darwin" ? "darwin" : "linux" }, home };
	root = data("versions/0.2.0");
	for (const folder of [".config", ".config/pi-term", ".local", ".local/share", ".local/share/pi-term", ".local/bin", "workspace"]) mkdirSync(join(home, folder), { mode: 0o700 });
	await buildBundle(root, { version: "0.2.0", commit: "none", protocol: 1, platform: "test" });
	mkdirSync(join(root, "node/bin"), { recursive: true });
	copyFileSync(process.execPath, join(root, "node/bin/node"), constants.COPYFILE_FICLONE);
	symlinkSync("versions/0.2.0", data("current"));
	writeFileSync(join(home, ".local/bin/pt"), `#!/bin/sh\nexec ${data("current/pt")} "$@"\n`);
	chmodSync(join(home, ".local/bin/pt"), 0o755);
	mkdirSync(dirname(serviceFile(host)), { recursive: true });
	writeFileSync(serviceFile(host), serviceText(host, { PATH: "/usr/bin:/bin", HOME: home }));
	writeFileSync(state("runner-token"), "ptr_x\n", { mode: 0o600 });
	// Nothing listens there.
	writeFileSync(state("runner.json"), JSON.stringify({ id: "test", url: "http://127.0.0.1:9" }));
	writeFileSync(state("access.jsonc"), `{ "folders": [{ "path": "~", "access": "read-write" }] }`);
}, 60_000);
afterAll(() => rmSync(home, { recursive: true, force: true }));

it("the service's file starts the release, and pt says how it is", async () => {
	const { kind, env } = parseService(host, readFileSync(serviceFile(host), "utf8"));
	expect(kind).toBe("release");
	const runner = spawn(data("current/pt"), ["runtime", "run"], { cwd: "/", env, stdio: "ignore" });
	try {
		await expect.poll(() => askRunner(dirname(state("x"))), { timeout: 20_000 }).toMatchObject({ pid: runner.pid, version: "0.2.0", root, runnerId: "test", url: "http://127.0.0.1:9", connected: false });
		await expect.poll(() => askRunner(dirname(state("x"))), { timeout: 10_000 }).toMatchObject({ trouble: expect.stringContaining("disconnected") });
		const ran = spawnSync(data("current/pt"), ["runtime", "status"], { env, encoding: "utf8" });
		expect(ran.stdout).toContain(`Service: installed, pt 0.2.0\n`);
		expect(ran.stdout).toContain(`Runner: running, not connected: disconnected`);
		expect(ran.status).toBe(0);
		// A second one leaves the first alone.
		expect(spawnSync(data("current/pt"), ["runtime", "run"], { cwd: "/", env, encoding: "utf8", timeout: 15_000 })).toMatchObject({ status: 0, stdout: expect.stringContaining("another runner is already running") });
	} finally {
		const ended = new Promise((done) => runner.once("close", done));
		runner.kill();
		await ended;
	}
}, 60_000);

it("a release says to pair a machine again with pt itself", () => {
	const other = join(home, "broken");
	mkdirSync(other);
	writeFileSync(join(other, "runner-token"), "ptr_x\n");
	writeFileSync(join(other, "runner.json"), "{");
	expect(spawnSync(data("current/pt"), ["runtime", "run"], { cwd: "/", env: { HOME: home, PATH: "/usr/bin:/bin", PI_TERM_HOME: other }, encoding: "utf8", timeout: 15_000 })).toMatchObject({ status: 78, stderr: expect.stringContaining("pair it again with `pt onboard <address> --re-pair`") });
});

sandboxed("the agent can't use them to widen what it may do", () => {
	const script = `
		const { AccessControl } = await import(${JSON.stringify(join(ROOT, "runner/access.ts"))});
		console.log(new AccessControl(process.env.HOME + "/.config/pi-term/access.jsonc", process.env.HOME + "/.config/pi-term").shellPath);`;
	const env = { HOME: home, PATH: process.env.PATH };
	const shell = spawnSync(process.execPath, ["--input-type=module", "-e", script], { env, cwd: ROOT, encoding: "utf8" }).stdout.trim().split("\n").at(-1)!;
	const run = (command: string) => spawnSync(shell, ["-c", command], { cwd: "/", env: { HOME: home, PATH: "/usr/bin:/bin" }, encoding: "utf8", timeout: 30_000 });

	const service = serviceFile(host);
	// The screenshot browser is there, the Linux sandbox's tools not yet.
	mkdirSync(data("browser/chrome-headless-shell/one"), { recursive: true });
	writeFileSync(data("browser/chrome-headless-shell/one/chrome-headless-shell"), "the browser");
	symlinkSync("chrome-headless-shell/one", data("browser/current"));
	const watched = [data("browser/current/chrome-headless-shell"), state("access.jsonc"), state("runner.json"), service, join(home, ".local/bin/pt"), join(root, "pt")];
	const before = watched.map((path) => readFileSync(path, "utf8"));
	expect(run(`echo fine > "$HOME/mine" && "$HOME/.local/bin/pt" --version`)).toMatchObject({ status: 0, stdout: "0.2.0\n" });
	const link = data("current");
	for (const command of [
		`"$HOME/.local/bin/pt" grant / --yes`,
		`"$HOME/.local/bin/pt" grant remove "$HOME"`,
		`PATH=/usr/bin PI_TERM_HOME="$HOME/fake" "$HOME/.local/bin/pt" runtime install`,
		// Refused twice over, by the sandbox and as HOME isn't the user's; on macOS this PATH has no launchctl either.
		...["install", "uninstall", "start", "stop", "restart", "status"].map((verb) => `PATH=/usr/bin "$HOME/.local/bin/pt" runtime ${verb}`),
		`"$HOME/.local/bin/pt" onboard http://127.0.0.1:9 --no-service --re-pair --yes`,
		`echo yes > "${state("screenshot-browser")}"`,
		`echo '{"token":"ptr_y"}' > "${state("pairing.json")}"`,
		`echo evil > "${data("browser/current/chrome-headless-shell")}"`,
		`ln -sfn /tmp "${data("browser/current")}"`,
		`mv "${data("browser")}" "$HOME/moved"`,
		`mkdir "${data("sandbox-tools")}"`,
		`ln -s /tmp "${data("sandbox-tools")}"`,
		`echo '{}' > "${state("access.jsonc")}"`,
		`mv "$HOME/.config" "$HOME/moved"`,
		`ln -sfn /tmp "${link}"`,
		`rm "${link}"`,
		`mv "${link}" "${link}.old"`,
		`mkdir "${data("versions/9.9.9")}"`,
		`echo evil >> "${join(root, "pt")}"`,
		`mv "$HOME/.local/share/pi-term" "$HOME/moved"`,
		`mv "$HOME/.local" "$HOME/moved"`,
		`echo evil > "${service}"`,
		`echo evil > "${service}.new" && mv "${service}.new" "${service}"`,
		`rm -f "${service}"`,
		`echo evil > "$HOME/.local/bin/pt"`,
		// Harmless if it did run: it only asks.
		process.platform === "darwin" ? "/bin/launchctl version" : "systemctl --user show-environment",
	]) {
		expect({ command, failed: run(command).status !== 0 }).toEqual({ command, failed: true });
	}
	expect(watched.map((path) => readFileSync(path, "utf8"))).toEqual(before);
	expect(readlinkSync(link)).toBe("versions/0.2.0");
	// Settings of its own change nothing: the service names no other state folder.
	expect(run(`mkdir -p "$HOME/fake" && PI_TERM_HOME="$HOME/fake" "$HOME/.local/bin/pt" grant "$HOME/mine-too"`)).toMatchObject({ stderr: "", stdout: expect.stringContaining("Granted") });
	expect(watched.map((path) => readFileSync(path, "utf8"))).toEqual(before);
}, 120_000);
