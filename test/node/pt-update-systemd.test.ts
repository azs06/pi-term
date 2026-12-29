/**
 * `pt update` from end to end: real bundles, signed with a key made here, the real systemd, sandbox and Worker. It changes
 * the user's own service and home folder, so it runs only in a container that is thrown away, booted with systemd, for a
 * user who has no PiTerm there:
 *
 *   PI_TERM_TEST_SYSTEMD=1 XDG_RUNTIME_DIR=/run/user/$(id -u) npx vitest run -c vitest.node.config.ts test/node/pt-update-systemd.test.ts
 */
import { spawn, spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { archiveName, manifestText } from "../../cli/releases.ts";
import { askRunner, type RunnerStatus } from "../../runner/status.ts";
import { buildBundle, pack } from "../../scripts/build-pt.ts";
import { PROTOCOL } from "../../src/runner/protocol.ts";
import { startWorker } from "./fixtures/dev-worker.ts";
import { installScript } from "./fixtures/install-script.ts";

const home = homedir();
const allowed = process.env.PI_TERM_TEST_SYSTEMD === "1" && process.platform === "linux" && existsSync("/.dockerenv") && !existsSync(join(home, ".config/pi-term"));
const platform = `${process.platform}-${process.arch}`;

it.runIf(allowed)("installs, updates with a call in flight, takes a broken release back, and rolls back", async () => {
	const dir = mkdtempSync(join(home, ".pi-term-ud-"));
	const releases = join(dir, "releases");
	mkdirSync(releases);
	const server = createServer((request, response) => {
		const path = join(releases, request.url!);
		if (existsSync(path)) response.end(readFileSync(path));
		else response.writeHead(404).end();
	});
	await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
	const at = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	const { publicKey, privateKey } = generateKeyPairSync("ed25519");

	/** The real bundle, but that it knows this test's key and server. */
	const publish = async (version: string, broken = false) => {
		const folder = join(dir, `pt-${version}`);
		const instead = (filter: RegExp, contents: string, loader: "json" | "ts") => ({ name: String(filter), setup: (build: any) => build.onLoad({ filter }, () => ({ contents, loader })) });
		await buildBundle(folder, { version, commit: "a".repeat(40), protocol: PROTOCOL, platform }, {
			plugins: [
				instead(/cli\/release-keys\.json$/, JSON.stringify({ keys: [{ name: "test", key: publicKey.export({ format: "jwk" }).x }] }), "json"),
				instead(/cli\/release-address\.ts$/, `export const newestUrl = () => "${at}/newest.json"; export const releaseUrl = (_, version) => "${at}/" + version;`, "ts"),
			],
		});
		if (broken) writeFileSync(join(folder, "runtime.js"), `console.error("broken on purpose"); process.exit(1);\n`);
		mkdirSync(join(folder, "node/bin"), { recursive: true });
		copyFileSync(process.execPath, join(folder, "node/bin/node"));
		const archive = pack(folder);
		rmSync(folder, { recursive: true });
		mkdirSync(join(releases, version));
		const { script, names } = installScript(version, archive, `${at}/${version}`);
		for (const name of names) writeFileSync(join(releases, version, name), archive);
		const file = { platform, name: archiveName(version, platform), size: archive.length, sha256: createHash("sha256").update(archive).digest("hex") };
		const manifest = Buffer.from(manifestText({ version, protocol: PROTOCOL, commit: "a".repeat(40), files: [file] }));
		writeFileSync(join(releases, version, "manifest.json"), manifest);
		writeFileSync(join(releases, version, "manifest.json.sig"), `${sign(null, manifest, privateKey).toString("base64")}\n`);
		writeFileSync(join(releases, "newest.json"), JSON.stringify({ version }));
		return script;
	};

	const { url, app, log, stop } = await startWorker(dir);
	try {
		const env = { HOME: home, PATH: "/usr/bin:/bin", XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR };
		const pt = async (args: readonly string[], { approve, code: wanted = 0 }: { approve?: (code: string) => Promise<unknown>; code?: number } = {}) => {
			const child = spawn(join(home, ".local/bin/pt"), args, { env, stdio: ["ignore", "pipe", "pipe"] });
			let out = "";
			for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => (out += chunk));
			const code = new Promise<number | null>((done) => child.once("close", done));
			if (approve !== undefined) {
				await expect.poll(() => out, { timeout: 60_000 }).toMatch(/ode: {2}\S{4}-\S{4}/);
				await approve(/ode: {2}(\S+)/.exec(out)![1]!);
			}
			expect(await code, `pt ${args.join(" ")}: ${out}\n${log()}`).toBe(wanted);
			return out;
		};
		const bash = (command: string) => `bash ${JSON.stringify({ command })}`;
		const up = async () => (await askRunner(join(home, ".config/pi-term"))) as RunnerStatus;
		const service = (property: string) => spawnSync("systemctl", ["--user", "show", "-P", property, "pi-term-runner.service"], { encoding: "utf8" }).stdout.trim();
		const current = () => readlinkSync(join(home, ".local/share/pi-term/current"));
		const connected = (version: string) => expect.poll(async () => (await app("/runners")).find(({ runnerId }: any) => runnerId === "box"), { timeout: 30_000 }).toMatchObject({ online: true, version });

		const script = await publish("0.2.0");
		const installing = spawn("/bin/sh", [], { env, stdio: ["pipe", "ignore", "inherit"] });
		installing.stdin.end(script);
		expect(await new Promise((done) => installing.once("close", done))).toBe(0);
		mkdirSync(join(home, "code"), { recursive: true });
		await pt(["onboard", url, "--grant", "~/code"], { approve: (code) => app("/pairing/approve", "POST", { code, name: "box", preset: "personal" }) });
		await pt(["login", url], { approve: (code) => app("/cli-logins/approve", "POST", { code }) });
		await connected("0.2.0");
		await pt(["send", `use_machine ${JSON.stringify({ machine: "box" })}`]);
		expect(await pt(["update"])).toContain("pt 0.2.0 is the newest.");

		// A command can neither read the secret nor see the socket.
		const state = join(home, ".config/pi-term");
		expect(statSync(join(state, "runner-secret")).mode & 0o777).toBe(0o600);
		const tried = await pt(["send", bash(`cat ${state}/runner-secret 2>&1; ls ${state} 2>&1; touch ~/.local/share/pi-term/x 2>&1; echo end`)]);
		expect(tried).toContain("end");
		expect(tried).not.toContain(readFileSync(join(state, "runner-secret"), "utf8").trim());
		expect(existsSync(join(home, ".local/share/pi-term/x"))).toBe(false);

		// A call in flight is waited for, and what comes meanwhile is told to come back.
		await publish("0.3.0");
		const call = pt(["send", bash("sleep 20; echo made > ~/code/made; echo finished")]);
		await expect.poll(() => spawnSync("pgrep", ["-f", "sleep 20"]).status, { timeout: 20_000 }).toBe(0);
		const before = await up();
		const updating = pt(["update"]);
		await expect.poll(() => spawnSync("journalctl", ["--user", `_PID=${before.pid}`, "-o", "cat"], { encoding: "utf8" }).stdout, { timeout: 20_000 }).toContain("taking no new work");
		const refused = await fetch(`${url}/browse?machine=box&path=${encodeURIComponent("~/code")}`, { headers: { authorization: "Bearer user" } });
		expect(await refused.text()).toContain("restarting for an update");
		expect((await up()).pid).toBe(before.pid);
		expect(await call).toContain("finished");
		expect(await updating).toMatch(/Waiting for this machine to finish: a command[^]*Updated pt 0\.2\.0 to 0\.3\.0\./);
		expect([current(), (await up()).version]).toEqual(["versions/0.3.0", "0.3.0"]);
		await connected("0.3.0");
		expect(await pt(["send", bash("cat ~/code/made; echo again")])).toMatch(/made\s+again/);

		// One whose runner doesn't start is taken back.
		await publish("0.4.0", true);
		expect(await pt(["update"], { code: 1 })).toMatch(/the runner of pt 0\.4\.0 didn't come up: .*broken on purpose[^]*pt 0\.3\.0 is in use again, and running/);
		expect([current(), (await up()).version, service("ActiveState")]).toEqual(["versions/0.3.0", "0.3.0", "active"]);
		await connected("0.3.0");
		expect(await pt(["send", bash("echo still here")])).toContain("still here");

		// Back to the one before, without the network. The service is still that when the user changed its file.
		const unit = join(home, ".config/systemd/user/pi-term-runner.service");
		const text = readFileSync(unit, "utf8");
		const write = (changed: string) => {
			writeFileSync(unit, changed);
			expect(spawnSync("systemctl", ["--user", "daemon-reload"]).status).toBe(0);
		};
		write(text.replace("[Service]\n", "[Service]\nEnvironmentFile=-/etc/pi-term.env\n"));
		server.closeAllConnections();
		await new Promise((done) => server.close(done));
		const outside = spawnSync(join(home, ".local/bin/pt"), ["update", "--rollback"], { env: { HOME: home, PATH: env.PATH }, encoding: "utf8" });
		expect([outside.status, outside.stderr]).toEqual([1, expect.stringContaining("no systemd user session")]);
		expect(await pt(["update", "--rollback"])).toContain("Back to pt 0.2.0.");
		expect([current(), (await up()).version, String((await up()).pid)]).toEqual(["versions/0.2.0", "0.2.0", service("MainPID")]);
		await connected("0.2.0");
		write(text);
		expect(await pt(["send", bash("echo on 0.2.0")])).toContain("on 0.2.0");
		expect(readdirSync(join(home, ".local/share/pi-term")).filter((name) => name.startsWith(".staging"))).toEqual([]);
		expect(await pt(["doctor"])).toMatch(/ok +Runner: running, connected/);

		// By hand: it is stopped, and the user starts it again.
		await pt(["runtime", "uninstall"]);
		const hand = spawn(join(home, ".local/bin/pt"), ["runtime", "run"], { env, stdio: "ignore" });
		const ended = new Promise((done) => hand.once("exit", done));
		await expect.poll(up, { timeout: 30_000 }).toMatchObject({ version: "0.2.0", connected: true });
		expect(await pt(["update", "--rollback"], { code: 1 })).toContain("no version before pt 0.2.0");
		await new Promise<void>((done) => server.listen(Number(new URL(at).port), "127.0.0.1", done));
		expect(await pt(["update", "0.3.0"])).toContain("The runner started by hand is stopped. To start it with pt 0.3.0: pt runtime run");
		expect(await ended).toBe(0);
	} finally {
		server.closeAllConnections();
		server.close();
		await stop();
		rmSync(dir, { recursive: true, force: true });
	}
}, 600_000);
