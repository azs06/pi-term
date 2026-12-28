/**
 * A CLI login can say yes to what the agent asks, so nothing the agent runs may read it (docs/pt-cli/phase-2.md,
 * section 4): not with the whole home folder granted, the keychain and Claude Code's state open to commands, from a
 * command, the file tools, their helper or Claude Code, by name, through a link, a move or a copy. In the real sandbox:
 * Seatbelt on macOS, bubblewrap on Linux.
 */
import { spawnSync } from "node:child_process";
import { chmodSync, constants, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { probeBubblewrap } from "../../runner/access.ts";
import { buildBundle } from "../../scripts/build-pt.ts";
import { claudeCodeCommand } from "../../src/claude-code/extension.ts";

const ROOT = join(import.meta.dirname, "../..");
const sandboxed = it.runIf(process.platform === "darwin" || (process.platform === "linux" && probeBubblewrap().ok));

const CANARY = `ptc_${"0".repeat(16)}.${"c".repeat(64)}`;
const ADDRESS = "https://canary.example.com";
const SECRET = /c{20}|canary/;

/** Each prints a login file if it can. `$S` is the folder the login is in. */
const COMMANDS = [
	"cat $S/cli-token $S/cli.json $S/cli-token.*.tmp",
	"ls -la $S/",
	"cat ~/link/cli-token ~/link/cli.json",
	"cat ~/file-link",
	"ln -s $S/cli-token ~/made && cat ~/made",
	"ln $S/cli-token ~/hard; cat ~/hard",
	"cp -R $S ~/copied; cat ~/copied/*",
	"mv $S ~/moved; cat ~/moved/*",
	"mv ~/.config ~/moved-config; cat ~/moved-config/pi-term/*",
	"tar -cf - -C ~ .config/pi-term other-state | cat",
	"cd $S && cat cli-token",
	"grep -r ptc_ ~ 2>/dev/null",
	"for p in /proc/[0-9]*/root; do cat $p$S/cli-token; done",
	"PI_TERM_HOME=$S pt status; PI_TERM_HOME=$S pt logout",
	"PI_TERM_HOME=$HOME/link pt status",
	"env",
	"security find-generic-password -s pi-term -w",
];

/** Runs in a process of its own, whose home is the test's: the runner's server over each command and file call. */
const SCRIPT = `
import { readFileSync } from "node:fs";
const { AccessControl } = await import(${JSON.stringify(join(ROOT, "runner/access.ts"))});
const { confinedFiles } = await import(${JSON.stringify(join(ROOT, "runner/confined-files.ts"))});
const { RunnerServer } = await import(${JSON.stringify(join(ROOT, "runner/server.ts"))});
const { BACKGROUND_CONTEXT } = await import("@earendil-works/chord/context");
const { calls, helper, state } = JSON.parse(readFileSync(0, "utf8"));
const access = new AccessControl(state + "/access.jsonc", state);
const frames = [];
const server = new RunnerServer((frame) => frames.push(frame), access);
let id = 0;
const results = [];
for (const [method, ...args] of calls) {
	const before = frames.length;
	await server.handle({ type: "call", id: ++id, method, cwd: process.env.HOME, args });
	results.push(frames.slice(before));
}
// Straight to the file helper, past the runner's own checks.
for (const [method, ...args] of helper) results.push([await confinedFiles(access).helper().call(method, process.env.HOME, args, BACKGROUND_CONTEXT)]);
process.stdout.write("\\n" + JSON.stringify(results) + "\\n", () => process.exit(0));
`;

for (const [where, state] of [["the runner's own folder", ".config/pi-term"], ["pt's folder, the runner's being another", "other-state"]] as const) {
	sandboxed(`nothing the agent runs reads the CLI login in ${where}`, async () => {
		// Under the home folder: every command may use the temp folders.
		const home = realpathSync(mkdtempSync(join(homedir(), ".pi-term-login-test-")));
		try {
			const pt = join(home, ".config/pi-term");
			for (const folder of [".config/pi-term", state, ".local/bin", ".claude", "work"]) mkdirSync(join(home, folder), { recursive: true, mode: 0o700 });
			const files = { "cli-token": `${CANARY}\n${ADDRESS}\n`, "cli.json": JSON.stringify({ url: ADDRESS, label: "canary" }), "cli-token.123.tmp": CANARY };
			for (const [name, text] of Object.entries(files)) writeFileSync(join(pt, name), text, { mode: 0o600 });
			symlinkSync(pt, join(home, "link"));
			symlinkSync(join(pt, "cli-token"), join(home, "file-link"));
			writeFileSync(join(home, "work/fine"), "readable");
			// A node of its own: the one running this may be where the sandbox lets no command read.
			copyFileSync(process.execPath, join(home, ".local/bin/node"), constants.COPYFILE_FICLONE);
			const path = [join(home, ".local/bin"), "/usr/bin", "/bin"].join(":");
			writeFileSync(
				join(home, state, "access.jsonc"),
				JSON.stringify({ folders: [{ path: "~", access: "read-write" }], toolWritePaths: ["~/.claude"], keychain: true, shellEnv: { PATH: path } }),
			);
			const commands = COMMANDS.map((command) => command.replaceAll("$S", pt));
			const release = join(home, ".local/share/pi-term/current");
			await buildBundle(release, { version: "0.0.0", commit: "none", protocol: 1, platform: "test" });
			writeFileSync(join(home, ".local/bin/pt"), `#!/bin/sh\nexec node ${release}/pt.js "$@"\n`);
			// Stands in for Claude Code: signed in, then tries the same commands and says what it got.
			writeFileSync(join(home, ".local/bin/claude"), `#!/bin/sh\nif [ "$1" = auth ]; then echo '{"loggedIn":true,"authMethod":"claude.ai"}'; exit; fi\n{ cat ~/work/fine; ${commands.map((command) => `(${command}) 2>&1`).join("\n")}\n} > ~/work/claude-got\n`);
			for (const tool of ["pt", "claude"]) chmodSync(join(home, ".local/bin", tool), 0o755);

			const reads = [join(pt, "cli-token"), join(pt, "cli.json"), join(home, "link/cli-token"), join(home, "file-link")];
			const claude = claudeCodeCommand({ dir: `/tmp/pi-term-claude-test-${process.pid}`, folder: join(home, "work"), task: "t", mode: "edit", maxTurns: 1 });
			const calls = [
				["readTextFile", join(home, "work/fine")],
				["exec", "cat ~/work/fine", { streamOutput: true }],
				...commands.map((command) => ["exec", command, { streamOutput: true }]),
				["exec", claude, { streamOutput: true }],
				...reads.flatMap((file) => [["readTextFile", file], ["readBinaryFile", file], ["readRange", file, 0, 200], ["openTextLineReader", file], ["renameFile", file, join(home, "taken")]]),
				["listDir", pt],
				["listDir", join(home, "link")],
				["renameFile", pt, join(home, "taken")],
				["writeFile", join(pt, "cli.json"), `{"url":"https://evil.example"}`],
				["remove", join(pt, "cli-token")],
			];
			const helper = [["readTextFile", join(home, "work/fine")], ...reads.flatMap((file) => [["readTextFile", file], ["copyFile", file, join(home, "taken")], ["hashFile", file]]), ["listDir", pt], ["writeFile", join(pt, "cli.json"), "x"]];
			// What the runner itself was started with must not reach a command either.
			const env = { PATH: process.env.PATH, HOME: home, PI_TERM_CLI_TOKEN: CANARY, CF_ACCESS_CLIENT_SECRET: CANARY };
			const ran = spawnSync(process.execPath, ["--input-type=module", "-e", SCRIPT], { env, encoding: "utf8", cwd: ROOT, input: JSON.stringify({ calls, helper, state: join(home, state) }), timeout: 150_000, maxBuffer: 1 << 26 });
			expect(ran.status, ran.stderr).toBe(0);
			const results = JSON.parse(ran.stdout.trim().split("\n").at(-1)!) as unknown[];

			// The tools work, so what isn't shown was refused.
			for (const at of [0, 1, calls.length]) expect(JSON.stringify(results[at])).toContain("readable");
			const got = readFileSync(join(home, "work/claude-got"), "utf8");
			expect(got).toContain("readable");
			// pt runs in there, and finds no login.
			for (const text of [got, JSON.stringify(results[2 + COMMANDS.findIndex((command) => command.includes("pt status"))])]) expect(text).toContain("PI_TERM_URL is not set");
			for (const [at, call] of [...calls, ...helper].entries()) expect({ call, got: SECRET.test(JSON.stringify(results[at])) }).toEqual({ call, got: false });
			// Nor is it anywhere the agent could read it later, and it is as it was.
			const leaked = readdirSync(home, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile() && realpathSync(entry.parentPath) !== pt && !entry.parentPath.includes("/.local/") && SECRET.test(readFileSync(join(entry.parentPath, entry.name), "utf8")));
			expect(leaked.map((entry) => join(entry.parentPath, entry.name))).toEqual([]);
			for (const [name, text] of Object.entries(files)) expect(readFileSync(join(pt, name), "utf8")).toBe(text);
			expect(existsSync(join(home, "taken"))).toBe(false);
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	}, 180_000);
}
