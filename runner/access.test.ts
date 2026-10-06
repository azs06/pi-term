import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type CallFrame, encode, type FromRunner, type ResultFrame } from "../src/runner/protocol.ts";
import { AccessControl, denial, parseJsonc, policyFrom, scrubbedEnv } from "./access.ts";
import { RunnerServer } from "./server.ts";

/** This repo: under the home folder, so it is outside every grant these tests make. */
const repo = resolve(import.meta.dirname, "..");
const outsideFile = join(repo, "package.json");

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
		const p = policy({ folders: [{ path: repo, access: "read" }] });
		expect(denial(p, outsideFile, "read", "cfg")).toBeUndefined();
		expect(denial(p, outsideFile, "write", "cfg")).toContain("read-only");
		expect(denial(p, "/etc/hosts", "read", "cfg")).toContain("outside the folders granted");
	});

	it("keeps credentials protected even inside a grant as broad as the home folder", () => {
		const p = policy({ folders: [{ path: "~", access: "read-write" }] });
		expect(denial(p, join(homedir(), ".ssh/id_ed25519"), "read", "cfg")).toContain("protected");
		expect(denial(p, join(homedir(), ".pi/agent/auth.json"), "read", "cfg")).toContain("protected");
		expect(denial(p, join(dir, "state/access.jsonc"), "write", "cfg")).toContain("protected");
		expect(denial(p, outsideFile, "write", "cfg")).toBeUndefined();
	});

	it("honors deny carve-outs inside a grant", () => {
		const p = policy({ folders: [{ path: repo, access: "read-write" }], deny: [join(repo, "src")] });
		expect(denial(p, join(repo, "src/index.ts"), "read", "cfg")).toContain("protected");
		expect(denial(p, outsideFile, "read", "cfg")).toBeUndefined();
	});

	it("denies everything when the config is missing or malformed, and says why", () => {
		expect(denial(policyFrom(undefined, "/cfg/a.jsonc", dir), outsideFile, "read", "cfg")).toContain("create /cfg/a.jsonc");
		const broken = policyFrom("{ folders: ", "/cfg/a.jsonc", dir);
		expect(broken.grants).toEqual([]);
		expect(denial(broken, outsideFile, "read", "cfg")).toContain("not valid JSON");
		const wrong = policy({ folders: [{ path: repo, access: "all" }] });
		expect(wrong.grants).toEqual([]);
		expect(wrong.summary.error).toContain('"read" or "read-write"');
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
		await writeFile(file, JSON.stringify({ folders: [{ path: repo, access: "read" }] }));
		expect(access.check(outsideFile, "read")).toBeUndefined();
		expect(changes).toEqual([{ folders: [{ path: repo, access: "read" }] }]);
	});
});

describe("runner calls", () => {
	let frames: FromRunner[];
	let server: RunnerServer;
	let nextId = 1;

	beforeEach(async () => {
		frames = [];
		const granted = join(dir, "granted");
		await mkdir(granted);
		await writeFile(join(granted, "note.md"), "hello\n");
		await writeFile(join(dir, "access.jsonc"), JSON.stringify({ folders: [{ path: granted, access: "read-write" }] }));
		server = new RunnerServer((frame) => frames.push(frame), new AccessControl(join(dir, "access.jsonc"), join(dir, "state")));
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
		expect(await call("writeFile", granted, join(repo, "pwned.txt"), "x")).toMatchObject({ ok: false, error: { code: "permission_denied" } });
	});

	it("refuses to run commands from a folder that is not granted", async () => {
		expect(await call("exec", repo, "true")).toMatchObject({ ok: false, error: { kind: "exec", code: "spawn_error" } });
		const granted = join(dir, "granted");
		expect(await call("exec", granted, "true", { cwd: repo })).toMatchObject({ ok: false, error: { kind: "exec", code: "spawn_error" } });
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
		expect((await run(`touch ${JSON.stringify(join(repo, "pwned.txt"))}`)).output).toContain("Operation not permitted");
		expect((await run(`ln -s ${JSON.stringify(outsideFile)} link && cat link`)).output).toContain("Operation not permitted");
		expect((await run("cat ~/.ssh/known_hosts ~/.pi/agent/auth.json")).output).not.toMatch(/\S+\s+(ssh|ecdsa)|"refresh/);
		expect((await run("/usr/bin/security list-keychains")).exitCode).not.toBe(0);
		expect((await run("/usr/bin/osascript -e 'return 1'")).exitCode).not.toBe(0);
		const keychain = await run("printf 'protocol=https\\nhost=github.com\\n\\n' | git credential-osxkeychain get");
		expect(keychain.output).not.toContain("password=");
		expect(await run("node -e 'console.log(1+1)' && git --version")).toMatchObject({ exitCode: 0, output: expect.stringContaining("2") });
		expect((await run("echo ${PI_TERM_RUNNER_TOKEN:-unset}")).output).toContain("unset");
	});
});
