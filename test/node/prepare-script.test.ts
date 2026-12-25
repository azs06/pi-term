import { execFile } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { prepareScript } from "../../src/sessions/sessions.ts";

const run = promisify(execFile);

/** Mirrors `gitConfigEnv()` in `runner/git-proxy.ts`: rewrites `https://github.com/` via `GIT_CONFIG_*`. */
const insteadOfEnv = (base: string): Record<string, string> => ({
	GIT_CONFIG_COUNT: "1",
	GIT_CONFIG_KEY_0: `url.${base}.insteadOf`,
	GIT_CONFIG_VALUE_0: "https://github.com/",
});

let root: string;
let bareRepo: string;

const gitEnv = (extra: Record<string, string> = {}) => ({
	...process.env,
	GIT_TERMINAL_PROMPT: "0",
	GIT_AUTHOR_NAME: "t",
	GIT_AUTHOR_EMAIL: "t@example.com",
	GIT_COMMITTER_NAME: "t",
	GIT_COMMITTER_EMAIL: "t@example.com",
	...extra,
});

async function runScript(script: string, cwd: string, extraEnv: Record<string, string>): Promise<{ code: number; out: string }> {
	try {
		const res = await run("sh", ["-c", script], { cwd, env: gitEnv(extraEnv) });
		return { code: 0, out: `${res.stdout}${res.stderr}` };
	} catch (error) {
		const err = error as { code?: number; stdout?: string; stderr?: string };
		return { code: Number(err.code ?? 1), out: `${err.stdout ?? ""}${err.stderr ?? ""}` };
	}
}

beforeAll(async () => {
	root = mkdtempSync(join(tmpdir(), "pi-term-prepare-"));
	const seed = join(root, "seed");
	bareRepo = join(root, "github-root/me/source.git");
	mkdirSync(join(root, "github-root/me"), { recursive: true });
	await run("git", ["init", "-q", "-b", "main", seed], { env: gitEnv() });
	writeFileSync(join(seed, "a.txt"), "hello\n");
	await run("git", ["add", "a.txt"], { cwd: seed, env: gitEnv() });
	await run("git", ["commit", "-q", "-m", "first"], { cwd: seed, env: gitEnv() });
	await run("git", ["branch", "pi/fix"], { cwd: seed, env: gitEnv() });
	await run("git", ["clone", "-q", "--bare", seed, bareRepo], { env: gitEnv() });
});

afterAll(() => {
	rmSync(root, { recursive: true, force: true });
});

describe("prepareScript with real git and runner insteadOf env", () => {
	it("succeeds under the runner's git-proxy insteadOf rewrite and never leaks the rewritten URL on origin mismatch", async () => {
		// Point `https://github.com/` at the local bare repo root via the exact same GIT_CONFIG_* insteadOf pattern
		// used by `gitConfigEnv()`, including a synthetic secret token in a proxy URL test below.
		const fileInsteadOf = insteadOfEnv(`file://${join(root, "github-root")}/`);
		const isolatedDir = join(root, "isolated/me/source/1-pi-fix");
		const ok = await runScript(prepareScript({ repo: "me/source", branch: "pi/fix", base: "main" }, isolatedDir, false), root, fileInsteadOf);
		expect(ok.code).toBe(0);
		expect(ok.out).toContain("ready pi/fix ");

		// With a loopback proxy URL containing a secret, an origin mismatch fails cleanly without echoing the secret.
		const proxyEnv = insteadOfEnv("http://127.0.0.1:43210/super-secret-proxy-token/");
		const wrong = await runScript(prepareScript({ repo: "me/other", branch: "pi/fix", base: "main" }, isolatedDir, false), root, proxyEnv);
		expect(wrong.code).toBe(3);
		expect(wrong.out).toContain("different or missing origin remote");
		expect(wrong.out).not.toContain("super-secret-proxy-token");
		expect(wrong.out).not.toContain("127.0.0.1");
	});

	it("fetches only into a checkout that was there already: a clone made now has every branch", async () => {
		const proxied = insteadOfEnv(`file://${join(root, "github-root")}/`);
		const dir = join(root, "stages/me/source/2-pi-fix");
		const script = prepareScript({ repo: "me/source", branch: "pi/fix", base: "main" }, dir, false);
		const stages = (out: string) => out.split("\n").filter((line) => line.startsWith("pi-term-stage "));
		const first = await runScript(script, root, proxied);
		expect(first.code).toBe(0);
		expect(stages(first.out)).toEqual(["pi-term-stage clone", "pi-term-stage branch"]);
		// On the pushed branch, tracking it, with no fetch after the clone.
		expect((await run("git", ["rev-parse", "--abbrev-ref", "@{upstream}"], { cwd: dir, env: gitEnv() })).stdout.trim()).toBe("origin/pi/fix");
		const again = await runScript(script, root, proxied);
		expect(again.code).toBe(0);
		expect(stages(again.out)).toEqual(["pi-term-stage fetch", "pi-term-stage branch"]);
	});

	it("initializes an empty pre-created direct folder without writing to its parent, and refuses dirty branch switches", async () => {
		const fileInsteadOf = insteadOfEnv(`file://${join(root, "github-root")}/`);
		const lockedParent = join(root, "locked-parent");
		const directDir = join(lockedParent, "my-app");
		mkdirSync(directDir, { recursive: true });
		chmodSync(lockedParent, 0o555);
		try {
			const init = await runScript(prepareScript({ repo: "me/source", branch: "main", base: "main" }, directDir, true), directDir, fileInsteadOf);
			expect(init.code).toBe(0);
			expect(init.out).toContain("ready main ");

			// Tracked edit on main blocks switching to pi/fix and leaves HEAD and the edit untouched.
			writeFileSync(join(directDir, "a.txt"), "uncommitted edit\n");
			const blocked = await runScript(prepareScript({ repo: "me/source", branch: "pi/fix", base: "main" }, directDir, true), directDir, fileInsteadOf);
			expect(blocked.code).toBe(4);
			expect(blocked.out).toContain("working tree has uncommitted changes");
			expect((await run("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: directDir, env: gitEnv() })).stdout.trim()).toBe("main");

			// Re-running prepareScript for the branch already checked out succeeds even when dirty.
			const sameBranch = await runScript(prepareScript({ repo: "me/source", branch: "main", base: "main" }, directDir, true), directDir, fileInsteadOf);
			expect(sameBranch.code).toBe(0);
			expect(sameBranch.out).toContain("ready main ");
		} finally {
			chmodSync(lockedParent, 0o755);
		}
	});
});
