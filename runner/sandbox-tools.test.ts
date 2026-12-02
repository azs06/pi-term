import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type CommandNetwork, commandWritable, findBwrap, probeSandbox, type SandboxTool, toolCandidates } from "./access.ts";
import { assetName, bundledTool, isPrivateGroup, readManifest, SANDBOX_TOOLS_DIR, type SandboxToolsManifest, toolArch, toolsChoice } from "./sandbox-tools.ts";

// The folders these tests make stand in for root's (`findProgram`) and the runner's own, which no one else may write:
// under a umask of 002 (Ubuntu's, for a user private group) they would be group-writable, and refused.
process.umask(0o022);

const MANIFEST_TEXT = readFileSync(join(import.meta.dirname, "sandbox-tools.json"), "utf8");
const manifest = () => readManifest(MANIFEST_TEXT);
const sha256 = (text: string | Buffer) => createHash("sha256").update(text).digest("hex");

describe("the sandbox tools manifest", () => {
	it("pins every tool for both architectures: upstream version, source by URL and sha256, and each binary's sha256 and release URL", () => {
		const pinned = manifest();
		expect(pinned.release).toBe(`sandbox-tools-${pinned.version}`);
		expect(pinned.build.image).toMatch(/^alpine:[0-9.]+@sha256:[0-9a-f]{64}$/);
		expect(pinned.build.packages.length).toBeGreaterThan(0);
		for (const pkg of pinned.build.packages) expect(pkg).toMatch(/^[a-z0-9.+_-]+=\S+-r\d+$/);
		expect(Number.isInteger(pinned.build.sourceDateEpoch)).toBe(true);
		expect(Object.keys(pinned.tools).sort()).toEqual(["bwrap", "pasta"]);
		expect(pinned.tools.bwrap.source.url).toBe(`https://github.com/containers/bubblewrap/releases/download/v${pinned.tools.bwrap.upstream}/bubblewrap-${pinned.tools.bwrap.upstream}.tar.xz`);
		expect(pinned.tools.pasta.source.url).toBe(`https://passt.top/passt/snapshot/passt-${pinned.tools.pasta.upstream}.tar.xz`);
		for (const [tool, entry] of Object.entries(pinned.tools)) {
			expect(entry.source.sha256).toMatch(/^[0-9a-f]{64}$/);
			expect(Object.keys(entry.binaries).sort()).toEqual(["aarch64", "x86_64"]);
			for (const [arch, binary] of Object.entries(entry.binaries)) {
				// Committed manifests carry every hash: the runner trusts nothing without one.
				expect(binary.sha256).toMatch(/^[0-9a-f]{64}$/);
				expect(binary.url).toBe(`https://github.com/azs06/pi-term/releases/download/${pinned.release}/${assetName(tool, arch)}`);
			}
		}
		expect(pinned.deb.file).toBe(`pi-term-sandbox_${pinned.deb.version}_all.deb`);
		expect(pinned.deb.sha256).toMatch(/^[0-9a-f]{64}$/);
		expect(pinned.deb.url).toBe(`https://github.com/azs06/pi-term/releases/download/${pinned.release}/${pinned.deb.file}`);
		expect(pinned.deb.image).toMatch(/^debian:[0-9]+@sha256:[0-9a-f]{64}$/);
	});

	it("refuses a manifest with an unpinned image, a binary from elsewhere, or a release tag that isn't its version's", () => {
		const edit = (change: (m: SandboxToolsManifest) => void) => {
			const copy = JSON.parse(MANIFEST_TEXT) as SandboxToolsManifest;
			change(copy);
			return () => readManifest(JSON.stringify(copy));
		};
		expect(edit((m) => (m.build.image = "alpine:3.24"))).toThrow(/pinned by digest/);
		expect(edit((m) => (m.tools.bwrap.binaries.x86_64.url = "https://example.com/bwrap"))).toThrow(/binaries\.x86_64\.url/);
		expect(edit((m) => (m.release = "sandbox-tools-0"))).toThrow(/"release"/);
		expect(edit((m) => (m.tools.pasta.source.sha256 = "abc"))).toThrow(/tools\.pasta\.source/);
		expect(edit((m) => (m.build.packages = ["gcc"]))).toThrow(/name=version/);
	});

	it("names the release's files and this machine's architecture as the manifest does", () => {
		expect(assetName("bwrap", "x86_64")).toBe("bwrap-x86_64");
		expect(toolArch("x64")).toBe("x86_64");
		expect(toolArch("arm64")).toBe("aarch64");
		expect(toolArch("riscv64")).toBeUndefined();
	});

	it("keeps the folder install.sh downloads them to, and the workflow and scripts in step with the manifest", () => {
		const install = readFileSync(join(import.meta.dirname, "install.sh"), "utf8");
		expect(install).toContain(`SANDBOX_TOOLS_ROOT="$HOME/${SANDBOX_TOOLS_DIR}"`);
		const workflow = readFileSync(join(import.meta.dirname, "../.github/workflows/sandbox-tools.yml"), "utf8");
		expect(workflow).toContain("scripts/build-sandbox-tools.sh");
		expect(workflow).toContain("scripts/build-deb.sh");
		expect(workflow).toContain("--check");
		// Actions pinned by commit, as in checks.yml.
		for (const uses of workflow.match(/uses: \S+/g) ?? []) expect(uses).toMatch(/@[0-9a-f]{40}$/);
	});
});

describe("trusting pi-term's bundled copy", () => {
	let home: string;
	let runFrom: string;
	let pinned: SandboxToolsManifest;
	const BODY = "#!/bin/sh\nexit 0\n";
	const dir = () => join(home, SANDBOX_TOOLS_DIR, pinned.version);
	const opts = (extra = {}) => ({ home, arch: "x64", manifest: pinned, ...extra });
	/** Where the checked copies are written: `runFrom` at its real path (tmpdir is a symlink on macOS). */
	const ran = (tool: string) => join(realpathSync.native(home), ".config/pi-term/sandbox/tools", tool);
	const root = process.getuid?.() === 0;

	beforeEach(() => {
		home = mkdtempSync(join(tmpdir(), "pi-term-tools-"));
		runFrom = join(home, ".config/pi-term/sandbox/tools");
		pinned = manifest();
		pinned.tools.bwrap.binaries.x86_64.sha256 = sha256(BODY);
		pinned.tools.pasta.binaries.x86_64.sha256 = sha256(BODY);
		mkdirSync(dir(), { recursive: true, mode: 0o755 });
		for (const name of ["bwrap", "pasta"]) writeFileSync(join(dir(), name), BODY, { mode: 0o755 });
		for (const folder of [".local", ".local/share", ".local/share/pi-term", SANDBOX_TOOLS_DIR, `${SANDBOX_TOOLS_DIR}/${pinned.version}`]) chmodSync(join(home, folder), 0o755);
	});
	afterEach(() => {
		chmodSync(home, 0o700);
		rmSync(home, { recursive: true, force: true });
	});

	it("runs the bytes it checked from the runner's state folder (700), so a swap after the check changes nothing", () => {
		expect(bundledTool("bwrap", runFrom, opts())).toEqual({ path: ran("bwrap") });
		expect(readFileSync(join(runFrom, "bwrap"), "utf8")).toBe(BODY);
		expect(statSync(join(runFrom, "bwrap")).mode & 0o777).toBe(0o700);
		expect(statSync(runFrom).mode & 0o777).toBe(0o700);
		// Another user who can write a folder above swaps the downloaded copy after the probe: what runs is still the pinned one.
		writeFileSync(join(dir(), "bwrap"), "#!/bin/sh\necho swapped\n", { mode: 0o755 });
		expect(readFileSync(join(runFrom, "bwrap"), "utf8")).toBe(BODY);
		expect(bundledTool("pasta", runFrom, opts())).toEqual({ path: ran("pasta") });
		expect(readdirSync(runFrom).sort()).toEqual(["bwrap", "pasta"]);
	});

	it("refuses a copy whose sha256 is not the manifest's", () => {
		writeFileSync(join(dir(), "bwrap"), "#!/bin/sh\necho swapped\n", { mode: 0o755 });
		expect(bundledTool("bwrap", runFrom, opts())).toEqual({ reason: expect.stringContaining("is not the pinned build") });
		expect(existsSync(join(runFrom, "bwrap"))).toBe(false);
	});

	it("refuses a copy others could write, or in a folder others could write", () => {
		chmodSync(join(dir(), "bwrap"), 0o775);
		expect(bundledTool("bwrap", runFrom, opts())).toEqual({ reason: expect.stringMatching(/bwrap is writable by other users$/) });
		chmodSync(join(dir(), "bwrap"), 0o757);
		expect(bundledTool("bwrap", runFrom, opts())).toEqual({ reason: expect.stringContaining("writable by other users") });
		chmodSync(join(dir(), "bwrap"), 0o755);
		chmodSync(dir(), 0o777);
		expect(bundledTool("bwrap", runFrom, opts())).toEqual({ reason: expect.stringMatching(new RegExp(`${pinned.version} is writable by other users$`)) });
	});

	it("checks every folder from / down: none others can write, the group only if it is the user's private group", () => {
		const real = realpathSync.native(home);
		const gid = process.getgid?.() ?? 0;
		for (const folder of ["", ".local", ".local/share"]) {
			chmodSync(join(home, folder), 0o777);
			expect(bundledTool("bwrap", runFrom, opts())).toEqual({ reason: `${join(real, folder)} is writable by other users` });
			// Sticky: others may add their own entries, but not rename this user's.
			chmodSync(join(home, folder), 0o1777);
			expect(bundledTool("bwrap", runFrom, opts())).toHaveProperty("path");
			// umask 002 with a group of the user's own is common; another group, or a primary group others share, is not.
			chmodSync(join(home, folder), 0o775);
			expect(bundledTool("bwrap", runFrom, opts({ gid, privateGroup: true }))).toHaveProperty("path");
			expect(bundledTool("bwrap", runFrom, opts({ gid, privateGroup: false }))).toEqual({ reason: `${join(real, folder)} is writable by a group that is not this user's own` });
			expect(bundledTool("bwrap", runFrom, opts({ gid: gid + 1, privateGroup: true }))).toEqual({ reason: `${join(real, folder)} is writable by a group that is not this user's own` });
			chmodSync(join(home, folder), 0o755);
		}
		// The runner's data folder is pi-term's own: no one else may write it.
		chmodSync(join(home, ".local/share/pi-term"), 0o775);
		expect(bundledTool("bwrap", runFrom, opts({ gid, privateGroup: true }))).toEqual({ reason: `${join(real, ".local/share/pi-term")} is writable by other users` });
		chmodSync(join(home, ".local/share/pi-term"), 0o755);
		// And the folders above the home folder, as the kernel walks them.
		const above = mkdtempSync(join(tmpdir(), "pi-term-above-"));
		try {
			const nested = join(above, "home");
			mkdirSync(join(nested, SANDBOX_TOOLS_DIR, pinned.version), { recursive: true, mode: 0o755 });
			for (const folder of [".local", ".local/share", ".local/share/pi-term", SANDBOX_TOOLS_DIR, `${SANDBOX_TOOLS_DIR}/${pinned.version}`]) chmodSync(join(nested, folder), 0o755);
			writeFileSync(join(nested, SANDBOX_TOOLS_DIR, pinned.version, "bwrap"), BODY, { mode: 0o755 });
			expect(bundledTool("bwrap", runFrom, opts({ home: nested }))).toHaveProperty("path");
			chmodSync(above, 0o777);
			expect(bundledTool("bwrap", runFrom, opts({ home: nested }))).toEqual({ reason: `${realpathSync.native(above)} is writable by other users` });
		} finally {
			chmodSync(above, 0o700);
			rmSync(above, { recursive: true, force: true });
		}
	});

	it("tells a user private group from a shared one as pam_umask's usergroups does: named as the user, no one else in it", () => {
		const group = "root:x:0:\nusers:x:100:alice,bob\nalice:x:1000:\nbob:x:1001:\nteam:x:1002:carol,alice\n";
		const passwd = "alice:x:1000:1000::/home/alice:/bin/bash\nbob:x:1001:1001::/home/bob:/bin/bash\ncarol:x:1003:1002::/home/carol:/bin/bash\n";
		expect(isPrivateGroup(1000, "alice", group, passwd)).toBe(true);
		expect(isPrivateGroup(100, "alice", group, passwd)).toBe(false);
		// Named as the user, but another account's primary group too, or with another member listed.
		expect(isPrivateGroup(1000, "alice", group, `${passwd}mallory:x:1004:1000::/home/mallory:/bin/sh\n`)).toBe(false);
		expect(isPrivateGroup(1000, "alice", group.replace("alice:x:1000:", "alice:x:1000:mallory"), passwd)).toBe(false);
		expect(isPrivateGroup(1002, "carol", group, passwd)).toBe(false);
		// Not in the file (a directory service), or no file: not private.
		expect(isPrivateGroup(2000, "dave", group, passwd)).toBe(false);
		expect(isPrivateGroup(1000, "alice", undefined, passwd)).toBe(false);
	});

	it("checks the folders above the copy it runs at their real path, and returns that path: no symlink to a folder others can write, or to a Windows drive", () => {
		const real = realpathSync.native(home);
		// ~/.config writable by others: another account could replace pi-term's folder under it, and the copy in it.
		mkdirSync(join(home, ".config"), { mode: 0o755 });
		chmodSync(join(home, ".config"), 0o777);
		expect(bundledTool("bwrap", runFrom, opts())).toEqual({ reason: `the checked copy cannot be put in ${runFrom} to run (${join(real, ".config")} is writable by other users)` });
		expect(existsSync(join(runFrom, "bwrap"))).toBe(false);
		chmodSync(join(home, ".config"), 0o755);
		// The runner's own two folders: no one else may write them.
		mkdirSync(join(home, ".config/pi-term/sandbox"), { recursive: true, mode: 0o700 });
		chmodSync(join(home, ".config/pi-term/sandbox"), 0o775);
		expect(bundledTool("bwrap", runFrom, opts({ gid: process.getgid?.(), privateGroup: true }))).toEqual({ reason: expect.stringContaining(`${join(real, ".config/pi-term/sandbox")} is writable by other users`) });
		rmSync(join(home, ".config"), { recursive: true });
		// A symlinked ~/.config: the copy goes, and runs from, where it really is.
		const elsewhere = join(home, "dotfiles");
		mkdirSync(elsewhere, { mode: 0o755 });
		symlinkSync(elsewhere, join(home, ".config"));
		expect(bundledTool("bwrap", runFrom, opts())).toEqual({ path: join(real, "dotfiles/pi-term/sandbox/tools/bwrap") });
		// On WSL, there it would be on a Windows drive, though its path still starts with the home folder.
		rmSync(join(elsewhere, "pi-term"), { recursive: true });
		const wsl = { drives: [join(real, "dotfiles")], automountRoot: "/nowhere" };
		expect(bundledTool("bwrap", runFrom, opts({ wsl }))).toEqual({ reason: `the checked copy cannot be put in ${runFrom} to run (${join(real, "dotfiles")} is on a Windows drive)` });
		expect(existsSync(join(elsewhere, "pi-term"))).toBe(false);
	});

	it("says the copy is unusable, never throws, when the manifest is missing, unreadable or malformed", () => {
		for (const broken of [() => readManifest("{"), () => readManifest("{}"), () => readManifest(readFileSync(join(home, "missing.json"), "utf8"))]) {
			expect(bundledTool("bwrap", runFrom, opts({ manifest: broken }))).toEqual({ reason: expect.stringMatching(/^runner\/sandbox-tools\.json cannot be used/) });
		}
	});

	it("refuses a symlink anywhere on the way: the binary, its folder, or one above", () => {
		const elsewhere = join(home, "elsewhere");
		mkdirSync(elsewhere);
		writeFileSync(join(elsewhere, "bwrap"), BODY, { mode: 0o755 });
		rmSync(join(dir(), "bwrap"));
		symlinkSync(join(elsewhere, "bwrap"), join(dir(), "bwrap"));
		expect(bundledTool("bwrap", runFrom, opts())).toEqual({ reason: expect.stringMatching(/bwrap is a symlink$/) });
		// The whole data folder moved elsewhere, and linked back.
		rmSync(join(home, ".local"), { recursive: true });
		mkdirSync(join(elsewhere, "share/pi-term/sandbox-tools", pinned.version), { recursive: true });
		writeFileSync(join(elsewhere, "share/pi-term/sandbox-tools", pinned.version, "bwrap"), BODY, { mode: 0o755 });
		mkdirSync(join(home, ".local"));
		symlinkSync(join(elsewhere, "share"), join(home, ".local/share"));
		expect(bundledTool("bwrap", runFrom, opts())).toEqual({ reason: expect.stringMatching(/\.local\/share is a symlink$/) });
	});

	it("refuses a copy, or a folder, that is not this user's", () => {
		expect(bundledTool("bwrap", runFrom, opts({ uid: (process.getuid?.() ?? 0) + 1 }))).toEqual({ reason: expect.stringContaining("is not owned by this user") });
	});

	it("refuses a directory where the binary should be, and leaves no pasta.avx2 beside the copy it runs (pasta would run that)", () => {
		rmSync(join(dir(), "bwrap"));
		mkdirSync(join(dir(), "bwrap"));
		expect(bundledTool("bwrap", runFrom, opts())).toEqual({ reason: expect.stringContaining("is not a regular file") });
		mkdirSync(runFrom, { recursive: true });
		writeFileSync(join(runFrom, "pasta.avx2"), "#!/bin/sh\necho other\n", { mode: 0o755 });
		expect(bundledTool("pasta", runFrom, opts())).toEqual({ path: ran("pasta") });
		expect(existsSync(join(runFrom, "pasta.avx2"))).toBe(false);
	});

	it.skipIf(root)("says the copy is unusable, never throws, when a file or folder on the way cannot be read", () => {
		chmodSync(join(dir(), "bwrap"), 0o311);
		expect(bundledTool("bwrap", runFrom, opts())).toEqual({ reason: expect.stringMatching(/bwrap cannot be read \(EACCES\)$/) });
		chmodSync(join(dir(), "bwrap"), 0o755);
		chmodSync(join(home, ".local/share"), 0o000);
		try {
			expect(bundledTool("bwrap", runFrom, opts())).toEqual({ reason: expect.stringContaining("cannot be read (EACCES)") });
		} finally {
			chmodSync(join(home, ".local/share"), 0o755);
		}
		// Nor when the checked copy cannot be put where it runs from.
		mkdirSync(dirname(runFrom), { recursive: true });
		writeFileSync(runFrom, "");
		expect(bundledTool("bwrap", runFrom, opts())).toEqual({ reason: expect.stringContaining(`the checked copy cannot be put in ${runFrom} to run`) });
	});

	it("says it is just missing when not downloaded, or there is none for this machine", () => {
		rmSync(join(home, ".local"), { recursive: true });
		expect(bundledTool("bwrap", runFrom, opts())).toEqual({ reason: expect.stringContaining("not downloaded"), missing: true });
		expect(bundledTool("bwrap", runFrom, opts({ arch: "riscv64" }))).toEqual({ reason: expect.stringContaining("none for this architecture"), missing: true });
	});

	it("reads install.sh's --sandbox-tools from the runner's state folder; anything else is auto", () => {
		const state = join(home, "state");
		mkdirSync(state);
		expect(toolsChoice(state)).toBe("auto");
		for (const kept of ["system", "bundled"]) {
			writeFileSync(join(state, "sandbox-tools"), `${kept}\n`);
			expect(toolsChoice(state)).toBe(kept);
		}
		writeFileSync(join(state, "sandbox-tools"), "everything\n");
		expect(toolsChoice(state)).toBe("auto");
	});
});

describe("choosing the system's or pi-term's bubblewrap and pasta", () => {
	let bin: string;
	const BUNDLED = "/fake/pi-term/sandbox-tools/1";
	const bundled = (tool: string) => ({ path: `${BUNDLED}/${tool}` });
	/** Fakes for the probes: each path listed in `failing` fails with a reason naming it. */
	const runners = (failing: string[] = []) => ({
		bwrap: (path: string) => (failing.includes(path) ? { ok: false as const, reason: `${path} cannot create a sandbox` } : { ok: true as const }),
		pasta: (_bwrap: string, pasta: string): CommandNetwork =>
			failing.includes(pasta) ? { ok: false, reason: `${pasta} has no namespace` } : { ok: true, pasta, before: [], loopback: [], through: [] },
	});

	beforeEach(() => {
		bin = mkdtempSync(join(tmpdir(), "pi-term-bin-"));
		for (const name of ["bwrap", "pasta"]) writeFileSync(join(bin, name), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
	});
	afterEach(() => rmSync(bin, { recursive: true, force: true }));

	/** This user's own files stand in for root's here: the runner takes only root's (`findProgram`). */
	const owners = [process.getuid?.() ?? 0, 0];
	const sources = (extra = {}) => ({ path: bin, cwd: "/", bundled, owners, ...extra });

	it("uses the system's when it works, and says so", () => {
		const probe = probeSandbox({ sources: sources(), run: runners() });
		expect(probe).toMatchObject({ ok: true, bwrap: join(bin, "bwrap"), tool: { origin: "system" }, pastaTool: { origin: "system", path: join(bin, "pasta") } });
		expect(probe.ok && probe.log).toBe(
			`sandbox: bubblewrap ${join(bin, "bwrap")} (the system's); each command in its own network namespace through pasta ${join(bin, "pasta")} (the system's)`,
		);
	});

	it("falls back to the bundled one when the system's fails, and logs why", () => {
		const probe = probeSandbox({ sources: sources(), run: runners([join(bin, "bwrap")]) });
		expect(probe).toMatchObject({ ok: true, bwrap: `${BUNDLED}/bwrap`, tool: { origin: "bundled" }, pastaTool: { origin: "system" } });
		expect(probe.ok && probe.log).toContain(`bubblewrap ${BUNDLED}/bwrap (pi-term's bundled ${manifest().tools.bwrap.upstream}, as the system's ${join(bin, "bwrap")}: ${join(bin, "bwrap")} cannot create a sandbox)`);
	});

	it("and for pasta on its own: a working system bwrap with the bundled pasta", () => {
		const probe = probeSandbox({ sources: sources(), run: runners([join(bin, "pasta")]) });
		expect(probe).toMatchObject({ ok: true, tool: { origin: "system" }, pastaTool: { origin: "bundled", path: `${BUNDLED}/pasta` }, network: { ok: true } });
		expect(probe.ok && probe.log).toContain(`through pasta ${BUNDLED}/pasta (pi-term's bundled ${manifest().tools.pasta.upstream}, as the system's ${join(bin, "pasta")}`);
	});

	it("keeps the system's when the bundled one is tried first (--sandbox-tools=bundled) and fails", () => {
		expect(toolCandidates("bwrap", sources({ choice: "bundled" })).candidates.map((tool: SandboxTool) => tool.origin)).toEqual(["bundled", "system"]);
		const probe = probeSandbox({ sources: sources({ choice: "bundled" }), run: runners([`${BUNDLED}/bwrap`]) });
		expect(probe).toMatchObject({ ok: true, tool: { origin: "system" }, pastaTool: { origin: "bundled" } });
	});

	it("never takes the bundled one with --sandbox-tools=system", () => {
		expect(toolCandidates("bwrap", sources({ choice: "system" })).candidates.map((tool: SandboxTool) => tool.origin)).toEqual(["system"]);
		const probe = probeSandbox({ sources: sources({ choice: "system" }), run: runners([join(bin, "bwrap")]) });
		expect(probe).toEqual({ ok: false, reason: expect.stringContaining("--sandbox-tools=system") });
	});

	it("refuses, never unconfined, when no copy works, with every copy's reason", () => {
		const probe = probeSandbox({ sources: sources(), run: runners([join(bin, "bwrap"), `${BUNDLED}/bwrap`]) });
		expect(probe.ok).toBe(false);
		expect(!probe.ok && probe.reason).toBe(
			`the system's ${join(bin, "bwrap")}: ${join(bin, "bwrap")} cannot create a sandbox; pi-term's bundled ${BUNDLED}/bwrap: ${BUNDLED}/bwrap cannot create a sandbox`,
		);
	});

	it("runs commands offline when no pasta works, saying why for each", () => {
		const probe = probeSandbox({ sources: sources(), run: runners([join(bin, "pasta"), `${BUNDLED}/pasta`]) });
		expect(probe).toMatchObject({ ok: true, network: { ok: false } });
		expect(probe.ok && !probe.network.ok && probe.network.reason).toContain(`pi-term's bundled ${BUNDLED}/pasta: ${BUNDLED}/pasta has no namespace`);
		expect(probe.ok && "pastaTool" in probe).toBe(false);
	});

	it("logs a bundled copy that fails its checks, and says how to get one that is missing", () => {
		const untrusted = probeSandbox({ sources: sources({ bundled: () => ({ reason: "/x/bwrap is not the pinned build" }) }), run: runners() });
		expect(untrusted.ok && untrusted.log).toContain("pi-term's bundled bwrap is not used: /x/bwrap is not the pinned build");
		const missing = probeSandbox({ sources: sources({ bundled: () => ({ reason: "not downloaded (runner/install.sh downloads it)", missing: true }) }), run: runners([join(bin, "bwrap")]) });
		expect(!missing.ok && missing.reason).toBe(`the system's ${join(bin, "bwrap")}: ${join(bin, "bwrap")} cannot create a sandbox; pi-term's bundled bwrap: not downloaded (runner/install.sh downloads it)`);
		const quiet = probeSandbox({ sources: sources({ bundled: () => ({ reason: "not downloaded", missing: true }) }), run: runners() });
		expect(quiet.ok && quiet.log).not.toContain("not downloaded");
	});

	it.skipIf(existsSync("/usr/bin/bwrap"))("takes the bundled one when there is none on the PATH", () => {
		const probe = probeSandbox({ sources: sources({ path: "/nowhere" }), run: runners() });
		expect(probe.ok && probe.log).toContain(`(pi-term's bundled ${manifest().tools.bwrap.upstream}, as there is none on the PATH)`);
	});

	it("skips the working directory: relative and empty PATH entries, and folders inside it", () => {
		const inside = join(bin, "node_modules/.bin");
		mkdirSync(inside, { recursive: true });
		writeFileSync(join(inside, "bwrap"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
		const outside = mkdtempSync(join(tmpdir(), "pi-term-bin-"));
		try {
			writeFileSync(join(outside, "bwrap"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
			expect(findBwrap(`${inside}:${outside}`, undefined, "/", [], owners)).toBe(join(inside, "bwrap"));
			expect(findBwrap(`${inside}:${outside}`, undefined, bin, [], owners)).toBe(join(outside, "bwrap"));
			expect(findBwrap(`node_modules/.bin::${outside}`, undefined, bin, [], owners)).toBe(join(outside, "bwrap"));
		} finally {
			rmSync(outside, { recursive: true, force: true });
		}
	});

	it("decides on every place exec goes through: a link in the working directory, or one leading there, is skipped", () => {
		/** What is left once the PATH's are skipped: where distributions put it, if this machine has one. */
		const fallback = existsSync("/usr/bin/bwrap") ? "/usr/bin/bwrap" : undefined;
		const outside = mkdtempSync(join(tmpdir(), "pi-term-bin-"));
		try {
			writeFileSync(join(outside, "bwrap"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
			// A link inside the cwd to a real bwrap elsewhere: a command could re-point it after the probe.
			const inside = join(bin, "node_modules/.bin");
			mkdirSync(inside, { recursive: true });
			symlinkSync(join(outside, "bwrap"), join(inside, "bwrap"));
			expect(findBwrap(`${inside}:/nowhere`, undefined, bin, [], owners)).toBe(fallback);
			// A PATH folder outside that is a link into the cwd.
			const linkedDir = join(outside, "linked-bin");
			symlinkSync(inside, linkedDir);
			expect(findBwrap(`${linkedDir}:/nowhere`, undefined, bin, [], owners)).toBe(fallback);
			// A link outside, leading to one inside that leads outside again.
			const hop = join(outside, "hop");
			mkdirSync(hop);
			symlinkSync(join(inside, "bwrap"), join(hop, "bwrap"));
			expect(findBwrap(`${hop}:/nowhere`, undefined, bin, [], owners)).toBe(fallback);
			// Away from the cwd, the same links are fine, and the path found is the one on the PATH.
			mkdirSync(join(bin, "other-repo"));
			expect(findBwrap(`${hop}:/nowhere`, undefined, join(bin, "other-repo"), [], owners)).toBe(join(hop, "bwrap"));
		} finally {
			rmSync(outside, { recursive: true, force: true });
		}
	});

	it("skips a folder named bwrap, and one in a folder commands may write, the temp dirs included", () => {
		const first = join(bin, "first");
		mkdirSync(join(first, "bwrap"), { recursive: true });
		expect(findBwrap(`${first}:${bin}`, undefined, "/", [], owners)).toBe(join(bin, "bwrap"));
		const cargo = join(bin, "cargo-bin");
		mkdirSync(cargo);
		writeFileSync(join(cargo, "bwrap"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
		const real = realpathSync.native(bin);
		expect(findBwrap(`${cargo}:${bin}`, undefined, "/", [], owners)).toBe(join(cargo, "bwrap"));
		expect(findBwrap(`${cargo}:${bin}`, undefined, "/", [join(real, "cargo-bin")], owners)).toBe(join(bin, "bwrap"));
		// A read-only grant of a temp dir still shares the host's with commands, read-write: commandWritable has it.
		const scratch = { grants: [{ path: real, write: false }], toolWritePaths: [], scratch: [real] };
		expect(commandWritable(scratch)).toEqual([real]);
		expect(findBwrap(`${cargo}:${bin}`, undefined, "/", commandWritable(scratch), owners)).toBe(existsSync("/usr/bin/bwrap") ? "/usr/bin/bwrap" : undefined);
		// The same for pasta and the probe's helpers.
		const pastas = toolCandidates("pasta", sources({ path: `${cargo}:${bin}`, writable: [real] })).candidates;
		expect(pastas.filter((tool) => tool.path.startsWith(bin))).toEqual([]);
		expect(pastas.at(-1)).toEqual({ path: `${BUNDLED}/pasta`, origin: "bundled" });
	});

	it("takes a system copy only when it and every folder above it are root's and writable by no one else, so no grant, then or now, decides", () => {
		const cargo = join(bin, "cargo-bin");
		mkdirSync(cargo);
		writeFileSync(join(cargo, "bwrap"), "#!/bin/sh\nexit 0\n", { mode: 0o555 });
		chmodSync(cargo, 0o555);
		const fallback = existsSync("/usr/bin/bwrap") ? "/usr/bin/bwrap" : undefined;
		try {
			// This user's 0555 copy in a 0555 folder: the user can chmod both back. Never taken, whatever the grants
			// (here none: the one that let commands write it was removed, and what they wrote is still there).
			expect(findBwrap(`${cargo}:/nowhere`, undefined, "/", [])).toBe(fallback);
			// A read-write grant of / does not put root's /usr/bin in commands' reach: they run as this user. Only a runner
			// that is itself an owner (root) could change it through the grant, and then nothing under it is taken.
			const root = process.getuid?.() === 0;
			expect(findBwrap(`${cargo}:/nowhere`, undefined, "/", ["/"])).toBe(root ? undefined : fallback);
			expect(findBwrap(`${cargo}:/nowhere`, undefined, "/", ["/"], owners)).toBeUndefined();
			// Where the owner is trusted, a copy its group could write is not, nor one under a folder its group could write.
			expect(findBwrap(`${cargo}:/nowhere`, undefined, "/", [], owners)).toBe(join(cargo, "bwrap"));
			chmodSync(join(cargo, "bwrap"), 0o575);
			expect(findBwrap(`${cargo}:/nowhere`, undefined, "/", [], owners)).toBe(fallback);
			chmodSync(join(cargo, "bwrap"), 0o555);
			chmodSync(bin, 0o775);
			expect(findBwrap(`${cargo}:/nowhere`, undefined, "/", [], owners)).toBe(fallback);
		} finally {
			chmodSync(bin, 0o755);
			chmodSync(cargo, 0o755);
		}
		// Where distributions put it, root's: taken.
		if (fallback !== undefined) expect(findBwrap("/nowhere", undefined, "/", [])).toBe(fallback);
	});

	it("takes no bundled copy without the runner's state folder to run it from, and says nothing of it", () => {
		const { bundled: _, ...rest } = sources();
		expect(toolCandidates("bwrap", rest)).toEqual({ candidates: [{ path: join(bin, "bwrap"), origin: "system" }], skipped: expect.stringContaining("state folder"), unusable: false, refused: [] });
	});

	it("says --sandbox-tools=bundled, not that there is none on the PATH, when the bundled one is tried first and works", () => {
		const probe = probeSandbox({ sources: sources({ choice: "bundled" }), run: runners() });
		expect(probe.ok && probe.log).toContain(`(pi-term's bundled ${manifest().tools.bwrap.upstream}, as runner/install.sh --sandbox-tools=bundled tries it first)`);
		expect(probe.ok && probe.log).not.toContain("none on the PATH");
	});
});
