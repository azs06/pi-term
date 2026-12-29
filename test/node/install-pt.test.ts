/** scripts/install.sh, run for real in every sh there is here, with a release of a few bytes and a home of its own. */
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { compareVersions, parseVersion } from "../../cli/semver.ts";
import { installScript, TEMPLATE } from "./fixtures/install-script.ts";

const shells = ["/bin/sh", "/bin/dash", "/bin/bash"].filter((shell) => existsSync(shell));

const top = realpathSync(mkdtempSync(join(tmpdir(), "pt-install-")));
/** What the server serves, by path. */
const served = new Map<string, Buffer>();
let server: Server;
let base: string;

/**
 * A release whose pt says its version. With HANG=<step>, that step leaves $MARK and waits to be killed: `pt`, `node`, or
 * `rename<n>`, after its nth rename.
 */
function release(version: string, extra = "", says = version): string {
	const from = mkdtempSync(join(top, "release-"));
	mkdirSync(join(from, "pt/node/bin"), { recursive: true });
	const hang = (step: string) => `if [ "$HANG" = ${step} ]; then : >"$MARK"; exec sleep 60; fi`;
	writeFileSync(join(from, "pt/pt"), `#!/bin/sh\n${hang("pt")}\necho '${says}'\n`, { mode: 0o755 });
	writeFileSync(join(from, "pt/release.json"), JSON.stringify({ version }));
	writeFileSync(join(from, "pt/extra"), extra);
	writeFileSync(join(from, "pt/node/bin/node"), `#!/bin/sh\n${hang("node")}\nexec '${process.execPath}' -r '${join(top, "hook.cjs")}' "$@"\n`, { mode: 0o755 });
	const packed = join(from, "archive");
	expect(spawnSync("tar", ["-czf", packed, "-C", from, "pt"]).status).toBe(0);
	const bytes = readFileSync(packed);
	const path = from.slice(top.length);
	const { script, names } = installScript(version, bytes, `${base}${path}`);
	for (const name of names) served.set(`${path}/${name}`, bytes);
	return script;
}

let home: string;
const at = (path: string) => join(home, path);
const data = (path: string) => at(join(".local/share/pi-term", path));

type Options = { shell?: string; args?: string[]; env?: Record<string, string | undefined>; onStart?: (group: number) => void };

/** As `curl … | sh` runs it. Only what is named here is in its environment. */
async function run(script: string, { shell = "/bin/sh", args = [], env = {}, onStart }: Options = {}): Promise<{ code: number | null; out: string; err: string }> {
	// Never the real one.
	if (!home.startsWith(`${top}/`)) throw new Error("no home for the test");
	const child = spawn(shell, args.length > 0 ? ["-s", "--", ...args] : [], { env: { HOME: home, PATH: process.env.PATH, SHELL: "/bin/zsh", ...env }, cwd: top, detached: true, stdio: "pipe" });
	let [out, err] = ["", ""];
	child.stdout.on("data", (chunk) => (out += chunk));
	child.stderr.on("data", (chunk) => (err += chunk));
	child.stdin.on("error", () => {});
	child.stdin.end(script);
	onStart?.(child.pid!);
	return new Promise((done) => child.once("close", (code) => done({ code, out, err })));
}

const pt = () => spawnSync(at(".local/bin/pt"), ["--version"], { encoding: "utf8" }).stdout.trim();
const staged = () => readdirSync(data(".")).filter((name) => name.startsWith(".staging"));

beforeAll(async () => {
	writeFileSync(
		join(top, "hook.cjs"),
		`const fs = require("node:fs"); const real = fs.renameSync; let count = 0;
fs.renameSync = (...args) => { real(...args); if (process.env.HANG === "rename" + ++count) { fs.writeFileSync(process.env.MARK, ""); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0); } };\n`,
	);
	server = createServer((request, response) => {
		if (request.url!.startsWith("/slow/")) return void response.writeHead(200, { "content-length": 1000 }).write("x");
		const bytes = served.get(request.url!);
		response.writeHead(bytes === undefined ? 404 : 200).end(bytes);
	});
	await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
	base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => {
	server.closeAllConnections();
	server.close();
	rmSync(top, { recursive: true, force: true });
});
beforeEach(() => {
	home = mkdtempSync(join(top, `it's "a" $home `));
});

describe.each(shells)("in %s", (shell) => {
	it("installs, says what comes next, and changes nothing the second time", async () => {
		mkdirSync(data("browser/current"), { recursive: true });
		const script = release("0.2.0");
		const first = await run(script, { shell });
		expect(first.err).toBe("");
		expect(first).toMatchObject({ code: 0, out: expect.stringContaining("Installed pt 0.2.0.") });
		expect(first.out).toContain('last line of ~/.zshrc, then open a new terminal:\n  export PATH="$HOME/.local/bin:$PATH"');
		expect(first.out).toMatch(/pt onboard <address>.*\n.*pt login <address>/);
		expect(pt()).toBe("0.2.0");
		expect(readlinkSync(data("current"))).toBe("versions/0.2.0");
		const launcher = lstatSync(at(".local/bin/pt"));
		expect([launcher.isFile(), launcher.mode & 0o777]).toEqual([true, 0o755]);
		expect(readdirSync(data(".")).sort()).toEqual(["browser", "current", "versions"]);

		const inode = lstatSync(data("versions/0.2.0")).ino;
		const again = await run(script, { shell, env: { PATH: `${at(".local/bin")}:${process.env.PATH}` } });
		expect(again).toMatchObject({ code: 0, err: "", out: expect.stringContaining("installed already") });
		expect(again.out).not.toContain("PATH");
		expect(lstatSync(data("versions/0.2.0")).ino).toBe(inode);
		expect(readdirSync(data("versions"))).toEqual(["0.2.0"]);
	});

	it("runs nothing when the download was cut off", async () => {
		const script = release("0.2.0");
		for (let length = 0; length < script.trimEnd().length - 'main "$@"'.length + 4; length += 97) await run(script.slice(0, length), { shell });
		await run(script.slice(0, script.lastIndexOf('main "$@"') + 3), { shell });
		expect(readdirSync(home)).toEqual([]);
	}, 60_000);
});

it.each(["curl", "tar", "pt", "node", "rename1", "rename2", "rename3"])("stopped at %s, leaves what works and can run again", async (step) => {
	const tools = mkdtempSync(join(top, "tools-"));
	const mark = join(tools, "mark");
	writeFileSync(join(tools, step), `#!/bin/sh\n: >"$MARK"\nexec sleep 60\n`, { mode: 0o755 });
	const [old, script] = [release("0.1.0"), release("0.2.0")];
	const env = { HANG: step, MARK: mark, ...(["curl", "tar"].includes(step) && { PATH: `${tools}:${process.env.PATH}` }) };
	for (const signal of ["SIGINT", "SIGTERM", "SIGKILL"] as const) {
		rmSync(home, { recursive: true });
		mkdirSync(home);
		expect((await run(old)).code).toBe(0);
		rmSync(mark, { force: true });
		let group = 0;
		const running = run(script, { env, onStart: (pid) => (group = pid) });
		while (!existsSync(mark)) await new Promise((done) => setTimeout(done, 10));
		process.kill(-group, signal);
		const { code } = await running;
		expect(code, signal).toBe({ SIGINT: 130, SIGTERM: 143, SIGKILL: null }[signal]);
		if (signal !== "SIGKILL") expect(staged(), signal).toEqual([]);
		expect(pt(), signal).toBe(["rename2", "rename3"].includes(step) ? "0.2.0" : "0.1.0");
		expect((await run(script)).code, signal).toBe(0);
		expect(pt()).toBe("0.2.0");
		expect(staged()).toEqual([]);
		expect(readdirSync(data("versions")).sort()).toEqual(["0.1.0", "0.2.0"]);
		expect(readdirSync(at(".local/bin"))).toEqual(["pt"]);
	}
}, 60_000);

it("stops soon after a SIGTERM to it alone, also while it downloads", async () => {
	const script = release("0.2.0").replace(/^\turl='.*'$/m, `\turl='${base}/slow'`);
	const began = Date.now();
	const running = await run(script, { onStart: (pid) => setTimeout(() => process.kill(pid, "SIGTERM"), 1_000) });
	expect(running.code).toBe(143);
	expect(Date.now() - began).toBeLessThan(8_000);
	expect(staged()).toEqual([]);
}, 20_000);

it("several at once all end well", async () => {
	const script = release("0.2.0");
	for (let round = 0; round < 5; round++) {
		rmSync(at(".local"), { recursive: true, force: true });
		const ended = await Promise.all(Array.from({ length: 4 }, () => run(script)));
		expect(ended.map(({ code, err }) => [code, err])).toEqual(ended.map(() => [0, ""]));
		expect(pt()).toBe("0.2.0");
		expect(readdirSync(data("versions"))).toEqual(["0.2.0"]);
		expect(staged()).toEqual([]);
	}
}, 30_000);

it("installs nothing it can't check, or that doesn't run here", async () => {
	const script = release("0.2.0");
	const wrong = script.replace(/='[0-9a-f]{64}'|sum='[0-9a-f]{64}'/g, `='${"0".repeat(64)}'`);
	for (const [what, bad, why] of [
		["another file", wrong, "is not the file of this release"],
		["none there", script.replace(/^\turl='.*'$/m, `\turl='${base}/none'`), "could not download"],
		["another version", release("0.2.0", "", "0.1.9"), "it says it is 0.1.9, not 0.2.0"],
		["the template itself", TEMPLATE, "this is the template"],
	] as const) {
		const { code, err } = await run(bad);
		expect([code, err], what).toEqual([1, expect.stringContaining(why)]);
		expect(existsSync(data("current")), what).toBe(false);
		expect(existsSync(at(".local/bin/pt")), what).toBe(false);
	}
}, 30_000);

it("goes back to an older version only when told to", async () => {
	expect((await run(release("0.10.0"))).code).toBe(0);
	const older = release("0.9.0");
	expect(await run(older)).toMatchObject({ code: 1, err: expect.stringContaining("pt 0.10.0 is installed, which is newer than 0.9.0") });
	expect(pt()).toBe("0.10.0");
	expect((await run(older, { args: ["--downgrade"] })).code).toBe(0);
	expect(pt()).toBe("0.9.0");
	expect((await run(older, { args: ["--nonsense"] })).err).toContain("unknown option --nonsense");
});

it("orders versions as pt does", () => {
	const source = /^const compare = [^]*?^};$/m.exec(TEMPLATE)![0];
	const compare = new Function(`${source} return compare;`)() as (a: string, b: string) => number;
	const versions = ["0.2.0-alpha", "0.2.0-alpha.1", "0.2.0-alpha.beta", "0.2.0-beta.2", "0.2.0-beta.11", "0.2.0-rc.1", "0.2.0-RC.1", "0.2.0-1", "0.2.0-a-b", "0.2.0-a.b", "0.2.0", "0.2.0+build", "0.10.0", "1.0.0"];
	for (const a of versions) for (const b of versions) expect(Math.sign(compare(a, b)), `${a} ${b}`).toBe(Math.sign(compareVersions(parseVersion(a)!, parseVersion(b)!)));
});

it("keeps a changed copy of the same version, which may be running, and goes beside it", async () => {
	const script = release("0.2.0");
	await run(script);
	writeFileSync(data("versions/0.2.0/extra"), "changed");
	for (const says of ["had been changed", "installed already"]) {
		const { code, out, err } = await run(script);
		expect([code, out + err]).toEqual([0, expect.stringContaining(says)]);
		expect(readlinkSync(data("current"))).toBe("versions/0.2.0.2");
	}
	expect(readFileSync(data("versions/0.2.0/extra"), "utf8")).toBe("changed");
	expect(readdirSync(data("versions")).sort()).toEqual(["0.2.0", "0.2.0.2"]);
});

it("goes through no symlink, and over no program that isn't pt's", async () => {
	const script = release("0.2.0");
	const elsewhere = mkdtempSync(join(top, "elsewhere-"));
	for (const folder of [".local", ".local/share", ".local/share/pi-term", ".local/share/pi-term/versions", ".local/bin"]) {
		rmSync(at(".local"), { recursive: true, force: true });
		mkdirSync(dirname(at(folder)), { recursive: true });
		symlinkSync(elsewhere, at(folder));
		expect(await run(script), folder).toMatchObject({ code: 1, err: expect.stringContaining(`${at(folder)} is a symlink`) });
	}
	expect(readdirSync(elsewhere)).toEqual([]);

	rmSync(at(".local"), { recursive: true });
	mkdirSync(at(".local/bin"), { recursive: true });
	writeFileSync(at(".local/bin/pt"), "#!/bin/sh\necho mine\n", { mode: 0o755 });
	expect(await run(script)).toMatchObject({ code: 1, err: expect.stringContaining("is another program: move it away") });
	expect(pt()).toBe("mine");
	rmSync(at(".local/bin/pt"));
	symlinkSync(process.execPath, at(".local/bin/pt"));
	expect((await run(script)).code).toBe(1);
	expect(existsSync(data("current"))).toBe(false);
});

it("lets nobody else write there, whatever the umask", async () => {
	mkdirSync(data("versions"), { recursive: true });
	chmodSync(data("."), 0o777);
	await run(`umask 000\n${release("0.2.0")}`);
	for (const path of [data("."), data("versions"), data("versions/0.2.0"), data("versions/0.2.0/pt"), at(".local/bin"), at(".local/bin/pt")]) expect(lstatSync(path).mode & 0o022, path).toBe(0);
	await run(`umask 077\n${release("0.3.0")}`);
	expect(lstatSync(at(".local/bin/pt")).mode & 0o777).toBe(0o755);
});

it("refuses a HOME that is none", async () => {
	const script = release("0.2.0");
	for (const [HOME, why] of [[undefined, "HOME is not set"], ["", "HOME is not set"], ["relative", "not a folder of yours"], [join(top, "gone"), "HOME is not a folder"], [`${home}\nx`, "line break"]] as const) {
		expect(await run(script, { env: { HOME } }), String(HOME)).toMatchObject({ code: 1, err: expect.stringContaining(why) });
	}
});

it("says which tool is missing", async () => {
	const script = release("0.2.0");
	const need = { "curl or wget": ["curl", "wget"], "sha256sum or shasum": ["sha256sum", "shasum"], tar: ["tar"], gzip: ["gzip"] };
	const all = ["uname", "sysctl", "id", "grep", "ldd", "mkdir", "chmod", "rm", "cat", ...Object.values(need).flat()];
	for (const [what, without] of Object.entries(need)) {
		const tools = mkdtempSync(join(top, "tools-"));
		for (const tool of all.filter((each) => !without.includes(each))) {
			const path = [...(process.env.PATH ?? "").split(":"), "/usr/sbin"].map((folder) => join(folder, tool)).find((each) => existsSync(each));
			if (path !== undefined) symlinkSync(path, join(tools, tool));
		}
		expect(await run(script, { env: { PATH: tools } }), what).toMatchObject({ code: 1, err: expect.stringContaining(`it needs ${what}: install`) });
	}
});

/** Machines this one isn't, as their `uname` and the like have them. */
it("refuses a machine it has nothing for, and root", async () => {
	const script = release("0.2.0");
	const on = async (tools: Record<string, string>) => {
		const folder = mkdtempSync(join(top, "tools-"));
		for (const [name, body] of Object.entries(tools)) writeFileSync(join(folder, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
		return (await run(script, { env: { PATH: `${folder}:${process.env.PATH}` } })).err;
	};
	const uname = (system: string, machine: string) => `[ "$1" = -s ] && echo ${system} || echo ${machine}`;
	expect(await on({ uname: uname("Darwin", "x86_64"), sysctl: "exit 1" })).toContain("Intel chip");
	expect(await on({ uname: uname("Linux", "armv7l") })).toContain("none for this processor (armv7l)");
	expect(await on({ uname: uname("Linux", "x86_64"), ldd: "echo 'musl libc (x86_64)' >&2; exit 1" })).toContain("glibc");
	expect(await on({ uname: uname("FreeBSD", "amd64") })).toContain("not FreeBSD");
	expect(await on({ id: "echo 0" })).toContain("without sudo");
	expect(readdirSync(home)).toEqual([]);
	// A shell under Rosetta.
	if (process.platform === "darwin") expect(await on({ uname: uname("Darwin", "x86_64") })).toBe("");
});

it("names the line that puts pt on the PATH, for the user's shell, and the pt that comes first", async () => {
	const script = release("0.2.0");
	const others = mkdtempSync(join(top, "tools-"));
	writeFileSync(join(others, "pt"), "#!/bin/sh\n", { mode: 0o755 });
	const mac = process.platform === "darwin";
	for (const [SHELL, file, line] of [
		["/bin/bash", mac ? "~/.bash_profile" : "~/.bashrc", 'export PATH="$HOME/.local/bin:$PATH"'],
		["/usr/bin/fish", "~/.config/fish/config.fish", "fish_add_path --move ~/.local/bin"],
		["", "your shell's startup file", 'export PATH="$HOME/.local/bin:$PATH"'],
	]) {
		const { out } = await run(script, { env: { SHELL, PATH: `${others}:${process.env.PATH}:${at(".local/bin")}` } });
		expect(out).toContain(`Another pt comes first on your PATH: ${others}/pt. Make this the last line of ${file}, then open a new terminal:\n  ${line}\n`);
	}
	expect(readdirSync(home)).toEqual([".local"]);
});

it("says when a runner goes on with the version it started with", async () => {
	const file = process.platform === "darwin" ? "Library/LaunchAgents/com.pi-term.runner.plist" : ".config/systemd/user/pi-term-runner.service";
	mkdirSync(dirname(at(file)), { recursive: true });
	writeFileSync(at(file), `${data("current/pt")} runtime\n`);
	expect((await run(release("0.2.0"))).out).toContain("pt runtime restart");
	const script = release("0.3.0");
	await run(script);
	expect((await run(script)).out).not.toContain("pt runtime restart");
});

it("never runs as root in these tests", () => expect(userInfo().uid).not.toBe(0));
