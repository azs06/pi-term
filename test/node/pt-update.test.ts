/** `pt update` (cli/update.ts), with signed releases of a few bytes, and runners that are real processes (fixtures/mini-runner.ts). */
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { appendFileSync, chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, statfsSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { archiveName, manifestText } from "../../cli/releases.ts";
import { serviceFile, serviceText, thisHost } from "../../cli/service.ts";
import { selfCheck } from "../../cli/self-check.ts";
import { parseUpdate, update } from "../../cli/update.ts";
import { lock, makeStage, prune, unlock } from "../../cli/versions.ts";
import { probeBubblewrap } from "../../runner/access.ts";
import type { HostPlatform } from "../../runner/platform.ts";
import { askRunner, type RunnerStatus } from "../../runner/status.ts";
import { installScript } from "./fixtures/install-script.ts";

const HERE = `${process.platform}-${process.arch}`;
// Short, as the path of a socket must be on macOS.
const top = realpathSync(mkdtempSync("/tmp/pt-up-"));
const releases = join(top, "releases");
const [ours, stranger] = [generateKeyPairSync("ed25519"), generateKeyPairSync("ed25519")];
mkdirSync(releases);
writeFileSync(join(releases, "keys.json"), JSON.stringify([{ name: "main", key: ours.publicKey.export({ format: "jwk" }).x }]));
const newest = (version: string | null) => writeFileSync(join(releases, "newest.json"), JSON.stringify({ version }));

type Kind = {
	/** What its runner does: `none` can't start, `never` doesn't answer; else the version it says it is. */
	runs?: string;
	/** What it says at --version. */
	says?: string;
	/** What it warns of each time it starts, as a shell may of its locale. */
	warns?: string;
	/** How its self-check ends. */
	ends?: number;
	/** What its self-check finds. */
	finds?: string;
	platform?: string;
	key?: typeof ours.privateKey;
};
/** The pt of a release, in the folder `pt` of a new one. */
function build(version: string, { runs, says = version, finds = "", warns = "", ends = 0 }: Kind = {}): string {
	const from = mkdtempSync(join(top, "build-"));
	mkdirSync(join(from, "pt/node/bin"), { recursive: true });
	symlinkSync(process.execPath, join(from, "pt/node/bin/node"));
	writeFileSync(join(from, "pt/release.json"), JSON.stringify({ version, runs }));
	writeFileSync(
		join(from, "pt/pt"),
		`#!/bin/sh
printf '${warns}' >&2
here=$(cd -P -- "$(dirname -- "$0")" && pwd -P)
case "$1 $2" in
	"--version ") echo '${says}' ;;
	"update --self-check") echo "$here $3 $PATH" >>'${top}/checked'; printf '%b' '${finds}'; exit ${ends} ;;
	"runtime run") exec '${process.execPath}' '${join(import.meta.dirname, "fixtures/mini-runner.ts")}' "$here/release.json" ;;
esac
`,
		{ mode: 0o755 },
	);
	// For everybody to write, unless pt sees to it.
	chmodSync(join(from, "pt/release.json"), 0o666);
	return from;
}
function publish(version: string, kind: Kind = {}): void {
	const folder = join(releases, version);
	rmSync(folder, { recursive: true, force: true });
	mkdirSync(folder);
	const name = archiveName(version, kind.platform ?? HERE);
	expect(spawnSync("tar", ["-czf", join(folder, name), "-C", build(version, kind), "pt"]).status).toBe(0);
	const bytes = readFileSync(join(folder, name));
	const manifest = Buffer.from(manifestText({ version, protocol: 1, commit: "a".repeat(40), files: [{ platform: kind.platform ?? HERE, name, size: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") }] }));
	writeFileSync(join(folder, "manifest.json"), manifest);
	writeFileSync(join(folder, "manifest.json.sig"), `${sign(null, manifest, kind.key ?? ours.privateKey).toString("base64")}\n`);
	newest(version);
}

let home: string;
const data = (path = "") => join(home, ".local/share/pi-term", path);
const state = (path = "") => join(home, ".config/pi-term", path);
const host = () => ({ platform: { os: "linux" as const }, home });
function install(version: string, kind?: Kind): void {
	mkdirSync(data("versions"), { recursive: true });
	cpSync(join(build(version, kind), "pt"), data(`versions/${version}`), { recursive: true });
	rmSync(data("current"), { force: true });
	symlinkSync(`versions/${version}`, data("current"));
}

type Run = { env?: Record<string, string>; onStart?: (child: ChildProcess) => void };
/** `pt update` with these arguments, as a process. */
function pt(args: string[] = [], { env = {}, onStart }: Run = {}): Promise<{ code: number | null; out: string }> {
	const child = spawn("/bin/sh", ["-c", 'umask 0; exec "$@"', "sh", process.execPath, join(import.meta.dirname, "fixtures/pt-update.ts"), home, releases, ...args], { env: { PATH: process.env.PATH, ...env }, stdio: ["ignore", "pipe", "pipe"] });
	let out = "";
	for (const stream of [child.stdout!, child.stderr!]) stream.on("data", (chunk) => (out += chunk));
	onStart?.(child);
	return new Promise((done) => child.once("close", (code) => done({ code, out: out.trim() })));
}
const pid = () => Number(readFileSync(join(home, "service"), "utf8"));
const runner = async () => (await askRunner(state())) as RunnerStatus | undefined;
const log = () => (existsSync(state("log")) ? readFileSync(state("log"), "utf8").trim().split("\n") : []);
const inUse = () => readlinkSync(data("current")).replace("versions/", "");
const versions = () => readdirSync(data("versions")).sort();
const staged = () => readdirSync(data()).filter((name) => name.startsWith(".staging"));
/** Starts what `current` leads to, as the service or by hand. */
async function start(how: "service" | "hand" = "service", program = data("current/pt"), more = ""): Promise<void> {
	if (how === "service") {
		mkdirSync(join(home, ".config/systemd/user"), { recursive: true });
		writeFileSync(serviceFile(host()), serviceText(host(), { PATH: `${process.env.PATH!}:/service/bin`, HOME: home }) + more);
	}
	const child = spawn(program, ["runtime", "run"], { detached: true, stdio: "ignore", env: { PATH: process.env.PATH, PI_TERM_HOME: state() } });
	started.push(child.pid!);
	if (how === "service") writeFileSync(join(home, "service"), String(child.pid));
	await vi.waitFor(async () => expect(await runner()).toBeDefined(), 10_000);
}
let started: number[];
/** What must hold wherever an update was stopped: `current` leads to a pt that works, and the runner there was takes work. */
async function working(): Promise<void> {
	expect(spawnSync(data("current/pt"), ["--version"], { encoding: "utf8" }).stdout.trim()).toBe(JSON.parse(readFileSync(data("current/release.json"), "utf8")).version);
	await vi.waitFor(async () => expect(await runner()).toBeDefined(), 10_000);
	await vi.waitFor(() => expect(log().at(-1)).not.toContain("drained"));
}

beforeEach(() => {
	// ps has its own way with an é.
	home = mkdtempSync(join(top, "homé-"));
	mkdirSync(state(), { recursive: true });
	started = [];
	install("0.2.0");
});
afterEach(() => {
	// Only what this test started: by the numbers it noted.
	if (existsSync(join(home, "service"))) started.push(pid());
	for (const each of new Set(started)) {
		try {
			process.kill(each, "SIGKILL");
		} catch {
			// It has ended.
		}
	}
});
afterAll(() => rmSync(top, { recursive: true, force: true }));

describe("pt update", () => {
	it("puts the newest release in place, and the runner starts again from it", async () => {
		publish("0.3.0");
		await start();
		const before = pid();
		expect(await pt(["--check"])).toEqual({ code: 0, out: "pt 0.3.0 is out, and 0.2.0 is installed. To update: pt update" });
		expect([inUse(), readdirSync(data()).sort(), log()]).toEqual(["0.2.0", ["current", "versions"], ["0.2.0 started"]]);
		const { code, out } = await pt();
		expect([code, out]).toEqual([0, expect.stringContaining("Updated pt 0.2.0 to 0.3.0.")]);
		expect(await runner()).toMatchObject({ version: "0.3.0", root: data("versions/0.3.0"), pid: pid() });
		expect(pid()).not.toBe(before);
		expect(statSync(data("versions/0.3.0/release.json")).mode & 0o022).toBe(0);
		// The new one is tried with the PATH the service has.
		expect(readFileSync(join(top, "checked"), "utf8")).toMatch(/:\/service\/bin$/m);
		// Drained before it ended.
		expect(log()).toEqual(["0.2.0 started", "0.2.0 drained", "0.3.0 started"]);
		expect([inUse(), versions(), staged()]).toEqual(["0.3.0", ["0.2.0", "0.3.0"], []]);
		expect(await pt()).toEqual({ code: 0, out: "pt 0.3.0 is the newest." });
		expect(await pt(["--check"])).toEqual({ code: 0, out: "pt 0.3.0 is installed, and is the newest." });
	});

	it("opens a folder for task copies where there is none, once, whether or not there is a newer release", async () => {
		const access = state("access.jsonc");
		const only = `// Mine.\n{ "folders": [{ "path": "${home}/workspace", "access": "read-write" }] }\n`;
		writeFileSync(access, only);
		newest("0.2.0");
		const here = { env: { HOME: home } };
		await pt(["--check"], here);
		expect(readFileSync(access, "utf8")).toBe(only);
		expect(await pt([], here)).toEqual({ code: 0, out: "pt 0.2.0 is the newest.\nGranted ~/pi-term-sessions (read-write), for the copies that tasks work in." });
		expect(readFileSync(access, "utf8")).toMatch(/^\/\/ Mine\.[^]*pi-term-sessions/);
		expect(existsSync(join(home, "pi-term-sessions"))).toBe(true);
		writeFileSync(access, only);
		await pt([], here);
		expect(readFileSync(access, "utf8")).toBe(only);
	});

	it("runs nothing of a release that isn't one of ours, newer, for this machine and whole", async () => {
		const file = (version: string, name: string) => join(releases, version, name);
		const archive = file("0.3.0", archiveName("0.3.0", HERE));
		const cases: [string, () => void, string][] = [
			["another key", () => publish("0.3.0", { key: stranger.privateKey }), "not signed by a key this pt knows"],
			["no signature", () => rmSync(file("0.3.0", "manifest.json.sig")), "could not read"],
			["a changed manifest", () => writeFileSync(file("0.3.0", "manifest.json"), readFileSync(file("0.3.0", "manifest.json"), "utf8").replace("0.3.0", "0.4.0")), "not signed by a key this pt knows"],
			["another platform", () => publish("0.3.0", { platform: "plan9-mips" }), `has nothing for ${HERE}`],
			["another hash", () => writeFileSync(archive, readFileSync(archive).map((byte, at) => (at === 20 ? byte ^ 1 : byte))), "sha256"],
			["more bytes", () => appendFileSync(archive, "x"), "larger than"],
			["fewer bytes", () => writeFileSync(archive, readFileSync(archive).subarray(1)), "expected"],
			// A stranger can name an old release, with what the owner signed for it, but not have it taken.
			["an older one under a new name", () => (publish("0.1.0"), cpSync(join(releases, "0.1.0"), join(releases, "0.3.0"), { recursive: true }), newest("0.3.0")), "0.1.0 is older than the 0.2.0 installed"],
			["the same one under a new name", () => (publish("0.2.0"), cpSync(join(releases, "0.2.0"), join(releases, "0.3.0"), { recursive: true }), newest("0.3.0")), "0.2.0 is already installed"],
			["another newer one than asked", () => (publish("0.2.5"), cpSync(join(releases, "0.2.5"), join(releases, "0.3.0"), { recursive: true }), newest("0.3.0")), "has pt 0.2.5, not 0.3.0"],
			["no version", () => newest("../0.3.0"), "names no release"],
			["a pre-release", () => newest("0.3.0-rc.1"), "names no release"],
		];
		rmSync(join(top, "checked"), { force: true });
		for (const [what, change, words] of cases) {
			publish("0.3.0");
			change();
			const { code, out } = await pt();
			expect([code, out], what).toEqual([1, expect.stringContaining(words)]);
			expect([inUse(), versions(), staged()], what).toEqual(["0.2.0", ["0.2.0"], []]);
		}
		expect(existsSync(join(top, "checked"))).toBe(false);
	}, 60_000);

	it("takes a named version, a pre-release too, and says when there is none", async () => {
		publish("0.3.0-rc.1");
		newest(null);
		expect(await pt()).toEqual({ code: 0, out: "No pt is released yet." });
		expect(await pt(["0.9.0"])).toMatchObject({ code: 1, out: expect.stringContaining("could not read") });
		expect(await pt(["0.3.0-rc.1"])).toMatchObject({ code: 0, out: expect.stringContaining("Updated pt 0.2.0 to 0.3.0-rc.1.") });
		rmSync(data("current"));
		expect(await pt()).toMatchObject({ code: 1, out: expect.stringContaining("pt isn't installed here") });
	});

	it("isn't switched to a pt that doesn't work here", async () => {
		await start();
		for (const [kind, words] of [
			[{ says: "0.2.9" }, "doesn't run here, so 0.2.0 stays: 0.2.9"],
			[{ finds: "files: the helper stopped\\nnetwork: none\\n" }, "doesn't work here, so 0.2.0 stays:\nfiles: the helper stopped\nnetwork: none"],
		] as const) {
			publish("0.3.0", kind);
			expect(await pt()).toMatchObject({ code: 1, out: expect.stringContaining(words) });
			expect([inUse(), versions(), log()]).toEqual(["0.2.0", ["0.2.0"], ["0.2.0 started"]]);
		}
		// What doesn't work with the installed one either is no reason to stay.
		rmSync(data(), { recursive: true });
		install("0.2.0", { finds: "network: none, as it was\\n", ends: 3 });
		// But for a check that breaks off.
		publish("0.3.0", { ends: 3 });
		expect(await pt()).toMatchObject({ code: 1, out: expect.stringContaining("pt 0.3.0 can't check itself here, so 0.2.0 stays: exit 3") });
		publish("0.3.0", { finds: "network: none\\n" });
		expect((await pt()).code).toBe(0);
	});

	it("goes by what a pt says, not by what its shell warns of", async () => {
		const warns = "sh: warning: setlocale: LC_ALL: cannot change locale\\n";
		rmSync(data(), { recursive: true });
		install("0.2.0", { warns });
		publish("0.3.0", { warns });
		expect(await pt()).toMatchObject({ code: 0, out: expect.stringContaining("Updated pt 0.2.0 to 0.3.0.") });
		expect(await pt(["--rollback"])).toMatchObject({ code: 0, out: expect.stringContaining("Back to pt 0.2.0.") });
	});

	it("goes back by itself when the new runner doesn't come up", async () => {
		await start();
		for (const [runs, words] of [
			["none", "stopped at once (exit 1): line 2 of its log"],
			["never", "did not come up in 30 seconds"],
			["0.2.7", "the runner that came up is pt 0.2.7"],
		] as const) {
			publish("0.3.0", { runs });
			const { code, out } = await pt();
			expect([code, out], runs).toEqual([1, expect.stringContaining(words)]);
			expect(out).toContain("pt 0.2.0 is in use again, and running.");
			expect([inUse(), (await runner())!.version]).toEqual(["0.2.0", "0.2.0"]);
			await working();
		}
		// Neither is that one gone back to.
		expect(await pt(["--rollback"])).toMatchObject({ code: 1, out: expect.stringContaining("no version before pt 0.2.0") });
		// The folder of the broken one is there still, and isn't taken for the next.
		publish("0.3.0");
		expect((await pt()).code).toBe(0);
		expect([inUse(), versions()]).toEqual(["0.3.0", ["0.2.0", "0.3.0"]]);
	}, 90_000);

	it("says so when the old runner doesn't come up again either", async () => {
		await start();
		writeFileSync(data("versions/0.2.0/release.json"), JSON.stringify({ version: "0.2.0", runs: "none" }));
		publish("0.3.0", { runs: "none" });
		expect(await pt()).toMatchObject({ code: 1, out: expect.stringMatching(/in use again, but its runner doesn't come up either.*The agent can't use this machine now\. Try: pt runtime restart/s) });
	});
});

describe("a runner that isn't on the installed version", () => {
	it("is started again from it, and then the release asked for is installed", async () => {
		publish("0.4.0");
		await start();
		// As install.sh leaves it.
		install("0.3.0");
		expect(await pt(["0.4.0"])).toMatchObject({ code: 0, out: expect.stringMatching(/pt 0\.3\.0 is installed, but this machine's runner doesn't run it yet\.[^]*Now it does\.[^]*Updated pt 0\.3\.0 to 0\.4\.0\./) });
		expect([inUse(), (await runner())!.version]).toEqual(["0.4.0", "0.4.0"]);
		install("0.5.0");
		expect(await pt(["0.5.0"])).toMatchObject({ code: 0, out: expect.stringMatching(/Now it does\.\npt 0\.5\.0 is installed already\.$/) });
	}, 30_000);

	it("is no matter of a note that a killed update left", async () => {
		newest("0.2.0");
		await start();
		writeFileSync(data("versions.json"), JSON.stringify({ before: { "0.2.0": "0.1.0" }, trying: { to: "0.2.0", from: "0.1.0" } }));
		expect(await pt()).toEqual({ code: 0, out: "pt 0.2.0 is the newest." });
		expect(log()).toEqual(["0.2.0 started"]);
		expect(readFileSync(data("versions.json"), "utf8")).not.toContain("trying");
		// A rollback killed before it switched: this one was never left.
		writeFileSync(data("versions.json"), JSON.stringify({ trying: { to: "0.1.0", from: "0.2.0", back: true }, rolledBack: ["0.2.0"] }));
		expect((await pt()).code).toBe(0);
		expect(JSON.parse(readFileSync(data("versions.json"), "utf8"))).toEqual({ before: {}, rolledBack: [] });
	});
});

describe("what the runner does", () => {
	it("is waited for, and so long as it lasts the runner goes on, unless told not to wait", async () => {
		publish("0.3.0");
		await start();
		writeFileSync(state("busy"), "a command (3 min)");
		const waiting = pt();
		await vi.waitFor(() => expect(log()).toContain("0.2.0 drained"), 10_000);
		await new Promise((done) => setTimeout(done, 500));
		expect((await runner())!.version).toBe("0.2.0");
		rmSync(state("busy"));
		expect(await waiting).toMatchObject({ code: 0, out: expect.stringContaining("Waiting for this machine to finish: a command (3 min)") });

		publish("0.4.0");
		writeFileSync(state("busy"), "a model's answer");
		expect(await pt([], { env: { WAIT_MS: "600" } })).toMatchObject({ code: 1, out: expect.stringMatching(/still at work after \d+ minutes?: a model's answer\. Nothing was changed\..*pt update --now/s) });
		expect([inUse(), versions(), staged()]).toEqual(["0.3.0", ["0.2.0", "0.3.0", "0.4.0"], []]);
		await working();
		expect((await pt(["--now"])).code).toBe(0);
		expect((await runner())!.version).toBe("0.4.0");
	});

	it("isn't lost when the runner can't be asked", async () => {
		publish("0.3.0");
		await start();
		// As it is while a command fills the queue of its socket (macOS): it runs, and takes no connection.
		rmSync(state("runner.sock"));
		spawnSync(process.execPath, ["-e", `require("node:net").createServer().listen(${JSON.stringify(state("runner.sock"))}, () => process.kill(process.pid, "SIGKILL"))`]);
		const before = pid();
		expect(await pt()).toMatchObject({ code: 1, out: expect.stringMatching(/runner doesn't answer.*Nothing was changed\..*pt update --now/) });
		expect([inUse(), pid()]).toEqual(["0.2.0", before]);
		expect((await pt(["--now"])).code).toBe(0);
		expect((await runner())!.version).toBe("0.3.0");
	}, 40_000);

	it("isn't known for a runner from before that, which is started again all the same", async () => {
		publish("0.3.0");
		writeFileSync(state("old-runner"), "");
		await start();
		expect(await pt()).toMatchObject({ code: 0, out: expect.stringContaining("can't say what it still does") });
		expect((await runner())!.version).toBe("0.3.0");
	});

	it("goes on as before when pt is stopped while it waits, however that happens", async () => {
		publish("0.3.0");
		await start();
		writeFileSync(state("busy"), "a command");
		for (const [signal, code] of [["SIGINT", 130], ["SIGTERM", 143], ["SIGHUP", 129], ["SIGKILL", null]] as const) {
			const count = log().length;
			const ended = await pt([], { onStart: (child) => void vi.waitFor(() => expect(log().length).toBeGreaterThan(count), 10_000).then(() => child.kill(signal)) });
			expect(ended.code, signal).toBe(code);
			await vi.waitFor(() => expect(log().at(-1), signal).toBe("0.2.0 goes on"));
			expect(inUse()).toBe("0.2.0");
		}
	}, 60_000);
});

describe("stopped halfway", () => {
	it.each(["rename1", "rename2", "rename3", "restart", "restarted", "rename4", "rename5"])("by a SIGKILL at %s, leaves what works, and the next one ends it", async (step) => {
		install("0.1.0");
		install("0.2.0");
		writeFileSync(data("versions.json"), JSON.stringify({ before: { "0.2.0": "0.1.0" } }));
		publish("0.3.0");
		await start();
		const killed = await pt([], {
			env: { HANG: step },
			onStart: (child) => void vi.waitFor(() => expect(existsSync(join(home, "mark")), step).toBe(true), 20_000).then(() => child.kill("SIGKILL")),
		});
		expect(killed.code, killed.out).toBeNull();
		await working();
		const again = await pt();
		expect(again, again.out).toMatchObject({ code: 0 });
		await working();
		expect([inUse(), (await runner())!.version, versions(), staged()]).toEqual(["0.3.0", "0.3.0", ["0.2.0", "0.3.0"], []]);
		expect((await pt(["--rollback"])).code).toBe(0);
		expect(inUse()).toBe("0.2.0");
	}, 60_000);

	it("after the switch to a pt whose runner doesn't start, the next one goes back", async () => {
		publish("0.3.0", { runs: "none" });
		await start();
		await pt([], { env: { HANG: "restarted" }, onStart: (child) => void vi.waitFor(() => expect(existsSync(join(home, "mark"))).toBe(true), 20_000).then(() => child.kill("SIGKILL")) });
		expect(inUse()).toBe("0.3.0");
		// Where systemd or launchd would try on, and the user look what is wrong.
		expect(await pt()).toMatchObject({ code: 1, out: expect.stringContaining("pt 0.2.0 is in use again, and running.") });
		expect(inUse()).toBe("0.2.0");
		await working();
	}, 60_000);

	it("by a SIGTERM while the new runner starts, is undone", async () => {
		publish("0.3.0", { runs: "never" });
		await start();
		const ended = await pt([], { onStart: (child) => void vi.waitFor(() => expect(inUse()).toBe("0.3.0"), 20_000).then(() => child.kill("SIGTERM")) });
		expect(ended).toMatchObject({ code: 143, out: expect.stringContaining("interrupted") });
		expect([inUse(), (await runner())!.version, staged()]).toEqual(["0.2.0", "0.2.0", []]);
	});

	it("by a SIGTERM while it downloads, changes nothing", async () => {
		publish("0.3.0");
		await start();
		const server = createServer((request, response) => (request.url!.endsWith(".gz") ? response.write("x") : response.end(readFileSync(join(releases, "0.3.0", request.url!)))));
		await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
		try {
			const ended = await pt([], { env: { FROM: `http://127.0.0.1:${(server.address() as AddressInfo).port}` }, onStart: (child) => child.stdout!.on("data", (chunk) => String(chunk).includes("Downloading") && setTimeout(() => child.kill("SIGTERM"), 200)) });
			expect(ended).toMatchObject({ code: 143, out: expect.stringContaining("interrupted") });
			expect([inUse(), versions(), staged(), log()]).toEqual(["0.2.0", ["0.2.0"], [], ["0.2.0 started"]]);
		} finally {
			server.closeAllConnections();
			server.close();
		}
	});
});

describe("pt update --rollback", () => {
	it("goes to the version in use before, without the network", async () => {
		await start();
		for (const version of ["0.3.0", "0.4.0"]) {
			publish(version);
			expect((await pt()).code).toBe(0);
		}
		// The last two stay.
		expect(versions()).toEqual(["0.3.0", "0.4.0"]);
		publish("0.5.0", { runs: "none" });
		expect((await pt()).code).toBe(1);
		rmSync(join(releases, "newest.json"));
		expect(await pt(["--rollback"])).toMatchObject({ code: 0, out: expect.stringContaining("Back to pt 0.3.0.") });
		expect([inUse(), (await runner())!.version]).toEqual(["0.3.0", "0.3.0"]);
		expect(await pt(["--rollback"])).toMatchObject({ code: 1, out: "there is no version before pt 0.3.0 here to go back to" });

		publish("0.4.0");
		expect(await pt()).toEqual({ code: 0, out: "pt 0.4.0 is the newest, but was rolled back here. To install it all the same: pt update 0.4.0" });
		expect((await pt(["--check"])).out).toContain("rolled back here");
		expect((await pt(["0.4.0"])).code).toBe(0);
		expect([inUse(), versions()]).toEqual(["0.4.0", ["0.3.0", "0.4.0"]]);
	}, 60_000);

	it("stays when the earlier one doesn't start, and ends one that was killed", async () => {
		publish("0.3.0");
		await start();
		expect((await pt()).code).toBe(0);
		const old = data("versions/0.2.0/release.json");
		writeFileSync(old, JSON.stringify({ version: "0.2.0", runs: "none" }));
		expect(await pt(["--rollback"])).toMatchObject({ code: 1, out: expect.stringContaining("pt 0.3.0 is in use again, and running.") });
		expect(await pt()).toMatchObject({ out: "pt 0.3.0 is the newest." });
		writeFileSync(old, JSON.stringify({ version: "0.2.0" }));
		await pt(["--rollback"], { env: { HANG: "restart" }, onStart: (child) => void vi.waitFor(() => expect(existsSync(join(home, "mark"))).toBe(true), 20_000).then(() => child.kill("SIGKILL")) });
		await working();
		expect([inUse(), (await runner())!.version]).toEqual(["0.2.0", "0.3.0"]);
		expect(await pt(["--rollback"])).toMatchObject({ code: 0, out: expect.stringContaining("Back to pt 0.2.0.") });
		expect([inUse(), (await runner())!.version]).toEqual(["0.2.0", "0.2.0"]);
	}, 60_000);

	it("that was killed goes back to what still ran, where the earlier one doesn't start any more", async () => {
		publish("0.3.0");
		await start();
		expect((await pt()).code).toBe(0);
		await pt(["--rollback"], { env: { HANG: "restart" }, onStart: (child) => void vi.waitFor(() => expect(existsSync(join(home, "mark"))).toBe(true), 20_000).then(() => child.kill("SIGKILL")) });
		writeFileSync(data("versions/0.2.0/release.json"), JSON.stringify({ version: "0.2.0", runs: "none" }));
		expect(await pt()).toMatchObject({ code: 1, out: expect.stringContaining("pt 0.3.0 is in use again, and running.") });
		expect([inUse(), (await runner())!.version]).toEqual(["0.3.0", "0.3.0"]);
		expect(JSON.parse(readFileSync(data("versions.json"), "utf8")).rolledBack).toEqual([]);
		// One that doesn't even say its version isn't tried.
		writeFileSync(data("versions/0.2.0/pt"), "#!/bin/sh\necho broken; exit 3\n");
		expect(await pt(["--rollback"])).toMatchObject({ code: 1, out: "pt 0.2.0 doesn't run, so 0.3.0 stays: broken" });
		expect((await runner())!.version).toBe("0.3.0");
	}, 60_000);

	it("is remembered of each version, until that one is installed again", async () => {
		for (const version of ["0.3.0", "0.4.0"]) publish(version);
		expect((await pt()).code).toBe(0);
		expect((await pt(["--rollback"])).out).toContain("Back to pt 0.2.0.");
		expect((await pt(["0.3.0"])).code).toBe(0);
		expect((await pt()).out).toContain("0.4.0 is the newest, but was rolled back here");
		expect((await pt(["--rollback"])).out).toContain("Back to pt 0.2.0.");
		expect((await pt()).out).toContain("0.4.0 is the newest, but was rolled back here");
		expect((await pt(["0.4.0"])).code).toBe(0);
		expect(JSON.parse(readFileSync(data("versions.json"), "utf8")).rolledBack).toEqual(["0.3.0"]);
	}, 60_000);
});

describe("the versions", () => {
	it("are kept while a process runs from them", async () => {
		await start("hand");
		const mine = await runner();
		// As install.sh leaves it: another one is in use, and the runner goes on.
		install("0.2.5");
		mkdirSync(data("versions/0.1.0"));
		const other = data(`.staging.${process.pid}`);
		mkdirSync(other);
		rmSync(state("runner.sock"));
		publish("0.3.0");
		expect((await pt()).code).toBe(0);
		expect(versions()).toEqual(["0.2.0", "0.2.5", "0.3.0"]);
		// Nor is what a running install script is at.
		expect(staged()).toEqual([`.staging.${process.pid}`]);
		process.kill(mine!.pid, "SIGKILL");
		publish("0.4.0");
		expect((await pt()).code).toBe(0);
		expect(versions()).toEqual(["0.3.0", "0.4.0"]);
	}, 30_000);

	it("are not replaced while in use, whatever their folder is called", async () => {
		publish("0.3.0");
		renameSync(data("versions/0.2.0"), data("versions/0.3.0"));
		rmSync(data("current"));
		symlinkSync("versions/0.3.0", data("current"));
		expect((await pt()).code).toBe(0);
		expect([inUse(), versions()]).toEqual(["0.3.0.2", ["0.3.0", "0.3.0.2"]]);
	});

	// A Mac has no /proc.
	it.runIf(process.platform === "darwin")("are all kept when it isn't known what runs", () => {
		mkdirSync(data("versions/0.1.0"));
		const stage = makeStage(home);
		const current = { root: data("versions/0.2.0"), version: "0.2.0" };
		const { platform } = process;
		try {
			Object.defineProperty(process, "platform", { value: "linux" });
			prune(home, stage, current);
			expect(versions()).toEqual(["0.1.0", "0.2.0"]);
		} finally {
			Object.defineProperty(process, "platform", { value: platform });
		}
		prune(home, stage, current);
		expect(versions()).toEqual(["0.2.0"]);
	});

	it("are put in place by one pt update, or install script, at a time", async () => {
		publish("0.3.0");
		lock(home);
		// Only there can no command hold it (runner/access.ts builtInDeny).
		expect([existsSync(state("update.lock")), readdirSync(data()).sort()]).toEqual([true, ["current", "versions"]]);
		const { script } = installScript("0.3.0", Buffer.from(""), "none");
		const place = /^PLACE='([^]*?)^'$/m.exec(script)![1]!;
		cpSync(join(build("0.3.0"), "pt"), data(".staging.x/pt"), { recursive: true });
		writeFileSync(data(".staging.x/starter"), "");
		const placing = ["-e", place, "--", data(".staging.x/pt"), data(), data(".staging.x/starter"), join(home, "pt"), "0.3.0", ""];
		try {
			expect(await pt()).toMatchObject({ code: 1, out: "another pt update, or the install script, is running" });
			const placed = spawnSync(process.execPath, placing, { encoding: "utf8" });
			expect([placed.status, placed.stderr]).toEqual([1, expect.stringContaining("Not installed: pt update is running")]);
			expect([inUse(), versions()]).toEqual(["0.2.0", ["0.2.0"]]);
		} finally {
			unlock();
		}
		// And the other way round: the script stands still at its first rename.
		writeFileSync(join(home, "hang.cjs"), `require("node:fs").renameSync = () => { require("node:fs").writeFileSync(${JSON.stringify(join(home, "mark"))}, ""); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0); };`);
		const hung = spawn(process.execPath, ["-r", join(home, "hang.cjs"), ...placing], { stdio: "ignore" });
		const ended = new Promise((done) => hung.once("close", done));
		await vi.waitFor(() => expect(existsSync(join(home, "mark"))).toBe(true), 10_000);
		expect(await pt()).toMatchObject({ code: 1, out: "another pt update, or the install script, is running" });
		hung.kill("SIGKILL");
		await ended;
		const [one, other] = await Promise.all([pt(), pt()]);
		expect([one.code, other.code]).toContain(0);
		expect([inUse(), staged()]).toEqual(["0.3.0", []]);
	}, 60_000);
});

// A file system of a few MB, such as `docker run --tmpfs /small:size=2m,mode=1777`.
const small = process.env.PI_TERM_TEST_SMALL_DISK;
it.runIf(small !== undefined)("changes nothing, or all, when the disk is full at any point", async () => {
	home = mkdtempSync(join(small!, "h-"));
	mkdirSync(state(), { recursive: true });
	install("0.2.0");
	publish("0.3.0");
	await start();
	const fill = join(home, "fill");
	const ends: number[] = [];
	for (let pages = 0; pages < 40 && ends.at(-1) !== 0; pages++) {
		// All but so many pages.
		rmSync(fill, { force: true });
		const { bavail, bsize } = statfsSync(small!);
		writeFileSync(fill, Buffer.alloc((bavail - pages) * bsize));
		const { code, out } = await pt();
		ends.push(code!);
		if (code !== 0) expect(out).toMatch(/ENOSPC|no space|full/i);
		expect([inUse(), (await runner())!.version], out).toEqual(code === 0 ? ["0.3.0", "0.3.0"] : ["0.2.0", "0.2.0"]);
		await working();
	}
	expect(ends.length).toBeGreaterThan(3);
	expect(ends.at(-1)).toBe(0);
	rmSync(fill, { force: true });
	expect([(await pt()).code, versions(), staged()]).toEqual([0, ["0.2.0", "0.3.0"], []]);
	rmSync(home, { recursive: true, force: true });
}, 120_000);

describe("with launchd or systemd played", () => {
	let fakes: typeof import("./fixtures/service-manager.ts");
	const source = { repo: "example/pt", keys: JSON.parse(readFileSync(join(releases, "keys.json"), "utf8")), newest: () => join(releases, "newest.json"), release: (_: string, version: string) => join(releases, version) };
	const used = () => readlinkSync(fakes.data("current"));
	/** A machine with the service installed, but not started. */
	function machine(platform: HostPlatform, over: object = {}) {
		const fake = new fakes.Fake(platform, {}, over);
		mkdirSync(fakes.state(), { recursive: true });
		mkdirSync(join(serviceFile(fake.host), ".."), { recursive: true });
		writeFileSync(serviceFile(fake.host), serviceText(fake.host, { PATH: "/usr/bin:/bin", HOME: fake.host.home }));
		return fake;
	}
	const load = (fake: InstanceType<typeof fakes.Fake>) => fake.run("launchctl", ["bootstrap", "gui/501", serviceFile(fake.host)]);
	beforeEach(async () => {
		fakes = await import("./fixtures/service-manager.ts");
		fakes.newHome();
	});
	afterEach(() => fakes.endHome());

	it("has launchd start the runner again in one step, also on the way back", async () => {
		const fake = machine(fakes.MAC);
		await load(fake);
		fake.calls.length = 0;
		publish("0.3.0");
		await update(fake.host, {}, source);
		expect([fake.calls, used()]).toEqual([["launchctl kickstart -k gui/501/com.pi-term.runner"], "versions/0.3.0"]);
		publish("0.4.0");
		fake.runs = () => (used().endsWith("0.4.0") ? 1 : fake.current());
		await expect(update(fake.host, {}, source)).rejects.toThrow(/stopped at once \(exit 1\)[^]*pt 0\.3\.0 is in use again, and running/);
		expect([fake.calls.length, used()]).toEqual([3, "versions/0.3.0"]);
		// One that launchctl doesn't take is done the longer way.
		fake.answers = { "launchctl kickstart": { code: 64, out: "" } };
		publish("0.5.0");
		await update(fake.host, {}, source);
		expect(fake.calls.slice(-2).map((call) => call.split(" ")[1])).toEqual(["bootout", "bootstrap"]);
	});

	it.each([0, 78])("doesn't judge a version by a runner that had ended with %i, as launchd has it loaded still", async (code) => {
		const fake = machine(fakes.MAC);
		fake.runs = () => code;
		await load(fake);
		fake.calls.length = 0;
		publish("0.3.0");
		await update(fake.host, {}, source);
		expect([fake.calls, used()]).toEqual([[], "versions/0.3.0"]);
	});

	it("starts one again that systemd gave up on, or goes back when that doesn't help", async () => {
		const fake = machine(fakes.LINUX);
		const broken = (version: string) => (fake.runs = () => (used().endsWith(version) ? 1 : fake.current()));
		broken("0.2.0");
		await fake.run("systemctl", ["--user", "restart", "pi-term-runner.service"]);
		publish("0.3.0");
		await update(fake.host, {}, source);
		expect([used(), fake.pid]).toEqual(["versions/0.3.0", expect.any(Number)]);
		await fake.end();
		broken("0.3.0");
		await fake.run("systemctl", ["--user", "restart", "pi-term-runner.service"]);
		expect(fake.pid).toBeUndefined();
		await update(fake.host, { rollback: true }, source);
		expect([used(), fake.pid]).toEqual(["versions/0.2.0", expect.any(Number)]);
		// One that the user stopped stays so.
		await fake.run("systemctl", ["--user", "stop", "pi-term-runner.service"]);
		await update(fake.host, { version: "0.3.0" }, source);
		expect([used(), fake.pid]).toEqual(["versions/0.3.0", undefined]);
	});

	it("doesn't take the runner of another version for the one it went back to", async () => {
		const fake = machine(fakes.LINUX);
		await fake.run("systemctl", ["--user", "restart", "pi-term-runner.service"]);
		// As when the user has the service's file name a version.
		fake.runs = () => ({ ...fake.current(), version: "0.2.7", root: fakes.data("versions/0.2.7") });
		publish("0.3.0");
		await expect(update(fake.host, {}, source)).rejects.toThrow(/came up is pt 0\.2\.7[^]*pt 0\.2\.0 is in use again, but this machine's runner is pt 0\.2\.7, from .*Does .*pi-term-runner\.service name it\?$/);
		expect(used()).toBe("versions/0.2.0");
	});

	it("says that the runner goes on when only the restart was refused", async () => {
		const fake = machine(fakes.LINUX);
		await fake.run("systemctl", ["--user", "restart", "pi-term-runner.service"]);
		fake.answers = { "systemctl --user restart": { code: 1, out: "refused" } };
		publish("0.3.0");
		await expect(update(fake.host, {}, source)).rejects.toThrow(/restart failed: refused\.\npt 0\.2\.0 is in use again, and running\.$/);
		expect(used()).toBe("versions/0.2.0");
	});

	it("needs no systemd where that is off, and says what to do where it can't be asked", async () => {
		publish("0.3.0");
		const answers = { systemctl: { code: 1, out: "Failed to connect to bus: No medium found" } };
		const linux = machine(fakes.LINUX);
		linux.answers = answers;
		await expect(update(linux.host, {}, source)).rejects.toThrow("no systemd user session (systemctl --user fails): log in through a normal session");
		expect(used()).toBe("versions/0.2.0");
		const wsl = machine(fakes.WSL(2, { configured: false, running: false }));
		wsl.answers = answers;
		await wsl.listen(wsl.current());
		await update(wsl.host, {}, source);
		expect(wsl.output()).toContain("To start it again: pt runtime run");
		expect(used()).toBe("versions/0.3.0");
	});

	it("leaves the service alone when HOME isn't the user's", async () => {
		const fake = machine(fakes.MAC, { foreign: "HOME is another's" });
		await load(fake);
		const asked = vi.spyOn(fake, "run");
		publish("0.3.0");
		await update(fake.host, {}, source);
		expect([asked.mock.calls, used()]).toEqual([[], "versions/0.3.0"]);
	});

	it("changes nothing once the user has asked it to stop", async () => {
		const fake = machine(fakes.LINUX, { interrupted: () => true });
		publish("0.3.0");
		await expect(update(fake.host, {}, source)).rejects.toThrow("interrupted: nothing was changed");
		expect(used()).toBe("versions/0.2.0");
	});
});

it("the self-check finds nothing wrong with this pt, and leaves the state folder alone", async () => {
	// Outside /tmp, as pt's own folder is.
	const at = mkdtempSync(join(homedir(), ".pi-term-sc-"));
	try {
		writeFileSync(join(at, "access.jsonc"), `{ "folders": [] }`);
		const check = () => selfCheck(thisHost(() => {}), at, mkdtempSync(join(at, "check-")) + "/state");
		const found = await check();
		// Where a Linux has no sandbox, it says so.
		if (process.platform === "darwin" || probeBubblewrap().ok) expect(found.filter((line) => !line.startsWith("network"))).toEqual([]);
		else expect(found).toContainEqual(expect.stringMatching(/^files: /));
		expect(readdirSync(at).filter((name) => !name.startsWith("check-"))).toEqual(["access.jsonc"]);
		writeFileSync(join(at, "access.jsonc"), `{ "folders": 1 }`);
		expect(await check()).toContainEqual(expect.stringMatching(/^access: /));
	} finally {
		rmSync(at, { recursive: true, force: true });
	}
});

describe("a runner that isn't the service's", () => {
	it("is stopped when it was started by hand, and the user starts it again", async () => {
		publish("0.3.0");
		await start("hand");
		expect(await pt()).toMatchObject({ code: 0, out: expect.stringContaining("The runner started by hand is stopped. To start it again: pt runtime run") });
		// One that is just leaving still takes a connection, and says nothing.
		await vi.waitFor(async () => expect(await runner()).toBeUndefined(), 5_000);
		expect(log()).toEqual(["0.2.0 started", "0.2.0 drained"]);
	});

	it("is the service's when that runs it, though its file was changed", async () => {
		publish("0.3.0");
		await start("service", undefined, "\n[Service]\nEnvironmentFile=/etc/pi-term.env\n");
		const { code, out } = await pt();
		expect([code, out]).toEqual([0, expect.not.stringContaining("by hand")]);
		expect(await runner()).toMatchObject({ version: "0.3.0", pid: pid() });
	});

	it("goes on when it runs from a checkout", async () => {
		publish("0.3.0");
		await start("hand", join(build("0.0.1"), "pt/pt"));
		mkdirSync(join(home, ".config/systemd/user"), { recursive: true });
		const file = serviceText(host(), { PATH: "/usr/bin:/bin", HOME: home }).replace(/^ExecStart=.*$/m, "ExecStart=/usr/bin/node /src/pi-term/runner/main.ts");
		writeFileSync(serviceFile(host()), file);
		expect(await pt()).toMatchObject({ code: 0, out: expect.stringContaining("goes on from the checkout /src/pi-term") });
		expect([inUse(), readFileSync(serviceFile(host()), "utf8"), log()]).toEqual(["0.3.0", file, ["0.0.1 started"]]);
	});
});

it("knows its arguments", () => {
	expect(parseUpdate(["0.3.0", "--now"])).toMatchObject({ version: "0.3.0", now: true, rollback: false });
	expect(parseUpdate(["--rollback", "--now"])).toMatchObject({ rollback: true, now: true });
	for (const args of [["--check", "--now"], ["--rollback", "0.3.0"], ["0.3.0", "0.4.0"], ["--force"], ["-n"]]) expect(() => parseUpdate(args), args.join(" ")).toThrow("usage: pt update");
});
