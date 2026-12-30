import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseJsonc, startsOutside } from "./access.ts";
import { applyGrants, normalizeGrantPath, openCopiesFolder, removeGrant } from "./grant.ts";

let root: string;
let savedHome: string | undefined;

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "pi-term-grant-"));
	savedHome = process.env.HOME;
	process.env.HOME = root;
});

afterEach(() => {
	if (savedHome === undefined) delete process.env.HOME;
	else process.env.HOME = savedHome;
	rmSync(root, { recursive: true, force: true });
});

describe("runner/grant.ts", () => {
	it("normalizes absolute and ~/ paths and rejects relative or empty paths", () => {
		expect(normalizeGrantPath("~/pi-term-sessions/")).toBe("~/pi-term-sessions");
		expect(normalizeGrantPath("~")).toBe("~");
		expect(normalizeGrantPath("/tmp/work///")).toBe("/tmp/work");
		for (const bad of ["", "   ", "relative/path", "./code", "../up"]) {
			expect(() => normalizeGrantPath(bad)).toThrow(/must be absolute or start with/);
		}
	});

	it("preserves user comments, keys, and notes when adding/updating grants, skips writes on no-op, and keeps mode 0600", () => {
		const configDir = join(root, ".config/pi-term");
		const accessFile = join(configDir, "access.jsonc");
		mkdirSync(configDir, { recursive: true });
		writeFileSync(
			accessFile,
			`{
  // Keep this top comment!
  "folders": [
    { "path": "~/workspace", "access": "read-write" }, // synced notes
    { "path": "~/code", "access": "read", "note": "repos" }
  ],
  // Tool write paths comment
  "toolWritePaths": ["~/.codex"],
  /* keychain note */
  "keychain": true
}
`,
			{ mode: 0o600 },
		);

		const first = applyGrants(
			accessFile,
			[
				{ path: "~/pi-term-sessions", access: "read-write" },
				{ path: "~/code", access: "read-write" },
				{ path: "~/workspace", access: "read-write" },
				{ path: "~/docs", access: "read" },
			],
			configDir,
			root,
			join(root, "unrelated-runner"),
		);
		expect(first.added).toEqual([
			{ path: "~/pi-term-sessions", access: "read-write" },
			{ path: "~/docs", access: "read" },
		]);
		expect(first.updated).toEqual([{ path: "~/code", access: "read-write" }]);
		expect(existsSync(join(root, "pi-term-sessions"))).toBe(true);
		expect(existsSync(join(root, "docs"))).toBe(false);
		expect(statSync(accessFile).mode & 0o777).toBe(0o600);

		const raw = readFileSync(accessFile, "utf8");
		expect(raw).toContain("// Keep this top comment!");
		expect(raw).toContain("// synced notes");
		expect(raw).toContain("// Tool write paths comment");
		expect(raw).toContain("/* keychain note */");
		expect(raw).toContain('"keychain": true');

		const doc = parseJsonc(raw) as { folders: { path: string; access: string; note?: string }[]; keychain: boolean };
		expect(doc.folders).toEqual([
			{ path: "~/workspace", access: "read-write" },
			{ path: "~/code", access: "read-write", note: "repos" },
			{ path: "~/pi-term-sessions", access: "read-write" },
			{ path: "~/docs", access: "read" },
		]);
		expect(doc.keychain).toBe(true);

		// Re-applying identical grants is a true no-op: file text stays byte-for-byte identical.
		const beforeNoop = readFileSync(accessFile, "utf8");
		const noop = applyGrants(accessFile, [{ path: "~/pi-term-sessions/", access: "read-write" }], configDir, root, join(root, "unrelated-runner"));
		expect(noop.added).toEqual([]);
		expect(noop.updated).toEqual([]);
		expect(readFileSync(accessFile, "utf8")).toBe(beforeNoop);
	});

	it("refuses protected paths and read-write grants covering the runner's own checkout, and warns on git repos, overlaps, and workspace downgrade", () => {
		const configDir = join(root, ".config/pi-term");
		const accessFile = join(configDir, "access.jsonc");
		const runnerCheckout = join(root, "code/pi-term");
		const repo = join(root, "repos/my-app");
		const worktree = join(root, "repos/my-worktree");
		mkdirSync(configDir, { recursive: true });
		mkdirSync(join(runnerCheckout, ".git"), { recursive: true });
		mkdirSync(join(repo, ".git"), { recursive: true });
		mkdirSync(worktree, { recursive: true });
		writeFileSync(join(worktree, ".git"), "gitdir: ../my-app/.git/worktrees/wt\n");
		const initial = '{\n  "folders": [\n    { "path": "~/workspace", "access": "read-write" },\n    { "path": "~/projects/secret", "access": "read", "note": "Read-only archive" }\n  ]\n}\n';
		writeFileSync(accessFile, initial, { mode: 0o600 });

		// Direct read-write on the runner's own checkout (or inside it) is still refused.
		expect(() => applyGrants(accessFile, [{ path: "~/code/pi-term", access: "read-write" }], configDir, root, runnerCheckout)).toThrow(/runner's own checkout/);
		expect(() => applyGrants(accessFile, [{ path: "~/code/pi-term/runner", access: "read-write" }], configDir, root, runnerCheckout)).toThrow(/runner's own checkout/);
		// Granting a parent working folder (~/code) read-write succeeds AND automatically keeps ~/code/pi-term read-only!
		const parentGrant = applyGrants(accessFile, [{ path: "~/code", access: "read-write" }], configDir, root, runnerCheckout);
		expect(parentGrant.added).toEqual([
			{ path: "~/code", access: "read-write" },
			{ path: "~/code/pi-term", access: "read", note: "Read-only: the runner runs from it" },
		]);
		expect(parentGrant.warnings.some((w) => w.includes("kept ~/code/pi-term read-only"))).toBe(true);
		// Refuses removing the read-only guard on ~/code/pi-term while ~/code is read-write, and refuses removing ~/workspace.
		expect(() => removeGrant(accessFile, "~/code/pi-term", configDir, root, runnerCheckout)).toThrow(/cannot remove read-only grant/);
		expect(() => removeGrant(accessFile, "~/workspace", configDir, root, runnerCheckout)).toThrow(/cannot remove ~\/workspace/);
		expect(removeGrant(accessFile, "~/code", configDir, root, runnerCheckout).removed).toBe("~/code");
		expect(removeGrant(accessFile, "~/code/pi-term", configDir, root, runnerCheckout).removed).toBe("~/code/pi-term");

		// Refuses granting inside protected path (~/.config/pi-term or ~/.ssh) and leaves no stray dir.
		expect(() => applyGrants(accessFile, [{ path: join(configDir, "sub"), access: "read-write" }], configDir, root, runnerCheckout)).toThrow(/protected path/);
		expect(existsSync(join(configDir, "sub"))).toBe(false);

		// Warns on git repo (.git dir), linked worktree (.git file), and ~/workspace downgrade.
		const res = applyGrants(
			accessFile,
			[
				{ path: "~/repos/my-app", access: "read-write" },
				{ path: "~/repos/my-worktree", access: "read-write" },
				{ path: "~/workspace", access: "read" },
			],
			configDir,
			root,
			runnerCheckout,
		);
		expect(res.warnings.some((w) => w.includes("inside git repository") && w.includes("my-app"))).toBe(true);
		expect(res.warnings.some((w) => w.includes("inside git repository") && w.includes("my-worktree"))).toBe(true);
		expect(res.warnings.some((w) => w.includes("downgrading ~/workspace to read-only"))).toBe(true);
	});

	it("opens the folder for task copies once, where no folder can hold them, and leaves a file alone that it can't change in place", () => {
		const configDir = join(root, ".config/pi-term");
		const accessFile = join(configDir, "access.jsonc");
		const other = join(root, "unrelated-runner");
		const openIt = (always = false) => openCopiesFolder(accessFile, configDir, root, other, always);
		mkdirSync(configDir, { recursive: true });
		expect(openIt()).toBe(false);
		const folders = (...lines: string[]) => writeFileSync(accessFile, `// Mine.\n{ "folders": [${lines.join(", ")}] }\n`);
		const rw = (path: string) => JSON.stringify({ path, access: "read-write" });
		const text = () => readFileSync(accessFile, "utf8");
		for (const kept of ["{ broken", `{ "folders": [], "shell": "container" }`]) {
			writeFileSync(accessFile, kept);
			expect(openIt(), kept).toBe(false);
			expect(text()).toBe(kept);
		}
		// One that can hold them, unless told to open it always (pt onboard).
		folders(rw(join(root, "workspace")), rw(join(root, "code")));
		expect(openIt()).toBe(false);
		// A repo can't, nor one that is only read.
		mkdirSync(join(root, "app/.git"), { recursive: true });
		folders(rw(join(root, "app")), JSON.stringify({ path: join(root, "docs"), access: "read" }));
		writeFileSync(join(root, "pi-term-sessions"), "a file");
		expect(openIt()).toBe(false);
		rmSync(join(root, "pi-term-sessions"));
		expect(openIt()).toBe(true);
		expect(text()).toMatch(/^\/\/ Mine\.[^]*"~\/pi-term-sessions", "access": "read-write"/);
		expect(existsSync(join(root, "pi-term-sessions"))).toBe(true);
		// The user took it away: it stays so.
		removeGrant(accessFile, "~/pi-term-sessions", configDir, root, other);
		expect([openIt(), openIt(true)]).toEqual([false, false]);
		expect(text()).not.toContain("pi-term-sessions");
	});

	it("refuses a read-write grant where the agent may only read", () => {
		const accessFile = join(root, ".config/pi-term/access.jsonc");
		// The policy's own home, which it reads as it loads.
		const path = startsOutside()[0]!;
		expect(() => applyGrants(accessFile, [{ path, access: "read-write" }])).toThrow("always read-only");
		expect(existsSync(accessFile)).toBe(false);
	});

	it("runs when invoked via a symlinked repo path", () => {
		const linkDir = join(root, "repo with space");
		symlinkSync(resolve(import.meta.dirname, ".."), linkDir);
		const accessFile = join(root, ".config/pi-term/access.jsonc");
		const ran = spawnSync(process.execPath, [join(linkDir, "runner/grant-cli.ts"), accessFile, "read-write", "~/pi-term-sessions"], {
			env: { ...process.env, HOME: root },
			encoding: "utf8",
		});
		expect(ran.status).toBe(0);
		expect(readFileSync(accessFile, "utf8")).toContain('"~/pi-term-sessions"');
		expect(existsSync(join(root, "pi-term-sessions"))).toBe(true);
	});

	it("preserves comments inside an empty folders array when adding the first grant", () => {
		const configDir = join(root, ".config/pi-term");
		const accessFile = join(configDir, "access.jsonc");
		mkdirSync(configDir, { recursive: true });
		writeFileSync(
			accessFile,
			`{
  "folders": [
    // keep this comment inside empty array
  ]
}
`,
			{ mode: 0o600 },
		);
		applyGrants(accessFile, [{ path: "~/pi-term-sessions", access: "read-write" }], configDir, root, join(root, "unrelated-runner"));
		const multiline = readFileSync(accessFile, "utf8");
		expect(multiline).toContain("// keep this comment inside empty array");
		expect(parseJsonc(multiline)).toEqual({ folders: [{ path: "~/pi-term-sessions", access: "read-write" }] });

		// Also handles an inline block comment inside an empty folders array.
		writeFileSync(accessFile, `{ "folders": [ /* inline keep */ ] }\n`, { mode: 0o600 });
		applyGrants(accessFile, [{ path: "~/pi-term-sessions", access: "read-write" }], configDir, root, join(root, "unrelated-runner"));
		const inline = readFileSync(accessFile, "utf8");
		expect(inline).toContain("/* inline keep */");
		expect(parseJsonc(inline)).toEqual({ folders: [{ path: "~/pi-term-sessions", access: "read-write" }] });
	});

	it("warns when removing nested read grants, handles symlinked home, single-line arrays, and duplicate spellings", () => {
		const configDir = join(root, ".config/pi-term");
		const accessFile = join(configDir, "access.jsonc");
		mkdirSync(configDir, { recursive: true });
		// Single-line folders array with comment: adding a grant must preserve the comment and create no .bak.
		writeFileSync(accessFile, `// top comment\n{"folders": [{"path": "~/workspace", "access": "read-write"}]}\n`, { mode: 0o600 });
		applyGrants(accessFile, [{ path: "~/code", access: "read-write" }], configDir, root, join(root, "unrelated-runner"));
		const singleLine = readFileSync(accessFile, "utf8");
		expect(singleLine).toContain("// top comment");
		expect(existsSync(`${accessFile}.bak`)).toBe(false);
		expect(parseJsonc(singleLine)).toEqual({
			folders: [
				{ path: "~/workspace", access: "read-write" },
				{ path: "~/code", access: "read-write" },
			],
		});

		// Removing a nested read-only grant inside a read-write parent warns that it widens access, and the web can't do it.
		applyGrants(accessFile, [{ path: "~/code/locked", access: "read" }, { path: "~/code/locked/more", access: "read" }], configDir, root, join(root, "unrelated-runner"));
		const web = (path: string) => removeGrant(accessFile, path, configDir, root, join(root, "unrelated-runner"), { narrowOnly: true });
		const before = readFileSync(accessFile, "utf8");
		expect(() => web("~/code/locked")).toThrow("~/code/locked is kept read-only inside ~/code. Without that the agent could change it, so do it on the device: pt grant remove ~/code/locked");
		expect(readFileSync(accessFile, "utf8")).toBe(before);
		// Around that one the nearest folder is read-only too.
		expect(web("~/code/locked/more").removed).toBe("~/code/locked/more");
		const removedNested = removeGrant(accessFile, "~/code/locked", configDir, root, join(root, "unrelated-runner"));
		expect(removedNested.removed).toBe("~/code/locked");
		expect(removedNested.warnings.some((w) => w.includes("makes it writable via ~/code"))).toBe(true);

		// Duplicate path spellings (~/code/dup and ~/code/dup/) are both updated when downgraded to read.
		writeFileSync(
			accessFile,
			`{\n  "folders": [\n    { "path": "~/workspace", "access": "read-write" },\n    { "path": "~/code/dup", "access": "read-write" },\n    { "path": "~/code/dup/", "access": "read-write" }\n  ]\n}\n`,
			{ mode: 0o600 },
		);
		applyGrants(accessFile, [{ path: "~/code/dup", access: "read" }], configDir, root, join(root, "unrelated-runner"));
		const deduped = parseJsonc(readFileSync(accessFile, "utf8")) as { folders: { path: string; access: string }[] };
		expect(deduped.folders.filter((f) => f.path.startsWith("~/code/dup")).every((f) => f.access === "read")).toBe(true);

		// Symlinked $HOME still formats the auto-protected runner checkout with `~/`.
		const realHome = join(root, "real-home");
		const linkedHome = join(root, "link-home");
		const runnerInRealHome = join(realHome, "code/pi-term");
		mkdirSync(join(runnerInRealHome, ".git"), { recursive: true });
		symlinkSync(realHome, linkedHome);
		const linkedAccess = join(realHome, ".config/pi-term/access.jsonc");
		mkdirSync(join(realHome, ".config/pi-term"), { recursive: true });
		const symRes = applyGrants(linkedAccess, [{ path: "~/code", access: "read-write" }], join(realHome, ".config/pi-term"), linkedHome, runnerInRealHome);
		expect(symRes.added).toContainEqual({ path: "~/code/pi-term", access: "read", note: "Read-only: the runner runs from it" });
	});
});
