/** Real /bin/sh tests for src/cloud/storage.ts on a temp HOME: targets, surviving paths, symlinks, tracked node_modules, spaces, and busy checks. */
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { cleanCloudStorage, type CloudStorageMachine, measureCloudStorage } from "../../src/cloud/storage.ts";
import { formatTarFailure } from "../../src/cloud/workspace.ts";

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

		// 1. Coding session with untracked node_modules and source code
		const sess1 = join(cloud, "sessions", "azs06", "pi-term", "main-1");
		initGit(sess1);
		writeSized(join(sess1, "src", "app.ts"), 4096);
		execFileSync("git", ["add", "src/app.ts"], { cwd: sess1 });
		execFileSync("git", ["commit", "-qm", "init"], { cwd: sess1 });
		writeSized(join(sess1, "node_modules", "pkg", "index.js"), 65_536);

		// 2. Coding session with SPACES in folder name + nested workspace node_modules
		const sessSpace = join(cloud, "sessions", "my org", "my repo", "fix branch");
		initGit(sessSpace);
		writeSized(join(sessSpace, "README.md"), 4096);
		execFileSync("git", ["add", "README.md"], { cwd: sessSpace });
		execFileSync("git", ["commit", "-qm", "init"], { cwd: sessSpace });
		writeSized(join(sessSpace, "node_modules", "a.js"), 32_768);
		writeSized(join(sessSpace, "packages", "web app", "node_modules", "b.js"), 32_768);

		// 3. Clone with spaces + untracked node_modules
		const cloneSpace = join(cloud, "my clone");
		initGit(cloneSpace);
		writeSized(join(cloneSpace, "index.ts"), 4096);
		writeSized(join(cloneSpace, "node_modules", "dep.js"), 49_152);

		// 4. Clone whose node_modules IS tracked by git (must survive!)
		const trackedRepo = join(cloud, "tracked-repo");
		initGit(trackedRepo);
		writeSized(join(trackedRepo, "node_modules", "vendor.js"), 16_384);
		execFileSync("git", ["add", "-f", "node_modules/vendor.js"], { cwd: trackedRepo });
		execFileSync("git", ["commit", "-qm", "track vendor"], { cwd: trackedRepo });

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
		expect(cleaned.clearedCaches).toEqual(expect.arrayContaining(["npm", "uv", "go"]));
		expect(cleaned.freedBytes).toBeGreaterThan(0);
		expect(cleaned.after!.nodeModulesCount).toBe(0);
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

	it("aborts before deleting anything when beforeDelete reports busy", async () => {
		const home = makeTemp("pi-cloud-busy-");
		const cloud = join(home, "cloud");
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

	it("formats tar failures with exit code, free disk space, and stderr tail", () => {
		expect(formatTarFailure(2, "tar: cloud/a: file changed\ngzip: stdout: No space left on device\n__PI_TAR_FREE__=0\n")).toBe(
			"tar exited with 2 (0 MB free on disk): tar: cloud/a: file changed | gzip: stdout: No space left on device",
		);
		expect(formatTarFailure(2, "__PI_TAR_FREE__=2097152\n")).toBe("tar exited with 2 (2.0 GB free on disk)");
		expect(formatTarFailure(1, "")).toBe("tar exited with 1");
	});
});
