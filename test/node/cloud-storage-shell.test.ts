/** Real /bin/sh tests for src/cloud/storage.ts on a temp HOME: targets, surviving paths, symlinks, tracked node_modules, spaces, and busy checks. */
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildCleanScript, buildMeasureScript, cleanCloudStorage, cloudAlert, type CloudStorageMachine, listCheckouts, measureCloudStorage, removeCheckouts } from "../../src/cloud/storage.ts";
import { type CloudDisk, diskOf, formatTarFailure, restoreDelta, workspaceChanged } from "../../src/cloud/workspace.ts";

const tempDirs: string[] = [];

function makeTemp(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

/** Real /bin/sh machine executing scripts from `$home/cloud`, matching the cloud runner's working directory. */
function shellMachine(home: string): CloudStorageMachine {
	return {
		exec: async (command, options, ctx) => {
			if (typeof command !== "string") throw new Error("expected string shell command");
			const ran = spawnSync("/bin/sh", ["-c", command], {
				cwd: join(home, "cloud"),
				encoding: "utf8",
				timeout: (options?.timeout ?? 60) * 1000,
			});
			const combined = `${ran.stdout ?? ""}${ran.stderr ?? ""}`;
			if (combined) options?.onOutput?.(combined, ctx, { stream: "stdout" });
			return { ok: true as const, value: { exitCode: ran.status ?? 1 } };
		},
	};
}

function writeSized(file: string, bytes = 8192): void {
	mkdirSync(join(file, ".."), { recursive: true });
	writeFileSync(file, "x".repeat(bytes));
}

function initGit(dir: string): void {
	mkdirSync(dir, { recursive: true });
	execFileSync("git", ["init", "-q"], { cwd: dir });
	execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
	execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop()!;
		// Restore write permissions on any read-only Go cache dirs before cleanup.
		spawnSync("/bin/sh", ["-c", `find "$1" ! -type l -exec chmod u+w -- {} + 2>/dev/null || true`, "_", dir]);
		rmSync(dir, { recursive: true, force: true });
	}
});

describe("cloud storage measure and clean (real shell)", () => {
	it("measures and cleans only fixed re-downloadable targets while preserving protected paths, symlinks, tracked node_modules, and spaces", async () => {
		const home = makeTemp("pi-cloud-home-");
		const outside = makeTemp("pi-cloud-outside-");
		const cloud = join(home, "cloud");
		mkdirSync(cloud, { recursive: true });

		// 1. Coding session with package.json + untracked node_modules and source code
		const sess1 = join(cloud, "sessions", "azs06", "pi-term", "main-1");
		initGit(sess1);
		writeFileSync(join(sess1, "package.json"), '{"name":"pi-term"}\n');
		writeSized(join(sess1, "src", "app.ts"), 4096);
		execFileSync("git", ["add", "package.json", "src/app.ts"], { cwd: sess1 });
		execFileSync("git", ["commit", "-qm", "init"], { cwd: sess1 });
		writeSized(join(sess1, "node_modules", "pkg", "index.js"), 65_536);

		// 2. Coding session with SPACES in folder name + nested workspace node_modules (both with package.json)
		const sessSpace = join(cloud, "sessions", "my org", "my repo", "fix branch");
		initGit(sessSpace);
		writeFileSync(join(sessSpace, "package.json"), '{"name":"root"}\n');
		writeSized(join(sessSpace, "README.md"), 4096);
		mkdirSync(join(sessSpace, "packages", "web app"), { recursive: true });
		writeFileSync(join(sessSpace, "packages", "web app", "package.json"), '{"name":"web-app"}\n');
		execFileSync("git", ["add", "package.json", "README.md", "packages/web app/package.json"], { cwd: sessSpace });
		execFileSync("git", ["commit", "-qm", "init"], { cwd: sessSpace });
		writeSized(join(sessSpace, "node_modules", "a.js"), 32_768);
		writeSized(join(sessSpace, "packages", "web app", "node_modules", "b.js"), 32_768);

		// 3. Clone with spaces + package.json + untracked node_modules
		const cloneSpace = join(cloud, "my clone");
		initGit(cloneSpace);
		writeFileSync(join(cloneSpace, "package.json"), '{"name":"clone"}\n');
		writeSized(join(cloneSpace, "index.ts"), 4096);
		writeSized(join(cloneSpace, "node_modules", "dep.js"), 49_152);

		// 4. Clone whose node_modules IS tracked by git (must survive even with package.json!)
		const trackedRepo = join(cloud, "tracked-repo");
		initGit(trackedRepo);
		writeFileSync(join(trackedRepo, "package.json"), '{"name":"tracked"}\n');
		writeSized(join(trackedRepo, "node_modules", "vendor.js"), 16_384);
		execFileSync("git", ["add", "-f", "package.json", "node_modules/vendor.js"], { cwd: trackedRepo });
		execFileSync("git", ["commit", "-qm", "track vendor"], { cwd: trackedRepo });

		// 4b. Folder with node_modules and NO package.json beside it (like ~/cloud/shots or pw — npm ci can't bring it back!)
		const shotsDir = join(cloud, "shots");
		writeSized(join(shotsDir, "node_modules", "tool", "index.js"), 32_768);

		// 5. Protected folders that MUST survive (even with node_modules inside them)
		writeSized(join(cloud, ".tmp-repos", "tmp-app", "node_modules", "keep.js"), 8192);
		writeSized(join(cloud, "projects", "folder-proj", "node_modules", "keep.js"), 8192);
		writeSized(join(cloud, "recovered-notes", "2026-12-27", "node_modules", "keep.js"), 8192);
		writeSized(join(cloud, "recovered", "delta-1", "node_modules", "keep.js"), 8192);
		writeSized(join(cloud, ".local", "bin", "tool"), 8192);
		writeSized(join(cloud, ".local", "lib", "node_modules", "agent-browser", "cli.js"), 8192);
		writeSized(join(home, ".local", "bin", "home-tool"), 8192);

		// 6. Symlink traps pointing OUTSIDE ~/cloud (targets must survive!)
		writeSized(join(outside, "escaped", "node_modules", "secret.js"), 16_384);
		symlinkSync(join(outside, "escaped"), join(cloud, "symlink-dir"));
		writeSized(join(outside, "linked-nm", "secret.js"), 16_384);
		mkdirSync(join(cloud, "sym-clone"), { recursive: true });
		symlinkSync(join(outside, "linked-nm"), join(cloud, "sym-clone", "node_modules"));
		// A symlink INSIDE a removable node_modules pointing outside must not harm the target outside.
		writeSized(join(outside, "pointee.txt"), 4096);
		symlinkSync(join(outside, "pointee.txt"), join(cloneSpace, "node_modules", "out-link"));

		// 7. Package caches (npm, uv, Go download cache with read-only permissions, Go build cache)
		writeSized(join(cloud, ".cache", "npm", "_cacache", "blob"), 65_536);
		writeSized(join(cloud, ".cache", "uv", "archive", "pkg.whl"), 32_768);
		const goModDir = join(cloud, ".go", "pkg", "mod", "cache", "download", "example.com");
		writeSized(join(goModDir, "v1.zip"), 32_768);
		chmodSync(join(goModDir, "v1.zip"), 0o444);
		chmodSync(goModDir, 0o555);
		writeSized(join(cloud, ".cache", "go-build", "obj"), 16_384);

		const machine = shellMachine(home);
		const before = await measureCloudStorage(machine, home, 1000);
		expect(before.ok).toBe(true);
		if (!before.ok) throw new Error(before.error);

		expect(before.report.disk.totalBytes).toBeGreaterThan(0);
		expect(before.report.cloudBytes).toBeGreaterThan(0);
		expect(before.report.nodeModulesCount).toBe(4); // sess1 + sessSpace root + sessSpace/packages/web app + cloneSpace
		expect(before.report.skippedTrackedNodeModules).toBe(1); // tracked-repo
		expect(before.report.skippedNoPackageJson).toBe(1); // shots/node_modules
		expect(before.report.caches.npmBytes).toBeGreaterThan(0);
		expect(before.report.caches.uvBytes).toBeGreaterThan(0);
		expect(before.report.caches.goBytes).toBeGreaterThan(0);
		expect(before.report.sessions.map((s) => s.name).sort()).toEqual([
			"azs06/pi-term/main-1",
			"my org/my repo/fix branch",
		]);
		for (const s of before.report.sessions) expect(s.nodeModulesBytes).toBeGreaterThan(0);

		const cleaned = await cleanCloudStorage(machine, home);
		expect(cleaned.ok).toBe(true);
		expect(cleaned.removedNodeModules).toBe(4);
		expect(cleaned.skippedTrackedNodeModules).toBe(1);
		expect(cleaned.skippedNoPackageJson).toBe(1);
		expect(cleaned.clearedCaches).toEqual(expect.arrayContaining(["npm", "uv", "go"]));
		expect(cleaned.freedBytes).toBeGreaterThan(0);
		expect(cleaned.after!.nodeModulesCount).toBe(0);
		expect(cleaned.after!.skippedNoPackageJson).toBe(1);
		expect(cleaned.after!.cachesBytes).toBe(0);

		// Targets removed
		expect(existsSync(join(sess1, "node_modules"))).toBe(false);
		expect(existsSync(join(sessSpace, "node_modules"))).toBe(false);
		expect(existsSync(join(sessSpace, "packages", "web app", "node_modules"))).toBe(false);
		expect(existsSync(join(cloneSpace, "node_modules"))).toBe(false);
		expect(existsSync(join(cloud, ".cache", "npm"))).toBe(false);
		expect(existsSync(join(cloud, ".cache", "uv"))).toBe(false);
		expect(existsSync(join(cloud, ".go", "pkg", "mod", "cache"))).toBe(false);
		expect(existsSync(join(cloud, ".cache", "go-build"))).toBe(false);

		// Everything that MUST survive
		expect(existsSync(join(sess1, "src", "app.ts"))).toBe(true);
		expect(existsSync(join(sess1, ".git"))).toBe(true);
		expect(existsSync(join(sessSpace, "README.md"))).toBe(true);
		expect(existsSync(join(sessSpace, ".git"))).toBe(true);
		expect(existsSync(join(cloneSpace, "index.ts"))).toBe(true);
		expect(existsSync(join(cloneSpace, ".git"))).toBe(true);
		expect(existsSync(join(trackedRepo, "node_modules", "vendor.js"))).toBe(true);
		expect(existsSync(join(shotsDir, "node_modules", "tool", "index.js"))).toBe(true);
		expect(existsSync(join(cloud, ".tmp-repos", "tmp-app", "node_modules", "keep.js"))).toBe(true);
		expect(existsSync(join(cloud, "projects", "folder-proj", "node_modules", "keep.js"))).toBe(true);
		expect(existsSync(join(cloud, "recovered-notes", "2026-12-27", "node_modules", "keep.js"))).toBe(true);
		expect(existsSync(join(cloud, "recovered", "delta-1", "node_modules", "keep.js"))).toBe(true);
		expect(existsSync(join(cloud, ".local", "bin", "tool"))).toBe(true);
		expect(existsSync(join(cloud, ".local", "lib", "node_modules", "agent-browser", "cli.js"))).toBe(true);
		expect(existsSync(join(home, ".local", "bin", "home-tool"))).toBe(true);
		expect(existsSync(join(outside, "escaped", "node_modules", "secret.js"))).toBe(true);
		expect(existsSync(join(outside, "linked-nm", "secret.js"))).toBe(true);
		expect(existsSync(join(outside, "pointee.txt"))).toBe(true);

		// Replay safety: running clean a second time is harmless and removes nothing.
		const replay = await cleanCloudStorage(machine, home);
		expect(replay.ok).toBe(true);
		expect(replay.removedNodeModules).toBe(0);
		expect(replay.clearedCaches).toEqual([]);
		expect(replay.freedBytes).toBe(0);
	});

	it("with sessions given, removes only their packages and keeps caches, other checkouts and clones", async () => {
		const home = makeTemp("pi-cloud-idle-");
		const outside = makeTemp("pi-cloud-idle-out-");
		const cloud = join(home, "cloud");
		const project = (...at: string[]) => {
			const dir = join(cloud, ...at);
			initGit(dir);
			writeFileSync(join(dir, "package.json"), "{}\n");
			writeSized(join(dir, "node_modules", "a.js"));
			return dir;
		};
		const idle = project("sessions", "o", "r", "7-pi-old");
		const idleNested = project("sessions", "o", "r", "7-pi-old", "packages", "it's here");
		const active = project("sessions", "o", "r", "8-pi-new");
		const clone = project("clone");
		writeSized(join(cloud, ".cache", "npm", "blob"));
		writeSized(join(outside, "node_modules", "keep.js"));
		writeFileSync(join(outside, "package.json"), "{}\n");
		symlinkSync(outside, join(cloud, "sessions", "o", "r", "9-pi-link"));

		const cleaned = await cleanCloudStorage(shellMachine(home), home, {
			sessions: () => ["o/r/7-pi-old", "o/r/9-pi-link", "o/r/10-gone", "../clone", "o/r/$(touch pwned)'"],
		});
		expect(cleaned).toMatchObject({ ok: true, removedNodeModules: 2, clearedCaches: [] });
		expect(existsSync(join(idle, "node_modules"))).toBe(false);
		expect(existsSync(join(idleNested, "node_modules"))).toBe(false);
		expect(existsSync(join(idle, "package.json"))).toBe(true);
		expect(existsSync(join(active, "node_modules", "a.js"))).toBe(true);
		expect(existsSync(join(clone, "node_modules", "a.js"))).toBe(true);
		expect(existsSync(join(cloud, ".cache", "npm", "blob"))).toBe(true);
		expect(existsSync(join(outside, "node_modules", "keep.js"))).toBe(true);
		expect(existsSync(join(cloud, "pwned"))).toBe(false);
	});

	it("reads the disk with the check for changes, and still sees whether there were any", async () => {
		const home = makeTemp("pi-cloud-disk-");
		mkdirSync(join(home, "cloud"));
		const disks: CloudDisk[] = [];
		// The check looks at /tmp's git repositories too, where other tests on Linux keep theirs: it gets a root of its own.
		const root = makeTemp("pi-cloud-root-");
		const shell = shellMachine(home);
		const machine: CloudStorageMachine = {
			exec: (command, ...rest) => {
				const own = String(command).replaceAll("cd / &&", `cd '${root}' &&`);
				expect(own).not.toBe(command);
				return shell.exec(own, ...rest);
			},
		};
		const changed = () => workspaceChanged(machine, home, (disk) => disks.push(disk));
		expect(await changed()).toBe(true); // never saved
		writeFileSync(join(home, "cloud", ".pi-term-inventory"), "");
		writeFileSync(join(home, "cloud", ".pi-term-saved"), "");
		expect(await changed()).toBe(false);
		expect(disks).toHaveLength(2);
		expect(disks[0]!.totalBytes).toBeGreaterThan(disks[0]!.freeBytes);
		expect(diskOf("df: no such file\n")).toBeUndefined();
		expect(diskOf("PI_DISK\t100\t50\t5")).toBeUndefined(); // the rest of the line is still to come
		expect(diskOf("PI_DISK\t100\t50\t50\n")).toMatchObject({ freeBytes: 50 * 1024 });
	});

	it("warns of a failed save first, then of a disk without room for the next one", () => {
		const GB = 1024 ** 3;
		const disk = (used: number) => ({ at: 5, totalBytes: 8 * GB, usedBytes: used * GB, freeBytes: (8 - used) * GB });
		const saved = { savedAt: 10, size: 1 * GB };
		expect(cloudAlert({ saves: true })).toBeUndefined();
		expect(cloudAlert({ saves: true, saved, disk: disk(6) })).toBeUndefined();
		expect(cloudAlert({ saves: true, saved, disk: disk(6.4) })).toMatchObject({ kind: "disk-low" });
		// 5.4 GB used is under 80%, but a 2.7 GB copy is packed on the same disk.
		expect(cloudAlert({ saves: true, saved: { savedAt: 10, size: 2.7 * GB }, disk: disk(5.4) })).toMatchObject({ kind: "disk-low" });
		expect(cloudAlert({ saves: false, saved: { savedAt: 10, size: 2.7 * GB }, disk: disk(5.4) })).toBeUndefined();
		expect(cloudAlert({ saves: true, saved, failed: { at: 11 }, disk: disk(7) })).toEqual({ kind: "save-failed", at: 11, lastSavedAt: 10 });
		expect(cloudAlert({ saves: true, saved, failed: { at: 9 }, disk: disk(1) })).toBeUndefined();
		expect(cloudAlert({ saves: true, failed: { at: 9 } })).toEqual({ kind: "save-failed", at: 9 });
	});

	it("never follows a symlinked cache directory outside ~/cloud", async () => {
		const home = makeTemp("pi-cloud-symcache-");
		const outside = makeTemp("pi-cloud-symcache-out-");
		const cloud = join(home, "cloud");
		mkdirSync(join(cloud, ".cache"), { recursive: true });
		writeSized(join(outside, "npm-target", "keep"), 8192);
		symlinkSync(join(outside, "npm-target"), join(cloud, ".cache", "npm"));

		const cleaned = await cleanCloudStorage(shellMachine(home), home);
		expect(cleaned.ok).toBe(true);
		expect(cleaned.clearedCaches).toEqual([]);
		expect(existsSync(join(outside, "npm-target", "keep"))).toBe(true);
	});

	it("keeps node_modules an outer repository tracks when an inner one doesn't, or is corrupt", async () => {
		const home = makeTemp("pi-cloud-nested-git-");
		const outer = join(home, "cloud", "sessions", "o", "r", "7-pi-[x]");
		initGit(outer);
		for (const name of ["tracked", "broken", "free"]) {
			writeSized(join(outer, name, "package.json"), 2);
			writeSized(join(outer, name, "node_modules", "a.js"));
		}
		execFileSync("git", ["add", "-f", "tracked"], { cwd: outer });
		for (const name of ["tracked", "broken", "free"]) initGit(join(outer, name));
		writeFileSync(join(outer, "broken", ".git", "HEAD"), "garbage\n");
		// Told apart from its sibling "free" only by a newline, which $(…) drops.
		writeSized(join(outer, "free\n", "node_modules", "a.js"));
		execFileSync("git", ["add", "-f", "free\n"], { cwd: outer });

		expect(await cleanCloudStorage(shellMachine(home), home)).toMatchObject({ ok: true, removedNodeModules: 1, skippedTrackedNodeModules: 3 });
		expect(existsSync(join(outer, "free\n", "node_modules", "a.js"))).toBe(true);
		expect(existsSync(join(outer, "tracked", "node_modules", "a.js"))).toBe(true);
		expect(existsSync(join(outer, "broken", "node_modules", "a.js"))).toBe(true);
		expect(existsSync(join(outer, "free", "node_modules"))).toBe(false);
	});

	it("fails closed on a corrupt .git repo while still handling unborn and detached HEADs", async () => {
		const home = makeTemp("pi-cloud-git-edges-");
		const cloud = join(home, "cloud");
		mkdirSync(cloud, { recursive: true });

		// 1. Corrupt repo: committed vendor/node_modules + garbage in .git/HEAD -> MUST stay (fail closed), both at root and nested!
		const corrupt = join(cloud, "corrupt-repo");
		initGit(corrupt);
		writeFileSync(join(corrupt, "package.json"), '{"name":"corrupt"}\n');
		writeSized(join(corrupt, "node_modules", "vendor.js"), 16_384);
		mkdirSync(join(corrupt, "packages", "sub"), { recursive: true });
		writeFileSync(join(corrupt, "packages", "sub", "package.json"), '{"name":"sub"}\n');
		writeSized(join(corrupt, "packages", "sub", "node_modules", "nested.js"), 16_384);
		execFileSync("git", ["add", "-f", "."], { cwd: corrupt });
		execFileSync("git", ["commit", "-qm", "commit vendor"], { cwd: corrupt });
		writeFileSync(join(corrupt, ".git", "HEAD"), "garbage-not-a-ref\n");

		// 2. Unborn HEAD (git init, no commits yet): untracked node_modules removed, staged node_modules kept!
		const unbornUntracked = join(cloud, "unborn-untracked");
		initGit(unbornUntracked);
		writeFileSync(join(unbornUntracked, "package.json"), '{"name":"u1"}\n');
		writeSized(join(unbornUntracked, "node_modules", "dep.js"), 16_384);

		const unbornStaged = join(cloud, "unborn-staged");
		initGit(unbornStaged);
		writeFileSync(join(unbornStaged, "package.json"), '{"name":"u2"}\n');
		writeSized(join(unbornStaged, "node_modules", "staged.js"), 16_384);
		execFileSync("git", ["add", "-f", "node_modules/staged.js"], { cwd: unbornStaged });

		// 3. Detached HEAD: untracked node_modules removed, tracked node_modules kept!
		const detachedUntracked = join(cloud, "detached-untracked");
		initGit(detachedUntracked);
		writeFileSync(join(detachedUntracked, "package.json"), '{"name":"d1"}\n');
		execFileSync("git", ["add", "package.json"], { cwd: detachedUntracked });
		execFileSync("git", ["commit", "-qm", "init"], { cwd: detachedUntracked });
		execFileSync("git", ["checkout", "--detach", "-q", "HEAD"], { cwd: detachedUntracked });
		writeSized(join(detachedUntracked, "node_modules", "dep.js"), 16_384);

		const detachedTracked = join(cloud, "detached-tracked");
		initGit(detachedTracked);
		writeFileSync(join(detachedTracked, "package.json"), '{"name":"d2"}\n');
		writeSized(join(detachedTracked, "node_modules", "keep.js"), 16_384);
		execFileSync("git", ["add", "-f", "package.json", "node_modules/keep.js"], { cwd: detachedTracked });
		execFileSync("git", ["commit", "-qm", "init"], { cwd: detachedTracked });
		execFileSync("git", ["checkout", "--detach", "-q", "HEAD"], { cwd: detachedTracked });

		const machine = shellMachine(home);
		const measured = await measureCloudStorage(machine, home);
		expect(measured.ok).toBe(true);
		if (!measured.ok) throw new Error(measured.error);
		// Only unborn-untracked + detached-untracked are counted as removable; the 2 corrupt + unborn-staged + detached-tracked are skipped.
		expect(measured.report.nodeModulesCount).toBe(2);
		expect(measured.report.skippedTrackedNodeModules).toBe(4);
		expect(measured.report.skippedNoPackageJson).toBe(0);

		const cleaned = await cleanCloudStorage(machine, home);
		expect(cleaned.ok).toBe(true);
		expect(cleaned.removedNodeModules).toBe(2);
		expect(cleaned.skippedTrackedNodeModules).toBe(4);
		expect(cleaned.skippedNoPackageJson).toBe(0);

		expect(existsSync(join(corrupt, "node_modules", "vendor.js"))).toBe(true);
		expect(existsSync(join(corrupt, "packages", "sub", "node_modules", "nested.js"))).toBe(true);
		expect(existsSync(join(unbornStaged, "node_modules", "staged.js"))).toBe(true);
		expect(existsSync(join(detachedTracked, "node_modules", "keep.js"))).toBe(true);
		expect(existsSync(join(unbornUntracked, "node_modules"))).toBe(false);
		expect(existsSync(join(detachedUntracked, "node_modules"))).toBe(false);
	});

	it("aborts before deleting anything when beforeDelete reports busy", async () => {
		const home = makeTemp("pi-cloud-busy-");
		const cloud = join(home, "cloud");
		mkdirSync(join(cloud, "repo"), { recursive: true });
		writeFileSync(join(cloud, "repo", "package.json"), '{"name":"r"}\n');
		writeSized(join(cloud, "repo", "node_modules", "a.js"), 16_384);
		writeSized(join(cloud, ".cache", "npm", "b"), 16_384);

		const res = await cleanCloudStorage(shellMachine(home), home, {
			beforeDelete: async () => "another chat started using the cloud machine",
		});
		expect(res.ok).toBe(false);
		expect(res.busy).toBe(true);
		expect(res.error).toContain("another chat");
		expect(existsSync(join(cloud, "repo", "node_modules", "a.js"))).toBe(true);
		expect(existsSync(join(cloud, ".cache", "npm", "b"))).toBe(true);
	});

	it.runIf(process.platform === "linux")("refuses on Linux when an unrelated background process has its cwd inside ~/cloud", async () => {
		const home = makeTemp("pi-cloud-proc-");
		const sess = join(home, "cloud", "sessions", "org", "repo", "b1");
		mkdirSync(sess, { recursive: true });
		writeFileSync(join(sess, "package.json"), '{"name":"b1"}\n');
		writeSized(join(sess, "node_modules", "a.js"), 16_384);
		const bg = spawn("sleep", ["30"], { cwd: sess, stdio: "ignore" });
		try {
			const res = await cleanCloudStorage(shellMachine(home), home);
			expect(res.ok).toBe(false);
			expect(res.busy).toBe(true);
			expect(res.error).toContain("background process");
			expect(existsSync(join(sess, "node_modules", "a.js"))).toBe(true);
		} finally {
			bg.kill("SIGKILL");
		}
	});

	it("never puts {} inside nested sh -c scripts under find -exec ... + (GNU find compatibility)", () => {
		for (const script of [buildMeasureScript("/Users/test"), buildCleanScript("/Users/test")]) {
			const matches = [...script.matchAll(/-exec sh -c ([\s\S]*?) _ "\$cloud_real" \{\} \+/g)];
			expect(matches.length).toBeGreaterThan(0);
			for (const match of matches) {
				expect(match[1]).not.toContain("{}");
			}
		}
	});

	it("surfaces find/script failure stderr instead of reading as success", async () => {
		const failing: CloudStorageMachine = {
			exec: async (_command, options, ctx) => {
				options?.onOutput?.("find: Only one instance of {} is supported with -exec ... +\n", ctx, { stream: "stderr" });
				return { ok: true as const, value: { exitCode: 1 } };
			},
		};
		const m = await measureCloudStorage(failing, "/Users/test");
		expect(m.ok).toBe(false);
		if (!m.ok) expect(m.error).toContain("Only one instance of {}");

		let calls = 0;
		const cleanFails: CloudStorageMachine = {
			exec: async (_command, options, ctx) => {
				calls++;
				if (calls === 1) {
					options?.onOutput?.("PI_DISK\t100\t50\t50\nPI_CLOUD\t10\n", ctx, { stream: "stdout" });
					return { ok: true as const, value: { exitCode: 0 } };
				}
				options?.onOutput?.("find: permission denied\n", ctx, { stream: "stderr" });
				return { ok: true as const, value: { exitCode: 1 } };
			},
		};
		const c = await cleanCloudStorage(cleanFails, "/Users/test");
		expect(c.ok).toBe(false);
		expect(c.error).toContain("permission denied");
	});

	it("handles a read-only subfolder inside node_modules without harming symlink targets outside ~/cloud", async () => {
		const home = makeTemp("pi-cloud-ro-nm-");
		const outside = makeTemp("pi-cloud-ro-nm-out-");
		const repo = join(home, "cloud", "ro-repo");
		mkdirSync(repo, { recursive: true });
		writeFileSync(join(repo, "package.json"), '{"name":"ro"}\n');
		const roSub = join(repo, "node_modules", "ro-pkg");
		writeSized(join(roSub, "index.js"), 8192);
		const outsideFile = join(outside, "target.txt");
		writeSized(outsideFile, 4096);
		chmodSync(outsideFile, 0o444);
		symlinkSync(outsideFile, join(repo, "node_modules", "ext-link"));
		chmodSync(join(roSub, "index.js"), 0o444);
		chmodSync(roSub, 0o555);

		const cleaned = await cleanCloudStorage(shellMachine(home), home);
		expect(cleaned.ok).toBe(true);
		expect(cleaned.removedNodeModules).toBe(1);
		expect(existsSync(join(repo, "node_modules"))).toBe(false);
		expect(existsSync(outsideFile)).toBe(true);
	});

	it("formats tar failures with exit code, free disk space, and stderr tail", () => {
		expect(formatTarFailure(2, "tar: cloud/a: file changed\ngzip: stdout: No space left on device\n__PI_TAR_FREE__=0\n")).toBe(
			"tar exited with 2 (0 MB free on disk): tar: cloud/a: file changed | gzip: stdout: No space left on device",
		);
		expect(formatTarFailure(2, "__PI_TAR_FREE__=2097152\n")).toBe("tar exited with 2 (2.0 GB free on disk)");
		expect(formatTarFailure(1, "")).toBe("tar exited with 1");
	});
});

describe("finished sessions' checkouts (real shell and git)", () => {
	const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.email=test@example.com", "-c", "user.name=Test", "-c", "protocol.file.allow=always", ...args], { cwd, stdio: "pipe" }).toString();

	it("deletes one whose work is all on origin, and keeps any with something to lose", async () => {
		const home = makeTemp("pi-cloud-finished-");
		const outside = makeTemp("pi-cloud-finished-out-");
		const origin = join(outside, "origin.git");
		const seed = join(outside, "seed");
		initGit(seed);
		writeFileSync(join(seed, "a.txt"), "a\n");
		writeFileSync(join(seed, ".gitignore"), "node_modules\n");
		git(seed, "add", ".");
		git(seed, "commit", "-qm", "init");
		execFileSync("git", ["clone", "-q", "--bare", seed, origin]);
		const sessions = join(home, "cloud", "sessions");
		const session = (repo: string, name: string) => {
			const dir = join(sessions, repo, name);
			mkdirSync(join(dir, ".."), { recursive: true });
			execFileSync("git", ["clone", "-q", origin, dir]);
			git(dir, "checkout", "-qb", "pi/work");
			return dir;
		};
		const commit = (dir: string) => {
			// Its own words: the same commit made twice in a second would be on origin already.
			writeFileSync(join(dir, "b.txt"), `${dir}\n`);
			git(dir, "add", ".");
			git(dir, "commit", "-qm", "work");
		};

		const pushed = session("o/r", "1-pushed");
		commit(pushed);
		git(pushed, "push", "-q", "origin", "HEAD:pi/pushed");
		writeSized(join(pushed, "node_modules", "ro", "x.js"));
		chmodSync(join(pushed, "node_modules", "ro"), 0o555);
		const quoted = session("o/r", "2-it's here");
		const alone = session("other/repo", "3-alone");
		const unpushed = session("o/r", "4-unpushed");
		commit(unpushed);
		const otherBranch = session("o/r", "5-other-branch");
		commit(otherBranch);
		git(otherBranch, "checkout", "-q", "--detach", "origin/HEAD");
		const detached = session("o/r", "6-detached");
		git(detached, "checkout", "-q", "--detach");
		commit(detached);
		const edited = session("o/r", "7-edited");
		writeFileSync(join(edited, "a.txt"), "edited\n");
		const untracked = session("o/r", "8-untracked");
		writeFileSync(join(untracked, "new.txt"), "new\n");
		const stashed = session("o/r", "9-stashed");
		writeFileSync(join(stashed, "a.txt"), "edited\n");
		git(stashed, "stash");
		const linked = session("o/r", "10-linked");
		git(linked, "worktree", "add", "-q", join(outside, "linked"), "-b", "pi/linked");
		const corrupt = session("o/r", "11-corrupt");
		rmSync(join(corrupt, ".git", "HEAD"));
		const noGit = join(sessions, "o/r/12-no-git");
		writeSized(join(noGit, "notes.txt"));
		const nested = session("o/r", "13-modules");
		mkdirSync(join(nested, ".git", "modules"));
		const notAsked = session("o/r", "14-not-asked");
		// A folder that is a link, and names leading out: never followed.
		const target = join(outside, "target");
		execFileSync("git", ["clone", "-q", origin, target]);
		symlinkSync(target, join(sessions, "o/r/15-link"));
		// An outer repository must not answer for a corrupt one inside it.
		initGit(join(home, "cloud"));

		const machine = shellMachine(home);
		const listed = await listCheckouts(machine, home);
		expect(listed).toContain("o/r/2-it's here");
		expect(listed).not.toContain("o/r/15-link");
		const asked = [...listed.filter((name) => name !== "o/r/14-not-asked"), "o/r/15-link", "../sessions/o/r/14-not-asked", "../../..", "o/r/none"];
		// Never sessions itself, a repo's folder or one inside a checkout, though each here is a clean clone.
		for (const dir of [sessions, join(sessions, "deep"), join(sessions, "o/r/14-not-asked/node_modules/inner")]) {
			mkdirSync(dir, { recursive: true });
			execFileSync("git", ["clone", "-q", "--bare", origin, join(dir, ".git")]);
			git(dir, "config", "core.bare", "false");
			git(dir, "reset", "-q", "--hard");
		}
		asked.push("", "deep", "o/deep", "/o/r/14-not-asked", "o/r/14-not-asked/", "o//r/14-not-asked", "o/r/14-not-asked/node_modules/inner", "o/r/14*", "*/*/*");
		const { removed, kept } = (await removeCheckouts(machine, home, asked))!;

		expect(removed.sort()).toEqual(["o/r/1-pushed", "o/r/2-it's here", "other/repo/3-alone"]);
		expect(kept).toEqual({
			"o/r/4-unpushed": "commits",
			"o/r/5-other-branch": "commits",
			"o/r/6-detached": "commits",
			"o/r/7-edited": "changes",
			"o/r/8-untracked": "changes",
			"o/r/9-stashed": "stash",
			"o/r/10-linked": "worktrees",
			"o/r/11-corrupt": "unreadable",
			"o/r/12-no-git": "unreadable",
			"o/r/13-modules": "submodules",
		});
		for (const dir of [pushed, quoted, alone, join(sessions, "other")]) expect(existsSync(dir)).toBe(false);
		for (const dir of [unpushed, otherBranch, detached, edited, untracked, stashed, linked, corrupt, noGit, nested, notAsked, target]) expect(existsSync(dir)).toBe(true);
		expect(execFileSync("/bin/sh", ["-c", "ls -A"], { cwd: join(home, "cloud") }).toString()).not.toContain(".pi-term-removing");
	});

	it("keeps what is known when the machine doesn't answer", async () => {
		const silent: CloudStorageMachine = { exec: async () => ({ ok: false, error: { kind: "exec", code: "timeout", message: "gone" } }) as never };
		expect(await removeCheckouts(silent, "/h", ["o/r/1"])).toBeUndefined();
	});

	it("restoring a delta that lists a whole checkout as deleted leaves no empty clone behind", async () => {
		const home = makeTemp("pi-cloud-delta-");
		const outside = makeTemp("pi-cloud-delta-out-");
		const sessions = join(home, "cloud", "sessions", "o", "r");
		writeSized(join(sessions, "1-gone", ".git", "HEAD"));
		writeSized(join(sessions, "1-gone", "src", "a.ts"));
		writeSized(join(sessions, "1-gone", "node_modules", "p", "x.js"));
		chmodSync(join(sessions, "1-gone", "node_modules", "p"), 0o555);
		writeSized(join(sessions, "2-here", ".git", "HEAD"));
		writeSized(join(sessions, "3-broken", ".git", "config"));
		writeSized(join(outside, "cloud", "new.txt"));
		writeFileSync(join(outside, "cloud", ".pi-term-deleted"), "cloud/sessions/o/r/1-gone/.git/HEAD\ncloud/sessions/o/r/1-gone/src/a.ts\n");
		const tarball = join(outside, "delta.tgz");
		execFileSync("tar", ["-czf", tarball, "-C", outside, "cloud"]);
		expect(await restoreDelta(shellMachine(home), home, `file://${tarball}`)).toEqual({ restored: true });
		expect(existsSync(join(sessions, "1-gone"))).toBe(false);
		expect(existsSync(join(sessions, "2-here", ".git", "HEAD"))).toBe(true);
		expect(existsSync(join(sessions, "3-broken", ".git", "config"))).toBe(true);
		expect(existsSync(join(home, "cloud", "new.txt"))).toBe(true);
	});
});
