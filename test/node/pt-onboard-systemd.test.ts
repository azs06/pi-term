/**
 * `pt onboard` with its service, by the real systemd and the real Worker. It changes the user's own service and home
 * folder, so it runs only in a container that is thrown away, booted with systemd, for a user who has no PiTerm there:
 *
 *   PI_TERM_TEST_SYSTEMD=1 XDG_RUNTIME_DIR=/run/user/$(id -u) npx vitest run -c vitest.node.config.ts test/node/pt-onboard-systemd.test.ts
 */
import { spawn, spawnSync } from "node:child_process";
import { constants, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { programs, startWorker } from "./fixtures/dev-worker.ts";

const home = homedir();
const allowed = process.env.PI_TERM_TEST_SYSTEMD === "1" && process.platform === "linux" && existsSync("/.dockerenv") && !existsSync(join(home, ".config/pi-term"));

it.runIf(allowed)("pairs, installs and starts the service, and again goes on with the same one", async () => {
	const dir = mkdtempSync(join(home, ".pi-term-sd-"));
	const { url, app, log, stop } = await startWorker(dir);
	try {
		const data = join(home, ".local/share/pi-term");
		mkdirSync(join(data, "versions"), { recursive: true });
		await programs[1]![1](dir);
		renameSync(join(dir, "release"), join(data, "versions/0.0.0"));
		rmSync(join(data, "versions/0.0.0/node/bin/node"));
		copyFileSync(process.execPath, join(data, "versions/0.0.0/node/bin/node"), constants.COPYFILE_FICLONE);
		symlinkSync("versions/0.0.0", join(data, "current"));
		mkdirSync(join(home, "code"), { recursive: true });
		const pt = async (args: readonly string[], approve?: (code: string) => Promise<unknown>) => {
			const child = spawn(join(data, "current/pt"), args, { env: { HOME: home, PATH: "/usr/bin:/bin", XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR }, stdio: ["ignore", "pipe", "pipe"] });
			let out = "";
			for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => (out += chunk));
			const code = new Promise<number | null>((done) => child.once("close", done));
			if (approve !== undefined) {
				await expect.poll(() => out, { timeout: 60_000 }).toMatch(/ode: {2}\S{4}-\S{4}/);
				await approve(/ode: {2}(\S+)/.exec(out)![1]!);
			}
			expect(await code, `pt ${args.join(" ")}: ${out}\n${log()}`).toBe(0);
			return out;
		};
		const pair = (more: object) => (code: string) => app("/pairing/approve", "POST", { code, name: "box", preset: "personal", ...more });
		const service = (property: string) => spawnSync("systemctl", ["--user", "show", "-P", property, "pi-term-runner.service"], { encoding: "utf8" }).stdout.trim();
		const token = () => readFileSync(join(home, ".config/pi-term/runner-token"), "utf8");

		expect(await pt(["onboard", url, "--grant", "~/code"], pair({}))).toContain(`Connected to ${url}.`);
		expect([service("ActiveState"), service("UnitFileState")]).toEqual(["active", "enabled"]);
		await pt(["login", url], (code) => app("/cli-logins/approve", "POST", { code }));
		expect(await pt(["doctor"])).toMatch(/ok +Runner: running, connected/);
		await pt(["send", `use_machine ${JSON.stringify({ machine: "box" })}`]);
		expect(await pt(["send", `bash ${JSON.stringify({ command: `echo made > ~/code/made; echo x > "${home}/.config/systemd/user/pi-term-runner.service" || echo kept` })}`])).toContain("kept");
		expect(readFileSync(join(home, "code/made"), "utf8")).toBe("made\n");

		const before = [service("MainPID"), token()];
		expect(await pt(["onboard"])).toContain("Already installed and running.");
		expect([service("MainPID"), token()]).toEqual(before);

		expect(await pt(["onboard", "--re-pair", "--yes"], pair({ replace: true }))).toContain(`Connected to ${url}.`);
		expect(token()).not.toBe(before[1]);
		expect(service("MainPID")).not.toBe(before[0]);

		await pt(["runtime", "uninstall"]);
		expect([service("ActiveState"), existsSync(join(home, ".config/systemd/user/pi-term-runner.service"))]).toEqual(["inactive", false]);
		await pt(["runtime", "install"]);
		await expect.poll(() => pt(["runtime", "status"]), { timeout: 30_000 }).toContain("Runner: running, connected");
		await pt(["runtime", "uninstall"]);
	} finally {
		await stop();
		rmSync(dir, { recursive: true, force: true });
	}
}, 300_000);
