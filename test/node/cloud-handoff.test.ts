// The hand-off script (src/cloud/handoff.ts), run against throwaway repositories with this machine's bash and git: what
// it finds, what it carries into the hand-off folder, and that the README's commands restore it in a fresh clone.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { handoffFailures, handoffScript, handoffSummary, parseHandoff, toCarry } from "../../src/cloud/handoff.ts";

const env = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "init.defaultBranch=main", "-c", "protocol.file.allow=always", ...args], { cwd, env, stdio: ["ignore", "pipe", "pipe"] }).toString();
let root: string;
let home: string;
let tmp: string;
let origin: string;

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "handoff-"));
	home = join(root, "home dir"); // a home path with a space, as a Mac's may have
	tmp = join(root, "tmp");
	origin = join(root, "origin.git");
	mkdirSync(join(home, "cloud"), { recursive: true });
	mkdirSync(tmp);
	git(root, "init", "-q", "--bare", origin);
	git(origin, "config", "uploadpack.allowFilter", "true");
	const seed = join(root, "seed");
	git(root, "clone", "-q", origin, seed);
	writeFileSync(join(seed, "a.txt"), "a\n");
	git(seed, "add", "a.txt");
	git(seed, "commit", "-q", "-m", "seed");
	git(seed, "push", "-q", "origin", "HEAD:main");
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

function handoff(dest?: string, max?: number, total?: number) {
	const out = execFileSync("bash", ["-c", handoffScript({ home, tmp, ...(dest === undefined ? {} : { dest }), ...(max === undefined ? {} : { max }), ...(total === undefined ? {} : { total }) })], { env }).toString();
	return parseHandoff(out);
}

/** A clone under ~/cloud with a commit no remote has, a staged and an unstaged change, an untracked file, an ignored one, node_modules and a stash. */
function busyClone(): string {
	const repo = join(home, "cloud", "me", "app");
	git(root, "clone", "-q", origin, repo);
	writeFileSync(join(repo, ".gitignore"), "*.log\nnode_modules/\n");
	writeFileSync(join(repo, "b.txt"), "b\n");
	git(repo, "add", ".gitignore", "b.txt");
	git(repo, "commit", "-q", "-m", "local work");
	writeFileSync(join(repo, "stashed.txt"), "s\n");
	git(repo, "add", "stashed.txt");
	git(repo, "stash", "-q");
	writeFileSync(join(repo, "a.txt"), "a\nchanged\n");
	writeFileSync(join(repo, "c.txt"), "staged\n");
	git(repo, "add", "c.txt");
	writeFileSync(join(repo, "new file.txt"), "untracked\n");
	writeFileSync(join(repo, "debug.log"), "ignored\n");
	mkdirSync(join(repo, "node_modules", "x"), { recursive: true });
	writeFileSync(join(repo, "node_modules", "x", "i.js"), "x\n");
	return repo;
}

it("finds what only the cloud machine has: unpushed, uncommitted, untracked and stashed work, other files; caches and clean clones aside", () => {
	busyClone();
	git(root, "clone", "-q", origin, join(home, "cloud", "clean"));
	git(tmp, "init", "-q", join(tmp, "my scratch"));
	writeFileSync(join(tmp, "my scratch", "s.txt"), "s\n");
	git(join(tmp, "my scratch"), "add", "s.txt");
	git(join(tmp, "my scratch"), "commit", "-q", "-m", "scratch");
	writeFileSync(join(home, "cloud", "notes.md"), "notes\n");
	mkdirSync(join(home, "cloud", ".cache", "npm"), { recursive: true });
	writeFileSync(join(home, "cloud", ".cache", "npm", "blob"), "cache\n");
	mkdirSync(join(home, "cloud", ".tmp-repos", "x", ".git"), { recursive: true });

	const found = handoff();
	expect(found.done).toBe(true);
	const byPath = Object.fromEntries(found.repos.map((repo) => [repo.path.slice(root.length), repo]));
	expect(Object.keys(byPath).sort()).toEqual(["/home dir/cloud/clean", "/home dir/cloud/me/app", "/tmp/my scratch"]);
	expect(byPath["/home dir/cloud/me/app"]).toMatchObject({ branch: "main", commits: 1, dirty: true, untracked: 1, stashes: 1, remotes: 1 });
	expect(byPath["/home dir/cloud/clean"]).toMatchObject({ commits: 0, dirty: false, untracked: 0, stashes: 0 });
	expect(byPath["/tmp/my scratch"]).toMatchObject({ commits: 1, remotes: 0 });
	expect(found.files).toEqual({ count: 1, bytes: 6 }); // notes.md; not the cache, not the mirror
	expect(toCarry(found)).toBe(true);
	expect(handoffSummary(found, home)).toBe(
		"2 repositories with work found only there (~/cloud/me/app: 1 commit on no remote branch, uncommitted changes, 1 untracked file, 1 stash; " +
			`${join(tmp, "my scratch")}: 1 commit on no remote branch) and 1 other file under ~/cloud (1 MB at most)`,
	);
	// Only looking writes nothing.
	expect(existsSync(join(home, "workspace"))).toBe(false);
});

it("has nothing to carry when every clone is pushed and clean and ~/cloud holds only caches", () => {
	git(root, "clone", "-q", origin, join(home, "cloud", "clean"));
	mkdirSync(join(home, "cloud", ".local", "bin"), { recursive: true });
	writeFileSync(join(home, "cloud", ".local", "bin", "tool"), "#!/bin/sh\n");
	const found = handoff();
	expect(toCarry(found)).toBe(false);
	expect(handoffSummary(found, home)).toBe("");
});

it("carries it into the hand-off folder, and the README's commands restore it in a fresh clone", () => {
	busyClone();
	writeFileSync(join(home, "cloud", "notes.md"), "notes\n");
	const dest = join(home, "workspace", "pi-term", "handoff", "2026-11-24T10-00-00Z");
	const found = handoff(dest);
	expect(handoffFailures(found)).toEqual([]);
	expect(found.folder).toBe(dest);
	const [folder] = readdirSync(dest).filter((name) => name.startsWith("cloud-me_app"));
	expect(readdirSync(join(dest, folder!)).sort()).toEqual(["repo.bundle", "stash-0.patch", "uncommitted.patch", "untracked.tar.gz"]);
	const readme = readFileSync(join(dest, "README.md"), "utf8");
	expect(readme).toContain(`## ${join(home, "cloud", "me", "app")}`);
	expect(readme).toContain("Branch main;");
	expect(readme).toContain("Nothing was pushed.");
	expect(readFileSync(join(dest, "SKIPPED.txt"), "utf8")).toContain("node_modules folders");
	expect(existsSync(join(dest, "cloud-files.tar.gz"))).toBe(true);
	expect(existsSync(`${dest}.partial`)).toBe(false);

	// On the computer: a fresh clone, then the README's fetches, as written.
	const mac = join(root, "mac");
	git(root, "clone", "-q", origin, mac);
	const fetches = readme
		.split("\n")
		.filter((line) => line.startsWith("    git fetch"))
		.map((line) => line.trim().replace(/\s+#.*$/, ""));
	expect(fetches).toHaveLength(2);
	for (const step of fetches) execFileSync("bash", ["-c", step], { cwd: mac, env });
	expect(git(mac, "log", "--format=%s", "-1", "refs/remotes/handoff/main").trim()).toBe("local work");
	// The patch applies on the bundle's commit: the staged and unstaged changes, then the untracked file.
	const work = join(root, "work");
	git(root, "clone", "-q", origin, work);
	git(work, "fetch", "-q", join(dest, folder!, "repo.bundle"), "refs/heads/*:refs/remotes/handoff/*");
	git(work, "switch", "-q", "-c", "main2", "handoff/main");
	git(work, "apply", "--index", join(dest, folder!, "uncommitted.patch"));
	execFileSync("tar", ["-xzf", join(dest, folder!, "untracked.tar.gz")], { cwd: work });
	expect(readFileSync(join(work, "a.txt"), "utf8")).toBe("a\nchanged\n");
	expect(readFileSync(join(work, "c.txt"), "utf8")).toBe("staged\n");
	expect(readFileSync(join(work, "new file.txt"), "utf8")).toBe("untracked\n");
	expect(existsSync(join(work, "debug.log"))).toBe(false); // ignored: never carried
	expect(existsSync(join(work, "node_modules"))).toBe(false);
	expect(readFileSync(join(dest, folder!, "stash-0.patch"), "utf8")).toContain("stashed.txt");
	// The other files unpack relative to ~/cloud.
	const others = join(root, "others");
	mkdirSync(others);
	execFileSync("tar", ["-xzf", join(dest, "cloud-files.tar.gz"), "-C", others]);
	expect(readFileSync(join(others, "notes.md"), "utf8")).toBe("notes\n");
});

it("bundles a partial clone's and a shallow clone's own commits, and a repository with no remote whole", () => {
	const partial = join(home, "cloud", "sessions", "me", "app", "7-pi fix");
	git(root, "clone", "-q", "--filter=blob:none", `file://${origin}`, partial);
	git(partial, "switch", "-q", "-c", "pi/fix");
	writeFileSync(join(partial, "p.txt"), "p\n");
	git(partial, "add", "p.txt");
	git(partial, "commit", "-q", "-m", "fix");
	const shallow = join(home, "cloud", "shallow");
	git(root, "clone", "-q", "--depth", "1", `file://${origin}`, shallow);
	writeFileSync(join(shallow, "s.txt"), "s\n");
	git(shallow, "add", "s.txt");
	git(shallow, "commit", "-q", "-m", "shallow work");
	const alone = join(tmp, "a", "alone");
	mkdirSync(alone, { recursive: true });
	git(alone, "init", "-q");
	writeFileSync(join(alone, "x.txt"), "x\n");
	git(alone, "add", "x.txt");
	git(alone, "commit", "-q", "-m", "alone");

	const dest = join(home, "workspace", "pi-term", "handoff", "now");
	const found = handoff(dest);
	expect(handoffFailures(found)).toEqual([]);
	const folderOf = (path: string) => join(dest, found.repos.find((repo) => repo.path === path)!.saved!);
	for (const [path, subject] of [
		[partial, "fix"],
		[shallow, "shallow work"],
	] as const) {
		const check = join(root, `check-${subject.replace(" ", "-")}`);
		git(root, "clone", "-q", origin, check);
		git(check, "fetch", "-q", join(folderOf(path), "repo.bundle"), "refs/heads/*:refs/remotes/handoff/*");
		expect(git(check, "for-each-ref", "--format=%(subject)", "refs/remotes/handoff").trim()).toBe(subject);
	}
	const cloned = join(root, "alone-again");
	git(root, "clone", "-q", join(folderOf(alone), "repo.bundle"), cloned);
	expect(readFileSync(join(cloned, "x.txt"), "utf8")).toBe("x\n");
	expect(readFileSync(join(dest, "README.md"), "utf8")).toContain("it had no remote: the bundle holds its whole history");
});

it("fails a repository whose files are over what the workspace sync carries, and writes nothing of it", () => {
	busyClone();
	const dest = join(home, "workspace", "pi-term", "handoff", "big");
	const found = handoff(dest, 100);
	const failures = handoffFailures(found);
	expect(failures.some((failure) => failure.includes("over the 0 MB the workspace sync carries"))).toBe(true);
	expect(existsSync(dest)).toBe(false); // nothing else to carry, so no folder at all
});

it("fails the whole hand-off past the total it may write into the synced workspace, and writes nothing", () => {
	busyClone();
	writeFileSync(join(home, "cloud", "data.bin"), Buffer.from(Array.from({ length: 64 * 1024 }, (_, i) => (i * 7919) % 251)));
	const dest = join(home, "workspace", "pi-term", "handoff", "too-much");
	const failures = handoffFailures(handoff(dest, undefined, 20 * 1024));
	expect(failures.some((failure) => failure.includes("one may write into the synced workspace"))).toBe(true);
	expect(existsSync(dest)).toBe(false);
});

it("writes no folder when there is nothing to carry", () => {
	git(root, "clone", "-q", origin, join(home, "cloud", "clean"));
	const dest = join(home, "workspace", "pi-term", "handoff", "empty");
	const found = handoff(dest);
	expect(handoffFailures(found)).toEqual([]);
	expect(found.folder).toBeUndefined();
	expect(existsSync(dest)).toBe(false);
});

it("can be run again into the same folder: it is replaced whole", () => {
	busyClone();
	const dest = join(home, "workspace", "pi-term", "handoff", "again");
	expect(handoffFailures(handoff(dest))).toEqual([]);
	writeFileSync(join(dest, "stray"), "left from before\n");
	expect(handoffFailures(handoff(dest))).toEqual([]);
	expect(existsSync(join(dest, "stray"))).toBe(false);
	expect(readdirSync(join(dest, "..")).sort()).toEqual(["again"]);
});

it("says a run cut off has not finished, so nothing counts as carried", () => {
	const cut = parseHandoff("repo\t/x\tmain\t1\t0\t0\t0\t1\n");
	expect(cut.done).toBe(false);
	expect(toCarry(cut)).toBe(true);
	expect(handoffFailures(cut)).toEqual(["the hand-off did not finish in time"]);
});
