import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { type CallFrame, encode, type FromRunner, RUNNER_BROWSER_DIR, type ResultFrame } from "../src/runner/protocol.ts";
import { AccessControl, canonical, denial, parseJsonc, policyFrom, protectedInside, scrubbedEnv, seatbeltProfile } from "./access.ts";
import { confinedFiles } from "./confined-files.ts";
import { helperFiles } from "./media.ts";
import { RunnerServer } from "./server.ts";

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
		const p = policy({ folders: [{ path: "~/workspace", access: "read-write" }, { path: "~/cloud", access: "read-write" }], shell: "container" });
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

	it("finds protected paths a move or delete would carry along", () => {
		const p = policy({ folders: [{ path: outside, access: "read-write" }], deny: [join(outside, "src/private")] });
		expect(protectedInside(p, join(outside, "src"))).toBe(join(outside, "src/private"));
		expect(protectedInside(p, outside)).toBe(join(outside, "src/private"));
		expect(protectedInside(p, join(outside, "src/private"))).toBeUndefined(); // the rule itself covers that one
		expect(protectedInside(p, join(outside, "runner"))).toBeUndefined();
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

	it("keeps the keychain closed to commands unless the config opens it, and always to the file methods", () => {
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

	it("lets commands read the screenshot browser's folder but not write it, and keeps it from the file methods", () => {
		const browser = canonical(join(homedir(), RUNNER_BROWSER_DIR));
		const p = policy({ folders: [] });
		expect(p.toolPaths).toContain(browser);
		const profile = seatbeltProfile(p);
		expect(profile).toMatch(new RegExp(`\\(allow file-read\\* [^\\n]*\\(subpath "${browser}"\\)`));
		expect(profile.split("\n").find((line) => line.startsWith("(allow file-write*"))).not.toContain(browser);
		expect(denial(p, join(browser, "current/chrome-headless-shell"), "read", "cfg")).toContain("outside the folders granted");
	});

	// For real, in a child with its own home folder (the policy expands ~ when it loads), so the test never touches this
	// user's browser folder. That home is not under the temp folders, which commands may always write.
	it.runIf(process.platform === "darwin")("runs commands that can read the screenshot browser's folder and cannot write it", async () => {
		const home = await mkdtemp(join(homedir(), ".pi-term-browser-test-"));
		try {
			const browser = join(home, RUNNER_BROWSER_DIR);
			await mkdir(browser, { recursive: true });
			await writeFile(join(browser, "chrome-headless-shell"), "#!/bin/sh\necho ran\n", { mode: 0o755 });
			const script = `
				const { AccessControl } = await import(${JSON.stringify(join(import.meta.dirname, "access.ts"))});
				const { writeFileSync } = await import("node:fs");
				writeFileSync(process.env.HOME + "/.config/pi-term/access.jsonc", JSON.stringify({ folders: [] }));
				console.log(new AccessControl(process.env.HOME + "/.config/pi-term/access.jsonc", process.env.HOME + "/.config/pi-term").shellPath);`;
			await mkdir(join(home, ".config/pi-term"), { recursive: true });
			const env = { ...process.env, HOME: home };
			const shell = execFileSync(process.execPath, ["--input-type=module", "-e", script], { env, encoding: "utf8" }).trim();
			const run = (command: string) => spawnSync(shell, ["-c", command], { cwd: "/", env, encoding: "utf8" });
			expect(run(`"$HOME/${RUNNER_BROWSER_DIR}/chrome-headless-shell"`)).toMatchObject({ status: 0, stdout: "ran\n" });
			const write = run(`echo x > "$HOME/${RUNNER_BROWSER_DIR}/planted" || exit 7; touch "$HOME/${RUNNER_BROWSER_DIR}/chrome-headless-shell"`);
			expect(write.status).toBe(7);
			expect(write.stderr).toContain("Operation not permitted");
			expect(run(`rm -f "$HOME/${RUNNER_BROWSER_DIR}/chrome-headless-shell"`).status).not.toBe(0);
			expect(existsSync(join(browser, "planted"))).toBe(false);
			expect(existsSync(join(browser, "chrome-headless-shell"))).toBe(true);
		} finally {
			await rm(home, { recursive: true, force: true });
		}
	});

	it("sets the configured variables for commands", () => {
		const p = policy({ folders: [], shellEnv: { PI_CODING_AGENT_DIR: "~/.pi-agent" } });
		expect(p.shellEnv).toEqual({ PI_CODING_AGENT_DIR: join(homedir(), ".pi-agent") });
		expect(policy({ folders: [], shellEnv: { "BAD NAME": "x" } }).summary.error).toContain('"shellEnv"');
		expect(policy({ folders: [], shellEnv: { A: 1 } }).summary.error).toContain('"shellEnv"');
	});

	it("parses comments and trailing commas, keeping // inside strings", () => {
		expect(parseJsonc('{\n // a comment\n "url": "https://x/y", /* block */ "list": [1, 2,],\n}')).toEqual({ url: "https://x/y", list: [1, 2] });
	});

	it("does not pass credential-like variables to commands", () => {
		const removed = scrubbedEnv({ PATH: "/bin", PI_TERM_RUNNER_TOKEN: "x", GITHUB_TOKEN: "y", AWS_SECRET_ACCESS_KEY: "z", HOME: "/h" });
		expect(Object.keys(removed).sort()).toEqual(["AWS_SECRET_ACCESS_KEY", "GITHUB_TOKEN", "PI_TERM_RUNNER_TOKEN"]);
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

	it("refuses file methods outside the grants, including through a symlink", async () => {
		const granted = join(dir, "granted");
		expect(await call("readTextFile", granted, "note.md")).toMatchObject({ ok: true, value: "hello\n" });
		expect(await call("readTextFile", granted, outsideFile)).toMatchObject({ ok: false, error: { code: "permission_denied" } });
		await symlink(outsideFile, join(granted, "escape.json"));
		expect(await call("readTextFile", granted, "escape.json")).toMatchObject({ ok: false, error: { code: "permission_denied" } });
		expect(await call("writeFile", granted, join(outside, "pwned.txt"), "x")).toMatchObject({ ok: false, error: { code: "permission_denied" } });
	});

	it("refuses to move or delete a folder that holds a protected one", async () => {
		const granted = join(dir, "granted");
		const refused = { ok: false, error: { code: "permission_denied", message: expect.stringContaining("cannot be moved or deleted") } };
		expect(await call("renameFile", granted, "project", "moved")).toMatchObject(refused);
		expect(await call("remove", granted, "project", { recursive: true })).toMatchObject(refused);
		expect(await call("renameFile", granted, "note.md", "renamed.md")).toMatchObject({ ok: true });
	});

	it("keeps temp names inside the temp folder", async () => {
		const granted = join(dir, "granted");
		const refused = { ok: false, error: { code: "permission_denied" } };
		expect(await call("createTempFile", granted, { suffix: "/../../../granted/note.md" })).toMatchObject(refused);
		expect(await call("createTempFile", granted, { prefix: "../x" })).toMatchObject(refused);
		expect(await call("createTempDir", granted, "..")).toMatchObject(refused);
		expect(await call("createTempDir", granted, "")).toMatchObject(refused);
		const made = await call("createTempFile", granted, { prefix: "out-", suffix: ".log" });
		expect(made).toMatchObject({ ok: true, value: expect.stringMatching(/out-.*\.log$/) });
	});

	it.runIf(process.platform === "darwin")("runs file methods confined, so a path swapped after the check stays protected", async () => {
		// Straight to the helper, skipping the runner's own checks, as a symlink swapped in after them would.
		const helper = confinedFiles(access).helper();
		const read = (path: string) => helper.call("readTextFile", dir, encode([path]) as unknown[], BACKGROUND_CONTEXT);
		expect(await read(join(dir, "granted/note.md"))).toMatchObject({ ok: true, value: "hello\n" });
		expect(await read(join(dir, "granted/project/private/secret.md"))).toMatchObject({ ok: false, error: { code: "permission_denied" } });
		await mkdir(join(dir, "state"), { recursive: true });
		await writeFile(join(dir, "state/runner-token"), "token\n");
		await symlink(join(dir, "state/runner-token"), join(dir, "granted/swapped"));
		expect(await read(join(dir, "granted/swapped"))).toMatchObject({ ok: false, error: { code: "permission_denied" } });
		const write = await helper.call("writeFile", dir, encode([join(outside, "pwned.txt"), "x"]) as unknown[], BACKGROUND_CONTEXT);
		expect(write).toMatchObject({ ok: false });
	});

	it.runIf(process.platform === "darwin")("hashes and downloads notes media confined, never through a symlink to the runner's state", async () => {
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

	it.runIf(process.platform === "darwin")("copies notes kept before a stop confined: never through a symlink, over a file, or into the runner's state", async () => {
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

	it.runIf(process.platform === "darwin")("refuses to run commands from a folder that is not granted", async () => {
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
});
