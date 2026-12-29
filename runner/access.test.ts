import { mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readlinkSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { type CallFrame, encode, type FromRunner, RUNNER_BROWSER_DIR, type ResultFrame } from "../src/runner/protocol.ts";
import { AccessControl, type AccessPolicy, builtInDeny, canonical, denial, parseJsonc, policyFrom, probeBubblewrap, protectedInside, screenshotBrowserGrant, seatbeltProfile, startsOutside } from "./access.ts";
import { confinedFiles } from "./confined-files.ts";
import { helperFiles } from "./media.ts";
import { RunnerServer } from "./server.ts";

/**
 * File methods run in the confined file helper, and commands in the sandbox: Seatbelt on macOS; on Linux, bubblewrap,
 * where it can make one (CI installs it). Without it, the runner refuses both rather than run them unconfined.
 */
const sandboxed = it.runIf(process.platform === "darwin" || (process.platform === "linux" && probeBubblewrap().ok));

/**
 * A folder outside every grant these tests make, with a file in it. Not this repo: the runner always lets the agent use
 * the temp folders (its scratch), and a checkout there (a worktree under /tmp) would be inside them. Made under the home
 * folder, which they never are.
 */
let outside: string;
let outsideFile: string;

beforeAll(async () => {
	outside = await mkdtemp(join(homedir(), ".pi-term-access-test-"));
	outsideFile = join(outside, "package.json");
	await writeFile(outsideFile, "{}\n");
});

afterAll(async () => {
	await rm(outside, { recursive: true, force: true });
});

let dir: string;

beforeEach(async () => {
	dir = await mkdtemp(join(tmpdir(), "pi-term-access-"));
});

afterEach(async () => {
	await rm(dir, { recursive: true, force: true });
});

const policy = (config: unknown) => policyFrom(JSON.stringify(config), "/cfg/access.jsonc", join(dir, "state"));

describe("policy", () => {
	it("allows granted folders and denies everything else", () => {
		const p = policy({ folders: [{ path: outside, access: "read" }] });
		expect(denial(p, outsideFile, "read", "cfg")).toBeUndefined();
		expect(denial(p, outsideFile, "write", "cfg")).toContain("read-only");
		expect(denial(p, "/etc/hosts", "read", "cfg")).toContain("outside the folders granted");
	});

	it("on the cloud machine, refuses home itself but allows ~/cloud (where the AgentDO's save and restore start)", () => {
		// The cloud machine is a container, whatever runs these tests (a WSL distro refuses the container shell).
		const config = { folders: [{ path: "~/workspace", access: "read-write" }, { path: "~/cloud", access: "read-write" }], shell: "container" };
		const p = policyFrom(JSON.stringify(config), "/cfg/access.jsonc", join(dir, "state"), { os: "linux", container: true });
		expect(denial(p, homedir(), "read", "cfg")).toContain("outside the folders this cloud machine has");
		expect(denial(p, join(homedir(), "cloud"), "read", "cfg")).toBeUndefined();
	});

	it("keeps credentials protected even inside a grant as broad as the home folder", () => {
		const p = policy({ folders: [{ path: "~", access: "read-write" }] });
		expect(denial(p, join(homedir(), ".ssh/id_ed25519"), "read", "cfg")).toContain("protected");
		expect(denial(p, join(homedir(), ".pi/agent/auth.json"), "read", "cfg")).toContain("protected");
		expect(denial(p, join(dir, "state/access.jsonc"), "write", "cfg")).toContain("protected");
		expect(denial(p, outsideFile, "write", "cfg")).toBeUndefined();
	});

	it("honors deny carve-outs inside a grant", () => {
		const p = policy({ folders: [{ path: outside, access: "read-write" }], deny: [join(outside, "src")] });
		expect(denial(p, join(outside, "src/index.ts"), "read", "cfg")).toContain("protected");
		expect(denial(p, outsideFile, "read", "cfg")).toBeUndefined();
	});

	it("passes a folder's note on to the agent, and refuses a note that is not short text", () => {
		const p = policy({ folders: [{ path: outside, access: "read", note: "your own source code" }, { path: dir, access: "read" }] });
		expect(p.summary.folders).toEqual([{ path: outside, access: "read", note: "your own source code" }, { path: dir, access: "read" }]);
		expect(policy({ folders: [{ path: outside, access: "read", note: 7 }] }).summary.error).toContain('"note"');
	});

	it("denies everything when the config is missing or malformed, and says why", () => {
		expect(denial(policyFrom(undefined, "/cfg/a.jsonc", dir), outsideFile, "read", "cfg")).toContain("create /cfg/a.jsonc");
		const broken = policyFrom("{ folders: ", "/cfg/a.jsonc", dir);
		expect(broken.grants).toEqual([]);
		expect(denial(broken, outsideFile, "read", "cfg")).toContain("not valid JSON");
		const wrong = policy({ folders: [{ path: outside, access: "all" }] });
		expect(wrong.grants).toEqual([]);
		expect(wrong.summary.error).toContain('"read" or "read-write"');
	});

	it("opens agent CLIs' state to commands only, and never a protected path", () => {
		const codex = canonical(join(homedir(), ".codex"));
		const p = policy({ folders: [{ path: outside, access: "read" }], toolWritePaths: ["~/.codex"] });
		expect(p.toolWritePaths).toEqual([codex]);
		expect(seatbeltProfile(p)).toMatch(new RegExp(`\\(allow file-write\\* [^\\n]*\\(subpath "${codex}"\\)`));
		// The file methods still refuse it: it is for the CLIs the agent runs.
		expect(denial(p, join(codex, "auth.json"), "read", "cfg")).toContain("outside the folders granted");
		// The runner trusts what is in protected paths (it relays models from ~/.pi), so commands may never write there.
		expect(policy({ folders: [], toolWritePaths: ["~/.pi/agent"] }).summary.error).toContain("protected");
		expect(policy({ folders: [], toolWritePaths: [join(dir, "state")] }).summary.error).toContain("protected");
	});

	it.runIf(process.platform === "darwin")("keeps the keychain closed to commands unless the config opens it, and always to the file methods", () => {
		const keychains = canonical(join(homedir(), "Library/Keychains"));
		const closed = seatbeltProfile(policy({ folders: [] }));
		expect(closed).toContain('(literal "/usr/bin/security")');
		expect(closed).toContain("(deny mach-lookup");
		expect(closed).toMatch(new RegExp(`\\(deny file-read\\* file-write\\* [^\\n]*\\(subpath "${keychains}"\\)`));
		const p = policy({ folders: [{ path: "~", access: "read" }], keychain: true });
		const open = seatbeltProfile(p);
		expect(open).not.toContain('(literal "/usr/bin/security")');
		expect(open).not.toContain("(deny mach-lookup");
		expect(open).toContain('(literal "/usr/bin/osascript")');
		expect(open).not.toMatch(new RegExp(`\\(deny file-read\\* file-write\\* [^\\n]*\\(subpath "${keychains}"\\)`));
		expect(denial(p, join(keychains, "login.keychain-db"), "read", "cfg")).toContain("protected");
		expect(policy({ folders: [], keychain: "yes" }).summary.error).toContain('"keychain"');
	});

	it("opens nothing but the keychains with the keychain, refusing it when another protected path overlaps them", () => {
		const keychains = canonical(join(homedir(), "Library/Keychains"));
		// The runner's state kept there, or another protected path inside or around them (as a symlink would make it).
		const inState = policyFrom(JSON.stringify({ folders: [], keychain: true }), "/cfg/access.jsonc", join(homedir(), "Library/Keychains"));
		expect(inState.summary.error).toContain("overlaps the protected path");
		expect(inState.keychain).toBeUndefined();
		expect(policy({ folders: [], keychain: true, deny: ["~/Library/Keychains/x"] }).summary.error).toContain("overlaps the protected path");
		expect(policy({ folders: [], keychain: true, deny: ["~/Library"] }).summary.error).toContain("overlaps the protected path");
		const p = policy({ folders: [], keychain: true });
		const rule = seatbeltProfile(p).split("\n").find((line) => line.startsWith("(deny file-read* file-write*"))!;
		for (const path of p.deny) expect(rule.includes(`(subpath "${path}")`)).toBe(path !== keychains);
	});

	describe("the screenshot browser's folder", () => {
		// A home folder of its own, so these never touch this user's browser folder. Not under the temp folders, which
		// commands may always write.
		let home: string;
		let browser: string;
		beforeEach(async () => {
			home = canonical(await mkdtemp(join(homedir(), ".pi-term-browser-test-")));
			browser = join(home, RUNNER_BROWSER_DIR);
			await mkdir(join(home, ".config/pi-term"), { recursive: true });
		});
		afterEach(async () => {
			await rm(home, { recursive: true, force: true });
		});
		const optIn = (answer = "yes") => writeFile(join(home, ".config/pi-term/screenshot-browser"), `${answer}\n`);
		const grant = () => screenshotBrowserGrant(home, join(home, ".config/pi-term"));
		/** An installed browser, as runner/install.sh leaves it: a version folder, and `current` linking to it. */
		const installed = async () => {
			const version = join(browser, "chrome-headless-shell/mac_arm-1.0.0/chrome-headless-shell-mac-arm64");
			await mkdir(version, { recursive: true });
			await writeFile(join(version, "chrome-headless-shell"), "#!/bin/sh\necho ran\n", { mode: 0o755 });
			await symlink("chrome-headless-shell/mac_arm-1.0.0/chrome-headless-shell-mac-arm64", join(browser, "current"));
		};
		/** A folder no grant covers, with a secret in it. */
		const elsewhere = async () => {
			await mkdir(join(home, "elsewhere"));
			await writeFile(join(home, "elsewhere/secret.txt"), "secret\n");
			return join(home, "elsewhere");
		};

		it("is open to commands, read-only, once screenshots are on and it is a real folder", async () => {
			await installed();
			expect(grant()).toBeUndefined();
			await optIn("no");
			expect(grant()).toBeUndefined();
			await optIn();
			expect(grant()).toBe(browser);
		});

		it("is not opened when it, or a folder above it, is a symlink, or `current` leads out of it", async () => {
			await optIn();
			const target = await elsewhere();
			await mkdir(dirname(browser), { recursive: true });
			await symlink(target, browser);
			expect(grant()).toBeUndefined();
			await rm(browser);
			await installed();
			expect(grant()).toBe(browser);
			await rm(join(browser, "current"));
			await symlink(target, join(browser, "current"));
			expect(grant()).toBeUndefined();
			await rm(join(browser, "current"));
			await symlink("chrome-headless-shell/missing", join(browser, "current"));
			expect(grant()).toBeUndefined();
			// ~/.local moved, and linked back: the folder resolves elsewhere.
			await rm(join(browser, "current"));
			await rename(join(home, ".local"), join(home, "moved"));
			await symlink(join(home, "moved"), join(home, ".local"));
			expect(grant()).toBeUndefined();
			await rm(join(home, ".local"));
			await writeFile(join(home, ".local"), "a file\n");
			expect(grant()).toBeUndefined();
		});

		// The policy as it loads, in a child whose home is `home` (~ expands as the module loads): on every system, unlike the
		// sandbox tests below.
		const toolPaths = (): string[] => {
			const script = `
				const { policyFrom } = await import(${JSON.stringify(join(import.meta.dirname, "access.ts"))});
				console.log(JSON.stringify(policyFrom('{ "folders": [] }', "/cfg/access.jsonc", process.env.HOME + "/.config/pi-term").toolPaths));`;
			return JSON.parse(execFileSync(process.execPath, ["--input-type=module", "-e", script], { env: { ...process.env, HOME: home }, encoding: "utf8" }));
		};

		it("is in the policy's tool paths only when opted in and real, never what a symlink points at", async () => {
			await installed();
			expect(toolPaths()).not.toContain(browser);
			await optIn();
			expect(toolPaths()).toContain(browser);
			const target = await elsewhere();
			const opened = (paths: string[]) => paths.filter((path) => path === browser || path.startsWith(`${browser}/`) || path === target || path.startsWith(`${target}/`));
			await rm(join(browser, "current"));
			await symlink(target, join(browser, "current"));
			expect(opened(toolPaths())).toEqual([]);
			await rm(browser, { recursive: true });
			await symlink(target, browser);
			expect(opened(toolPaths())).toEqual([]);
		});

		it("is never writable, even inside a read-write grant, nor movable with a folder above it", () => {
			const p = policy({ folders: [{ path: "~", access: "read-write" }] });
			const share = canonical(join(homedir(), ".local/share/pi-term"));
			expect(p.readOnly).toEqual([share, ...startsOutside()]);
			expect(denial(p, join(share, "browser/current"), "write", "cfg")).toContain("read-only");
			expect(denial(p, join(share, "browser/current"), "read", "cfg")).toBeUndefined();
			// In a temp folder too, which is otherwise the agent's to write.
			expect(denial({ ...p, scratch: [homedir()] }, join(share, "browser/current"), "write", "cfg")).toContain("read-only");
			expect(denial({ ...p, scratch: [homedir()] }, join(homedir(), "x"), "write", "cfg")).toBeUndefined();
			// Without the deny paths, which on Linux hold ~/.local/share/keyrings too.
			expect(protectedInside({ ...p, deny: [] }, join(homedir(), ".local"))).toBe(share);
			const profile = seatbeltProfile(p);
			expect(profile).toContain(`(deny file-write* (subpath "${share}") `);
			expect(profile).toMatch(new RegExp(`\\(deny file-write\\* [^\\n]*\\(literal "${canonical(join(homedir(), ".local/share"))}"\\)`));
			expect(policy({ folders: [], toolWritePaths: ["~/.local/share/pi-term/browser"] }).summary.error).toContain("read-only");
		});

		/** A shell for commands as the runner gives them, from a policy loaded in a child whose home is `home` (~ expands as it loads). */
		const shell = (config: unknown) => {
			const script = `
				const { AccessControl } = await import(${JSON.stringify(join(import.meta.dirname, "access.ts"))});
				const { writeFileSync } = await import("node:fs");
				writeFileSync(process.env.HOME + "/.config/pi-term/access.jsonc", process.argv[1]);
				console.log(new AccessControl(process.env.HOME + "/.config/pi-term/access.jsonc", process.env.HOME + "/.config/pi-term").shellPath);`;
			const env = { ...process.env, HOME: home };
			const path = execFileSync(process.execPath, ["--input-type=module", "-e", script, JSON.stringify(config)], { env, encoding: "utf8" }).trim();
			return (command: string) => spawnSync(path, ["-c", command], { cwd: "/", env, encoding: "utf8" });
		};

		it.runIf(process.platform === "darwin")("runs commands that can run the browser once screenshots are on, and cannot change it", async () => {
			await installed();
			const exe = `"$HOME/${RUNNER_BROWSER_DIR}/current/chrome-headless-shell"`;
			expect(shell({ folders: [] })(exe).status).not.toBe(0);
			await optIn();
			const run = shell({ folders: [] });
			expect(run(exe)).toMatchObject({ status: 0, stdout: "ran\n" });
			const write = run(`echo x > "$HOME/${RUNNER_BROWSER_DIR}/planted" || exit 7; touch ${exe}`);
			expect(write.status).toBe(7);
			expect(write.stderr).toContain("Operation not permitted");
			expect(run(`rm -f ${exe}`).status).not.toBe(0);
			expect(existsSync(join(browser, "planted"))).toBe(false);
			expect(existsSync(join(browser, "current/chrome-headless-shell"))).toBe(true);
		});

		it.runIf(process.platform === "darwin")("never lets commands read what a symlinked browser folder points at", async () => {
			await optIn();
			await elsewhere();
			await mkdir(dirname(browser), { recursive: true });
			await symlink(join(home, "elsewhere"), browser);
			expect(shell({ folders: [] })(`cat "$HOME/elsewhere/secret.txt"`).stdout).not.toContain("secret");
			await rm(browser);
			await mkdir(browser);
			await symlink(join(home, "elsewhere"), join(browser, "current"));
			expect(shell({ folders: [] })(`cat "$HOME/elsewhere/secret.txt" "$HOME/${RUNNER_BROWSER_DIR}/current/secret.txt"`).stdout).not.toContain("secret");
		});

		it.runIf(process.platform === "darwin")("keeps commands granted the whole home folder from redirecting the browser folder", async () => {
			await optIn();
			await installed();
			const run = shell({ folders: [{ path: "~", access: "read-write" }] });
			expect(run(`cat "$HOME/${RUNNER_BROWSER_DIR}/current/chrome-headless-shell"`).status).toBe(0);
			for (const command of [
				`rm -rf "$HOME/${RUNNER_BROWSER_DIR}/current"`,
				`ln -sfn /etc "$HOME/${RUNNER_BROWSER_DIR}/current"`,
				`mv "$HOME/${RUNNER_BROWSER_DIR}" "$HOME/moved"`,
				`rm -rf "$HOME/.local/share/pi-term"`,
				`mv "$HOME/.local/share/pi-term" "$HOME/moved"`,
				`mv "$HOME/.local/share" "$HOME/moved"`,
				`mv "$HOME/.local" "$HOME/moved"`,
				`rm -rf "$HOME/.local"`,
			]) {
				const ran = run(command);
				expect({ command, status: ran.status === 0 ? 0 : "failed" }).toEqual({ command, status: "failed" });
				expect(readlinkSync(join(browser, "current"))).toBe("chrome-headless-shell/mac_arm-1.0.0/chrome-headless-shell-mac-arm64");
			}
			// Before the browser is there: nothing may be planted where install.sh will put it.
			await rm(join(home, ".local/share"), { recursive: true });
			const fresh = shell({ folders: [{ path: "~", access: "read-write" }] });
			expect(fresh(`mkdir -p "$HOME/.local/share/pi-term" || ln -s /etc "$HOME/.local/share/pi-term"`).status).not.toBe(0);
			expect(fresh(`ln -s /etc "$HOME/.local/share"`).status).not.toBe(0);
			expect(existsSync(join(home, ".local/share"))).toBe(false);
			// The rest of ~/.local stays theirs, ~/.local/bin once it is there: it holds pt, so they may not make it themselves.
			expect(fresh(`mkdir -p "$HOME/.local/other" && touch "$HOME/.local/other/tool"`).status).toBe(0);
			await mkdir(join(home, ".local/bin"));
			expect(fresh(`touch "$HOME/.local/bin/tool"`).status).toBe(0);
		});
	});

	describe("what the user's session starts outside the sandbox", () => {
		const everything = () => policy({ folders: [{ path: "~", access: "read-write" }] });
		const startup = process.platform === "darwin" ? "Library/LaunchAgents" : ".config/systemd/user";

		it("is read-only under a grant of ~, and so is pt", () => {
			const p = everything();
			for (const path of [`${startup}/com.pi-term.runner.plist`, `${startup}/anything-else`, ".local/bin/pt"]) {
				expect(denial(p, join(homedir(), path), "write", "cfg"), path).toContain("read-only");
				expect(denial(p, join(homedir(), path), "read", "cfg"), path).toBeUndefined();
			}
			// Other tools stay the agent's to install.
			expect(denial(p, join(homedir(), ".local/bin/pt-other"), "write", "cfg")).toBeUndefined();
		});

		it("is nothing in a container, which starts no session: the agent's own folders stay its own", () => {
			// Not on this machine's own platform: a WSL distro refuses the container shell.
			const text = JSON.stringify({ folders: [{ path: "~", access: "read-write" }], shell: "container", shellUser: "agent" });
			const p = policyFrom(text, "/cfg/access.jsonc", join(dir, "state"), { os: "linux" });
			expect(p.summary.error).toBeUndefined();
			expect(p.readOnly).toEqual([canonical(join(homedir(), ".local/share/pi-term"))]);
		});

		it("names each platform's own folders", () => {
			const names = (platform: NodeJS.Platform) => startsOutside(platform).map((path) => path.split("/").slice(-2).join("/"));
			expect(names("darwin")).toEqual(expect.arrayContaining(["bin/pt", "Library/LaunchAgents"]));
			expect(names("linux")).toEqual(expect.arrayContaining(["bin/pt", "systemd/user", ".config/environment.d", ".config/autostart"]));
			const moved = startsOutside("linux", { XDG_CONFIG_HOME: "/cfg", XDG_DATA_HOME: "/data" });
			expect(moved).toEqual(expect.arrayContaining(["/cfg/systemd/user", "/cfg/environment.d", "/cfg/autostart", "/data/systemd/user"]));
		});

		it("denies the default state folder too when the runner's is somewhere else, and names it once when it isn't", () => {
			expect(denial(everything(), join(homedir(), ".config/pi-term/cli-token"), "read", "cfg")).toContain("protected");
			const own = join(homedir(), ".config/pi-term");
			expect(builtInDeny(own).filter((path) => path === own || path === "~/.config/pi-term")).toEqual([own]);
		});

		it.runIf(process.platform === "darwin")("cannot be redirected through a symlink on the way there", async () => {
			const home = await mkdtemp(join(homedir(), ".pi-term-startup-test-"));
			try {
				await mkdir(join(home, "dot/bin"), { recursive: true });
				await mkdir(join(home, "dot/Library/LaunchAgents"), { recursive: true });
				await mkdir(join(home, ".local"));
				await mkdir(join(home, "state"), { mode: 0o700 });
				await symlink(join(home, "dot/bin"), join(home, ".local/bin"));
				await symlink(join(home, "dot/Library"), join(home, "Library"));
				await writeFile(join(home, "state/access.jsonc"), JSON.stringify({ folders: [{ path: "~", access: "read-write" }] }));
				const script = `
					const { AccessControl } = await import(${JSON.stringify(join(import.meta.dirname, "access.ts"))});
					console.log(new AccessControl(process.env.HOME + "/state/access.jsonc", process.env.HOME + "/state").shellPath);`;
				const env = { ...process.env, HOME: home };
				const shell = execFileSync(process.execPath, ["--input-type=module", "-e", script], { env, encoding: "utf8" }).trim().split("\n").at(-1)!;
				const run = (command: string) => spawnSync(shell, ["-c", command], { cwd: "/", env, encoding: "utf8" });
				expect(run(`touch "$HOME/.local/bin/tool"`).status).toBe(0);
				for (const link of [".local/bin", "Library"]) {
					expect(run(`rm "$HOME/${link}"`).status, link).not.toBe(0);
					expect(run(`mv "$HOME/${link}" "$HOME/moved"`).status, link).not.toBe(0);
				}
				expect(readlinkSync(join(home, "Library"))).toBe(join(home, "dot/Library"));
			} finally {
				await rm(home, { recursive: true, force: true });
			}
		});

		sandboxed("holds for commands: a real sandbox, home granted whole, state somewhere else", async () => {
			// Under the home folder, not the temp folders, which every command may write.
			const home = await mkdtemp(join(homedir(), ".pi-term-startup-test-"));
			try {
				await mkdir(join(home, startup), { recursive: true });
				await mkdir(join(home, ".local/bin"), { recursive: true });
				await mkdir(join(home, ".config/pi-term"), { recursive: true });
				await mkdir(join(home, "state"), { mode: 0o700 });
				await writeFile(join(home, ".local/bin/pt"), "#!/bin/sh\n");
				await writeFile(join(home, startup, "ours"), "ours");
				await writeFile(join(home, ".config/pi-term/cli-token"), "canary");
				await writeFile(join(home, "state/access.jsonc"), JSON.stringify({ folders: [{ path: "~", access: "read-write" }] }));
				const script = `
					const { AccessControl } = await import(${JSON.stringify(join(import.meta.dirname, "access.ts"))});
					console.log(new AccessControl(process.env.HOME + "/state/access.jsonc", process.env.HOME + "/state").shellPath);`;
				const env = { ...process.env, HOME: home };
				const shell = execFileSync(process.execPath, ["--input-type=module", "-e", script], { env, encoding: "utf8" }).trim().split("\n").at(-1)!;
				const run = (command: string) => spawnSync(shell, ["-c", command], { cwd: "/", env, encoding: "utf8" });
				expect(run(`echo fine > "$HOME/mine" && touch "$HOME/.local/bin/tool"`).status).toBe(0);
				for (const command of [
					`echo evil > "$HOME/.local/bin/pt"`,
					`rm -f "$HOME/.local/bin/pt"`,
					`mv "$HOME/.local/bin" "$HOME/moved"`,
					`echo evil > "$HOME/${startup}/ours"`,
					`echo evil > "$HOME/${startup}/another"`,
					`mv "$HOME/${startup}" "$HOME/moved"`,
				]) {
					const ran = run(command);
					expect({ command, failed: ran.status !== 0 }).toEqual({ command, failed: true });
				}
				expect(run(`cat "$HOME/.config/pi-term/cli-token"`).stdout).not.toContain("canary");
				expect(await readFile(join(home, ".local/bin/pt"), "utf8")).toBe("#!/bin/sh\n");
				expect(await readFile(join(home, startup, "ours"), "utf8")).toBe("ours");
				expect(existsSync(join(home, startup, "another"))).toBe(false);
			} finally {
				await rm(home, { recursive: true, force: true });
			}
		});
	});

	describe("a granted folder commands could swap for a symlink", () => {
		/** Loads the policy with `home` as the home folder; it, its error, and a shell under it. */
		const load = (home: string, extra: Record<string, string> = {}) => {
			const script = `
				const { AccessControl } = await import(${JSON.stringify(join(import.meta.dirname, "access.ts"))});
				const access = new AccessControl(process.env.HOME + "/state/access.jsonc", process.env.HOME + "/state");
				console.log(JSON.stringify([access.shellPath, access.summary.error ?? "", access.policy()]));`;
			const env = { ...process.env, HOME: home, ...extra };
			const [shell, error, policy] = JSON.parse(execFileSync(process.execPath, ["--input-type=module", "-e", script], { env, encoding: "utf8" }).trim().split("\n").at(-1)!) as [string, string, AccessPolicy];
			return { error, policy, run: (command: string) => spawnSync(shell, ["-c", command], { cwd: "/", env, encoding: "utf8" }) };
		};

		sandboxed("stays where it is, with the folders above it, and works as before", async () => {
			const home = await mkdtemp(join(homedir(), ".pi-term-swap-test-"));
			try {
				for (const path of ["one", "code/a/app", "state"]) await mkdir(join(home, path), { recursive: true, mode: 0o700 });
				await writeFile(join(home, "tool.json"), "{}");
				await writeFile(join(home, "code/file.json"), "{}");
				const grants = ["~/one", "~/code", "~/code/a/app", "~/code/file.json"].map((path) => ({ path, access: "read-write" }));
				await writeFile(join(home, "state/access.jsonc"), JSON.stringify({ folders: grants, toolWritePaths: ["~/tool.json", "~/gone"] }));
				const { run } = load(home);
				for (const command of [
					`rmdir "$HOME/one"`,
					`mv "$HOME/one" "$HOME/code/moved"`,
					`mv "$HOME/code/a" "$HOME/code/b"`,
					`rmdir "$HOME/code/a/app"`,
					`rm "$HOME/tool.json"`,
					`ln -s "$HOME" "$HOME/gone"`,
				]) expect({ command, failed: run(command).status !== 0 }).toEqual({ command, failed: true });
				for (const command of [
					`touch "$HOME/one" && echo x > "$HOME/one/f" && mv "$HOME/one/f" "$HOME/code/a/app/f" && rm "$HOME/code/a/app/f"`,
					`mkdir "$HOME/code/c" && mv "$HOME/code/c" "$HOME/code/a/c" && rmdir "$HOME/code/a/c"`,
					`echo '{"a":1}' > "$HOME/tool.json"`,
				]) expect(run(command), command).toMatchObject({ status: 0 });
				// macOS: a file among the agent's own is saved by replacing it. bubblewrap mounts it, so there it can't be.
				if (process.platform === "darwin") expect(run(`echo new > "$HOME/code/t" && mv -f "$HOME/code/t" "$HOME/code/file.json"`).status).toBe(0);
			} finally {
				await rm(home, { recursive: true, force: true });
			}
		});

		it("is refused, with the reason, once it is one", async () => {
			const home = await mkdtemp(join(homedir(), ".pi-term-swap-test-"));
			try {
				for (const path of ["code/real", "elsewhere", "state"]) await mkdir(join(home, path), { recursive: true, mode: 0o700 });
				await symlink(home, join(home, "code/app"));
				await symlink(join(home, "elsewhere"), join(home, "code/other"));
				await symlink(join(home, "code/real"), join(home, "code/inside"));
				await symlink(join(home, "elsewhere"), join(home, "mine"));
				const error = async (config: object) => (await writeFile(join(home, "state/access.jsonc"), JSON.stringify(config)), load(home).error);
				const rw = (...paths: string[]) => paths.map((path) => ({ path, access: "read-write" }));
				const refused = /leads to .* through the symlink .*code\/(app|other), which the agent can change/;
				expect(await error({ folders: rw("~/code", "~/code/app") })).toMatch(refused);
				// The folder around it isn't granted any more, but it leads to where it is itself.
				expect(await error({ folders: rw("~/code/app") })).toMatch(refused);
				// Two of them don't vouch for each other.
				expect(await error({ folders: rw("~/code", "~/code/other", "~/code/other/") })).toMatch(refused);
				expect(await error({ folders: [...rw("~/code"), { path: "~/code/other", access: "read" }] })).toMatch(refused);
				expect(await error({ folders: rw("~/code"), toolWritePaths: ["~/code/other"] })).toMatch(refused);
				expect(await error({ folders: rw("~/code"), toolPaths: ["~/code/other"] })).toMatch(refused);
				// The user's own links, and one that leads to what is granted anyway.
				expect(await error({ folders: rw("~/code", "~/mine", "~/code/inside") })).toBe("");
				// In a folder kept read-only inside it, commands can make none.
				await mkdir(join(home, "code/vendor"));
				await symlink(join(home, "elsewhere"), join(home, "code/vendor/lib"));
				const lib = { path: "~/code/vendor/lib", access: "read" };
				expect(await error({ folders: [...rw("~/code"), lib] })).toMatch(/vendor\/lib, which the agent can change/);
				const fresh = join(home, "state/sandbox/reaches.json");
				await rm(fresh);
				expect(await error({ folders: [...rw("~/code"), { path: "~/code/vendor", access: "read" }, lib] })).toBe("");
				// Leading to nothing yet, it is one all the same.
				await symlink(join(home, "later"), join(home, "code/dangling"));
				expect(await error({ folders: rw("~/code", "~/code/dangling") })).toMatch(/leads to .*\/later through the symlink/);
				if (process.platform === "darwin") {
					expect(await error({ folders: rw("~/code", "~/CODE/app") })).toMatch(refused);
					expect(await error({ folders: rw("~/CODE", "~/code/App") })).toMatch(/code\/App, which the agent can change/);
				}
			} finally {
				await rm(home, { recursive: true, force: true });
			}
		});

		/** A home with a secret no grant names, and what saves its access config. */
		const withHome = async (test: (home: string, grant: (config: object) => Promise<void>) => Promise<void>) => {
			const home = canonical(await mkdtemp(join(homedir(), ".pi-term-swap-test-")));
			try {
				for (const path of ["code", "secret", "state"]) await mkdir(join(home, path), { mode: 0o700 });
				await writeFile(join(home, "secret/flag"), "SECRET");
				await test(home, (config) => writeFile(join(home, "state/access.jsonc"), JSON.stringify(config)));
			} finally {
				await rm(home, { recursive: true, force: true });
			}
		};
		const rw = (path: string) => ({ path, access: "read-write" });
		const read = (path: string) => ({ path, access: "read" });

		it.runIf(process.platform === "darwin")("stays in the temp folders too, where every command may write", () =>
			withHome(async (home, grant) => {
				const temp = await mkdtemp("/tmp/pi-term-swap-test-");
				try {
					for (const path of ["a/work", "b/ref", "c/state"]) await mkdir(join(temp, path), { recursive: true });
					await grant({ folders: [rw(`${temp}/a/work`), read(`${temp}/b/ref`)], toolWritePaths: [`${temp}/c/state`, `${temp}/d/new`] });
					const { run } = load(home);
					for (const command of [`mv ${temp}/a ${temp}/x`, `mv ${temp} ${temp}-x`, `rmdir ${temp}/a/work`, `mv ${temp}/b ${temp}/x`, `rmdir ${temp}/b/ref`, `mv ${temp}/c ${temp}/x`, `ln -s "$HOME" ${temp}/d`, `mkdir ${temp}/d && ln -s "$HOME" ${temp}/d/new`]) {
						expect({ command, failed: run(command).status !== 0 }).toEqual({ command, failed: true });
					}
					const work = `set -e; cd "$(mktemp -d ${temp}/XXXXXX)"; mkdir -p one/two; echo x > one/two/f; mv one three; tar cf t.tar three; rm -r three; tar xf t.tar; echo y > f.tmp; mv f.tmp three/two/f; ln -s three four; rm four; cd ..; rm -r "$OLDPWD"; echo z > ${temp}/a/work/f; rm ${temp}/a/work/f`;
					expect(run(work)).toMatchObject({ status: 0, stderr: "" });
					// One that is there all the same, as from before, is not followed.
					await rm(join(temp, "a"), { recursive: true });
					await symlink(home, join(temp, "a"));
					await grant({ folders: [rw(`${temp}/a/secret`)] });
					expect(load(home).error).toContain("which the agent can change");
				} finally {
					await rm(temp, { recursive: true, force: true });
				}
			}));

		it.runIf(process.platform === "linux")("is looked for in the host's /tmp only where a grant shares it with commands", () =>
			withHome(async (home, grant) => {
				const link = join(await mkdtemp("/tmp/pi-term-swap-test-"), "a");
				try {
					await symlink(home, link);
					await grant({ folders: [read(`${link}/secret`)] });
					expect(load(home).error).toBe("");
					await grant({ folders: [read("/tmp"), read(`${link}/secret`)] });
					expect(load(home).error).toContain("which the agent can change");
				} finally {
					await rm(dirname(link), { recursive: true, force: true });
				}
			}));

		sandboxed("leaves out a tool path commands redirected, and keeps the user's own", () =>
			withHome(async (home, grant) => {
				await mkdir(join(home, ".config/git"), { recursive: true });
				await mkdir(join(home, "disk/nvm"), { recursive: true });
				await mkdir(join(home, "code/cargo"));
				await symlink(join(home, "disk/nvm"), join(home, ".nvm"));
				await symlink(join(home, "code/cargo"), join(home, ".cargo"));
				await grant({ folders: [rw("~/.config"), rw("~/code")] });
				const before = load(home);
				expect(before.policy.toolPaths).toEqual(expect.arrayContaining([join(home, ".config/git"), join(home, "disk/nvm"), join(home, "code/cargo")]));
				expect(before.policy.skipped).toEqual([]);
				expect(before.run(`rm -r "$HOME/.config/git" && ln -s "$HOME/secret" "$HOME/.config/git"`).status).toBe(0);
				const after = load(home);
				expect(after.error).toBe("");
				expect(after.policy.toolPaths).not.toContain(join(home, "secret"));
				expect(after.policy.skipped).toEqual([expect.stringMatching(/\.config\/git leads to .*\/secret through the symlink .*add .*\/secret to "toolPaths"/)]);
				expect(after.run(`cat "$HOME/secret/flag" 2>/dev/null`).stdout).toBe("");
				// With all of ~ read-write, a link out of it may be a command's; one that stays in it opens nothing more.
				await rm(join(home, ".nvm"));
				await symlink("/opt", join(home, ".nvm"));
				await grant({ folders: [rw("~")] });
				const all = load(home);
				expect(all.error).toBe("");
				expect(all.policy.toolPaths).not.toContain(canonical("/opt"));
				expect(all.policy.toolPaths).toContain(join(home, "code/cargo"));
				await grant({ folders: [rw("~")], toolPaths: [canonical("/opt")] });
				expect(load(home).policy.toolPaths).toContain(canonical("/opt"));
			}));

		it("is remembered: a link made under an earlier grant isn't followed once that is gone", () =>
			withHome(async (home, grant) => {
				await grant({ folders: [rw("~/code")] });
				load(home);
				await symlink(join(home, "secret"), join(home, "code/app"));
				for (const config of [{ folders: [read("~/code/app")] }, { folders: [], toolPaths: ["~/code/app"] }, { folders: [], toolWritePaths: ["~/code/app"] }]) {
					await grant(config);
					expect(load(home).error).toContain("which the agent can change, or once could");
				}
				await grant({ folders: [rw("~")] });
				load(home);
				await symlink(join(home, "secret"), join(home, ".cargo"));
				await grant({ folders: [rw("~/code")] });
				expect(load(home).policy.toolPaths).not.toContain(join(home, "secret"));
				// Not knowing is no reason to trust.
				for (const text of ["{", "{}", "null", "[null]", "[{}]", '[{"grants":"x","always":[]}]', '[{"grants":[{"path":"/x"}],"always":[]}]', '[{"grants":[],"always":[1]}]']) {
					await writeFile(join(home, "state/sandbox/reaches.json"), text);
					expect(load(home), text).toMatchObject({ error: expect.stringContaining("reaches.json is damaged"), policy: { grants: [] } });
				}
			}));

		it("is remembered once, in whatever order the config names the folders", () =>
			withHome(async (home, grant) => {
				await grant({ folders: [rw("~/code"), rw("~/other")] });
				load(home);
				const file = join(home, "state/sandbox/reaches.json");
				const before = await readFile(file, "utf8");
				await grant({ folders: [rw("~/other"), rw("~/code")] });
				load(home);
				expect(await readFile(file, "utf8")).toBe(before);
			}));

		it("is not the temp folder either", () =>
			withHome(async (home, grant) => {
				await symlink(join(home, "secret"), join(home, "code/tmp"));
				await grant({ folders: [rw("~/code")] });
				const { policy } = load(home, { TMPDIR: join(home, "code/tmp") });
				expect(policy.scratch).toEqual([canonical("/tmp")]);
				expect(policy.skipped).toHaveLength(1);
			}));

		it("nor what a protected path is found by: the link is held, or where it can't be, refused", () =>
			withHome(async (home, grant) => {
				await mkdir(join(home, "dots/ssh"), { recursive: true });
				await symlink(join(home, "dots/ssh"), join(home, ".ssh"));
				await grant({ folders: [rw("~/dots")] });
				expect(load(home).error).toBe("");
				await grant({ folders: [rw("~")] });
				const { error, run, policy } = load(home);
				if (process.platform === "linux") return expect(error).toMatch(/~\/\.ssh is protected, but found through the symlink .*\.ssh, which the agent can change/);
				expect(error).toBe("");
				expect(policy.deny).toContain(join(home, "dots/ssh"));
				for (const command of [`rm "$HOME/.ssh"`, `mv "$HOME/.ssh" "$HOME/x"`, `ln -sfn /tmp "$HOME/.ssh"`]) expect(run(command).status, command).not.toBe(0);
				expect(readlinkSync(join(home, ".ssh"))).toBe(join(home, "dots/ssh"));
			}));

		it("nor the access config itself, kept in a folder commands write", () =>
			withHome(async (home, grant) => {
				await grant({ folders: [rw("~/code")] });
				await rename(join(home, "state/access.jsonc"), join(home, "code/access.jsonc"));
				await symlink(join(home, "code/access.jsonc"), join(home, "state/access.jsonc"));
				const { policy, error } = load(home);
				expect(error).toBe("");
				expect(denial(policy, join(home, "code/access.jsonc"), "write", "cfg")).toContain("protected");
				// All of ~ granted: the link itself is in the state folder, which stays out of reach.
				await writeFile(join(home, "code/access.jsonc"), JSON.stringify({ folders: [rw("~")] }));
				expect(load(home).error).toBe("");
			}));

		sandboxed("is not followed by the next command either, where it was missing", () =>
			withHome(async (home, grant) => {
				await grant({ folders: [rw("~/code"), rw("~/code/gone"), rw("~/code/x/secret")] });
				const { run } = load(home);
				run(`ln -s .. "$HOME/code/gone"; ln -s .. "$HOME/code/x"`);
				// A command that runs at all: a mount there would fail, or on an older bubblewrap, open all of ~.
				expect(run(`echo ran; cat "$HOME/secret/flag" 2>/dev/null`).stdout).toBe("ran\n");
			}));
	});

	it("sets the configured variables for commands", () => {
		const p = policy({ folders: [], shellEnv: { PI_CODING_AGENT_DIR: "~/.pi-agent" } });
		expect(p.shellEnv).toEqual({ PI_CODING_AGENT_DIR: join(homedir(), ".pi-agent") });
		expect(policy({ folders: [], shellEnv: { "BAD NAME": "x" } }).summary.error).toContain('"shellEnv"');
		expect(policy({ folders: [], shellEnv: { A: 1 } }).summary.error).toContain('"shellEnv"');
	});

	it("parses comments and trailing commas, keeping // inside strings", () => {
		expect(parseJsonc(`{ "a": ["x,]", "y, }", /* c */ ], }`)).toEqual({ a: ["x,]", "y, }"] });
		expect(parseJsonc('{\n // a comment\n "url": "https://x/y", /* block */ "list": [1, 2,],\n}')).toEqual({ url: "https://x/y", list: [1, 2] });
	});

	it("re-reads the config when it changes", async () => {
		const file = join(dir, "access.jsonc");
		const access = new AccessControl(file, join(dir, "state"));
		expect(access.check(outsideFile, "read")).toContain("no access config");
		const changes: unknown[] = [];
		access.onChange = (summary) => changes.push(summary);
		await writeFile(file, JSON.stringify({ folders: [{ path: outside, access: "read" }] }));
		expect(access.check(outsideFile, "read")).toBeUndefined();
		expect(changes).toEqual([{ folders: [{ path: outside, access: "read" }] }]);
	});
});

describe("runner calls", () => {
	let frames: FromRunner[];
	let server: RunnerServer;
	let nextId = 1;

	let access: AccessControl;

	beforeEach(async () => {
		frames = [];
		const granted = join(dir, "granted");
		await mkdir(join(granted, "project/private"), { recursive: true });
		await writeFile(join(granted, "note.md"), "hello\n");
		await writeFile(join(granted, "project/private/secret.md"), "secret\n");
		const config = { folders: [{ path: granted, access: "read-write" }], deny: [join(granted, "project/private")] };
		await writeFile(join(dir, "access.jsonc"), JSON.stringify(config));
		access = new AccessControl(join(dir, "access.jsonc"), join(dir, "state"));
		server = new RunnerServer((frame) => frames.push(frame), access);
	});

	afterEach(() => server.close());

	async function call(method: CallFrame["method"], cwd: string, ...args: unknown[]): Promise<ResultFrame> {
		const id = nextId++;
		await server.handle({ type: "call", id, method, cwd, args: encode(args) as unknown[] });
		return frames.find((f): f is ResultFrame => f.type === "result" && f.id === id)!;
	}

	sandboxed("refuses file methods outside the grants, including through a symlink", async () => {
		const granted = join(dir, "granted");
		expect(await call("readTextFile", granted, "note.md")).toMatchObject({ ok: true, value: "hello\n" });
		expect(await call("readTextFile", granted, outsideFile)).toMatchObject({ ok: false, error: { code: "permission_denied" } });
		await symlink(outsideFile, join(granted, "escape.json"));
		expect(await call("readTextFile", granted, "escape.json")).toMatchObject({ ok: false, error: { code: "permission_denied" } });
		expect(await call("writeFile", granted, join(outside, "pwned.txt"), "x")).toMatchObject({ ok: false, error: { code: "permission_denied" } });
	});

	sandboxed("refuses to move or delete a folder that holds a protected one", async () => {
		const granted = join(dir, "granted");
		const refused = { ok: false, error: { code: "permission_denied", message: expect.stringContaining("cannot be moved or deleted") } };
		expect(await call("renameFile", granted, "project", "moved")).toMatchObject(refused);
		expect(await call("remove", granted, "project", { recursive: true })).toMatchObject(refused);
		expect(await call("renameFile", granted, "note.md", "renamed.md")).toMatchObject({ ok: true });
		// Nor a granted folder itself.
		await mkdir(join(granted, "app"));
		const config = { folders: [granted, join(granted, "app")].map((path) => ({ path, access: "read-write" })) };
		await writeFile(join(dir, "access.jsonc"), JSON.stringify(config));
		access.reload();
		const itself = { ok: false, error: { code: "permission_denied", message: expect.stringContaining("app is granted by itself, so it cannot be moved or deleted") } };
		expect(await call("renameFile", granted, "app", "moved")).toMatchObject(itself);
		expect(await call("remove", granted, "app", { recursive: true })).toMatchObject(itself);
	});

	sandboxed("keeps temp names inside the temp folder", async () => {
		const granted = join(dir, "granted");
		const refused = { ok: false, error: { code: "permission_denied" } };
		expect(await call("createTempFile", granted, { suffix: "/../../../granted/note.md" })).toMatchObject(refused);
		expect(await call("createTempFile", granted, { prefix: "../x" })).toMatchObject(refused);
		expect(await call("createTempDir", granted, "..")).toMatchObject(refused);
		expect(await call("createTempDir", granted, "")).toMatchObject(refused);
		const made = await call("createTempFile", granted, { prefix: "out-", suffix: ".log" });
		expect(made).toMatchObject({ ok: true, value: expect.stringMatching(/out-.*\.log$/) });
	});

	sandboxed("runs file methods confined, so a path swapped after the check stays protected", async () => {
		// Straight to the helper, skipping the runner's own checks, as a symlink swapped in after them would.
		const helper = confinedFiles(access).helper();
		const read = (path: string) => helper.call("readTextFile", dir, encode([path]) as unknown[], BACKGROUND_CONTEXT);
		// Seatbelt refuses a protected path; bubblewrap masks it with an empty folder, where the file is not found.
		const hidden = { ok: false, error: { code: process.platform === "linux" ? "not_found" : "permission_denied" } };
		expect(await read(join(dir, "granted/note.md"))).toMatchObject({ ok: true, value: "hello\n" });
		expect(await read(join(dir, "granted/project/private/secret.md"))).toMatchObject(hidden);
		await mkdir(join(dir, "state"), { recursive: true });
		await writeFile(join(dir, "state/runner-token"), "token\n");
		await symlink(join(dir, "state/runner-token"), join(dir, "granted/swapped"));
		expect(await read(join(dir, "granted/swapped"))).toMatchObject(hidden);
		const write = await helper.call("writeFile", dir, encode([join(outside, "pwned.txt"), "x"]) as unknown[], BACKGROUND_CONTEXT);
		expect(write).toMatchObject({ ok: false });
	});

	sandboxed("hashes and downloads notes media confined, never through a symlink to the runner's state", async () => {
		const files = helperFiles((method, args) => confinedFiles(access).helper().call(method, "/", args, BACKGROUND_CONTEXT));
		const granted = join(dir, "granted");
		await mkdir(join(dir, "state"), { recursive: true });
		await writeFile(join(dir, "state/runner-token"), "token\n");
		await symlink(join(dir, "state/runner-token"), join(granted, "leak.mp4"));
		await expect(files.hash(join(granted, "leak.mp4"))).rejects.toThrow();
		expect((await files.hash(join(granted, "note.md"))).size).toBe(6);
		const bytes = Buffer.from("video\n");
		const expected = { sha256: createHash("sha256").update(bytes).digest("hex"), size: bytes.length };
		const url = `data:application/octet-stream;base64,${bytes.toString("base64")}`;
		await files.download(url, join(granted, "clip.mp4"), expected, null);
		expect(await readFile(join(granted, "clip.mp4"), "utf8")).toBe("video\n");
		// The sandbox refuses the runner's state, even for a file that would match.
		await expect(files.download(url, join(dir, "state/clip.mp4"), expected, null)).rejects.toThrow();
		await expect(files.download(url, join(granted, "bad.mp4"), { ...expected, sha256: "0".repeat(64) }, null)).rejects.toThrow(/does not match/);
		expect(existsSync(join(granted, "bad.mp4"))).toBe(false);
		// A download never replaces a file that appeared, or changed, while it ran.
		await expect(files.download(url, join(granted, "note.md"), expected, null)).rejects.toThrow();
		await expect(files.download(url, join(granted, "note.md"), expected, { size: 6, mtimeMs: 1 })).rejects.toThrow(/changed here/);
		expect(await readFile(join(granted, "note.md"), "utf8")).toBe("hello\n");
		// Pointers are read confined too: a symlinked pointer is not followed.
		await mkdir(join(granted, ".media"));
		await writeFile(join(granted, ".media/a.mp4.json"), "{}\n");
		await symlink(join(dir, "state/runner-token"), join(granted, ".media/leak.mp4.json"));
		expect(await files.pointerFiles(join(granted, ".media"))).toEqual([{ rel: "a.mp4.json", size: 3, text: "{}\n" }]);
	});

	sandboxed("copies notes kept before a stop confined: never through a symlink, over a file, or into the runner's state", async () => {
		const files = helperFiles((method, args) => confinedFiles(access).helper().call(method, "/", args, BACKGROUND_CONTEXT));
		const granted = join(dir, "granted");
		await files.copy(join(granted, "note.md"), join(granted, "kept/1/workspace/sub/note.md"));
		expect(await readFile(join(granted, "kept/1/workspace/sub/note.md"), "utf8")).toBe("hello\n");
		// Never over what is there already.
		await expect(files.copy(join(granted, "note.md"), join(granted, "kept/1/workspace/sub/note.md"))).rejects.toThrow();
		// Never a symlink at the source, even one to a file the agent may read.
		await symlink(join(granted, "note.md"), join(granted, "link.md"));
		await expect(files.copy(join(granted, "link.md"), join(granted, "kept/1/link.md"))).rejects.toThrow();
		expect(existsSync(join(granted, "kept/1/link.md"))).toBe(false);
		// The sandbox refuses the runner's state and protected paths, either way.
		await mkdir(join(dir, "state"), { recursive: true });
		await writeFile(join(dir, "state/runner-token"), "token\n");
		await expect(files.copy(join(dir, "state/runner-token"), join(granted, "kept/token"))).rejects.toThrow();
		await expect(files.copy(join(granted, "project/private/secret.md"), join(granted, "kept/secret.md"))).rejects.toThrow();
		await expect(files.copy(join(granted, "note.md"), join(dir, "state/note.md"))).rejects.toThrow();
		expect(existsSync(join(dir, "state/note.md"))).toBe(false);
	});

	it.runIf(process.platform === "linux" && probeBubblewrap().ok)("starts no command while one from before could swap a folder bubblewrap mounts", async () => {
		const work = await mkdtemp(join(outside, "work-"));
		await mkdir(join(work, "app"));
		const grant = (...paths: string[]) => writeFile(join(dir, "access.jsonc"), JSON.stringify({ folders: paths.map((path) => ({ path, access: "read-write" })) }));
		await grant(work);
		const old = call("exec", work, `touch started; while [ ! -e stop ]; do sleep 0.05; done`);
		while (!existsSync(join(work, "started"))) await new Promise((done) => setTimeout(done, 20));
		expect(await call("exec", work, "true")).toMatchObject({ ok: true });
		// Nothing of what it could move is mounted: nothing to wait for.
		await grant(work, outside);
		expect(await call("exec", work, "true")).toMatchObject({ ok: true });
		await grant(work, join(work, "app"));
		expect(await call("exec", work, "true")).toMatchObject({ ok: false, error: { code: "spawn_error", message: expect.stringContaining(`could redirect ${work}/app`) } });
		expect(access.nodeConfinement()).toMatchObject({ unavailable: expect.stringContaining("Wait for it to end") });
		await writeFile(join(work, "stop"), "");
		await old;
		expect(await call("exec", work, "true")).toMatchObject({ ok: true });
		// Swapped after the policy was loaded, by whatever: looked at again before the next one.
		await rename(join(work, "app"), join(work, "was"));
		await symlink(outside, join(work, "app"));
		expect(await call("exec", work, "true")).toMatchObject({ ok: false });
		expect(access.summary.error).toContain("which the agent can change");
	});

	sandboxed("refuses to run commands from a folder that is not granted", async () => {
		expect(await call("exec", outside, "true")).toMatchObject({ ok: false, error: { kind: "exec", code: "spawn_error" } });
		const granted = join(dir, "granted");
		expect(await call("exec", granted, "true", { cwd: outside })).toMatchObject({ ok: false, error: { kind: "exec", code: "spawn_error" } });
	});

	it.runIf(process.platform === "darwin")("sandboxes shell commands to the grants", async () => {
		const granted = join(dir, "granted");
		const run = async (command: string) => {
			const result = await call("exec", granted, command, { streamOutput: true });
			const output = frames.filter((f) => f.type === "output").map((f) => (f as { text: string }).text).join("");
			frames.length = 0;
			return { exitCode: (result as { value?: { exitCode: number } }).value?.exitCode, output };
		};
		expect(await run("cat note.md && echo more >> note.md")).toMatchObject({ exitCode: 0, output: expect.stringContaining("hello") });
		expect((await run(`cat ${JSON.stringify(outsideFile)}`)).output).toContain("Operation not permitted");
		expect((await run(`touch ${JSON.stringify(join(outside, "pwned.txt"))}`)).output).toContain("Operation not permitted");
		expect((await run(`ln -s ${JSON.stringify(outsideFile)} link && cat link`)).output).toContain("Operation not permitted");
		expect((await run("cat ~/.ssh/known_hosts ~/.pi/agent/auth.json")).output).not.toMatch(/\S+\s+(ssh|ecdsa)|"refresh/);
		expect((await run("/usr/bin/security list-keychains")).exitCode).not.toBe(0);
		expect((await run("/usr/bin/osascript -e 'return 1'")).exitCode).not.toBe(0);
		const keychain = await run("printf 'protocol=https\\nhost=github.com\\n\\n' | git credential-osxkeychain get");
		expect(keychain.output).not.toContain("password=");
		expect(await run("node -e 'console.log(1+1)' && git --version")).toMatchObject({ exitCode: 0, output: expect.stringContaining("2") });
		expect((await run("echo ${PI_TERM_RUNNER_TOKEN:-unset}")).output).toContain("unset");
		// Nothing outside the grants, the tools, and the system folders commands need.
		expect((await run("ls '/Library/Application Support'")).output).toContain("Operation not permitted");
		expect((await run("cat /Library/Preferences/.GlobalPreferences.plist")).output).toContain("Operation not permitted");
		expect(await run("cat /etc/hosts > /dev/null && ls / > /dev/null && python3 -c 1")).toMatchObject({ exitCode: 0 });
		// A protected folder cannot be carried out from under its rule.
		expect((await run("cat project/private/secret.md")).output).toContain("Operation not permitted");
		expect((await run("mv project moved")).output).toContain("Operation not permitted");
		expect((await run("rm -rf project")).output).toContain("Operation not permitted");
		expect(await run("touch project/new.md && rm project/new.md")).toMatchObject({ exitCode: 0 });
	});

	it.runIf(process.platform === "darwin")("lets commands use the keychain and the configured variables, but not the file helper", async () => {
		const granted = join(dir, "granted");
		const config = { folders: [{ path: granted, access: "read-write" }], toolWritePaths: ["~/.codex"], keychain: true, shellEnv: { GREETING: "it's ~/x" } };
		await writeFile(join(dir, "access.jsonc"), JSON.stringify(config));
		const result = await call("exec", granted, "/usr/bin/security list-keychains > /dev/null && printf %s \"$GREETING\"", { streamOutput: true });
		expect(result).toMatchObject({ ok: true, value: { exitCode: 0 } });
		const output = frames.filter((f) => f.type === "output").map((f) => (f as { text: string }).text).join("");
		expect(output).toBe("it's ~/x");
		const codex = canonical(join(homedir(), ".codex"));
		const helper = await readFile(join(dir, "state/sandbox/files.sb"), "utf8");
		expect(await readFile(join(dir, "state/sandbox/shell.sb"), "utf8")).toContain(`(subpath "${codex}")`);
		expect(helper).not.toContain(`(subpath "${codex}")`);
		expect(helper).toContain('(literal "/usr/bin/security")');
		expect(helper).toContain("(deny mach-lookup");
	});

	it.runIf(process.platform === "darwin")("enforces most-specific-grant-wins: a narrower read grant stays read-only inside a read-write parent in both denial() and Seatbelt", async () => {
		const workspaceRoot = join(outside, "work");
		const locked = join(workspaceRoot, "pi-term");
		const scratch = join(locked, "scratch");
		await mkdir(scratch, { recursive: true });
		await writeFile(join(locked, "runner.ts"), "code\n");
		const config = {
			folders: [
				{ path: workspaceRoot, access: "read-write" },
				{ path: locked, access: "read" },
				{ path: scratch, access: "read-write" },
			],
		};
		await writeFile(join(dir, "access.jsonc"), JSON.stringify(config));
		access.reload();
		const p = access.policy();
		expect(denial(p, join(workspaceRoot, "ok.txt"), "write", "cfg")).toBeUndefined();
		expect(denial(p, join(locked, "runner.ts"), "read", "cfg")).toBeUndefined();
		expect(denial(p, join(locked, "runner.ts"), "write", "cfg")).toContain("read-only");
		expect(denial(p, join(scratch, "out.txt"), "write", "cfg")).toBeUndefined();
		expect(protectedInside(p, workspaceRoot)).toBe(canonical(locked));

		const run = async (command: string) => {
			const result = await call("exec", workspaceRoot, command, { streamOutput: true });
			const output = frames.filter((f) => f.type === "output").map((f) => (f as { text: string }).text).join("");
			frames.length = 0;
			return { exitCode: (result as { value?: { exitCode: number } }).value?.exitCode, output };
		};
		expect(await run("touch ok.txt && rm ok.txt")).toMatchObject({ exitCode: 0 });
		expect(await run("cat pi-term/runner.ts")).toMatchObject({ exitCode: 0, output: expect.stringContaining("code") });
		expect((await run("touch pi-term/evil.txt")).output).toContain("Operation not permitted");
		expect((await run("mv pi-term pi-term-moved")).output).toContain("Operation not permitted");
		expect(await run("touch pi-term/scratch/ok.txt && rm pi-term/scratch/ok.txt")).toMatchObject({ exitCode: 0 });
	});
});
