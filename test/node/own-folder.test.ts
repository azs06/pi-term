import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { branchChanges } from "../../src/git-status.ts";
import type { RunnerHello } from "../../src/runner/protocol.ts";
import { chooseFolder, cloneRoots, findScript, isAliased, leftAt, noteScript, guardFields, guardOff, ownScript, parseFound, readFiles, REFUSED, refusal, removalWidens, returned, returnScript, userChanges, wasBranch } from "../../src/sessions/own-folder.ts";
import { prepareScript, readyText } from "../../src/sessions/sessions.ts";

/** The scripts of docs/folder-access.md on real git: what must never happen to the user's files, and what must. */
const run = promisify(execFile);
const session = { repo: "Me/Source", branch: "pi/fix", base: "main" };

let root: string;
let bare: string;
let n = 0;
/** This test's own opened folder, with a space and a quote in it, as folders have. */
let code: string;
let clone: string;

const env = () => ({
	...process.env,
	HOME: join(root, "home"),
	GIT_CONFIG_NOSYSTEM: "1",
	GIT_TERMINAL_PROMPT: "0",
	GIT_AUTHOR_NAME: "t",
	GIT_AUTHOR_EMAIL: "t@example.com",
	GIT_COMMITTER_NAME: "t",
	GIT_COMMITTER_EMAIL: "t@example.com",
	// As the runner's git proxy does (runner/git-proxy.ts).
	GIT_CONFIG_COUNT: "2",
	GIT_CONFIG_KEY_0: `url.file://${join(root, "github")}/.insteadOf`,
	GIT_CONFIG_VALUE_0: "https://github.com/",
	GIT_CONFIG_KEY_1: `url.file://${join(root, "github")}/.insteadOf`,
	GIT_CONFIG_VALUE_1: "git@github.com:",
});

async function sh(script: string, cwd = root): Promise<{ code: number; out: string }> {
	try {
		const { stdout, stderr } = await run("/bin/bash", ["-c", script], { cwd, env: env() });
		return { code: 0, out: `${stdout}${stderr}` };
	} catch (error) {
		const failed = error as { code?: number; stdout?: string; stderr?: string };
		return { code: Number(failed.code ?? 1), out: `${failed.stdout ?? ""}${failed.stderr ?? ""}` };
	}
}
const git = async (dir: string, ...args: string[]) => (await run("git", args, { cwd: dir, env: env() })).stdout.trim();
const branchOf = (dir: string) => git(dir, "symbolic-ref", "--short", "HEAD");
const write = (path: string, text: string) => writeFileSync(join(clone, path), text);
const read = (path: string) => readFileSync(join(clone, path), "utf8");
const first = (mode: Parameters<typeof ownScript>[2] = { fetch: true }, record = session, dir = clone) => sh(ownScript(record, dir, mode));
const again = (record = session) => sh(ownScript(record, clone, { again: true }));
const note = async () => readFiles((await sh(noteScript(clone))).out);
const commit = async (path: string, text: string, message = "work") => {
	write(path, text);
	await git(clone, "add", "-f", path);
	await git(clone, "commit", "-q", "-m", message);
};

beforeAll(async () => {
	root = realpathSync(mkdtempSync(join(tmpdir(), "pi-term-own-")));
	bare = join(root, "github/Me/Source.git");
	mkdirSync(join(root, "github/Me"), { recursive: true });
	mkdirSync(join(root, "home"));
	const seed = join(root, "seed");
	await run("git", ["init", "-q", "-b", "main", seed], { env: env() });
	writeFileSync(join(seed, "a.txt"), "a\n");
	writeFileSync(join(seed, ".gitignore"), ".env\nbuild/\n");
	await git(seed, "add", ".");
	await git(seed, "commit", "-q", "-m", "first");
	await git(seed, "checkout", "-q", "-b", "dev");
	writeFileSync(join(seed, "dev.txt"), "dev\n");
	await git(seed, "add", ".");
	await git(seed, "commit", "-q", "-m", "dev");
	// A branch that tracks a file others have ignored.
	await git(seed, "checkout", "-q", "-b", "pi/env", "main");
	writeFileSync(join(seed, ".env"), "theirs\n");
	await git(seed, "add", "-f", ".env");
	await git(seed, "commit", "-q", "-m", "env");
	await git(seed, "checkout", "-q", "-b", "pi/remote", "main");
	writeFileSync(join(seed, "remote.txt"), "r\n");
	await git(seed, "add", ".");
	await git(seed, "commit", "-q", "-m", "remote");
	await git(seed, "checkout", "-q", "main");
	await run("git", ["clone", "-q", "--bare", seed, bare], { env: env() });
	await git(bare, "config", "uploadpack.allowFilter", "true");
	await git(bare, "config", "uploadpack.allowAnySHA1InWant", "true");
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

beforeEach(async () => {
	code = join(root, `it's code ${++n}`);
	clone = join(code, "shop's copy");
	mkdirSync(code);
	await run("git", ["clone", "-q", "https://github.com/Me/Source.git", clone], { env: env() });
	await git(clone, "checkout", "-q", "dev");
	return () => rmSync(code, { recursive: true, force: true });
});

const hello = (folders: { path: string; access: "read" | "read-write"; note?: string }[] = [{ path: code, access: "read-write" }]) => ({ home: join(root, "home"), workspace: join(root, "home/workspace"), access: { folders }, guardsGit: true }) as unknown as RunnerHello;
const find = async (h = hello(), also?: string, copy?: string) => parseFound((await sh(findScript(session.repo, cloneRoots(h), also, copy))).out, h);

describe("finding the clone", () => {
	it("finds clones by origin, up to three deep, and says which are free", async () => {
		const deep = join(code, "x/y/deep");
		mkdirSync(join(code, "x/y"), { recursive: true });
		await run("git", ["clone", "-q", clone, deep], { env: env() });
		await git(deep, "remote", "set-url", "origin", "git@github.com:me/source.git");
		writeFileSync(join(deep, "new.txt"), "x");
		for (const hidden of ["x/y/z/too-deep", "node_modules/m", ".cache/m"]) {
			mkdirSync(join(code, hidden, ".."), { recursive: true });
			await run("cp", ["-R", clone, join(code, hidden)]);
		}
		await run("ln", ["-s", clone, join(code, "a-link")]);
		await run("git", ["init", "-q", join(code, "other")], { env: env() });
		const found = await find();
		expect(found?.clones).toEqual([
			{ path: clone, branch: "dev", dirty: false },
			{ path: deep, branch: "dev", dirty: true },
		].sort((a, b) => a.path.length - b.path.length));
		expect(found?.holders).toEqual([code]);
		expect(chooseFolder(session.repo, hello(), found!, undefined, clone)).toEqual({ dir: clone });
	});

	it("takes neither worktrees nor submodules, nor a folder closed again by a rule", async () => {
		await git(clone, "worktree", "add", "-q", join(code, "tree"), "main");
		const outer = join(code, "outer");
		await run("git", ["init", "-q", outer], { env: env() });
		await git(outer, "-c", "protocol.file.allow=always", "submodule", "add", "-q", "https://github.com/Me/Source.git", "sub");
		expect((await find())?.clones.map((each) => each.path)).toEqual([clone]);
		expect((await find(hello([{ path: code, access: "read-write" }, { path: clone, access: "read" }])))?.clones).toEqual([]);
	});

	it("puts a new clone in the first folder that holds projects, never in a repo or the home folder", async () => {
		const other = join(root, `empty-${n}`);
		mkdirSync(other);
		const h = hello([{ path: other, access: "read-write" }, { path: clone, access: "read-write" }, { path: code, access: "read-write" }]);
		const found = await sh(findScript("me/else", cloneRoots(h)));
		expect(chooseFolder("me/else", h, parseFound(found.out, h)!)).toEqual({ dir: `${code}/else`, make: true });
		expect(chooseFolder("me/else", h, { clones: [], holders: [] })).toBeUndefined();
		expect(chooseFolder("me/else", hello([{ path: "~", access: "read-write" }]), { clones: [], holders: [join(root, "home")] })).toBeUndefined();
	});

	it("is nothing when it was cut off", () => expect(parseFound("clone\t0\tdev\t/x\n", hello())).toBeUndefined());
});

describe("taking the folder", () => {
	it("makes the branch from the base in a free clone, tracking nothing, and keeps ignored files", async () => {
		write(".env", "mine");
		const { code: exit, out } = await first();
		expect(exit).toBe(0);
		expect(wasBranch(out)).toBe("dev");
		expect(readyText(out)).toBeDefined();
		expect(await branchOf(clone)).toBe("pi/fix");
		expect(await git(clone, "rev-parse", "HEAD")).toBe(await git(clone, "rev-parse", "origin/main"));
		expect(await sh("git config --get branch.pi/fix.remote", clone)).toMatchObject({ code: 1 });
		expect(read(".env")).toBe("mine");
	});

	it("uses the remote's branch, or the local one as it is", async () => {
		expect((await first({ fetch: true }, { ...session, branch: "pi/remote" })).code).toBe(0);
		expect(read("remote.txt")).toBe("r\n");
		await commit("mine.txt", "m");
		const mine = await git(clone, "rev-parse", "HEAD");
		await git(clone, "checkout", "-q", "dev");
		expect((await first({ fetch: true }, { ...session, branch: "pi/remote" })).code).toBe(0);
		expect(await git(clone, "rev-parse", "HEAD")).toBe(mine);
	});

	const refused = async (why: string, text: RegExp, mode?: Parameters<typeof ownScript>[2], record = session) => {
		const before = [await sh("git status --porcelain --ignored; git rev-parse HEAD; git symbolic-ref HEAD; git stash list", clone)];
		const { code: exit, out } = await first(mode, record);
		expect(exit).toBe(REFUSED);
		expect(refusal(out)).toMatchObject({ why, text: expect.stringMatching(text) as string });
		expect([await sh("git status --porcelain --ignored; git rev-parse HEAD; git symbolic-ref HEAD; git stash list", clone)]).toEqual(before);
	};

	it("leaves changes, staged, unstaged or untracked", async () => {
		write("a.txt", "mine");
		await refused("dirty", /uncommitted/);
		await git(clone, "add", "a.txt");
		await refused("dirty", /uncommitted/);
		await git(clone, "commit", "-q", "-m", "mine");
		write("new.txt", "mine");
		await refused("dirty", /uncommitted/);
	});

	it("leaves a change git is told not to see", async () => {
		await git(clone, "update-index", "--assume-unchanged", "a.txt");
		write("a.txt", "mine");
		await refused("dirty", /unchanged/);
		expect(read("a.txt")).toBe("mine");
	});

	it("never writes over an ignored file the branch has", async () => {
		write(".env", "mine");
		await refused("branch", /\.env is in the way/, undefined, { ...session, branch: "pi/env" });
		expect(read(".env")).toBe("mine");
	});

	it("leaves a merge or rebase under way, and a folder on no branch", async () => {
		await git(clone, "checkout", "-q", "--detach");
		await refused("dirty", /no branch/);
		await git(clone, "checkout", "-q", "dev");
		await git(clone, "checkout", "-q", "-b", "one", "main");
		await commit("a.txt", "one");
		await git(clone, "checkout", "-q", "-b", "two", "main");
		await commit("a.txt", "two");
		await sh("git rebase one", clone);
		await refused("dirty", /rebase/);
	});

	it("leaves a branch another worktree has, and a submodule", async () => {
		await git(clone, "worktree", "add", "-q", "-b", "pi/fix", join(code, "tree"), "main");
		await refused("branch", /can't be switched/);
		const outer = join(code, "outer");
		await run("git", ["init", "-q", outer], { env: env() });
		await git(outer, "-c", "protocol.file.allow=always", "submodule", "add", "-q", "https://github.com/Me/Source.git", "sub");
		expect(refusal((await first({}, session, join(outer, "sub"))).out)?.text).toMatch(/submodule/);
	});

	it("refuses another repo's clone, and runs none of its hooks", async () => {
		expect(refusal((await first({}, { ...session, repo: "me/else" })).out)?.why).toBe("other");
		mkdirSync(join(clone, ".git/hooks"), { recursive: true });
		writeFileSync(join(clone, ".git/hooks/post-checkout"), `#!/bin/sh\ntouch '${root}/hooked-${n}'\n`, { mode: 0o755 });
		expect((await first()).code).toBe(0);
		expect(existsSync(join(root, `hooked-${n}`))).toBe(false);
	});

	it("clones where nothing is, and only there", async () => {
		const dir = join(code, "new one");
		const { code: exit, out } = await first({ make: "new", fetch: true }, session, dir);
		expect(exit).toBe(0);
		expect(wasBranch(out)).toBe("main");
		expect(await branchOf(dir)).toBe("pi/fix");
		// Theirs to use offline: every file of the history is there.
		expect(await git(dir, "config", "--get-regexp", "^(remote.origin.(promisor|partialclonefilter)|extensions.partialclone)$").catch(() => "")).toBe("");
		expect(await git(dir, "rev-list", "--objects", "--all", "--missing=print").then((all) => all.split("\n").filter((each) => each.startsWith("?")))).toEqual([]);
		const taken = join(code, "taken");
		mkdirSync(taken);
		expect(refusal((await first({ make: "new" }, session, taken)).out)?.why).toBe("other");
		expect((await first({ make: "empty" }, session, taken)).code).toBe(0);
		const full = join(code, "full");
		mkdirSync(full);
		writeFileSync(join(full, "x"), "x");
		expect(refusal((await first({ make: "empty" }, session, full)).out)?.why).toBe("other");
		expect(readFileSync(join(full, "x"), "utf8")).toBe("x");
	});

	it("works offline, from what the clone has", async () => {
		await git(clone, "remote", "set-url", "origin", "https://github.com/me/source");
		const { code: exit } = await sh(`export GIT_CONFIG_VALUE_0=https://nowhere/ GIT_CONFIG_KEY_0=url.file:///nowhere/.insteadOf GIT_CONFIG_COUNT=1\n${ownScript(session, clone, { fetch: true })}`);
		expect(exit).toBe(0);
		expect(await branchOf(clone)).toBe("pi/fix");
	});
});

describe("before each run", () => {
	beforeEach(async () => {
		expect((await first()).code).toBe(0);
	});

	it("changes nothing on the session's branch, whatever is in the folder", async () => {
		write("a.txt", "agent's");
		write("new file.txt", "x");
		const { code: exit, out } = await again();
		expect(exit).toBe(0);
		expect(Object.keys(readFiles(out)!.files).sort()).toEqual(["a.txt", '"new file.txt"'].sort());
		expect(read("a.txt")).toBe("agent's");
	});

	it("tells the user's changes from the run's", async () => {
		write("a.txt", "agent's");
		write("agent.txt", "x");
		const files = (await note())!;
		const state = { dir: clone, branch: "pi/fix", repo: session.repo, files };
		expect(userChanges(state, readFiles((await again()).out))).toEqual({ theirs: [] });
		write("a.txt", "user's");
		write("user.txt", "x");
		const changes = userChanges(state, readFiles((await again()).out));
		expect(changes.theirs).toEqual(["a.txt", "user.txt"]);
		expect(changes.news).toBe(true);
		// Told once: still theirs in the next run, but no news.
		const next = userChanges({ ...state, files: (await note())!, theirs: changes.theirs }, readFiles((await again()).out));
		expect(next.theirs).toEqual(["a.txt", "user.txt"]);
		expect(next.news).toBeUndefined();
		// The run's end was never noted (the runner went away): any of them may be the user's.
		expect(userChanges({ dir: clone, branch: "pi/fix" }, readFiles((await again()).out)).text).toMatch(/may be the user's/);
		await git(clone, "add", ".");
		await git(clone, "commit", "-q", "-m", "user's");
		expect(userChanges(state, readFiles((await again()).out)).text).toMatch(/not any more: .*read git log/);
	});

	it("switches a clean folder back to the session's branch, and keeps the user's branch to return to", async () => {
		await commit("mine.txt", "m");
		await git(clone, "checkout", "-q", "-b", "user-branch", "main");
		const { code: exit, out } = await again();
		expect(exit).toBe(0);
		expect(wasBranch(out)).toBe("user-branch");
		expect(read("mine.txt")).toBe("m");
	});

	it("leaves a folder switched away from with changes, and its branch's commits move to a copy", async () => {
		await commit("mine.txt", "m");
		const mine = await git(clone, "rev-parse", "HEAD");
		await git(clone, "checkout", "-q", "dev");
		write("user.txt", "x");
		const { code: exit, out } = await again();
		expect(exit).toBe(REFUSED);
		expect(refusal(out)?.why).toBe("dirty");
		expect(await branchOf(clone)).toBe("dev");
		const copy = join(code, "copies/one");
		expect((await sh(prepareScript(session, copy, false, clone), code)).code).toBe(0);
		expect(await git(copy, "rev-parse", "HEAD")).toBe(mine);
		expect(await branchOf(copy)).toBe("pi/fix");
		expect(read("user.txt")).toBe("x");
		// Once more brings nothing new and breaks nothing.
		expect((await sh(prepareScript(session, copy, false, clone), code)).code).toBe(0);
	});

	it("brings commits from a shallow or partial clone, on the default branch too", async () => {
		for (const [name, flag] of [["shallow", "--depth=1"], ["partial", "--filter=blob:none"]] as const) {
			const from = join(code, name);
			await run("git", ["clone", "-q", flag, "https://github.com/Me/Source.git", from], { env: env() });
			writeFileSync(join(from, "s.txt"), "s");
			await git(from, "add", ".");
			await git(from, "commit", "-q", "-m", "s");
			const copy = join(code, `copies/${name}`);
			const { code: exit, out } = await sh(prepareScript({ ...session, branch: "main", base: "main" }, copy, false, from), code);
			expect(out).toContain("ready main");
			expect(exit).toBe(0);
			expect(await git(copy, "rev-parse", "HEAD")).toBe(await git(from, "rev-parse", "HEAD"));
		}
	});

	it("says so when nothing could come along, and fails rather than leave commits behind", async () => {
		const copy = join(code, "copies/two");
		expect((await sh(prepareScript(session, copy, false, join(code, "gone")), code)).out).toContain("nothing brought");
		await commit("mine.txt", "m");
		await git(copy, "config", "user.name", "t");
		writeFileSync(join(copy, "copy.txt"), "c");
		await git(copy, "add", ".");
		await git(copy, "commit", "-q", "-m", "copy's");
		const kept = await git(copy, "rev-parse", "HEAD");
		expect((await sh(prepareScript(session, copy, false, clone), code)).code).toBe(4);
		expect(await git(copy, "rev-parse", "pi/fix")).toBe(kept);
	});

	it("goes on in a rebase of the session's own branch", async () => {
		await commit("a.txt", "mine");
		await git(clone, "checkout", "-q", "-b", "other", "main");
		await commit("a.txt", "other");
		await git(clone, "checkout", "-q", "pi/fix");
		await sh("git rebase other", clone);
		expect((await again()).code).toBe(0);
		expect(existsSync(join(clone, ".git/rebase-merge"))).toBe(true);
	});

	it("is gone when the folder is", async () => {
		rmSync(clone, { recursive: true });
		expect(refusal((await again()).out)?.why).toBe("gone");
	});

	it("survives a script cut off while it switched", async () => {
		await git(clone, "checkout", "-q", "dev");
		// The lock a killed git leaves: it refuses, and nothing is forced.
		writeFileSync(join(clone, ".git/index.lock"), "");
		expect((await again()).code).toBe(REFUSED);
		expect(await branchOf(clone)).toBe("dev");
		rmSync(join(clone, ".git/index.lock"));
		expect((await again()).code).toBe(0);
	});
});

describe("when the session is finished", () => {
	const back = async (was = "dev", at?: string) => sh(returnScript(clone, "pi/fix", was, at));
	beforeEach(async () => {
		expect((await first()).code).toBe(0);
	});

	it("goes back with commits not pushed, which stay on the session's branch", async () => {
		await commit("mine.txt", "m");
		const tip = await git(clone, "rev-parse", "HEAD");
		expect(returned((await back()).out)).toBe("returned");
		expect(await branchOf(clone)).toBe("dev");
		expect(await git(clone, "rev-parse", "pi/fix")).toBe(tip);
		expect(existsSync(join(clone, "mine.txt"))).toBe(false);
	});

	it("stays in a merge or rebase, and goes back once that is over", async () => {
		await commit("a.txt", "mine");
		await git(clone, "checkout", "-q", "-b", "other", "main");
		await commit("a.txt", "other");
		await git(clone, "checkout", "-q", "pi/fix");
		for (const kind of ["merge", "rebase"]) {
			await sh(`git ${kind} other`, clone);
			expect(returned((await back()).out)).toBe("stays");
			await git(clone, kind, "--abort");
		}
		expect(returned((await back()).out)).toBe("returned");
	});

	it("leaves the branch to a user who committed on it since", async () => {
		await commit("mine.txt", "m");
		const tip = await git(clone, "rev-parse", "HEAD");
		write("user.txt", "x");
		expect(leftAt((await back()).out)).toBe(tip);
		await git(clone, "add", ".");
		await git(clone, "commit", "-q", "-m", "user's");
		expect(returned((await back("dev", tip)).out)).toBe("left");
		expect(await branchOf(clone)).toBe("pi/fix");
		expect(returned((await back("dev", await git(clone, "rev-parse", "HEAD"))).out)).toBe("returned");
	});

	it("stays with anything uncommitted, on another branch, or when the old branch is gone", async () => {
		write("user.txt", "x");
		expect(returned((await back()).out)).toBe("stays");
		expect(read("user.txt")).toBe("x");
		rmSync(join(clone, "user.txt"));
		expect(returned((await back("no-such")).out)).toBe("stays");
		await git(clone, "checkout", "-q", "main");
		expect(returned((await back()).out)).toBe("left");
		expect(await branchOf(clone)).toBe("main");
	});

	it("stays when an ignored file would be written over", async () => {
		await git(clone, "branch", "env", "origin/pi/env");
		write(".env", "mine");
		expect(returned((await back("env")).out)).toBe("stays");
		expect(read(".env")).toBe("mine");
		mkdirSync(join(clone, "build"));
		write("build/out", "o");
		expect(returned((await back()).out)).toBe("returned");
		expect(read("build/out")).toBe("o");
	});

	it("takes an origin with an SSH alias: found and fetched", async () => {
		await git(clone, "checkout", "-q", "dev");
		await git(clone, "remote", "set-url", "origin", "git@github.com-work:me/source.git");
		await git(clone, "update-ref", "-d", "refs/remotes/origin/pi/remote");
		expect((await find())?.clones.map((each) => each.path)).toEqual([clone]);
		const { code: exit, out } = await first();
		expect(exit).toBe(0);
		expect(isAliased(out)).toBe(true);
		expect(await git(clone, "rev-parse", "origin/pi/remote")).not.toBe("");
		await git(clone, "remote", "set-url", "origin", "git@github.community:me/source.git");
		expect((await find())?.clones).toEqual([]);
	});

	it("has no answer when it couldn't run", () => expect(returned("")).toBeUndefined());
});

it("a removal that would open a read-only folder is told apart", () => {
	const h = hello([{ path: "~/code", access: "read-write" }, { path: "~/code/private", access: "read" }, { path: "~/docs", access: "read" }]);
	expect(removalWidens("~/code/private", h)).toBe(true);
	expect(removalWidens("~/code", h)).toBe(false);
	expect(removalWidens("~/docs", h)).toBe(false);
});

it("the Changes panel shows nothing of the user's branch", async () => {
	const env = {
		exec: async (command: string, options: { cwd: string; onOutput: (text: string) => void }) => {
			const { code: exitCode, out } = await sh(command, options.cwd);
			options.onOutput(out);
			return { ok: true, value: { exitCode } };
		},
	} as unknown as Parameters<typeof branchChanges>[0];
	write("user.txt", "x");
	expect(await branchChanges(env, clone, "main", "uncommitted", "pi/fix")).toBeUndefined();
	expect((await branchChanges(env, clone, "main", "uncommitted", "dev"))?.files).toEqual([{ code: "?", path: "user.txt" }]);
});

it("reads what the runner says of its guard, and trusts none of it that can't be read", () => {
	const said = (more: object) => guardFields({ ...hello(), guardsGit: undefined, ...more } as unknown as RunnerHello);
	expect(said({})).toEqual({});
	expect(said({ guardsGit: true })).toEqual({ guardsGit: true });
	const named = { guardsGit: true, gitGuard: { off: "many", repos: ["~/code/app"] } };
	expect(said({ ...named, gitGuard: { ...named.gitGuard, more: 1 } })).toEqual(named);
	expect(said({ guardsGit: true, gitGuard: { off: "planted", repos: ["~/code/app"], planted: ["~/code/app/x", 1, "x"] } }).gitGuard?.planted).toEqual(["~/code/app/x"]);
	for (const gitGuard of [{ off: "many" }, { off: "many", repos: Array(101).fill("~/x") }, { off: "many", repos: [1] }, { off: "many", repos: ["x"] }]) expect(said({ guardsGit: true, gitGuard })).toEqual({ gitGuard: { off: "many" } });
	expect(said({ guardsGit: true, gitGuard: null })).toEqual({ gitGuard: { off: "sandbox" } });
	const h = { ...hello(), ...named } as unknown as RunnerHello;
	expect(["~/code/app", "~/code/App/sub", "~/code/apple", "~/code"].map((path) => guardOff(h, path))).toEqual(["many", "many", undefined, undefined]);
	expect(guardOff(h)).toBeUndefined();
	expect(guardOff({ ...h, guardsGit: undefined, gitGuard: { off: "windows" } }, "~/x")).toBe("unguarded");
});
