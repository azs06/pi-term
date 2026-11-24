import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { RUNNER_BROWSER_DIR } from "../src/runner/protocol.ts";

/**
 * install.sh's screenshot-browser choice, run for real in a throwaway home folder. `launchctl` and `npx` are stubs
 * earlier on PATH: launchd is per user, not per home folder, so the real one would restart this Mac's runner.
 */
const INSTALL = join(import.meta.dirname, "install.sh");

let home: string;
let stubs: string;
let env: NodeJS.ProcessEnv;

beforeEach(() => {
	home = mkdtempSync(join(tmpdir(), "pi-term-install-"));
	stubs = join(home, "stubs");
	mkdirSync(stubs);
	mkdirSync(join(home, ".config/pi-term"), { recursive: true });
	writeFileSync(join(home, ".config/pi-term/runner-token"), "token\n");
	// `print` fails, as for a runner that is not loaded, so the script doesn't wait for one to stop.
	stub("launchctl", `echo "$*" >> "$HOME/launchctl.log"; [ "$1" = print ] && exit 1; exit 0`);
	// Like @puppeteer/browsers: installs the version asked for under --path and prints "<browser>@<version> <binary>".
	stub(
		"npx",
		`echo "$*" >> "$HOME/npx.log"
[ -n "\${STUB_FAIL:-}" ] && { echo "network down" >&2; exit 1; }
while [ "$#" -gt 0 ]; do [ "$1" = --path ] && root="$2"; shift; done
dir="$root/chrome-headless-shell/mac_arm-$STUB_VERSION/chrome-headless-shell-mac-arm64"
mkdir -p "$dir" && printf '#!/bin/sh\\n' > "$dir/chrome-headless-shell" && chmod +x "$dir/chrome-headless-shell"
echo "chrome-headless-shell@$STUB_VERSION $dir/chrome-headless-shell"`,
	);
	env = { HOME: home, PATH: `${stubs}:${dirname(process.execPath)}:/usr/bin:/bin`, STUB_VERSION: "150.0.1" };
	const launchctl = spawnSync("bash", ["-c", "command -v launchctl"], { env, encoding: "utf8" }).stdout.trim();
	if (launchctl !== join(stubs, "launchctl")) throw new Error(`launchctl is not the stub (${launchctl}); refusing to run install.sh`);
});

afterEach(() => {
	rmSync(home, { recursive: true, force: true });
});

function stub(name: string, body: string) {
	writeFileSync(join(stubs, name), `#!/bin/bash\n${body}\n`);
	chmodSync(join(stubs, name), 0o755);
}

/** Runs install.sh with no terminal (stdin is /dev/null). */
function install(args: string[] = [], extra: NodeJS.ProcessEnv = {}) {
	const ran = spawnSync("bash", [INSTALL, ...args], { env: { ...env, ...extra }, stdio: ["ignore", "pipe", "pipe"], encoding: "utf8", timeout: 20_000 });
	return { code: ran.status, output: ran.stdout + ran.stderr };
}

const browser = () => join(home, RUNNER_BROWSER_DIR);
const choice = () => {
	try {
		return readFileSync(join(home, ".config/pi-term/screenshot-browser"), "utf8").trim();
	} catch {
		return undefined;
	}
};
const downloads = () => (existsSync(join(home, "npx.log")) ? readFileSync(join(home, "npx.log"), "utf8").trim().split("\n").length : 0);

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

	it("--browser installs it and points current at it; a re-run updates it and removes the old version", () => {
		expect(install(["--browser"]).code).toBe(0);
		expect(choice()).toBe("yes");
		expect(readFileSync(join(home, "npx.log"), "utf8")).toMatch(/^--yes @puppeteer\/browsers@\d+\.\d+\.\d+ install chrome-headless-shell@stable --path /);
		expect(readlinkSync(join(browser(), "current"))).toBe("chrome-headless-shell/mac_arm-150.0.1/chrome-headless-shell-mac-arm64");
		const ran = install([], { STUB_VERSION: "151.0.2" });
		expect(ran.output).toContain("screenshot browser ready: mac_arm-151.0.2");
		expect(downloads()).toBe(2);
		expect(readlinkSync(join(browser(), "current"))).toBe("chrome-headless-shell/mac_arm-151.0.2/chrome-headless-shell-mac-arm64");
		expect(existsSync(join(browser(), "current/chrome-headless-shell"))).toBe(true);
		expect(existsSync(join(browser(), "chrome-headless-shell/mac_arm-150.0.1"))).toBe(false);
		// The runner is installed after the browser, so it kept serving during the download.
		expect(readFileSync(join(home, "launchctl.log"), "utf8")).toContain("bootstrap");
	});

	it("a failed download warns, keeps the version it had, and still installs the runner", () => {
		install(["--browser"]);
		const ran = install([], { STUB_FAIL: "1", STUB_VERSION: "151.0.2" });
		expect(ran.code).toBe(0);
		expect(ran.output).toContain("warning: could not install the screenshot browser");
		expect(ran.output).toContain("installed com.pi-term.runner");
		expect(readlinkSync(join(browser(), "current"))).toContain("mac_arm-150.0.1");
		expect(choice()).toBe("yes");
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
	const asked = (answer: string) =>
		new Promise<string>((resolve) => {
			const child = spawn("bash", ["-c", 'cat | script -q /dev/null bash "$0"', INSTALL], { env });
			let output = "";
			let answered = false;
			child.stdout.on("data", (chunk) => {
				output += chunk;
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
});
