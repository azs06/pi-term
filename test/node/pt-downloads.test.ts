/** What pt downloads after it is installed (cli/browser.ts, cli/sandbox-tools.ts), from files made here: nothing is asked of the network. */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { browserBuild, type Build, installBrowser, removeBrowser } from "../../cli/browser.ts";
import { download } from "../../cli/download.ts";
import { parseDownloads, setUpDownloads } from "../../cli/runtime.ts";
import { addTools, type Machine, setUpSandbox } from "../../cli/sandbox-tools.ts";
import type { Host } from "../../cli/service.ts";
import { sandboxChoice } from "../../runner/root.ts";
import { assetName, sandboxToolsManifest, type SandboxToolsManifest } from "../../runner/sandbox-tools.ts";

let home: string;
let said: string[];
beforeEach(() => {
	home = realpathSync(mkdtempSync(join(tmpdir(), "pt-dl-")));
	mkdirSync(state(), { recursive: true });
	said = [];
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

const state = (file = "") => join(home, ".config/pi-term", file);
const data = (path = "") => join(home, ".local/share/pi-term", path);
const sha256 = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");
const host = (os: "darwin" | "linux", env: Record<string, string> = {}): Host => ({
	platform: { os },
	home,
	env,
	uid: 501,
	user: "someone",
	say: (line) => void said.push(line),
	run: () => Promise.reject(new Error("nothing here asks the service manager")),
	sleep: async () => {},
});

describe("a download", () => {
	it("is kept only when it is the pinned file, whole", async () => {
		const server = createServer((request, response) => {
			if (request.url === "/cut") {
				response.writeHead(200, { "content-length": "100" }).write("half");
				return void setTimeout(() => response.destroy(), 50);
			}
			response.writeHead(request.url === "/file" ? 200 : 404).end("the file");
		});
		await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
		try {
			const at = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
			const to = join(home, "got");
			const good = createHash("sha256").update("the file").digest("hex");
			for (const [path, pin, words] of [
				["/file", "0".repeat(64), "not the pinned file"],
				["/none", good, "HTTP 404"],
				["/cut", good, "could not download"],
			] as const) {
				await expect(download({}, at + path, to, pin)).rejects.toThrow(words);
				expect(existsSync(to)).toBe(false);
			}
			await expect(download({ signal: AbortSignal.abort() }, `${at}/file`, to, good)).rejects.toThrow(/^interrupted$/);
			await download({}, `${at}/file`, to, good);
			expect(readFileSync(to, "utf8")).toBe("the file");
			// Never into a file, or through a link, that is there already.
			await expect(download({}, `${at}/file`, to, good)).rejects.toThrow();
		} finally {
			server.close();
		}
	});
});

it("pins the browser build install.sh does", () => {
	const script = readFileSync(join(import.meta.dirname, "../../runner/install.sh"), "utf8");
	for (const arch of ["arm64", "x64"]) expect(browserBuild(arch).version).toBe(/^BROWSER_BUILD="?([\d.]+)"?$/m.exec(script)![1]);
});

// ditto, which unpacks it, is macOS's.
describe.runIf(process.platform === "darwin")("pt runtime browser", () => {
	/** A zip of a browser that only says its version, or fails. */
	function build(version: string, script = `echo "Headless ${version}"`): Build {
		const inside = "chrome-headless-shell-mac-arm64";
		const made = mkdtempSync(join(home, "zip-"));
		mkdirSync(join(made, inside));
		writeFileSync(join(made, inside, "chrome-headless-shell"), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
		execFileSync("/usr/bin/ditto", ["-c", "-k", "--keepParent", join(made, inside), join(made, "b.zip")]);
		return { version, folder: `mac_arm-${version}`, inside, url: join(made, "b.zip"), sha256: sha256(join(made, "b.zip")) };
	}
	let mac: Host;
	beforeEach(() => void (mac = host("darwin")));
	const answer = () => readFileSync(state("screenshot-browser"), "utf8").trim();
	const works = () => execFileSync(data("browser/current/chrome-headless-shell"), { encoding: "utf8" }).trim();

	it("installs it, keeps one that runs, mends one that doesn't, and leaves the one in use when the new one fails", async () => {
		const one = build("1.0");
		expect(await installBrowser(mac, state(), one)).toBe(true);
		expect(readlinkSync(data("browser/current"))).toBe("chrome-headless-shell/mac_arm-1.0/chrome-headless-shell-mac-arm64");
		expect([works(), answer()]).toEqual(["Headless 1.0", "yes"]);
		expect(await installBrowser(mac, state(), { ...one, url: "/nowhere" })).toBe(false);

		for (const bad of [{ ...build("2.0"), sha256: "0".repeat(64) }, build("2.0", "exit 1"), { ...build("2.0"), url: "/nowhere" }]) {
			await expect(installBrowser(mac, state(), bad)).rejects.toThrow();
			expect(works()).toBe("Headless 1.0");
			expect(readdirSync(data("browser")).sort()).toEqual(["chrome-headless-shell", "current"]);
		}
		writeFileSync(data("browser/current/chrome-headless-shell"), "#!/bin/sh\nexit 1\n");
		expect(await installBrowser(mac, state(), one)).toBe(true);
		expect(works()).toBe("Headless 1.0");
		expect(await installBrowser(mac, state(), build("2.0"))).toBe(true);
		expect(works()).toBe("Headless 2.0");
		expect(readdirSync(data("browser/chrome-headless-shell"))).toEqual(["mac_arm-2.0"]);

		removeBrowser(mac, state());
		expect([existsSync(data("browser")), answer()]).toEqual([false, "no"]);
	});

	it("goes through no symlink, and removes one rather than what it leads to", async () => {
		mkdirSync(join(home, "elsewhere"));
		writeFileSync(join(home, "elsewhere/mine"), "");
		mkdirSync(data(), { recursive: true });
		symlinkSync(join(home, "elsewhere"), data("browser"));
		await expect(installBrowser(mac, state(), build("1.0"))).rejects.toThrow(/symlink/);
		removeBrowser(mac, state());
		expect(readdirSync(join(home, "elsewhere"))).toEqual(["mine"]);
		expect(existsSync(data("browser"))).toBe(false);
	});
});

describe("pt runtime sandbox", () => {
	/** A folder that stands in for the release's downloads, and the manifest that pins what is in it. */
	function pinned(): { env: Record<string, string>; manifest: SandboxToolsManifest } {
		const folder = mkdtempSync(join(home, "from-"));
		const manifest = structuredClone(sandboxToolsManifest()) as any;
		for (const name of ["bwrap", "pasta"] as const) {
			const file = join(folder, assetName(name, "x86_64"));
			writeFileSync(file, `the ${name}`);
			manifest.tools[name].binaries.x86_64.sha256 = sha256(file);
		}
		writeFileSync(join(folder, manifest.deb.file), "the package");
		manifest.deb.sha256 = sha256(join(folder, manifest.deb.file));
		return { env: { PI_TERM_SANDBOX_TOOLS_URL: folder }, manifest };
	}
	const folder = (manifest: SandboxToolsManifest) => data(`sandbox-tools/${manifest.version}`);
	/** Works once pi-term's tools are there, as where the system has none. */
	const machine = (manifest: SandboxToolsManifest, over: Partial<Machine> = {}): Machine => ({
		manifest,
		arch: "x64",
		restricted: false,
		apt: true,
		probe: () => (existsSync(join(folder(manifest), "pasta")) ? ["bwrap=/b", "bwrap_from=bundled", "pasta=/p", "pasta_from=bundled"] : ["bwrap_error=not installed"]),
		...over,
	});

	it("downloads pi-term's tools where the system's don't work, into folders no one else can write", async () => {
		const { env, manifest } = pinned();
		mkdirSync(data("sandbox-tools/old"), { recursive: true });
		chmodSync(data(), 0o777);
		const linux = host("linux", env);
		expect(await setUpSandbox(linux, state(), undefined, undefined, machine(manifest))).toEqual({ changed: true });
		expect(readdirSync(data("sandbox-tools"))).toEqual([manifest.version]);
		expect(readFileSync(join(folder(manifest), "bwrap"), "utf8")).toBe("the bwrap");
		for (const path of [data(), data("sandbox-tools"), folder(manifest), join(folder(manifest), "pasta")]) expect(statSync(path).mode & 0o777).toBe(0o755);
		expect(said.join("\n")).toContain("Sandbox: bubblewrap /b (pi-term's).");
		// There and whole: nothing to do. Changed: mended.
		expect(await setUpSandbox(linux, state(), "bundled", undefined, machine(manifest))).toEqual({ changed: true });
		expect(await setUpSandbox(linux, state(), undefined, undefined, machine(manifest))).toEqual({ changed: false });
		writeFileSync(join(folder(manifest), "bwrap"), "another");
		expect(await setUpSandbox(linux, state(), undefined, undefined, machine(manifest))).toEqual({ changed: true });
		expect(readFileSync(join(folder(manifest), "bwrap"), "utf8")).toBe("the bwrap");
		// The system's from now on, and kept so.
		const answer = machine(manifest, { probe: () => ["bwrap_error=not installed"] });
		expect((await setUpSandbox(linux, state(), "system", undefined, answer)).problem).toContain("sudo apt install bubblewrap");
		expect(existsSync(data("sandbox-tools"))).toBe(false);
		expect((await setUpSandbox(linux, state(), undefined, undefined, answer)).changed).toBe(false);
		expect(readFileSync(state("sandbox-tools"), "utf8")).toBe("system\n");
	});

	it("has the tools of a new pt beside the old ones, which it may go back to", async () => {
		const { env, manifest } = pinned();
		const linux = host("linux", env);
		// The system's are used.
		await addTools(linux, state(), machine(manifest));
		expect(existsSync(data("sandbox-tools"))).toBe(false);
		mkdirSync(data("sandbox-tools/old"), { recursive: true });
		const before = readdirSync(state());
		await addTools(linux, state(), machine(manifest));
		expect(readdirSync(data("sandbox-tools")).sort()).toEqual([manifest.version, "old"].sort());
		expect(readFileSync(join(folder(manifest), "pasta"), "utf8")).toBe("the pasta");
		// One that a killed download left half done.
		rmSync(join(folder(manifest), "pasta"));
		await addTools(linux, state(), machine(manifest));
		expect(readFileSync(join(folder(manifest), "pasta"), "utf8")).toBe("the pasta");
		// The runner that is up isn't told: these aren't its.
		expect(readdirSync(state())).toEqual(before);
	});

	it("comes back with install after uninstall removed it", async () => {
		const { env, manifest } = pinned();
		await setUpDownloads(host("linux", env), state(), undefined, machine(manifest));
		expect(readFileSync(join(folder(manifest), "bwrap"), "utf8")).toBe("the bwrap");
	});

	it("gives one way out, once, where the runner's reason has it already", async () => {
		const reason = `bubblewrap is not installed: run ${sandboxChoice("auto")}, which downloads pi-term's`;
		const { problem } = await setUpSandbox(host("linux"), state(), "system", undefined, machine(sandboxToolsManifest(), { probe: () => [`bwrap_error=${reason}`] }));
		expect(problem).toBe(`no bubblewrap here works (${reason}).`);
	});

	it("runs nothing that isn't the pinned file, and says so", async () => {
		const { env, manifest } = pinned();
		writeFileSync(join(env.PI_TERM_SANDBOX_TOOLS_URL!, assetName("bwrap", "x86_64")), "another");
		const { problem } = await setUpSandbox(host("linux", env), state(), undefined, undefined, machine(manifest));
		expect(problem).toMatch(/^no bubblewrap here works \(not installed\)\.\npi-term's copy is not there: .*not the pinned file.*To try again: pt runtime sandbox$/);
		expect(readdirSync(folder(manifest))).toEqual([]);
	});

	it("where AppArmor restricts them, prints the package's sudo command, which checks what it installs", async () => {
		const { env, manifest } = pinned();
		const restricted = machine(manifest, { restricted: true, probe: () => ["bwrap_error=denied"] });
		const { problem } = await setUpSandbox(host("linux", env), state(), undefined, undefined, restricted);
		// The package alone: no tools that couldn't run.
		expect(readdirSync(data("sandbox-tools"))).toEqual([manifest.deb.file]);
		expect(problem).toMatch(/\n {2}sudo sh -c '/);
		expect(problem).toContain(manifest.deb.sha256);
		// The command, with sudo and apt played: it installs the file it checked, and nothing once that has changed.
		const stubs = join(home, "stubs");
		mkdirSync(stubs);
		writeFileSync(join(stubs, "sudo"), `#!/bin/sh\nexec "$@"\n`, { mode: 0o755 });
		writeFileSync(join(stubs, "apt"), `#!/bin/sh\ncat "$2" > "${home}/installed"\n`, { mode: 0o755 });
		writeFileSync(join(stubs, "sha256sum"), `#!/bin/sh\nexec /usr/bin/shasum -a 256 "$@"\n`, { mode: 0o755 });
		if (process.platform === "linux") rmSync(join(stubs, "sha256sum"));
		const command = problem!.split("\n  ")[1]!;
		const install = () => execFileSync("/bin/sh", ["-c", command], { env: { PATH: `${stubs}:/usr/bin:/bin` }, stdio: "pipe" });
		install();
		expect(readFileSync(join(home, "installed"), "utf8")).toBe("the package");
		rmSync(join(home, "installed"));
		writeFileSync(join(data("sandbox-tools"), manifest.deb.file), "another package");
		expect(install).toThrow();
		expect(existsSync(join(home, "installed"))).toBe(false);
		expect((await setUpSandbox(host("linux", env), state(), undefined, undefined, { ...restricted, apt: false })).problem).toContain("Give the system's bwrap and pasta profiles");
	});
});

it("each is for its own system, and takes only its own words", async () => {
	for (const [command, args] of [["browser", []], ["browser", ["what"]], ["sandbox", ["install"]], ["sandbox", ["auto", "x"]]] as const) expect(() => parseDownloads(command, args)).toThrow("usage: pt runtime");
	await expect(parseDownloads("browser", ["install"])!(host("linux"), state())).rejects.toThrow("for macOS");
	await expect(parseDownloads("sandbox", [])!(host("darwin"), state())).rejects.toThrow("for Linux and WSL");
	expect(parseDownloads("install", [])).toBeUndefined();
});
