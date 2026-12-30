import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { RUNNER_BROWSER_DIR } from "../src/runner/protocol.ts";

// The folders these tests make stand in for root's (`findProgram`) and the runner's own, which no one else may write:
// under a umask of 002 (Ubuntu's, for a user private group) they would be group-writable, and refused.
process.umask(0o022);

/**
 * install.sh's screenshot-browser choice, run for real in a throwaway home folder. `launchctl` and `npm` are stubs
 * earlier on PATH: launchd is per user, not per home folder, so the real one would restart this Mac's runner, and the
 * installer `npm ci` puts in place is a stand-in that downloads nothing.
 */
const INSTALL = join(import.meta.dirname, "install.sh");
const INSTALLER = join(import.meta.dirname, "browser-installer");
/** The Chrome build install.sh pins. */
const BUILD = /^BROWSER_BUILD=(\S+)$/m.exec(readFileSync(INSTALL, "utf8"))?.[1] ?? "";
/** What the printed .deb command runs as root (install.sh's ROOT_INSTALL). */
const ROOT_INSTALL = /^\tROOT_INSTALL='(.*)'$/m.exec(readFileSync(INSTALL, "utf8"))?.[1] ?? "";

/**
 * Where the throwaway home folders go: not in /tmp where there is a /var/tmp, as the runner never takes a program from
 * a temp dir (the access config's `scratch`), and the stubs here stand in for the machine's own.
 */
const HOMES = existsSync("/var/tmp") ? "/var/tmp" : tmpdir();

let home: string;
let stubs: string;
let env: NodeJS.ProcessEnv;

beforeEach(() => {
	home = mkdtempSync(join(HOMES, "pi-term-install-"));
	stubs = join(home, "stubs");
	mkdirSync(stubs);
	mkdirSync(join(home, ".config/pi-term"), { recursive: true });
	writeFileSync(join(home, ".config/pi-term/runner-token"), "token\n");
	// The Mac path by default, whatever this machine is (CI runs on Linux); STUB_OS=Linux for the systemd one.
	stub("uname", `[ "$1" = -m ] && { echo "\${STUB_ARCH:-x86_64}"; exit 0; }; echo "\${STUB_OS:-Darwin}"`);
	// `print` fails, as for a runner that is not loaded, so the script doesn't wait for one to stop.
	stub("launchctl", `echo "$*" >> "$HOME/launchctl.log"; [ "$1" = print ] && exit 1; exit 0`);
	// Like `npm ci`, from the lock file in the folder it runs in: puts the installer's command in node_modules/.bin.
	stub(
		"npm",
		`echo "$*" >> "$HOME/npm.log"
[ "$1" = ci ] && [ -s package-lock.json ] || exit 1
cp package-lock.json "$HOME/npm-ci.lock"
mkdir -p node_modules/.bin && ln -s "${join(stubs, "browsers")}" node_modules/.bin/browsers`,
	);
	// Like @puppeteer/browsers: installs the build asked for under --path and prints "<browser>@<build> <binary>"; with
	// that build's folder already there, prints its binary, or fails as it does when the binary is missing. STUB_BREAK
	// makes a download end partway (the folder left with no binary), or with a binary that doesn't run.
	stub(
		"browsers",
		`echo "$*" >> "$HOME/download.log"
[ -n "\${STUB_FAIL:-}" ] && { echo "network down" >&2; exit 1; }
build="\${2#chrome-headless-shell@}"
while [ "$#" -gt 0 ]; do [ "$1" = --path ] && root="$2"; shift; done
dir="$root/chrome-headless-shell/mac_arm-$build/chrome-headless-shell-mac-arm64"
exe="$dir/chrome-headless-shell"
if [ -d "$root/chrome-headless-shell/mac_arm-$build" ]; then
	[ -x "$exe" ] || { echo "IncompleteInstallationError: the browser folder exists but the executable is missing" >&2; exit 1; }
else
	mkdir -p "$dir"
	[ -n "\${STUB_SLOW:-}" ] && { touch "$HOME/downloading"; sleep 20; }
	case "\${STUB_BREAK:-}" in
		partial) echo partial > "$dir/ABOUT"; echo "extraction failed" >&2; exit 1 ;;
		dead) printf '#!/bin/sh\\nexit 1\\n' > "$exe" ;;
		*) printf '#!/bin/sh\\necho "Google Chrome for Testing %s"\\n' "$build" > "$exe" ;;
	esac
	chmod +x "$exe"
fi
echo "chrome-headless-shell@$build $exe"`,
	);
	env = { HOME: home, PI_TERM_URL: "https://pi.example.com", PATH: `${stubs}:${dirname(process.execPath)}:/usr/bin:/bin` };
	for (const name of ["launchctl", "uname"]) {
		const found = spawnSync("bash", ["-c", `command -v ${name}`], { env, encoding: "utf8" }).stdout.trim();
		if (found !== join(stubs, name)) throw new Error(`${name} is not the stub (${found}); refusing to run install.sh`);
	}
});

afterEach(() => {
	rmSync(home, { recursive: true, force: true });
});

function stub(name: string, body: string) {
	writeFileSync(join(stubs, name), `#!/bin/bash\n${body}\n`);
	chmodSync(join(stubs, name), 0o755);
}

/**
 * install.sh as a checkout pinning another Chrome build would have it: a copy in a repo of its own (the installer's
 * files beside it), for what happens when the pin moves.
 */
function pinned(build: string): string {
	const runner = join(home, `repo-${build}/runner`);
	mkdirSync(join(runner, "browser-installer"), { recursive: true });
	writeFileSync(join(runner, "install.sh"), readFileSync(INSTALL, "utf8").replace(/^BROWSER_BUILD=\S+$/m, `BROWSER_BUILD=${build}`));
	for (const file of ["package.json", "package-lock.json"]) writeFileSync(join(runner, "browser-installer", file), readFileSync(join(INSTALLER, file)));
	return join(runner, "install.sh");
}

/** Runs install.sh (or a `pinned` copy) with no terminal (stdin is /dev/null). */
function install(args: string[] = [], extra: NodeJS.ProcessEnv = {}, script = INSTALL) {
	const ran = spawnSync("bash", [script, ...args], { env: { ...env, ...extra }, stdio: ["ignore", "pipe", "pipe"], encoding: "utf8", timeout: 20_000 });
	return { code: ran.status, output: ran.stdout + ran.stderr };
}

/**
 * install.sh's runner/sandbox-probe.ts, in a `reporting` repo: the runner's own choice of copies (the real
 * `sandboxReport`, from copies of the runner's files there, so it reads that repo's manifest), with stand-ins for the
 * probes: a copy works when it exits 0, else its error output says why not. This user's files stand in for root's,
 * which are all the runner takes from the machine (`findProgram`).
 */
const FAKE_PROBE = `import { spawnSync } from "node:child_process";
import { sandboxReport } from "./probe-lib.ts";
const run = (path) => {
	const ran = spawnSync(path, [], { encoding: "utf8" });
	return ran.status === 0 ? { ok: true } : { ok: false, reason: (ran.stderr || ran.stdout || "").trim() || \`exit code \${ran.status}\` };
};
const runners = {
	bwrap: (bwrap) => run(bwrap),
	pasta: (_bwrap, pasta) => {
		const ran = run(pasta);
		return ran.ok ? { ok: true, pasta, before: [], loopback: [], through: [] } : ran;
	},
};
console.log(sandboxReport(process.argv[2], { run: runners, owners: [process.getuid(), 0] }).join("\\n"));
`;

/**
 * install.sh in a repo of its own (`repo`, under the home folder) whose runner/install-report.ts prints `report`, or
 * runs `script` instead: the real one tells what this machine is, and is tested on its own (platform.test.ts describes
 * the machines there). Its runner/sandbox-probe.ts is `FAKE_PROBE`.
 */
function reporting(report: string[], { repo = "repo", script, manifest }: { repo?: string; script?: string; manifest?: string } = {}): string {
	const root = join(home, repo);
	const runner = join(root, "runner");
	mkdirSync(join(root, "src/runner"), { recursive: true });
	mkdirSync(runner, { recursive: true });
	writeFileSync(join(root, "package.json"), `{ "type": "module" }\n`);
	writeFileSync(join(runner, "install.sh"), readFileSync(INSTALL, "utf8"));
	writeFileSync(join(runner, "install-report.ts"), script ?? `console.log(${JSON.stringify(report.join("\n"))});\n`);
	writeFileSync(join(runner, "sandbox-tools.json"), manifest ?? readFileSync(join(import.meta.dirname, "sandbox-tools.json"), "utf8"));
	for (const file of ["access.ts", "root.ts", "sandbox-tools.ts", "platform.ts", "seccomp.ts", "git-guard.ts", "git-planted.ts"]) writeFileSync(join(runner, file), readFileSync(join(import.meta.dirname, file)));
	writeFileSync(join(runner, "probe-lib.ts"), readFileSync(join(import.meta.dirname, "sandbox-report.ts")));
	writeFileSync(join(root, "src/runner/protocol.ts"), readFileSync(join(import.meta.dirname, "../src/runner/protocol.ts")));
	writeFileSync(join(runner, "sandbox-probe.ts"), FAKE_PROBE);
	return join(runner, "install.sh");
}

const browser = () => join(home, RUNNER_BROWSER_DIR);
const choice = () => {
	try {
		return readFileSync(join(home, ".config/pi-term/screenshot-browser"), "utf8").trim();
	} catch {
		return undefined;
	}
};
const log = (name: string) => (existsSync(join(home, name)) ? readFileSync(join(home, name), "utf8").trim().split("\n") : []);
const downloads = () => log("download.log").length;
/** Where `current` leads, and whether the browser there runs. */
const current = () => {
	const link = readlinkSync(join(browser(), "current"));
	const ran = spawnSync(join(browser(), "current/chrome-headless-shell"), ["--version"], { encoding: "utf8" });
	return { link, runs: ran.status === 0 };
};
const using = (build: string) => ({ link: `chrome-headless-shell/mac_arm-${build}/chrome-headless-shell-mac-arm64`, runs: true });
/** What is in the browser's folder, dot entries (staging) included. */
const entries = () => readdirSync(browser()).sort();
const versions = () => readdirSync(join(browser(), "chrome-headless-shell")).sort();

describe("install.sh's screenshot browser", () => {
	it("keeps the folder name the screenshot tool and the sandbox use", () => {
		expect(readFileSync(INSTALL, "utf8")).toContain(`BROWSER_DIR="$HOME/${RUNNER_BROWSER_DIR}"`);
	});

	it("with no terminal and no answer kept, skips it, says how to add it, and keeps no answer", () => {
		const ran = install();
		expect(ran.code).toBe(0);
		expect(ran.output).toContain("install.sh --browser");
		expect(ran.output).toContain("installed com.pi-term.runner");
		expect(downloads()).toBe(0);
		expect(choice()).toBeUndefined();
		expect(existsSync(browser())).toBe(false);
	});

	it("pins the Chrome build, and the installer and everything it needs in a version 3 lock file with their hashes", () => {
		expect(BUILD).toMatch(/^\d+\.\d+\.\d+\.\d+$/);
		const manifest = JSON.parse(readFileSync(join(INSTALLER, "package.json"), "utf8"));
		expect(manifest.dependencies).toEqual({ "@puppeteer/browsers": expect.stringMatching(/^\d+\.\d+\.\d+$/) });
		const lock = JSON.parse(readFileSync(join(INSTALLER, "package-lock.json"), "utf8"));
		expect(lock.lockfileVersion).toBe(3);
		expect(lock.packages[""].dependencies).toEqual(manifest.dependencies);
		expect(lock.packages["node_modules/@puppeteer/browsers"].version).toBe(manifest.dependencies["@puppeteer/browsers"]);
		const locked = Object.entries(lock.packages as Record<string, { resolved?: string; integrity?: string }>).filter(([path]) => path !== "");
		expect(locked.length).toBeGreaterThan(1);
		for (const [path, entry] of locked) {
			expect({ path, resolved: entry.resolved?.startsWith("https://registry.npmjs.org/"), integrity: entry.integrity?.startsWith("sha512-") }).toEqual({ path, resolved: true, integrity: true });
		}
	});

	it("--browser installs the pinned build with the locked installer, and points current at it; a re-run keeps it", () => {
		const ran = install(["--browser"]);
		expect(ran.code).toBe(0);
		expect(ran.output).toContain(`screenshot browser ready: Google Chrome for Testing ${BUILD}`);
		expect(choice()).toBe("yes");
		expect(log("npm.log")).toEqual(["ci --ignore-scripts --no-audit --no-fund --loglevel=error"]);
		expect(readFileSync(join(home, "npm-ci.lock"), "utf8")).toBe(readFileSync(join(INSTALLER, "package-lock.json"), "utf8"));
		expect(log("download.log")).toEqual([expect.stringMatching(new RegExp(`^install chrome-headless-shell@${BUILD.replaceAll(".", "\\.")} --path ${realpathSync(browser())}/\\.staging\\.\\w+/download$`))]);
		expect(current()).toEqual(using(BUILD));
		expect(entries()).toEqual(["chrome-headless-shell", "current"]);
		// Already there and working: nothing to download.
		expect(install().output).toContain(`screenshot browser ready: Google Chrome for Testing ${BUILD}`);
		expect(downloads()).toBe(1);
		// The runner is installed after the browser, so it kept serving during the download.
		expect(readFileSync(join(home, "launchctl.log"), "utf8")).toContain("bootstrap");
	});

	it("a new pin downloads that build, switches current to it, and removes the old one", () => {
		install(["--browser"], {}, pinned("150.0.1.1"));
		const ran = install([], {}, pinned("151.0.2.2"));
		expect(ran.output).toContain("screenshot browser ready: Google Chrome for Testing 151.0.2.2");
		expect(downloads()).toBe(2);
		expect(current()).toEqual(using("151.0.2.2"));
		expect(versions()).toEqual(["mac_arm-151.0.2.2"]);
		expect(entries()).toEqual(["chrome-headless-shell", "current"]);
	});

	it("a failed download warns, keeps the version it had, and still installs the runner", () => {
		install(["--browser"], {}, pinned("150.0.1.1"));
		const ran = install([], { STUB_FAIL: "1" }, pinned("151.0.2.2"));
		expect(ran.code).toBe(0);
		expect(ran.output).toContain("warning: could not install the screenshot browser");
		expect(ran.output).toContain("installed com.pi-term.runner");
		expect(current()).toEqual(using("150.0.1.1"));
		expect(entries()).toEqual(["chrome-headless-shell", "current"]);
		expect(choice()).toBe("yes");
	});

	it("a download that ends partway leaves nothing behind, keeps the version in use, and the next run succeeds", () => {
		install(["--browser"], {}, pinned("150.0.1.1"));
		const ran = install([], { STUB_BREAK: "partial" }, pinned("151.0.2.2"));
		expect(ran.output).toContain("warning: could not install the screenshot browser");
		expect(current()).toEqual(using("150.0.1.1"));
		expect(versions()).toEqual(["mac_arm-150.0.1.1"]);
		expect(entries()).toEqual(["chrome-headless-shell", "current"]);
		expect(install([], {}, pinned("151.0.2.2")).output).toContain("screenshot browser ready: Google Chrome for Testing 151.0.2.2");
		expect(current()).toEqual(using("151.0.2.2"));
	});

	it("a download whose browser doesn't run is not used, and the next run succeeds", () => {
		install(["--browser"], {}, pinned("150.0.1.1"));
		const ran = install([], { STUB_BREAK: "dead" }, pinned("151.0.2.2"));
		expect(ran.output).toContain("the downloaded browser does not run");
		expect(ran.output).toContain("warning: could not install the screenshot browser");
		expect(current()).toEqual(using("150.0.1.1"));
		expect(versions()).toEqual(["mac_arm-150.0.1.1"]);
		expect(install([], {}, pinned("151.0.2.2")).output).toContain("screenshot browser ready: Google Chrome for Testing 151.0.2.2");
		expect(current()).toEqual(using("151.0.2.2"));
	});

	it("replaces a broken copy of the pinned build, whether in use or left by an earlier run", () => {
		install(["--browser"], {}, pinned("150.0.1.1"));
		// Left by an interrupted run of an older install.sh, which downloaded straight into the folder.
		mkdirSync(join(browser(), "chrome-headless-shell/mac_arm-151.0.2.2/chrome-headless-shell-mac-arm64"), { recursive: true });
		expect(install([], {}, pinned("151.0.2.2")).output).toContain("screenshot browser ready: Google Chrome for Testing 151.0.2.2");
		expect(current()).toEqual(using("151.0.2.2"));
		// The one in use stops running: the next run downloads it again.
		writeFileSync(join(browser(), "current/chrome-headless-shell"), "#!/bin/sh\nexit 1\n");
		expect(install([], {}, pinned("151.0.2.2")).output).toContain("screenshot browser ready: Google Chrome for Testing 151.0.2.2");
		expect(current()).toEqual(using("151.0.2.2"));
		expect(downloads()).toBe(3);
		expect(entries()).toEqual(["chrome-headless-shell", "current"]);
	});

	it("an interrupt during the download deletes it and keeps the version in use; a kill's leftovers go next run", async () => {
		install(["--browser"], {}, pinned("150.0.1.1"));
		// Its own process group, interrupted as Ctrl-C would: every process in it.
		const child = spawn("bash", [pinned("151.0.2.2")], { env: { ...env, STUB_SLOW: "1" }, detached: true, stdio: "ignore" });
		for (let waited = 0; !existsSync(join(home, "downloading")) && waited < 10_000; waited += 50) await new Promise((r) => setTimeout(r, 50));
		expect(entries().filter((entry) => entry.startsWith(".staging."))).toHaveLength(1);
		process.kill(-child.pid!, "SIGINT");
		const code = await new Promise((resolve) => child.on("exit", (status, signal) => resolve(status ?? signal)));
		expect(code).toBe(130);
		expect(entries()).toEqual(["chrome-headless-shell", "current"]);
		expect(current()).toEqual(using("150.0.1.1"));
		mkdirSync(join(browser(), ".staging.killed/download"), { recursive: true });
		install([], {}, pinned("150.0.1.1"));
		expect(entries()).toEqual(["chrome-headless-shell", "current"]);
	});

	it("never installs through a symlink, and --no-browser removes only the link", () => {
		const elsewhere = join(home, "elsewhere");
		mkdirSync(elsewhere);
		mkdirSync(dirname(browser()), { recursive: true });
		symlinkSync(elsewhere, browser());
		const ran = install(["--browser"]);
		expect(ran.output).toContain(`${browser()} is a symlink or a file`);
		expect(ran.output).toContain("warning: could not install the screenshot browser");
		expect(readdirSync(elsewhere)).toEqual([]);
		expect(downloads()).toBe(0);
		install(["--no-browser"]);
		expect(existsSync(browser())).toBe(false);
		expect(existsSync(elsewhere)).toBe(true);
		// A symlink above it: the folder would land elsewhere.
		rmSync(join(home, ".local"), { recursive: true, force: true });
		mkdirSync(join(elsewhere, "share"), { recursive: true });
		symlinkSync(elsewhere, join(home, ".local"));
		expect(install(["--browser"]).output).toContain(`${join(home, ".local")} is a symlink or a file`);
		expect(readdirSync(join(elsewhere, "share"))).toEqual([]);
		expect(downloads()).toBe(0);
		// Nor deletes through one.
		mkdirSync(join(elsewhere, "share/pi-term/browser"), { recursive: true });
		expect(install(["--no-browser"]).output).toContain(`warning: left ${browser()} alone`);
		expect(spawnSync("bash", [join(import.meta.dirname, "uninstall.sh")], { env, encoding: "utf8" }).status).toBe(0);
		expect(existsSync(join(elsewhere, "share/pi-term/browser"))).toBe(true);
	});

	it("--no-browser removes it and remembers, so later runs neither ask nor download", () => {
		install(["--browser"]);
		const ran = install(["--no-browser"]);
		expect(ran.output).toContain("removed the screenshot browser");
		expect(existsSync(dirname(browser()))).toBe(false);
		expect(choice()).toBe("no");
		expect(install().output).not.toContain("--browser");
		expect(downloads()).toBe(1);
	});

	it("uninstall.sh deletes the browser and keeps the answer, so installing again brings it back", () => {
		install(["--browser"]);
		const ran = spawnSync("bash", [join(import.meta.dirname, "uninstall.sh")], { env, encoding: "utf8", timeout: 20_000 });
		expect(ran.status).toBe(0);
		expect(existsSync(join(home, ".local/share/pi-term"))).toBe(false);
		expect(choice()).toBe("yes");
		install();
		expect(existsSync(join(browser(), "current/chrome-headless-shell"))).toBe(true);
	});

	it("takes the runner's name as an argument, checked as on Linux, before stopping the runner", () => {
		expect(install(["bad<name>"]).code).toBe(1);
		expect(install(["a", "b"]).code).toBe(2);
		expect(log("launchctl.log")).toEqual([]);
		install(["studio"]);
		expect(readFileSync(join(home, "Library/LaunchAgents/com.pi-term.runner.plist"), "utf8")).toContain("<key>PI_TERM_RUNNER</key><string>studio</string>");
		install();
		expect(readFileSync(join(home, "Library/LaunchAgents/com.pi-term.runner.plist"), "utf8")).toContain("<key>PI_TERM_RUNNER</key><string>mac</string>");
	});

	it("takes PI_TERM_BROWSER like the flags, a flag winning, and refuses anything else", () => {
		install([], { PI_TERM_BROWSER: "yes" });
		expect(choice()).toBe("yes");
		install(["--no-browser"], { PI_TERM_BROWSER: "yes" });
		expect(choice()).toBe("no");
		expect(install([], { PI_TERM_BROWSER: "maybe" }).code).toBe(2);
		expect(install(["--browsers"]).code).toBe(2);
	});

	// BSD script(1) gives the script a terminal. Its input must be a pipe, not Node's socket (hence cat). The answer waits
	// for the question, and the input stays open until the run is over: script turns its end into an EOF that can reach
	// the terminal before the answer does.
	const asked = (answer: string, folderAnswer = "") =>
		new Promise<string>((resolve) => {
			const child = spawn("bash", ["-c", 'cat | script -q /dev/null bash "$0"', INSTALL], { env });
			let output = "";
			let answeredFolder = false;
			let answered = false;
			child.stdout.on("data", (chunk) => {
				output += chunk;
				if (!answeredFolder && output.includes("[y/path/N]")) {
					answeredFolder = true;
					child.stdin.write(`${folderAnswer}\n`);
				}
				if (!answered && output.includes("[y/N]")) {
					answered = true;
					child.stdin.write(`${answer}\n`);
				}
				if (output.includes("installed com.pi-term.runner") && !child.stdin.writableEnded) child.stdin.end();
			});
			child.on("close", () => resolve(output));
		});

	it.runIf(process.platform === "darwin")("in a terminal, asks once: Enter means no, and the answer is kept", async () => {
		const output = await asked("");
		expect(output).toContain("Screenshots (optional)");
		expect(output).toContain("about 105 MB");
		expect(choice()).toBe("no");
		expect(downloads()).toBe(0);
		expect(await asked("y")).not.toContain("Screenshots (optional)");
		expect(choice()).toBe("no");
	}, 30_000);

	it.runIf(process.platform === "darwin")("in a terminal, y installs it", async () => {
		await asked("y");
		expect(choice()).toBe("yes");
		expect(existsSync(join(browser(), "current/chrome-headless-shell"))).toBe(true);
	}, 30_000);

	it("--grant and --grant-read add folders to access.jsonc and reject invalid paths", () => {
		const ran = install(["--no-browser", "--grant", "~/pi-term-sessions", "--grant-read=~/refs"]);
		expect(ran.code).toBe(0);
		const text = readFileSync(join(home, ".config/pi-term/access.jsonc"), "utf8");
		expect(text).toContain('"~/workspace"');
		expect(text).toContain('"~/pi-term-sessions"');
		expect(text).toContain('"~/refs"');
		expect(existsSync(join(home, "pi-term-sessions"))).toBe(true);
		expect(install(["--no-browser", "--grant", "relative/bad"]).code).toBe(2);
	});

	it.runIf(process.platform === "darwin")("in a terminal on fresh install, typing y at the folder prompt grants ~/pi-term-sessions", async () => {
		const output = await asked("", "y");
		expect(output).toContain("Local coding sessions (optional)");
		expect(readFileSync(join(home, ".config/pi-term/access.jsonc"), "utf8")).toContain('"~/pi-term-sessions"');
		expect(existsSync(join(home, "pi-term-sessions"))).toBe(true);
	}, 30_000);
});

describe("install.sh --pair", () => {
	/** A stand-in for the Worker's pairing routes: a claim, "pending" once, then a credential. */
	async function pairingWorker() {
		let polls = 0;
		const server = createServer((request, response) => {
			request.resume();
			request.on("end", () => {
				const body = request.url?.startsWith("/runner/pair/poll")
					? ++polls < 2
						? { status: "pending" }
						: { status: "approved", runnerId: "studio", name: "Studio", preset: "personal", token: "ptr_studio" }
					: { code: "ABCD-2345", secret: "ptp_s", expiresAt: Date.now() + 600_000, interval: 0.01, approveAt: "https://pi.example/#settings" };
				response.writeHead(200, { "content-type": "application/json" });
				response.end(JSON.stringify(body));
			});
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
		return { server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
	}

	/** install.sh run asynchronously, so the stand-in Worker in this process can answer it. */
	const installAsync = (args: string[], extra: NodeJS.ProcessEnv, script = INSTALL) =>
		new Promise<{ code: number | null; output: string }>((resolve) => {
			const child = spawn("bash", [script, ...args], { env: { ...env, ...extra }, stdio: ["ignore", "pipe", "pipe"] });
			let output = "";
			child.stdout.on("data", (chunk) => (output += chunk));
			child.stderr.on("data", (chunk) => (output += chunk));
			child.on("close", (code) => resolve({ code, output }));
		});
	const plist = () => readFileSync(join(home, "Library/LaunchAgents/com.pi-term.runner.plist"), "utf8");

	it("pairs first, then installs the runner as the paired machine, with no mac in sight", async () => {
		rmSync(join(home, ".config/pi-term/runner-token"));
		const worker = await pairingWorker();
		try {
			const ran = await installAsync(["--pair", "--no-browser"], { PI_TERM_URL: worker.url });
			expect(ran.code, ran.output).toBe(0);
			expect(ran.output).toContain("Pairing code:  ABCD-2345");
			expect(ran.output).toContain("installed com.pi-term.runner");
			expect(readFileSync(join(home, ".config/pi-term/runner-token"), "utf8")).toBe("ptr_studio\n");
			expect(plist()).toContain("<key>PI_TERM_RUNNER</key><string>studio</string>");
			expect(plist()).toContain(`<key>PI_TERM_URL</key><string>${worker.url}</string>`);
		} finally {
			worker.server.close();
		}
		// A later re-run, with no PI_TERM_URL, keeps the machine and the Worker runner.json names.
		expect(install(["--no-browser"], { PI_TERM_URL: "" }).code).toBe(0);
		expect(plist()).toContain("<key>PI_TERM_RUNNER</key><string>studio</string>");
		expect(plist()).toContain(`<key>PI_TERM_URL</key><string>${worker.url}</string>`);
	}, 40_000);

	it("installs nothing over a runner.json it can't read, as the runner won't start from one, rather than install the Mac", () => {
		for (const broken of ["{", JSON.stringify({ name: "no id" }), JSON.stringify({ id: "Not An Id" }), "null"]) {
			writeFileSync(join(home, ".config/pi-term/runner.json"), broken);
			const ran = install(["--no-browser"]);
			expect(ran.code, broken).toBe(1);
			expect(ran.output, broken).toContain("runner.json names no runner id");
			expect(existsSync(join(home, "Library/LaunchAgents/com.pi-term.runner.plist")), broken).toBe(false);
		}
	});

	it("refuses to pair over a credential that is there, and installs nothing; without --pair a Mac's token is mac as before", async () => {
		const ran = await installAsync(["--pair", "--no-browser"], { PI_TERM_URL: "http://127.0.0.1:9" });
		expect(ran.code).toBe(1);
		expect(ran.output).toContain("is there already");
		expect(existsSync(join(home, "Library/LaunchAgents/com.pi-term.runner.plist"))).toBe(false);
		// No default address: it asks for one, and then finds it in the service, where a machine paired long ago has it.
		const bare = { PI_TERM_URL: "" };
		expect(install(["--no-browser"], bare)).toMatchObject({ code: 1, output: expect.stringContaining("PI_TERM_URL=https://pi.example.com") });
		expect(install(["--pair"], bare)).toMatchObject({ code: 1, output: expect.stringContaining("PI_TERM_URL=https://pi.example.com") });
		expect(existsSync(join(home, "Library/LaunchAgents/com.pi-term.runner.plist"))).toBe(false);
		for (const extra of [{ PI_TERM_URL: "https://pi.example.org" }, bare]) {
			expect(install(["--no-browser"], extra).code).toBe(0);
			expect(plist()).toContain("<key>PI_TERM_RUNNER</key><string>mac</string>");
			expect(plist()).toContain("<key>PI_TERM_URL</key><string>https://pi.example.org</string>");
		}
		// With no credential, it says how to pair.
		rmSync(join(home, ".config/pi-term/runner-token"));
		expect(install(["--no-browser"]).output).toContain("--pair");
	}, 40_000);

	describe("on Linux and WSL", () => {
		const linux = { STUB_OS: "Linux", PI_TERM_SANDBOX_TOOLS_URL: "/nonexistent/pi-term-sandbox-tools" };
		const unit = () => readFileSync(join(home, ".config/systemd/user/pi-term-runner.service"), "utf8");
		const wsl2 = ["os=wsl", "wsl=2", "distro=Ubuntu", "systemd=running", "interop=on", "path=/usr/bin:/bin"];

		beforeEach(() => {
			stub("systemctl", `echo "$*" >> "$HOME/systemctl.log"`);
			stub("loginctl", `echo "$*" >> "$HOME/loginctl.log"`);
			stub("bwrap", "exit 0");
			stub("pasta", "exit 0");
			stub("setsid", `exec "$@"`);
			for (const name of ["systemctl", "loginctl"]) {
				const found = spawnSync("bash", ["-c", `command -v ${name}`], { env, encoding: "utf8" }).stdout.trim();
				if (found !== join(stubs, name)) throw new Error(`${name} is not the stub (${found}); refusing to run install.sh`);
			}
			rmSync(join(home, ".config/pi-term/runner-token"));
		});

		/** `reporting`'s install.sh, with the real runner/main.ts beside it (a symlink: its imports resolve from the repo). */
		const pairing = (report: string[], repo: string) => {
			const script = reporting(report, { repo });
			symlinkSync(join(import.meta.dirname, "main.ts"), join(dirname(script), "main.ts"));
			return script;
		};

		for (const [kind, report] of [
			["plain Linux", ["os=linux"]],
			["WSL 2", wsl2],
		] as const) {
			it(`pairs with no name on ${kind}, then installs the systemd unit as the paired machine`, async () => {
				const script = pairing([...report], `repo-${kind.replace(/\W/g, "")}`);
				const worker = await pairingWorker();
				try {
					const ran = await installAsync(["--pair"], { ...linux, PI_TERM_URL: worker.url }, script);
					expect(ran.code, ran.output).toBe(0);
					expect(ran.output).toContain("Pairing code:  ABCD-2345");
					expect(ran.output).not.toContain("this machine's runner id");
					expect(ran.output).toContain('installed pi-term-runner.service as runner "studio"');
					expect(readFileSync(join(home, ".config/pi-term/runner-token"), "utf8")).toBe("ptr_studio\n");
					expect(unit()).toContain('Environment="PI_TERM_RUNNER=studio"');
					expect(unit()).toContain(`Environment="PI_TERM_URL=${worker.url}"`);
					expect(log("systemctl.log")).toContain("--user restart pi-term-runner.service");
					if (kind === "WSL 2") expect(ran.output).toContain("WSL stops this distro");
				} finally {
					worker.server.close();
				}
				// A re-run with no name and no PI_TERM_URL keeps the machine and the Worker runner.json names.
				// One paired before runner.json always named the Worker has it in the unit.
				for (const saved of [undefined, `{"id":"studio"}`]) {
					if (saved !== undefined) writeFileSync(join(home, ".config/pi-term/runner.json"), saved);
					expect(install([], { ...linux, PI_TERM_URL: "" }, script).code).toBe(0);
					expect(unit()).toContain('Environment="PI_TERM_RUNNER=studio"');
					expect(unit()).toContain(`Environment="PI_TERM_URL=${worker.url}"`);
				}
			}, 40_000);
		}

		it("takes no name with --pair, and without one or a credential says to pair", () => {
			const both = install(["--pair", "laptop"], linux, reporting(["os=linux"]));
			expect(both.code).toBe(2);
			expect(both.output).toContain("--pair takes no name");
			const none = install([], linux, reporting(["os=linux"], { repo: "repo-none" }));
			expect(none.code).toBe(1);
			expect(none.output).toContain("--pair");
			// A bare credential is not "mac" here: it needs a name, or pairing.
			writeFileSync(join(home, ".config/pi-term/runner-token"), "token\n");
			const bare = install([], linux, reporting(["os=linux"], { repo: "repo-bare" }));
			expect(bare.code).toBe(1);
			expect(bare.output).toContain("this machine's runner id");
			expect(bare.output).toContain("--pair");
			expect(existsSync(join(home, ".config/systemd/user/pi-term-runner.service"))).toBe(false);
		});
	});
});

describe("install.sh on Linux", () => {
	/** Linux, and pi-term's sandbox tools from a folder that isn't there unless a test fills it: never the network. */
	const linux = { STUB_OS: "Linux", PI_TERM_SANDBOX_TOOLS_URL: "/nonexistent/pi-term-sandbox-tools" };
	const unit = () => readFileSync(join(home, ".config/systemd/user/pi-term-runner.service"), "utf8");
	/** install.sh where install-report.ts says plain Linux, whatever this machine is. */
	let plain: string;

	beforeEach(() => {
		// systemd is per user, like launchd: these stand in for it. bwrap and pasta work; setsid runs its command. AppArmor
		// restricts nothing unless the report says so (userns=restricted); sysctl, which install.sh no longer asks, would
		// say it does.
		stub("systemctl", `echo "$*" >> "$HOME/systemctl.log"`);
		stub("loginctl", `echo "$*" >> "$HOME/loginctl.log"`);
		stub("bwrap", "exit 0");
		stub("pasta", "exit 0");
		stub("setsid", `exec "$@"`);
		stub("sysctl", `echo 1`);
		for (const name of ["systemctl", "loginctl"]) {
			const found = spawnSync("bash", ["-c", `command -v ${name}`], { env, encoding: "utf8" }).stdout.trim();
			if (found !== join(stubs, name)) throw new Error(`${name} is not the stub (${found}); refusing to run install.sh`);
		}
		plain = reporting(["os=linux"]);
	});

	it("needs a runner name, as lowercase letters, digits and '-' (\"mac\" would evict the Mac's runner)", () => {
		const none = install([], linux);
		expect(none.code).toBe(1);
		expect(none.output).toContain("this machine's runner id");
		expect(install(["my laptop"], linux).code).toBe(1);
		expect(install(["a", "b"], linux).code).toBe(2);
		expect(existsSync(join(home, ".config/systemd/user/pi-term-runner.service"))).toBe(false);
	});

	it("installs a systemd user unit for the named runner, starts it, and turns on lingering; launchd is left alone", () => {
		const ran = install(["laptop"], linux, plain);
		expect(ran.code).toBe(0);
		expect(ran.output).toContain('installed pi-term-runner.service as runner "laptop"');
		expect(unit()).toContain('Environment="PI_TERM_RUNNER=laptop"');
		expect(unit()).toContain(`Environment="HOME=${home}"`);
		expect(unit()).toContain("Restart=on-failure");
		expect(unit()).toContain("RestartPreventExitStatus=78");
		expect(log("systemctl.log")).toEqual(["--user show-environment", "--user daemon-reload", "--user enable pi-term-runner.service", "--user restart pi-term-runner.service"]);
		expect(log("loginctl.log")).toEqual([expect.stringMatching(/^enable-linger \S+$/)]);
		expect(log("launchctl.log")).toEqual([]);
		// PI_TERM_RUNNER names it too; the argument wins.
		install([], { ...linux, PI_TERM_RUNNER: "box" }, plain);
		expect(unit()).toContain('Environment="PI_TERM_RUNNER=box"');
		install(["laptop"], { ...linux, PI_TERM_RUNNER: "box" }, plain);
		expect(unit()).toContain('Environment="PI_TERM_RUNNER=laptop"');
	});

	it("quotes the paths for systemd: % and $ in the repo's path are not specifiers or variables", () => {
		expect(install(["laptop"], linux, reporting(["os=linux"], { repo: "my %repo $x" })).code).toBe(0);
		expect(unit()).toContain(`WorkingDirectory=${home}/my %%repo $x\n`);
		expect(unit()).toMatch(new RegExp(`^ExecStart=".*" "${home.replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&")}/my %%repo \\$\\$x/runner/main\\.ts"$`, "m"));
	});

	it("does not offer the screenshot browser, and says so when asked for it", () => {
		const ran = install(["laptop", "--browser"], linux, plain);
		expect(ran.code).toBe(0);
		expect(ran.output).toContain("screenshot browser: not on Linux");
		expect(choice()).toBeUndefined();
		expect(downloads()).toBe(0);
		expect(existsSync(browser())).toBe(false);
	});

	it("on plain Linux, says nothing about WSL", () => {
		const ran = install(["laptop"], linux, plain);
		expect(ran.code).toBe(0);
		expect(ran.output).not.toContain("WSL");
		expect(unit()).toContain(`Environment="PATH=${env.PATH}"`);
	});

	it("stops, with the error, when install-report.ts fails or names no Linux, rather than guess plain Linux", () => {
		const failing = install(["laptop"], linux, reporting([], { script: `throw new Error("broken import");\n` }));
		expect(failing.code).toBe(1);
		expect(failing.output).toContain("broken import");
		expect(failing.output).toContain("runner/install-report.ts failed");
		for (const [i, report] of [[], ["wsl=2", "path=/usr/bin"], ["os=darwin"]].entries()) {
			const odd = install(["laptop"], linux, reporting(report, { repo: `repo-${i}` }));
			expect(odd.code).toBe(1);
			expect(odd.output).toContain("printed no os=linux or os=wsl line");
		}
		expect(existsSync(join(home, ".config/systemd/user/pi-term-runner.service"))).toBe(false);
	});

	it("warns, and still installs, when no bubblewrap can make a sandbox or pasta a network namespace", () => {
		stub("bwrap", `echo "bwrap: setting up uid map: Permission denied" >&2; exit 1`);
		stub("pasta", `echo "Failed to open tun socket" >&2; exit 1`);
		const ran = install(["laptop"], linux, plain);
		expect(ran.code).toBe(0);
		// pi-term's copies were tried, and could not be had here.
		expect(ran.output).toContain("could not download /nonexistent/pi-term-sandbox-tools/bwrap-x86_64");
		expect(ran.output).toContain("no bubblewrap here can create a sandbox");
		expect(ran.output).toContain(`the system's ${stubs}/bwrap: bwrap: setting up uid map: Permission denied`);
		// With no bubblewrap there is no pasta to speak of; with one, it says why pasta fails.
		expect(ran.output).not.toContain("no pasta here");
		stub("bwrap", "exit 0");
		const offline = install(["laptop"], linux, plain);
		expect(offline.output).toContain("no pasta here can create a network namespace");
		expect(offline.output).toContain("  Failed to open tun socket");
		expect(ran.output).toContain("installed pi-term-runner.service");
	});

	describe("pi-term's sandbox tools", () => {
		/** A folder of release files: bwrap and pasta that work (or as `bodies` says), and a .deb. */
		let release: string;
		const tools = () => join(home, ".local/share/pi-term/sandbox-tools");
		/** Where the runner runs pi-term's copies from once it has checked them, at its real path. */
		const staged = (tool: string) => join(realpathSync.native(home), ".config/pi-term/sandbox/tools", tool);
		/** A copy that works, and says where it ran from. */
		const WORKS = `#!/bin/sh\necho "$0" >> "$HOME/ran.log"\nexit 0\n`;
		const DEB = "!<arch>\nnot really a deb\n";
		const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
		/** install.sh whose manifest pins these files (for `arch`), with `pins` overriding a hash. */
		const pinning = (pins: Record<string, string> = {}, repo = "pinned", report = ["os=linux"]) => {
			const manifest = JSON.parse(readFileSync(join(import.meta.dirname, "sandbox-tools.json"), "utf8"));
			for (const tool of ["bwrap", "pasta"]) {
				for (const arch of ["x86_64", "aarch64"]) manifest.tools[tool].binaries[arch].sha256 = pins[`${tool}-${arch}`] ?? sha256(WORKS);
			}
			manifest.deb.sha256 = pins.deb ?? sha256(DEB);
			return reporting(report, { repo, manifest: JSON.stringify(manifest) });
		};
		const fromRelease = () => ({ ...linux, PI_TERM_SANDBOX_TOOLS_URL: release });
		/** install-report.ts on a kernel where AppArmor restricts unprivileged user namespaces. */
		const RESTRICTED = ["os=linux", "userns=restricted"];
		/** The machine's copy, first on the PATH, fails its probe (removing the stub would find a real one in /usr/bin). */
		const failing = (name: string) => stub(name, `echo "${name}: Permission denied" >&2; exit 1`);

		beforeEach(() => {
			release = join(home, "release");
			mkdirSync(release);
			for (const name of ["bwrap-x86_64", "pasta-x86_64", "bwrap-aarch64", "pasta-aarch64"]) writeFileSync(join(release, name), WORKS);
			writeFileSync(join(release, "pi-term-sandbox_1_all.deb"), DEB);
		});

		it("downloads them when the machine's own fail, checks them, makes them executable, and says which it found working", () => {
			stub("bwrap", `echo "bwrap: setting up uid map: Permission denied" >&2; exit 1`);
			failing("pasta");
			const ran = install(["laptop"], fromRelease(), pinning());
			expect(ran.code).toBe(0);
			expect(ran.output).toContain(`downloading pi-term's bwrap (0.13.1, x86_64) from ${release}/bwrap-x86_64`);
			const dir = join(tools(), "1");
			expect(readdirSync(tools())).toEqual(["1"]);
			expect(readdirSync(dir).sort()).toEqual(["bwrap", "pasta"]);
			for (const name of ["bwrap", "pasta"]) {
				expect(readFileSync(join(dir, name), "utf8")).toBe(WORKS);
				expect(statSync(join(dir, name)).mode & 0o777).toBe(0o755);
			}
			expect(statSync(tools()).mode & 0o777).toBe(0o755);
			expect(statSync(dir).mode & 0o777).toBe(0o755);
			expect(ran.output).toContain(`sandbox: bubblewrap ${staged("bwrap")} (pi-term's)`);
			expect(ran.output).toContain(`network for commands: pasta ${staged("pasta")} (pi-term's)`);
			// A re-run keeps the checked copies: nothing to download, even with the release gone.
			rmSync(release, { recursive: true });
			const again = install(["laptop"], fromRelease(), pinning());
			expect(again.output).not.toContain("downloading");
			expect(again.output).toContain(`sandbox: bubblewrap ${staged("bwrap")} (pi-term's)`);
		});

		it("runs pi-term's copies only as the runner's checked copies in its state folder, never the downloads it verified", () => {
			failing("bwrap");
			failing("pasta");
			const ran = install(["laptop"], fromRelease(), pinning());
			expect(ran.code).toBe(0);
			// What ran is what the runner will run: the bytes it read once and checked, from a folder only this user can change.
			expect([...new Set(log("ran.log"))].sort()).toEqual([staged("bwrap"), staged("pasta")]);
			expect(readFileSync(staged("bwrap"), "utf8")).toBe(WORKS);
		});

		it("never runs a machine copy the runner would refuse: one in a folder commands may write (a read-write grant)", () => {
			const granted = join(home, "granted-bin");
			mkdirSync(granted);
			writeFileSync(join(granted, "bwrap"), `#!/bin/sh\necho "ran the granted bwrap" >> "$HOME/granted.log"\nexit 0\n`, { mode: 0o755 });
			writeFileSync(join(home, ".config/pi-term/access.jsonc"), JSON.stringify({ folders: [{ path: granted, access: "read-write" }] }));
			const ran = spawnSync("bash", [pinning(), "laptop"], { env: { ...env, ...fromRelease(), PATH: `${granted}:${env.PATH}` }, encoding: "utf8" });
			expect(ran.status).toBe(0);
			expect(log("granted.log")).toEqual([]);
			expect(ran.stdout).not.toContain(`sandbox: bubblewrap ${granted}/bwrap`);
		});

		it("takes the machine's for each tool that works, and downloads nothing when both do", () => {
			const ran = install(["laptop"], fromRelease(), pinning());
			expect(ran.output).toContain(`sandbox: bubblewrap ${stubs}/bwrap (the system's)`);
			expect(ran.output).toContain(`network for commands: pasta ${stubs}/pasta (the system's)`);
			expect(ran.output).not.toContain("downloading");
			expect(existsSync(tools())).toBe(false);
		});

		it("refuses a download whose sha256 is not the pinned one, and leaves nothing of it", () => {
			failing("bwrap");
			writeFileSync(join(release, "bwrap-x86_64"), "#!/bin/sh\necho tampered\n");
			const ran = install(["laptop"], fromRelease(), pinning());
			expect(ran.code).toBe(0);
			expect(ran.output).toContain(`${release}/bwrap-x86_64 is not the pinned build (sha256 ${sha256("#!/bin/sh\necho tampered\n")}, expected ${sha256(WORKS)}); not used`);
			expect(ran.output).toContain("no bubblewrap here can create a sandbox");
			expect(existsSync(join(tools(), "1/bwrap"))).toBe(false);
			expect(readdirSync(tools()).filter((name) => name.startsWith(".staging"))).toEqual([]);
		});

		it("replaces a copy that is not the pinned one, never through a symlink at its place", () => {
			failing("bwrap");
			const dir = join(tools(), "1");
			mkdirSync(dir, { recursive: true });
			const target = join(home, "elsewhere");
			writeFileSync(target, "precious\n");
			symlinkSync(target, join(dir, "bwrap"));
			const ran = install(["laptop"], fromRelease(), pinning());
			expect(ran.code).toBe(0);
			expect(readFileSync(target, "utf8")).toBe("precious\n");
			expect(readFileSync(join(dir, "bwrap"), "utf8")).toBe(WORKS);
			expect(ran.output).toContain(`sandbox: bubblewrap ${staged("bwrap")} (pi-term's)`);
		});

		it("takes the files for this machine's architecture, and none for one pi-term has no build for", () => {
			failing("bwrap");
			writeFileSync(join(release, "bwrap-aarch64"), "#!/bin/sh\nexit 0 # arm\n");
			const arm = install(["laptop"], { ...fromRelease(), STUB_ARCH: "aarch64" }, pinning({ "bwrap-aarch64": sha256("#!/bin/sh\nexit 0 # arm\n") }));
			// The download is the arm one; the runner itself checks this machine's architecture.
			expect(arm.output).toContain(`from ${release}/bwrap-aarch64`);
			expect(readFileSync(join(tools(), "1/bwrap"), "utf8")).toContain("# arm");
			const other = install(["laptop"], { ...fromRelease(), STUB_ARCH: "riscv64" }, pinning());
			expect(other.output).toContain("pi-term has no sandbox tools for this architecture (riscv64)");
		});

		it("--sandbox-tools=system downloads nothing, removes pi-term's, and is remembered until --sandbox-tools=auto", () => {
			failing("bwrap");
			expect(install(["laptop"], fromRelease(), pinning()).code).toBe(0);
			expect(existsSync(join(tools(), "1/bwrap"))).toBe(true);
			expect(existsSync(staged("bwrap"))).toBe(true);
			const system = install(["laptop", "--sandbox-tools=system"], fromRelease(), pinning());
			expect(system.code).toBe(0);
			expect(system.output).toContain(`removed pi-term's sandbox tools (${tools()})`);
			// And the checked copies the runner ran: none is left to run.
			expect(existsSync(staged("bwrap"))).toBe(false);
			expect(existsSync(staged("pasta"))).toBe(false);
			expect(system.output).toContain("no bubblewrap here can create a sandbox");
			expect(system.output).toContain("--sandbox-tools=auto");
			expect(existsSync(tools())).toBe(false);
			expect(readFileSync(join(home, ".config/pi-term/sandbox-tools"), "utf8").trim()).toBe("system");
			expect(install(["laptop"], fromRelease(), pinning()).output).not.toContain("downloading");
			const auto = install(["laptop", "--sandbox-tools=auto"], fromRelease(), pinning());
			expect(auto.output).toContain("downloading pi-term's bwrap");
			expect(existsSync(join(home, ".config/pi-term/sandbox-tools"))).toBe(false);
		});

		it("--sandbox-tools=bundled downloads them even when the machine's work, and uses them; anything else is refused", () => {
			const ran = install(["laptop", "--sandbox-tools=bundled"], fromRelease(), pinning());
			expect(ran.output).toContain(`sandbox: bubblewrap ${staged("bwrap")} (pi-term's)`);
			expect(readFileSync(join(home, ".config/pi-term/sandbox-tools"), "utf8").trim()).toBe("bundled");
			const bad = install(["laptop", "--sandbox-tools=yes"], fromRelease(), pinning());
			expect(bad.code).toBe(2);
			expect(bad.output).toContain("--sandbox-tools takes system, bundled or auto");
		});

		it("where AppArmor restricts user namespaces, downloads no binaries but the checked .deb, and prints the one sudo command", () => {
			stub("bwrap", `echo "bwrap: setting up uid map: Permission denied" >&2; exit 1`);
			stub("apt-get", `echo "apt-get $*" >> "$HOME/apt.log"; exit 1`);
			const ran = install(["laptop"], fromRelease(), pinning({}, "pinned", RESTRICTED));
			expect(ran.code).toBe(0);
			expect(ran.output).toContain("not downloading pi-term's sandbox tools: AppArmor restricts user namespaces here");
			expect(existsSync(join(tools(), "1"))).toBe(false);
			expect(ran.output).toContain("let only /usr/bin/bwrap and /usr/bin/pasta");
			// The command checks a copy only root can write, and installs that copy.
			expect(ran.output).toContain(`sudo sh -c '${ROOT_INSTALL}' sh ${tools()}/pi-term-sandbox_1_all.deb ${sha256(DEB)}`);
			expect(readFileSync(join(tools(), "pi-term-sandbox_1_all.deb"), "utf8")).toBe(DEB);
			// Printed, never run.
			expect(log("apt.log")).toEqual([]);
			// A .deb that is not the pinned one is not offered; the line that downloads and checks it is.
			rmSync(tools(), { recursive: true });
			writeFileSync(join(release, "pi-term-sandbox_1_all.deb"), "something else");
			const bad = install(["laptop"], fromRelease(), pinning({}, "pinned", RESTRICTED));
			expect(bad.output).not.toContain(`sh ${tools()}/`);
			expect(bad.output).toContain(
				`d="$(mktemp -d)" && curl -fsSLo "$d/pi-term-sandbox_1_all.deb" https://github.com/azs06/pi-term/releases/download/sandbox-tools-1/pi-term-sandbox_1_all.deb && sudo sh -c '${ROOT_INSTALL}' sh "$d/pi-term-sandbox_1_all.deb" ${sha256(DEB)}`,
			);
			expect(existsSync(join(tools(), "pi-term-sandbox_1_all.deb"))).toBe(false);
		});

		it("looks the machine's copies up as the runner does: never through a relative or empty PATH entry, nor from the repo", () => {
			const repo = dirname(dirname(plain));
			const cwd = join(home, "cwd");
			for (const dir of [join(repo, "node_modules/.bin"), join(cwd, "rel-bin"), cwd]) {
				mkdirSync(dir, { recursive: true });
				writeFileSync(join(dir, "bwrap"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
			}
			// A link elsewhere that leads into the repo is the repo's too.
			const linked = join(home, "linked");
			mkdirSync(linked);
			symlinkSync(join(repo, "node_modules/.bin/bwrap"), join(linked, "bwrap"));
			const PATH = `rel-bin::${join(repo, "node_modules/.bin")}:${linked}:${env.PATH}`;
			const ran = spawnSync("bash", [plain, "laptop"], { cwd, env: { ...env, ...linux, PATH }, encoding: "utf8" });
			expect(ran.status).toBe(0);
			expect(ran.stdout).toContain(`sandbox: bubblewrap ${stubs}/bwrap (the system's)`);
		});

		it("makes the folders above the tools 755 under umask 002, and the runner's data folder writable by no one else", () => {
			failing("bwrap");
			mkdirSync(join(home, ".local"), { mode: 0o700 });
			const script = pinning();
			const ran = spawnSync("bash", ["-c", `umask 002; exec bash "$0" laptop`, script], { env: { ...env, ...fromRelease() }, encoding: "utf8" });
			expect(ran.status).toBe(0);
			// What was there is the user's to arrange; what this made is 755.
			expect(statSync(join(home, ".local")).mode & 0o777).toBe(0o700);
			for (const dir of [".local/share", ".local/share/pi-term", ".local/share/pi-term/sandbox-tools", ".local/share/pi-term/sandbox-tools/1"]) {
				expect(statSync(join(home, dir)).mode & 0o777).toBe(0o755);
			}
			chmodSync(join(home, ".local/share/pi-term"), 0o775);
			install(["laptop"], fromRelease(), script);
			expect(statSync(join(home, ".local/share/pi-term")).mode & 0o777).toBe(0o755);
		});

		it("the .deb: a killed run's staging goes, an interrupt deletes its download, and the printed command is quoted", async () => {
			stub("bwrap", `echo "bwrap: setting up uid map: Permission denied" >&2; exit 1`);
			stub("apt-get", "exit 1");
			stub("curl", `[ -n "\${STUB_SLOW:-}" ] && { touch "$HOME/downloading"; sleep 20; }; exit 1`);
			mkdirSync(join(tools(), ".staging.killed"), { recursive: true });
			const script = pinning({}, "pinned", RESTRICTED);
			const child = spawn("bash", [script, "laptop"], { env: { ...env, ...linux, PI_TERM_SANDBOX_TOOLS_URL: "https://example.invalid", STUB_SLOW: "1" }, detached: true, stdio: "ignore" });
			for (let waited = 0; !existsSync(join(home, "downloading")) && waited < 10_000; waited += 50) await new Promise((r) => setTimeout(r, 50));
			const staging = () => readdirSync(tools()).filter((name) => name.startsWith(".staging."));
			expect(staging()).toEqual([expect.not.stringMatching(/killed/)]);
			process.kill(-child.pid!, "SIGINT");
			const code = await new Promise((resolve) => child.on("exit", (status, signal) => resolve(status ?? signal)));
			expect(code).toBe(130);
			expect(staging()).toEqual([]);
			// A home folder with a space: the command to paste is quoted.
			const spaced = join(home, "my home");
			mkdirSync(join(spaced, ".config/pi-term"), { recursive: true });
			writeFileSync(join(spaced, ".config/pi-term/runner-token"), "token\n");
			const ran = install(["laptop"], { ...fromRelease(), HOME: spaced }, script);
			const deb = `${spaced.replaceAll(" ", "\\ ")}/.local/share/pi-term/sandbox-tools/pi-term-sandbox_1_all.deb`;
			expect(ran.output).toContain(`' sh ${deb} ${sha256(DEB)}`);
		});

		it("the printed .deb command installs the very copy it checked, as root, and nothing if the file was swapped", () => {
			stub("bwrap", `echo "bwrap: setting up uid map: Permission denied" >&2; exit 1`);
			stub("apt-get", "exit 1");
			const ran = install(["laptop"], fromRelease(), pinning({}, "pinned", RESTRICTED));
			const command = /^ {4}(sudo sh -c .*)$/m.exec(ran.output)?.[1];
			expect(command).toBeDefined();
			// sudo runs it (as this user here); apt says which file it got, and what was in it then.
			const fake = join(home, "fake-root");
			mkdirSync(fake);
			// macOS has shasum, not coreutils' sha256sum, which Debian and Ubuntu have.
			const sha256sum = spawnSync("sh", ["-c", "command -v sha256sum"], { env }).status === 0 ? "sha256sum" : "shasum -a 256";
			if (sha256sum !== "sha256sum") writeFileSync(join(fake, "sha256sum"), `#!/bin/sh\nexec ${sha256sum} "$@"\n`, { mode: 0o755 });
			writeFileSync(join(fake, "sudo"), `#!/bin/sh\nexec "$@"\n`, { mode: 0o755 });
			writeFileSync(join(fake, "apt"), `#!/bin/sh\n[ "$1" = install ] && printf '%s %s\\n' "$2" "$(${sha256sum} < "$2" | cut -d' ' -f1)" >> "$HOME/apt.log"\n`, { mode: 0o755 });
			const paste = () => spawnSync("bash", ["-c", command!], { env: { ...env, PATH: `${fake}:${env.PATH}` }, encoding: "utf8" });
			expect(paste().status).toBe(0);
			const [installed, digest] = log("apt.log")[0].split(" ");
			expect(installed).not.toBe(join(tools(), "pi-term-sandbox_1_all.deb"));
			expect(installed).toMatch(/\/pi-term-sandbox\.deb$/);
			expect(digest).toBe(sha256(DEB));
			// Its folder, made for it, is gone afterwards.
			expect(existsSync(dirname(installed))).toBe(false);
			// Swapped while sudo waited for a password: the copy fails its check, and apt gets nothing.
			writeFileSync(join(tools(), "pi-term-sandbox_1_all.deb"), "!<arch>\nsomething else\n");
			const swapped = paste();
			expect(swapped.status).not.toBe(0);
			expect(log("apt.log")).toHaveLength(1);
		});

		it("uninstall.sh removes them, the checked copies the runner ran included, and keeps the answer", () => {
			failing("bwrap");
			install(["laptop", "--sandbox-tools=bundled"], fromRelease(), pinning());
			expect(existsSync(join(tools(), "1/bwrap"))).toBe(true);
			expect(existsSync(staged("bwrap"))).toBe(true);
			const ran = spawnSync("bash", [join(import.meta.dirname, "uninstall.sh")], { env: { ...env, ...linux }, encoding: "utf8" });
			expect(ran.status).toBe(0);
			expect(existsSync(tools())).toBe(false);
			expect(existsSync(staged("bwrap"))).toBe(false);
			expect(existsSync(staged("pasta"))).toBe(false);
			expect(readFileSync(join(home, ".config/pi-term/sandbox-tools"), "utf8").trim()).toBe("bundled");
			expect(ran.stdout).not.toContain("pi-term-sandbox");
			// The package needs sudo to remove: named, with the command.
			stub("dpkg-query", `[ "$1 $2 $4" = "-W -f pi-term-sandbox" ] && [ "$3" = '\${Status}' ] && printf 'install ok installed'`);
			const withPackage = spawnSync("bash", [join(import.meta.dirname, "uninstall.sh")], { env: { ...env, ...linux }, encoding: "utf8" });
			expect(withPackage.stdout).toContain("the pi-term-sandbox package is still installed (bubblewrap, passt, and AppArmor profiles for them); to remove it: sudo apt remove pi-term-sandbox");
		});
	});
});

describe("install.sh on WSL", () => {
	const linux = { STUB_OS: "Linux", PI_TERM_SANDBOX_TOOLS_URL: "/nonexistent/pi-term-sandbox-tools" };
	const unitFile = () => join(home, ".config/systemd/user/pi-term-runner.service");

	beforeEach(() => {
		stub("systemctl", `echo "$*" >> "$HOME/systemctl.log"`);
		stub("loginctl", `echo "$*" >> "$HOME/loginctl.log"`);
		stub("bwrap", "exit 0");
		stub("pasta", "exit 0");
		stub("setsid", `exec "$@"`);
		for (const name of ["systemctl", "loginctl"]) {
			const found = spawnSync("bash", ["-c", `command -v ${name}`], { env, encoding: "utf8" }).stdout.trim();
			if (found !== join(stubs, name)) throw new Error(`${name} is not the stub (${found}); refusing to run install.sh`);
		}
	});

	/** install.sh where install-report.ts says `report`: this machine is not WSL. */
	const onWsl = (report: string[]) => reporting(report);

	const wsl2 = (systemd: string, extra: string[] = []) => ["os=wsl", "wsl=2", "distro=Ubuntu", `systemd=${systemd}`, "interop=on", "path=/usr/bin:/bin", ...extra];

	it("refuses WSL 1, saying how to convert the distro", () => {
		const ran = install(["laptop"], linux, onWsl(["os=wsl", "wsl=1", "distro=Ubuntu-18.04", "systemd=off"]));
		expect(ran.code).toBe(1);
		expect(ran.output).toContain("this is WSL 1");
		expect(ran.output).toContain("wsl.exe --set-version Ubuntu-18.04 2");
		expect(existsSync(unitFile())).toBe(false);
	});

	it("refuses WSL 1 before it pairs: no code is asked for, and no credential is left behind", () => {
		// Nothing answers at this address: a pairing that started would fail on it, not on WSL 1.
		const ran = install(["--pair"], { ...linux, PI_TERM_URL: "http://127.0.0.1:9" }, onWsl(["os=wsl", "wsl=1", "distro=Ubuntu-18.04", "systemd=off"]));
		expect(ran.code).toBe(1);
		expect(ran.output).toContain("this is WSL 1");
		expect(ran.output).not.toContain("127.0.0.1:9");
		expect(existsSync(unitFile())).toBe(false);
	});

	it("without systemd, says how to turn it on in /etc/wsl.conf, or to restart WSL when it is on but not running", () => {
		stub("systemctl", "exit 1");
		const off = install(["laptop"], linux, onWsl(wsl2("off")));
		expect(off.code).toBe(1);
		expect(off.output).toContain("systemd is off in this WSL distro");
		expect(off.output).toContain("printf '[boot]\\nsystemd=true\\n' | sudo tee -a /etc/wsl.conf");
		expect(off.output).toContain("wsl.exe --shutdown");
		const configured = install(["laptop"], linux, onWsl(wsl2("configured")));
		expect(configured.code).toBe(1);
		expect(configured.output).toContain("systemd is turned on in /etc/wsl.conf but not running yet");
		expect(existsSync(unitFile())).toBe(false);
	});

	it("with systemd, installs the unit without Windows folders on its PATH, and says how to keep WSL running", () => {
		const ran = install(["laptop"], { ...linux, PATH: `${env.PATH}:/mnt/c/WINDOWS/system32` }, onWsl(wsl2("running")));
		expect(ran.code).toBe(0);
		expect(readFileSync(unitFile(), "utf8")).toContain('Environment="PATH=/usr/bin:/bin"');
		expect(ran.output).toContain("WSL stops this distro soon after its last terminal closes");
		expect(ran.output).toContain("instanceIdleTimeout=-1");
		expect(ran.output).toContain("vmIdleTimeout=-1");
		expect(ran.output).toContain("wsl.exe -d Ubuntu --exec sleep infinity");
		expect(ran.output).toContain("nothing here changes Windows");
		expect(log("loginctl.log")).toEqual([expect.stringMatching(/^enable-linger \S+$/)]);
	});

	it("looks bubblewrap and pasta up on the unit's PATH, without the Windows folders, whose files all look executable", () => {
		const windows = join(home, "windows");
		mkdirSync(windows);
		for (const name of ["bwrap", "pasta"]) {
			writeFileSync(join(windows, name), `#!/bin/sh\necho "ran ${name} from a Windows folder" >> "$HOME/windows.log"\nexit 0\n`, { mode: 0o755 });
		}
		const ran = install(["laptop"], { ...linux, PATH: `${windows}:${env.PATH}` }, onWsl(wsl2("running").map((line) => (line.startsWith("path=") ? `path=${env.PATH}` : line))));
		expect(ran.code).toBe(0);
		expect(log("windows.log")).toEqual([]);
		expect(readFileSync(unitFile(), "utf8")).toContain(`Environment="PATH=${env.PATH}"`);
	});

	it("warns about the repo and granted folders on a Windows drive, and still installs", () => {
		const ran = install(["laptop"], linux, onWsl(wsl2("running", ["slow=/mnt/c/code/pi-term", "slow=/mnt/d/My Projects"])));
		expect(ran.code).toBe(0);
		expect(ran.output).toContain("warning: /mnt/c/code/pi-term is on a Windows drive");
		expect(ran.output).toContain("warning: /mnt/d/My Projects is on a Windows drive");
		expect(ran.output).toContain("file permissions are not real");
	});

	it("reads the real report: install.sh's keys are the ones install-report.ts prints", () => {
		const report = spawnSync(process.execPath, [join(import.meta.dirname, "install-report.ts"), home, join(home, "missing.jsonc")], { encoding: "utf8" });
		expect(report.status).toBe(0);
		expect(report.stdout).toMatch(/^os=(darwin|linux|wsl|other)$/m);
		const script = readFileSync(INSTALL, "utf8");
		for (const key of ["wsl", "systemd", "distro", "path", "slow", "userns"]) expect(script).toContain(`${key}=*) `);
	});
});
