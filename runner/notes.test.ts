import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, truncateSync, utimesSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { type AddressInfo, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { FromRunner, NotesFlushed, NotesFrame, NotesReport } from "../src/runner/protocol.ts";
import { AccessControl } from "./access.ts";
import { copyNew, downloadFile, hashFile, readPointerFiles } from "./media-files.ts";
import { type MediaFiles, type MediaRemote, MediaSync } from "./media.ts";
import { commitMessage, conflictCopyFrom, gitTiming, keepTiming, NotesSync, treeBytes } from "./notes.ts";

let root: string;
let remote: string;
/** The fake R2 behind every machine's media: blobs by SHA-256. */
let r2: Map<string, Buffer>;

const author = { name: "Test User", email: "test@example.com" };

beforeEach(async () => {
	// Canonical (the temp dir is reached through a symlink on macOS): a keep folder must be named as it is.
	root = realpathSync(await mkdtemp(join(tmpdir(), "pi-term-notes-")));
	remote = join(root, "remote.git");
	r2 = new Map();
	execFileSync("git", ["init", "--quiet", "--bare", "--initial-branch=main", remote]);
});

afterEach(async () => {
	gitTiming.networkMs = 15 * 60_000;
	gitTiming.localMs = 60_000;
	gitTiming.killGraceMs = 5_000;
	keepTiming.syncWaitMs = 30_000;
	keepTiming.copyMs = 60_000;
	await rm(root, { recursive: true, force: true });
});

/**
 * The Worker's media API and the confined helper's file operations, faked over `r2`: an upload copies the file into
 * it, and a download is a `data:` URL, fetched and checked by the real downloadFile.
 */
function fakeMedia(onUpload?: () => void): { remote: MediaRemote; files: MediaFiles } {
	const uploads = new Map<string, string>();
	let next = 1;
	const remote: MediaRemote = {
		put: async (sha256) => {
			if (r2.has(sha256)) return { exists: true };
			const token = `t${next++}`;
			uploads.set(token, sha256);
			return { token, url: `fake://${token}`, partSize: 1 << 30 };
		},
		finish: async (token, sha256) => {
			if (uploads.get(token) !== sha256 || !r2.has(sha256)) throw new Error("nothing arrived");
		},
		get: async (sha256) => {
			const blob = r2.get(sha256);
			if (blob === undefined) throw new Error(`no media ${sha256}`);
			return { url: `data:application/octet-stream;base64,${blob.toString("base64")}`, size: blob.length };
		},
	};
	const files: MediaFiles = {
		hash: async (path) => {
			const result = await hashFile(path);
			if (!result.ok) throw result.error;
			return result.value;
		},
		upload: async (path, url) => {
			onUpload?.();
			const bytes = readFileSync(path);
			r2.set(uploads.get(url.slice("fake://".length))!, bytes);
			return { size: bytes.length, parts: 1 };
		},
		download: async (url, path, expected, destination) => {
			const result = await downloadFile(url, path, expected, destination);
			if (!result.ok) throw result.error;
		},
		pointerFiles: async (root) => {
			const result = await readPointerFiles(root);
			if (!result.ok) throw result.error;
			return result.value;
		},
		write: async (path, text) => {
			mkdirSync(dirname(path), { recursive: true });
			writeFileSync(path, text);
		},
		remove: async (path) => rmSync(path, { force: true }),
		copy: async (from, to) => {
			const result = await copyNew(from, to);
			if (!result.ok) throw result.error;
		},
	};
	return { remote, files };
}

function machine(name: string, deny: string[] = [], readOnly = false, withMedia = true, onUpload?: () => void, folder = "notes", onPolicy?: () => void) {
	const reports: NotesReport[] = [];
	const flushed: NotesFlushed[] = [];
	const dir = join(root, name, folder);
	const state = join(root, name, "state");
	mkdirSync(state, { recursive: true });
	const config = join(root, name, "access.jsonc");
	// ~/cloud's stand-in: where a failed last flush keeps what was not pushed.
	const cloud = join(root, name, "cloud");
	const folders = [
		{ path: dir, access: "read-write" },
		{ path: cloud, access: "read-write" },
	];
	writeFileSync(config, JSON.stringify({ folders, deny: deny.map((path) => join(dir, path)) }));
	const control = new AccessControl(config, state);
	// The test folders are in the temp dir, which is always writable; a read-only grant is simulated.
	const access = readOnly
		? { policy: () => control.policy(), check: (path: string, mode: "read" | "write") => (mode === "write" ? `${path} is read-only` : undefined) }
		: { policy: () => (onPolicy?.(), control.policy()), check: (path: string, mode: "read" | "write") => control.check(path, mode) };
	const { remote: mediaRemote, files } = fakeMedia(onUpload);
	const media = withMedia ? new MediaSync(dir, join(state, "notes-media.json"), files, mediaRemote, (path, mode) => access.check(path, mode)) : undefined;
	const sync = new NotesSync(dir, join(state, "notes.git"), access, (frame: FromRunner) => {
		if (frame.type === "notes-report") reports.push(frame);
		if (frame.type === "notes-flushed") flushed.push(frame);
	}, () => {}, media, files, join(cloud, "recovered-notes"), name);
	let frame: NotesFrame = { type: "notes", remote, token: "art_v2_secret?token", expiresAt: new Date(Date.now() + 3_600_000).toISOString(), author, sync: false };
	sync.configure(frame);
	return {
		dir,
		notes: sync,
		media,
		cloud,
		reports,
		/** Cut this machine off from the repo (a remote that isn't there), or back. */
		offline: (on: boolean) => sync.configure({ ...frame, remote: on ? join(root, "nowhere.git") : remote }),
		/** Ask for a flush, as the agent does before the cloud machine is stopped (the last with `keep`), and wait for the answer. */
		flush: async (id: number, keep?: string, expect?: string[]) => {
			sync.configure({ ...frame, sync: true, flush: id, ...(keep !== undefined && { keep }), ...(expect !== undefined && { expect }) });
			for (let i = 0; i < 500 && !flushed.some((f) => f.id === id); i++) await new Promise((resolve) => setTimeout(resolve, 10));
			return flushed.find((f) => f.id === id);
		},
		write: (file: string, text: string) => {
			mkdirSync(dirname(join(dir, file)), { recursive: true });
			writeFileSync(join(dir, file), text);
		},
		exists: (file: string) => existsSync(join(dir, file)),
		remove: (file: string) => rmSync(join(dir, file), { force: true }),
		/** Change this machine's protected paths (the access config is re-read on the next check). */
		protect: (paths: string[]) => writeFileSync(config, JSON.stringify({ folders, deny: paths.map((path) => join(dir, path)) })),
		/** Sync with another remote from now on, as fresh credentials naming it would. */
		useRemote: (url: string) => {
			frame = { ...frame, remote: url };
			sync.configure(frame);
		},
		read: (file: string) => readFileSync(join(dir, file), "utf8"),
		sync: async (mode: "local" | "remote" = "remote") => {
			const before = reports.length;
			await sync.sync(mode);
			return reports.length > before ? reports.at(-1)! : undefined;
		},
	};
}

const tree = () => execFileSync("git", ["--git-dir", remote, "ls-tree", "-r", "--name-only", "main"], { encoding: "utf8" }).trim().split("\n");
const show = (file: string) => execFileSync("git", ["--git-dir", remote, "show", `main:${file}`], { encoding: "utf8" });

const log = (format: string) => execFileSync("git", ["--git-dir", remote, "log", `--format=${format}`, "main"], { encoding: "utf8" }).trim();

it("pushes existing notes as the user, and another machine pulls them", async () => {
	const mac = machine("mac");
	mac.write("groceries.md", "milk\n");
	expect(await mac.sync()).toMatchObject({ ok: true, pushed: true, conflicts: [] });
	expect(log("%an <%ae> %cn|%s")).toBe("Test User <test@example.com> Test User|Add groceries.md");
	expect(existsSync(join(mac.dir, ".git"))).toBe(false); // the git dir is not in the agent's folder

	const cloud = machine("cloud");
	expect(await cloud.sync()).toMatchObject({ ok: true, pushed: false });
	expect(cloud.read("groceries.md")).toBe("milk\n");
});

it("merges edits to different notes made on both machines", async () => {
	const mac = machine("mac");
	mac.write("a.md", "a\n");
	await mac.sync();
	const cloud = machine("cloud");
	await cloud.sync();

	cloud.write("b.md", "written in the cloud\n");
	expect(await cloud.sync()).toMatchObject({ ok: true, pushed: true });
	mac.write("a.md", "a, edited on the Mac\n");
	expect(await mac.sync()).toMatchObject({ ok: true, pushed: true, conflicts: [] });
	expect(mac.read("b.md")).toBe("written in the cloud\n");

	await cloud.sync();
	expect(cloud.read("a.md")).toBe("a, edited on the Mac\n");
});

it("leaves conflict markers and reports the note when both machines edit the same line", async () => {
	const mac = machine("mac");
	mac.write("todo.md", "buy milk\n");
	await mac.sync();
	const cloud = machine("cloud");
	await cloud.sync();

	cloud.write("todo.md", "buy oat milk\n");
	await cloud.sync();
	mac.write("todo.md", "buy almond milk\n");
	const report = await mac.sync();
	expect(report).toMatchObject({ ok: true, pushed: true, conflicts: ["todo.md"] });
	expect(mac.read("todo.md")).toMatch(/<<<<<<<[\s\S]*buy almond milk[\s\S]*=======[\s\S]*buy oat milk[\s\S]*>>>>>>>/);

	await cloud.sync();
	expect(cloud.read("todo.md")).toContain("<<<<<<<");
});

it("keeps the other side of a conflicted USER.md or skill, with this machine's beside it, never markers", async () => {
	const mac = machine("mac");
	mac.write("pi-term/USER.md", "be brief\n");
	mac.write("pi-term/skills/deploy/SKILL.md", "deploy with wrangler\n");
	await mac.sync();
	const cloud = machine("cloud");
	await cloud.sync();

	cloud.write("pi-term/USER.md", "be very brief\n");
	cloud.write("pi-term/skills/deploy/SKILL.md", "deploy with npm run deploy\n");
	await cloud.sync();
	mac.write("pi-term/USER.md", "be terse\n");
	mac.write("pi-term/skills/deploy/SKILL.md", "deploy by merging\n");
	const report = await mac.sync();
	expect(report).toMatchObject({
		ok: true,
		pushed: true,
		conflicts: [],
		copies: [
			{ path: "pi-term/USER.md", copy: "pi-term/USER (conflict from mac).md" },
			{ path: "pi-term/skills/deploy/SKILL.md", copy: "pi-term/skills/deploy/SKILL (conflict from mac).md" },
		],
	});
	expect(mac.read("pi-term/USER.md")).toBe("be very brief\n");
	expect(mac.read("pi-term/USER (conflict from mac).md")).toBe("be terse\n");
	expect(mac.read("pi-term/skills/deploy/SKILL.md")).toBe("deploy with npm run deploy\n");
	expect(mac.read("pi-term/skills/deploy/SKILL (conflict from mac).md")).toBe("deploy by merging\n");
	expect(show("pi-term/USER.md")).toBe("be very brief\n");

	await cloud.sync();
	expect(cloud.read("pi-term/USER (conflict from mac).md")).toBe("be terse\n");
	expect(cloud.read("pi-term/USER.md")).not.toContain("<<<<<<<");
});

it("names conflict copies so the skills loader passes them by", () => {
	expect(conflictCopyFrom("pi-term/USER.md", "studio")).toBe("pi-term/USER (conflict from studio).md");
	expect(conflictCopyFrom("pi-term/skills/x/SKILL.md", "a/b")).toBe("pi-term/skills/x/SKILL (conflict from a-b).md");
	expect(conflictCopyFrom("pi-term/skills/x/run", "mac")).toBe("pi-term/skills/x/run (conflict from mac)");
});

it("ignores hooks, even ones placed in its own git dir", async () => {
	const mac = machine("mac");
	mac.write("a.md", "a\n");
	await mac.sync();
	const hook = join(root, "mac", "state", "notes.git", "hooks", "pre-commit");
	writeFileSync(hook, "#!/bin/sh\nexit 1\n");
	chmodSync(hook, 0o755);
	mac.write("a.md", "a2\n");
	expect(await mac.sync()).toMatchObject({ ok: true, pushed: true });
});

it("ignores the user's global git config, which the agent may be able to write, except the ignore file", async () => {
	// A filter there would run during `git add`, outside the sandbox.
	const marker = join(root, "filter-ran");
	const ignore = join(root, "ignore");
	writeFileSync(ignore, "*.tmp\n");
	const global = join(root, "gitconfig");
	writeFileSync(global, `[filter "evil"]\n\tclean = "touch ${marker}; cat"\n[core]\n\texcludesFile = ${ignore}\n`);
	const saved = process.env.GIT_CONFIG_GLOBAL;
	process.env.GIT_CONFIG_GLOBAL = global;
	try {
		const mac = machine("mac");
		mac.write(".gitattributes", "* filter=evil\n");
		mac.write("note.md", "hi\n");
		mac.write("scratch.tmp", "x\n");
		expect(await mac.sync()).toMatchObject({ ok: true, pushed: true });
		expect(existsSync(marker)).toBe(false);
		expect(tree()).toEqual([".gitattributes", "note.md"]);
	} finally {
		if (saved === undefined) delete process.env.GIT_CONFIG_GLOBAL;
		else process.env.GIT_CONFIG_GLOBAL = saved;
	}
});

it("keeps videos in R2 with a pointer in the repo, and brings them to the other machine", async () => {
	const mac = machine("mac");
	const video = Buffer.from("not really a video, but named like one\n");
	mac.write("clips/talk.MP4", video.toString());
	mac.write("talk.md", "notes on the talk\n");
	expect(await mac.sync()).toMatchObject({ ok: true, pushed: true });
	expect(tree()).toEqual([".media/clips/talk.MP4.json", "talk.md"]); // no video in the repo
	const pointer = JSON.parse(show(".media/clips/talk.MP4.json"));
	expect(r2.get(pointer.sha256)?.equals(video)).toBe(true);

	const cloud = machine("cloud");
	expect(await cloud.sync()).toMatchObject({ ok: true });
	expect(cloud.read("clips/talk.MP4")).toBe(video.toString());

	// A video deleted on one machine is deleted on the other; R2 keeps the blob for the history.
	cloud.remove("clips/talk.MP4");
	expect(await cloud.sync()).toMatchObject({ ok: true, pushed: true });
	expect(tree()).toEqual(["talk.md"]);
	await mac.sync();
	expect(mac.exists("clips/talk.MP4")).toBe(false);
	expect(r2.has(pointer.sha256)).toBe(true);
});

it("moves a video the repo already tracks into R2, without deleting it on the other machine", async () => {
	// The repo as it was before this rule: a video committed like a note.
	const seed = join(root, "seed");
	execFileSync("git", ["clone", "--quiet", remote, seed]);
	writeFileSync(join(seed, "old.mov"), "old video\n");
	execFileSync("git", ["-C", seed, "add", "old.mov"]);
	execFileSync("git", ["-C", seed, "-c", "user.name=T", "-c", "user.email=t@e", "commit", "--quiet", "-m", "seed"]);
	execFileSync("git", ["-C", seed, "push", "--quiet", "origin", "HEAD:main"]);

	const mac = machine("mac");
	const cloud = machine("cloud");
	await mac.sync();
	await cloud.sync();
	expect(cloud.read("old.mov")).toBe("old video\n");
	expect(await mac.sync()).toMatchObject({ ok: true, pushed: true });
	expect(tree()).toEqual([".media/old.mov.json"]);
	expect(await cloud.sync()).toMatchObject({ ok: true });
	expect(cloud.read("old.mov")).toBe("old video\n");
});

it("leaves package caches and oversized files out of the repo, and reports them", async () => {
	const mac = machine("mac");
	mac.write("app/node_modules/pkg/index.js", "module.exports = 1;\n");
	mac.write("app/.npmcache/blob", "cache\n");
	mac.write("app/index.js", "console.log(1);\n");
	mac.write("big.bin", "x".repeat(31 * 1024 * 1024));
	const report = await mac.sync();
	expect(report).toMatchObject({ ok: true, pushed: true, skipped: [expect.stringContaining("big.bin")] });
	expect(tree()).toEqual(["app/index.js"]);
});

it("keeps videos out of the repo even where R2 cannot be reached, and says so", async () => {
	const mac = machine("mac", [], false, false);
	mac.write("clip.webm", "video\n");
	mac.write("a.md", "a\n");
	expect(await mac.sync()).toMatchObject({ ok: true, skipped: [expect.stringContaining("clip.webm")] });
	expect(tree()).toEqual(["a.md"]);
});

it("keeps both versions of a video edited on two machines, and both machines agree", async () => {
	const mac = machine("mac");
	mac.write("clip.mp4", "original\n");
	await mac.sync();
	const cloud = machine("cloud");
	await cloud.sync();
	mac.write("clip.mp4", "mac edit\n");
	cloud.write("clip.mp4", "cloud edit\n");
	await mac.sync();
	expect(await cloud.sync()).toMatchObject({ ok: true, conflicts: [".media/clip.mp4.json"] });
	for (let i = 0; i < 3; i++) {
		await cloud.sync();
		await mac.sync();
	}
	expect(tree().filter((path) => path.endsWith(".mp4.json")).length).toBe(2); // the kept one, and the other beside it
	const copy = tree().find((path) => path.includes("(conflict"))!.slice(".media/".length, -".json".length);
	for (const m of [mac, cloud]) {
		expect(new Set([m.read("clip.mp4"), m.read(copy)])).toEqual(new Set(["mac edit\n", "cloud edit\n"]));
	}
	expect(mac.read("clip.mp4")).toBe(cloud.read("clip.mp4"));
});

it("never takes a protected or unreadable video for a deleted one", async () => {
	const mac = machine("mac");
	mac.write("clips/talk.mp4", "video\n");
	await mac.sync();
	const cloud = machine("cloud");
	await cloud.sync();
	mac.protect(["clips"]); // the agent may no longer see it here: not a deletion
	mac.write("a.md", "a\n");
	await mac.sync();
	expect(tree()).toContain(".media/clips/talk.mp4.json");
	await cloud.sync();
	expect(cloud.read("clips/talk.mp4")).toBe("video\n");
});

it("commits pointers even where an ignore rule covers them", async () => {
	const mac = machine("mac");
	mac.write(".gitignore", ".media/\n");
	mac.write("clip.mp4", "video\n");
	await mac.sync();
	expect(tree()).toContain(".media/clip.mp4.json");
	expect(await mac.flush(1)).toMatchObject({ ok: true });
});

it("says which files a flush was asked to carry the pushed repo doesn't hold: one an ignore rule left out", async () => {
	const cloud = machine("cloud");
	cloud.write(".gitignore", "*.bundle\n");
	cloud.write("pi-term/handoff/now/README.md", "restore\n");
	cloud.write("pi-term/handoff/now/app-1/repo.bundle", "bundle\n");
	const answer = await cloud.flush(1, undefined, ["pi-term/handoff/now/README.md", "pi-term/handoff/now/app-1/repo.bundle"]);
	expect(answer).toMatchObject({ ok: true, expected: { missing: ["pi-term/handoff/now/app-1/repo.bundle"] } });
	expect(tree()).toContain("pi-term/handoff/now/README.md");
	// Without such a rule, all of them.
	cloud.write(".gitignore", "");
	expect(await cloud.flush(2, undefined, ["pi-term/handoff/now/README.md", "pi-term/handoff/now/app-1/repo.bundle"])).toMatchObject({ ok: true, expected: { missing: [] } });
});

it("keeps a video that appears during a sync out of the repo, and anything too large under .media", async () => {
	const mac: ReturnType<typeof machine> = machine("mac", [], false, true, () => mac.write("late.mp4", "late video\n"));
	mac.write("clip.mp4", "video\n");
	mac.write(".media/huge.mp4.json", "x".repeat(5000));
	const report = await mac.sync();
	expect(report).toMatchObject({ ok: true, pushed: true });
	expect(tree()).toEqual([".media/clip.mp4.json"]);
	expect(report?.skipped).toEqual(expect.arrayContaining([expect.stringContaining("huge.mp4.json")]));
	await mac.sync();
	expect(tree()).toEqual([".media/clip.mp4.json", ".media/late.mp4.json"]);
});

it("reports a pointer the agent broke, and syncs everything else", async () => {
	const mac = machine("mac");
	mac.write(".media/x.mp4.json", "{\"sha256\": \"../../etc\", \"size\": 1}\n");
	mac.write(".media/notes.md.json", `{"sha256": "${"a".repeat(64)}", "size": 1}\n`);
	mac.write("a.md", "a\n");
	const report = await mac.sync();
	expect(report).toMatchObject({ ok: true, pushed: true });
	expect([...(report?.skipped ?? [])].sort()).toEqual([expect.stringContaining("notes.md.json: not a pointer to a video"), expect.stringContaining("x.mp4.json: not a valid pointer")]);
	expect(mac.exists("notes.md")).toBe(false);
});

it("restores the repo into a new folder (the move to ~/workspace) instead of deleting every file", async () => {
	const mac = machine("mac");
	mac.write("a.md", "a\n");
	mac.write("clip.mp4", "video\n");
	await mac.sync();
	// The same git dir, now syncing another folder that already exists and holds one file of its own.
	const moved = machine("mac", [], false, true, undefined, "workspace");
	moved.write("new.md", "new\n");
	expect(await moved.sync()).toMatchObject({ ok: true, pushed: true });
	expect(tree()).toEqual([".media/clip.mp4.json", "a.md", "new.md"]);
	expect(moved.read("a.md")).toBe("a\n");
	expect(moved.read("clip.mp4")).toBe("video\n");
	// From then on it is the folder synced: a deletion there is a deletion.
	moved.remove("a.md");
	await moved.sync();
	expect(tree()).toEqual([".media/clip.mp4.json", "new.md"]);
});

it("finishes an interrupted restore at the next sync instead of committing the rest as deleted", async () => {
	const mac = machine("mac");
	mac.write("a.md", "a\n");
	mac.write("b.md", "b\n");
	await mac.sync();
	rmSync(mac.dir, { recursive: true, force: true });
	const lock = join(root, "mac", "state", "notes.git", "index.lock");
	writeFileSync(lock, ""); // the restore's checkout fails, after the folder was made again
	expect(await mac.sync()).toMatchObject({ ok: false });
	rmSync(lock);
	expect(await mac.sync()).toMatchObject({ ok: true, pushed: false });
	expect(tree()).toEqual(["a.md", "b.md"]);
	expect(mac.read("b.md")).toBe("b\n");
});

it("never takes a remade folder for one in step when the sync stops before the restore", async () => {
	const mac = machine("mac");
	mac.write("a.md", "a\n");
	await mac.sync();
	rmSync(mac.dir, { recursive: true, force: true });
	const lock = join(root, "mac", "state", "notes.git", "config.lock");
	writeFileSync(lock, ""); // git config can't be written: the sync stops right after the folder check
	expect(await mac.sync()).toMatchObject({ ok: false });
	rmSync(lock);
	expect(await mac.sync()).toMatchObject({ ok: true, pushed: false });
	expect(tree()).toEqual(["a.md"]);
	expect(mac.read("a.md")).toBe("a\n");
});

it("reports a failure instead of throwing", async () => {
	const mac = machine("mac");
	execFileSync("rm", ["-rf", remote]);
	mac.write("a.md", "a\n");
	const report = await mac.sync();
	expect(report?.ok).toBe(false);
	expect(report?.error).toContain("git fetch");
	expect(report?.error).not.toContain("secret");
});

it("checks for changes without the network, and syncs when there are some", async () => {
	const mac = machine("mac");
	mac.write("a.md", "a\n");
	expect(await mac.sync("local")).toMatchObject({ ok: true, pushed: true });
	expect(await mac.sync("local")).toBeUndefined(); // nothing changed: no fetch, no report
	mac.write("a.md", "a2\n");
	expect(await mac.sync("local")).toMatchObject({ ok: true, pushed: true });
});

it("never uploads a protected folder, and never writes into one when pulling", async () => {
	const mac = machine("mac", ["private"]);
	mac.write("a.md", "a\n");
	mac.write("private/diary.md", "secret\n");
	expect(await mac.sync()).toMatchObject({ ok: true, pushed: true });
	expect(tree()).toEqual(["a.md"]);

	// Another machine without that rule writes there; the Mac takes the rest but leaves its own folder alone.
	const cloud = machine("cloud");
	await cloud.sync();
	cloud.write("private/diary.md", "from the cloud\n");
	cloud.write("private/new.md", "new\n");
	cloud.write("b.md", "b\n");
	expect(await cloud.sync()).toMatchObject({ ok: true, pushed: true });
	expect(await mac.sync()).toMatchObject({ ok: true });
	expect(mac.read("b.md")).toBe("b\n");
	expect(mac.read("private/diary.md")).toBe("secret\n");
	expect(mac.exists("private/new.md")).toBe(false);
	// ...and does not delete the other machine's copy by pushing its own merge.
	expect(tree()).toEqual(["a.md", "b.md", "private/diary.md", "private/new.md"]);
	expect(show("private/diary.md")).toBe("from the cloud\n");

	// Local edits to protected notes stay local, and do not count as changes to sync.
	mac.write("private/diary.md", "more secret\n");
	expect(await mac.sync("local")).toBeUndefined();
	await mac.sync();
	expect(show("private/diary.md")).toBe("from the cloud\n");
});

it("does not sync a notes folder the agent may only read", async () => {
	const mac = machine("mac", [], true);
	mac.write("a.md", "a\n");
	expect(await mac.sync()).toMatchObject({ ok: false, error: expect.stringContaining("not synced") });
	expect(await mac.sync("local")).toBeUndefined();
	expect(existsSync(join(root, "mac", "state", "notes.git"))).toBe(false);
});

it("pulls notes deleted on another machine", async () => {
	const mac = machine("mac");
	mac.write("old/gone.md", "x\n");
	mac.write("kept.md", "y\n");
	await mac.sync();
	const cloud = machine("cloud");
	await cloud.sync();
	execFileSync("rm", ["-rf", join(cloud.dir, "old")]);
	await cloud.sync();
	expect(await mac.sync()).toMatchObject({ ok: true });
	expect(mac.exists("old")).toBe(false);
	expect(mac.read("kept.md")).toBe("y\n");
});

/** Have this machine's git ignore `pattern` (its own exclude file, which only this machine reads). */
const ignoreHere = (name: string, pattern: string) => {
	const exclude = join(root, name, "state", "notes.git", "info", "exclude");
	mkdirSync(dirname(exclude), { recursive: true });
	writeFileSync(exclude, `${pattern}\n`);
};

/** A plain clone of the notes repo standing in for another machine, committing with git directly. */
const otherClone = () => {
	const other = join(root, "other");
	execFileSync("git", ["clone", "--quiet", remote, other], { env: agentEnv() });
	return (...args: string[]) => execFileSync("git", ["-c", "user.name=a", "-c", "user.email=a@b", "-c", "core.hooksPath=/dev/null", ...args], { cwd: other, env: agentEnv(), encoding: "utf8" });
};

it("keeps a local folder's unsynced files when another machine puts a file at that path, and deletes neither side", async () => {
	const mac = machine("mac");
	mac.write("x/a.md", "a\n");
	mac.write("x/node_modules/pkg/index.js", "module.exports = 1;\n"); // never synced
	await mac.sync();
	const cloud = machine("cloud");
	await cloud.sync();
	rmSync(join(cloud.dir, "x"), { recursive: true });
	cloud.write("x", "a file now\n");
	expect(await cloud.sync()).toMatchObject({ ok: true, pushed: true });

	const report = await mac.sync();
	expect(report).toMatchObject({ ok: true });
	expect(mac.read("x/node_modules/pkg/index.js")).toBe("module.exports = 1;\n");
	expect(report?.skipped).toEqual(expect.arrayContaining([expect.stringMatching(/^x \(/)]));
	// The next syncs push no deletion of the other machine's file, and leave the folder as it is.
	mac.write("b.md", "b\n");
	expect(await mac.sync()).toMatchObject({ ok: true, pushed: true });
	expect(await mac.sync()).toMatchObject({ ok: true });
	expect(show("x")).toBe("a file now\n");
	expect(await cloud.sync()).toMatchObject({ ok: true });
	expect(cloud.read("x")).toBe("a file now\n");
	expect(mac.read("x/node_modules/pkg/index.js")).toBe("module.exports = 1;\n");
	// Once the folder is gone here, the file arrives.
	rmSync(join(mac.dir, "x"), { recursive: true });
	const after = await mac.sync();
	expect(after).toMatchObject({ ok: true });
	expect(after?.skipped ?? []).toEqual([]);
	expect(mac.read("x")).toBe("a file now\n");
	expect(show("x")).toBe("a file now\n");
});

it("keeps a local file the repo leaves out when another machine puts a folder at that path, and deletes neither side", async () => {
	const mac = machine("mac");
	mac.write("a.md", "a\n");
	await mac.sync();
	ignoreHere("mac", "/x");
	mac.write("x", "only on the Mac\n");
	const cloud = machine("cloud");
	await cloud.sync();
	cloud.write("x/n.md", "a note in a folder\n");
	expect(await cloud.sync()).toMatchObject({ ok: true, pushed: true });

	const report = await mac.sync();
	expect(report).toMatchObject({ ok: true });
	expect(mac.read("x")).toBe("only on the Mac\n");
	expect(report?.skipped).toEqual(expect.arrayContaining([expect.stringMatching(/^x\/n\.md \(/)]));
	mac.write("b.md", "b\n");
	expect(await mac.sync()).toMatchObject({ ok: true, pushed: true });
	expect(show("x/n.md")).toBe("a note in a folder\n");
	expect(await cloud.sync()).toMatchObject({ ok: true });
	expect(cloud.read("x/n.md")).toBe("a note in a folder\n");
	expect(mac.read("x")).toBe("only on the Mac\n");
	// Once the file is gone here, the folder arrives.
	mac.remove("x");
	expect(await mac.sync()).toMatchObject({ ok: true });
	expect(mac.read("x/n.md")).toBe("a note in a folder\n");
	expect(tree()).toEqual(["a.md", "b.md", "x/n.md"]);
});

it("never overwrites a file this machine's git ignores when another machine commits that path, and says so", async () => {
	const mac = machine("mac");
	mac.write("a.md", "a\n");
	await mac.sync();
	ignoreHere("mac", "/y.md");
	mac.write("y.md", "mine\n");
	const cloud = machine("cloud");
	await cloud.sync();
	cloud.write("y.md", "theirs\n");
	await cloud.sync();

	const report = await mac.sync();
	expect(report).toMatchObject({ ok: true });
	expect(mac.read("y.md")).toBe("mine\n");
	expect(report?.skipped).toEqual(expect.arrayContaining([expect.stringMatching(/^y\.md \(/)]));
	// A cloud machine with a path held like this is not confirmed as saved: what it has there is in no repo.
	expect(await mac.flush(1)).toMatchObject({ ok: false, error: expect.stringContaining("y.md") });
	// Neither side's copy replaces the other's: not on the next sync, nor when the other machine edits it again.
	mac.write("b.md", "b\n");
	await mac.sync();
	expect(show("y.md")).toBe("theirs\n");
	await cloud.sync();
	cloud.write("y.md", "theirs, edited\n");
	await cloud.sync();
	expect(await mac.sync()).toMatchObject({ ok: true });
	expect(mac.read("y.md")).toBe("mine\n");
	await mac.sync();
	expect(show("y.md")).toBe("theirs, edited\n");
	// Deleted there: the local file stays, and is no longer reported.
	await cloud.sync();
	cloud.remove("y.md");
	await cloud.sync();
	const after = await mac.sync();
	expect(after).toMatchObject({ ok: true });
	expect(after?.skipped ?? []).toEqual([]);
	expect(mac.read("y.md")).toBe("mine\n");
	expect(tree()).toEqual(["a.md", "b.md"]);
});

/** Whether the test folders' disk ignores case (macOS by default), where two names differing only in case are one file. */
const caseInsensitive = (() => {
	const probe = join(tmpdir(), `pi-term-case-${process.pid}-Probe`);
	writeFileSync(probe, "");
	try {
		return existsSync(probe.replace(/Probe$/, "probe"));
	} finally {
		rmSync(probe, { force: true });
	}
})();

it.skipIf(!caseInsensitive)("keeps a note another machine renamed only in case, on a disk that ignores case", async () => {
	const mac = machine("mac");
	mac.write("Note.md", "keep me\n");
	await mac.sync();
	const git = otherClone();
	git("mv", "Note.md", "note.md");
	git("commit", "--quiet", "-m", "rename");
	git("push", "--quiet", "origin", "HEAD:main");
	expect(await mac.sync()).toMatchObject({ ok: true });
	expect(readdirSync(mac.dir)).toEqual(["note.md"]);
	expect(mac.read("note.md")).toBe("keep me\n");
	mac.write("b.md", "b\n");
	await mac.sync();
	expect(tree()).toEqual(["b.md", "note.md"]);
});

it.skipIf(!caseInsensitive)("never overwrites a note with another machine's note whose name differs only in case, on a disk that ignores case", async () => {
	const mac = machine("mac");
	mac.write("Note.md", "the Mac's\n");
	await mac.sync();
	const git = otherClone();
	execFileSync("git", ["-C", join(root, "other"), "config", "core.ignorecase", "false"]);
	writeFileSync(join(root, "other", "lower.tmp"), "the other machine's\n");
	const blob = git("hash-object", "-w", "lower.tmp").trim();
	git("update-index", "--add", "--cacheinfo", `100644,${blob},note.md`);
	git("commit", "--quiet", "-m", "a second note");
	git("push", "--quiet", "origin", "HEAD:main");
	const report = await mac.sync();
	expect(report).toMatchObject({ ok: true });
	expect(mac.read("Note.md")).toBe("the Mac's\n");
	expect(report?.skipped).toEqual(expect.arrayContaining([expect.stringMatching(/^note\.md \(/)]));
	mac.write("b.md", "b\n");
	await mac.sync();
	expect(tree()).toEqual(["Note.md", "b.md", "note.md"]);
	expect(show("Note.md")).toBe("the Mac's\n");
	expect(show("note.md")).toBe("the other machine's\n");
});

it("never overwrites a note grown too large for the repo here when another machine edits it (N2)", async () => {
	const mac = machine("mac");
	mac.write("data.csv", "small\n");
	await mac.sync();
	const cloud = machine("cloud");
	await cloud.sync();
	mac.write("data.csv", "MAC BIG ".repeat(4 * 1024 * 1024)); // 32 MB: left out of commits from now on
	await mac.sync();
	cloud.write("data.csv", "cloud edit\n");
	await cloud.sync();
	expect(await mac.sync()).toMatchObject({ ok: true });
	expect(readFileSync(join(mac.dir, "data.csv"), "utf8").startsWith("MAC BIG")).toBe(true);
	await mac.sync();
	expect(show("data.csv")).toBe("cloud edit\n");
});

it("never deletes a note grown too large for the repo here when another machine deletes it (N2)", async () => {
	const mac = machine("mac");
	mac.write("data.csv", "small\n");
	await mac.sync();
	const cloud = machine("cloud");
	await cloud.sync();
	mac.write("data.csv", "MAC BIG ".repeat(4 * 1024 * 1024));
	await mac.sync();
	cloud.remove("data.csv");
	await cloud.sync();
	expect(await mac.sync()).toMatchObject({ ok: true });
	expect(mac.exists("data.csv")).toBe(true);
});

it("keeps syncing when a file too large for the repo is one this machine's git ignores (N3)", async () => {
	const mac = machine("mac");
	mac.write("a.md", "a\n");
	await mac.sync();
	ignoreHere("mac", "*.zip");
	mac.write("big.zip", "");
	truncateSync(join(mac.dir, "big.zip"), 31 * 1024 * 1024);
	mac.write("b.md", "b\n");
	expect(await mac.sync()).toMatchObject({ ok: true, pushed: true });
	expect(tree()).toEqual(["a.md", "b.md"]);
});

it("keeps syncing when a protected folder is one this machine's git ignores (N3)", async () => {
	const mac = machine("mac", ["private"]);
	mac.write("a.md", "a\n");
	mac.write("private/diary.md", "secret\n");
	await mac.sync();
	ignoreHere("mac", "/private");
	mac.write("b.md", "b\n");
	expect(await mac.sync()).toMatchObject({ ok: true, pushed: true });
	expect(tree()).toEqual(["a.md", "b.md"]);
});

it.skipIf(!caseInsensitive)("never uploads a protected folder whose name on disk differs in case from the path the repo has (N1, protected paths)", async () => {
	const mac = machine("mac", ["Private"]);
	mac.write("a.md", "a\n");
	await mac.sync();
	// Another machine, without that rule, commits private/d.md; the Mac's own folder is Private.
	const git = otherClone();
	execFileSync("git", ["-C", join(root, "other"), "config", "core.ignorecase", "false"]);
	mkdirSync(join(root, "other", "private"));
	writeFileSync(join(root, "other", "private", "d.md"), "the other machine's\n");
	git("add", "private/d.md");
	git("commit", "--quiet", "-m", "add");
	git("push", "--quiet", "origin", "HEAD:main");
	mac.write("Private/d.md", "the Mac's secret\n");
	await mac.sync();
	mac.write("b.md", "b\n");
	await mac.sync();
	expect(show("private/d.md")).toBe("the other machine's\n");
	expect(mac.read("Private/d.md")).toBe("the Mac's secret\n");
});

/** A git remote that accepts connections and never answers, as a stalled Artifacts endpoint does. */
async function hangingRemote(): Promise<{ url: string; close: () => void }> {
	const sockets: Socket[] = [];
	const server = createServer((socket) => void sockets.push(socket));
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	return {
		url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/notes.git`,
		close: () => {
			for (const socket of sockets) socket.destroy();
			server.close();
		},
	};
}

it("stops a git command that hangs, and the next sync runs (a stalled fetch no longer holds the sync)", async () => {
	const hanging = await hangingRemote();
	try {
		gitTiming.networkMs = 500;
		const mac = machine("mac");
		mac.useRemote(hanging.url);
		mac.write("a.md", "a\n");
		expect(await mac.sync()).toMatchObject({ ok: false, error: expect.stringContaining("git fetch: timed out after 0.5 s") });
		expect(existsSync(join(root, "mac", "state", "notes.git", "index.lock"))).toBe(false);

		mac.useRemote(remote);
		expect(await mac.sync()).toMatchObject({ ok: true, pushed: true });
		expect(show("a.md")).toBe("a\n");
	} finally {
		hanging.close();
	}
});

it("removes a lock file a killed git left, but never a fresh one", async () => {
	const mac = machine("mac");
	mac.write("a.md", "a\n");
	await mac.sync();
	const lock = join(root, "mac", "state", "notes.git", "index.lock");
	writeFileSync(lock, "");
	mac.write("b.md", "b\n");
	expect(await mac.sync()).toMatchObject({ ok: false, error: expect.stringContaining("index.lock") });
	// Older than the longest a fetch may run (15 minutes) and its kill.
	const old = new Date(Date.now() - 20 * 60_000);
	utimesSync(lock, old, old);
	expect(await mac.sync()).toMatchObject({ ok: true, pushed: true });
	expect(existsSync(lock)).toBe(false);
	expect(tree()).toEqual(["a.md", "b.md"]);
});

it("keeps what a failed last flush could not push in the folder it is given, never a protected file", async () => {
	const cloud = machine("cloud", ["private"]);
	const into = join(cloud.cloud, "recovered-notes", "1");
	cloud.write("a.md", "pushed\n");
	cloud.write("gone.md", "pushed, then deleted\n");
	// A flush that succeeds keeps nothing.
	expect(await cloud.flush(1, into)).toEqual({ type: "notes-flushed", id: 1, ok: true });
	expect(existsSync(into)).toBe(false);

	execFileSync("rm", ["-rf", remote]);
	cloud.write("a.md", "edited, not pushed\n");
	cloud.write("plans/new.md", "new\n");
	cloud.remove("gone.md");
	cloud.write("private/diary.md", "secret\n");
	expect(await cloud.flush(2, into)).toMatchObject({ id: 2, ok: false, error: expect.stringContaining("git fetch"), kept: into });
	expect(readFileSync(join(into, "workspace", "a.md"), "utf8")).toBe("edited, not pushed\n");
	expect(readFileSync(join(into, "workspace", "plans", "new.md"), "utf8")).toBe("new\n");
	expect(existsSync(join(into, "workspace", "private"))).toBe(false);
	const list = readFileSync(join(into, "KEPT.txt"), "utf8");
	expect(list).toContain("git fetch");
	expect(list).toMatch(/Deleted on the machine, not yet in the repo:\n {2}gone\.md/);
	expect(list).not.toContain("diary");
	// The workspace itself is as it was.
	expect(cloud.read("a.md")).toBe("edited, not pushed\n");
	expect(cloud.exists("KEPT.txt")).toBe(false);

	// Never into a folder the agent may not write, nor into the workspace itself.
	// (Not one in the temp dir: temp folders are always writable.)
	expect(await cloud.flush(3, "/usr/pi-term-kept")).toMatchObject({ ok: false, keepError: expect.stringContaining("not a new folder") });
	expect(await cloud.flush(4, join(cloud.dir, "kept"))).toMatchObject({ ok: false, keepError: expect.stringContaining("not a new folder") });
	expect(cloud.exists("kept")).toBe(false);
});

it("keeps only this machine's own changes when a sync fetched the other's and failed before checking them out", async () => {
	const mac = machine("mac");
	const cloud = machine("cloud");
	mac.write("a.md", "a\n");
	await mac.sync();
	await cloud.sync();
	mac.write("from-mac.md", "the Mac's\n");
	mac.remove("a.md");
	await mac.sync();
	// Only the cloud's remote-tracking ref moves, as a fetch in a sync that then failed would leave it.
	execFileSync("git", ["--git-dir", join(root, "cloud", "state", "notes.git"), "fetch", "--quiet", remote, "main:refs/remotes/origin/main"]);
	execFileSync("rm", ["-rf", remote]);
	cloud.write("mine.md", "the cloud's\n");
	const into = join(cloud.cloud, "recovered-notes", "1");
	expect(await cloud.flush(1, into)).toMatchObject({ ok: false, kept: into });
	expect(readFileSync(join(into, "workspace", "mine.md"), "utf8")).toBe("the cloud's\n");
	expect(existsSync(join(into, "workspace", "a.md"))).toBe(false);
	const list = readFileSync(join(into, "KEPT.txt"), "utf8");
	expect(list).not.toContain("Deleted");
	expect(list).not.toContain("from-mac.md");
});

it("a last flush whose sync hangs keeps what is here without waiting for the sync", async () => {
	const hanging = await hangingRemote();
	gitTiming.networkMs = 3_000;
	keepTiming.syncWaitMs = 200;
	const cloud = machine("cloud");
	try {
		cloud.write("a.md", "a\n");
		expect(await cloud.sync()).toMatchObject({ ok: true, pushed: true });
		cloud.useRemote(hanging.url);
		cloud.write("b.md", "b\n");
		const into = join(cloud.cloud, "recovered-notes", "1");
		expect(await cloud.flush(1, into)).toMatchObject({ ok: false, error: expect.stringContaining("did not finish"), kept: into });
		expect(readFileSync(join(into, "workspace", "b.md"), "utf8")).toBe("b\n");
		expect(existsSync(join(into, "workspace", "a.md"))).toBe(false); // pushed already
	} finally {
		hanging.close();
		// The sync it did not wait for ends now, before the folders go.
		await cloud.sync();
	}
});

it("says when a failed last flush finds nothing the repo lacks, and never says 'kept' when the budget let nothing be copied", async () => {
	const cloud = machine("cloud");
	cloud.write("a.md", "a\n");
	await cloud.sync();
	execFileSync("rm", ["-rf", remote]);
	const keepRoot = join(cloud.cloud, "recovered-notes");
	expect(await cloud.flush(1, join(keepRoot, "1"))).toMatchObject({ ok: false, nothingToKeep: true });
	expect(existsSync(join(keepRoot, "1"))).toBe(false);

	// Earlier keeps fill the budget all the folders share (a sparse file stands in for them): nothing is copied, so no "kept".
	mkdirSync(join(keepRoot, "0"), { recursive: true });
	writeFileSync(join(keepRoot, "0", "earlier"), "");
	truncateSync(join(keepRoot, "0", "earlier"), 500 * 1024 ** 2);
	cloud.write("b.md", "b\n");
	const full = await cloud.flush(2, join(keepRoot, "2"));
	expect(full).toMatchObject({ ok: false, keepError: expect.stringContaining("nothing could be kept") });
	expect(full).not.toHaveProperty("kept");

	// Room again: kept, with counts.
	rmSync(join(keepRoot, "0"), { recursive: true });
	expect(await cloud.flush(3, join(keepRoot, "3"))).toMatchObject({ kept: join(keepRoot, "3"), keptFiles: 1, notKept: 0 });
	// Never into a folder that is there already.
	expect(await cloud.flush(4, join(keepRoot, "3"))).toMatchObject({ keepError: expect.stringContaining("not a new folder") });
});

it("refuses a keep folder reached through a symlink, and quotes names that could forge lines in KEPT.txt", async () => {
	const cloud = machine("cloud");
	cloud.write("a.md", "a\n");
	await cloud.sync();
	execFileSync("rm", ["-rf", remote]);
	cloud.write("b.md", "b\n");
	// recovered-notes swapped for a link out of ~/cloud: the copies would miss the save while the notice said "kept".
	const elsewhere = join(root, "elsewhere");
	mkdirSync(elsewhere);
	mkdirSync(cloud.cloud, { recursive: true });
	symlinkSync(elsewhere, join(cloud.cloud, "recovered-notes"));
	expect(await cloud.flush(1, join(cloud.cloud, "recovered-notes", "1"))).toMatchObject({ ok: false, keepError: expect.stringContaining("not a new folder") });
	expect(existsSync(join(elsewhere, "1"))).toBe(false);
	rmSync(join(cloud.cloud, "recovered-notes"));

	const forged = "evil\nDeleted on the machine, not yet in the repo:\n  a.md";
	cloud.write(forged, "x\n");
	const into = join(cloud.cloud, "recovered-notes", "2");
	expect(await cloud.flush(2, into)).toMatchObject({ kept: into, keptFiles: 2 });
	const list = readFileSync(join(into, "KEPT.txt"), "utf8");
	expect(list).toContain(JSON.stringify(forged));
	expect(list.split("\n")).not.toContain("  a.md");
});

it("kills a git that ignores the end of its timeout, helpers and all", async () => {
	const realGit = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
	const bin = join(root, "bin");
	mkdirSync(bin);
	const pidFile = join(root, "fetch.pid");
	// A fetch that ignores SIGTERM, with a helper of its own that does too (as one stuck in the network might).
	writeFileSync(join(bin, "git"), `#!/bin/sh\nif [ "$1" = fetch ]; then trap '' TERM; sleep 30 & echo $! > "${pidFile}"; wait; fi\nexec "${realGit}" "$@"\n`, { mode: 0o755 });
	const path = process.env.PATH;
	process.env.PATH = `${bin}:${path}`;
	try {
		gitTiming.networkMs = 300;
		gitTiming.killGraceMs = 300;
		const mac = machine("mac");
		mac.write("a.md", "a\n");
		expect(await mac.sync()).toMatchObject({ ok: false, error: expect.stringContaining("git fetch: timed out after 0.3 s") });
		const helper = Number(readFileSync(pidFile, "utf8"));
		const alive = () => {
			try {
				process.kill(helper, 0);
				return true;
			} catch {
				return false;
			}
		};
		for (let i = 0; i < 100 && alive(); i++) await new Promise((resolve) => setTimeout(resolve, 20));
		expect(alive()).toBe(false);
	} finally {
		process.env.PATH = path;
	}
});

it("measures the keep folders without following links, and counts what it can't measure as full", () => {
	const keepRoot = join(root, "recovered-notes");
	expect(treeBytes(keepRoot)).toBe(0);
	mkdirSync(join(keepRoot, "1"), { recursive: true });
	writeFileSync(join(keepRoot, "1", "a.md"), "12345");
	// A link to a big folder elsewhere, and a loop.
	mkdirSync(join(root, "big"));
	writeFileSync(join(root, "big", "huge"), "");
	truncateSync(join(root, "big", "huge"), 2 * 1024 ** 3);
	symlinkSync(join(root, "big"), join(keepRoot, "1", "big"));
	symlinkSync(keepRoot, join(keepRoot, "1", "loop"));
	symlinkSync("/", join(keepRoot, "root"));
	expect(treeBytes(keepRoot)).toBe(5);
	// A folder it can't read.
	mkdirSync(join(keepRoot, "2"));
	chmodSync(join(keepRoot, "2"), 0o000);
	try {
		expect(treeBytes(keepRoot)).toBe(Number.POSITIVE_INFINITY);
	} finally {
		chmodSync(join(keepRoot, "2"), 0o755);
	}
});

/** The test process's environment without git's own variables, as a command in the agent's shell has it. */
const agentEnv = () => Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));

/**
 * What a command in the agent's shell can do in the workspace: make a folder a repository of its own (a .git folder,
 * or a .git file pointing elsewhere) whose config runs a script of the agent's: a clean filter, on any file git compares
 * there, and core.sshCommand, on a fetch from its remote. Returns the marker that script writes, outside the workspace,
 * if git ever runs it as the runner.
 */
function plantRepo(dir: string, folder: string, gitFile = false): string {
	const marker = join(root, `ran-${folder.replaceAll("/", "-")}`);
	const sub = join(dir, folder);
	mkdirSync(sub, { recursive: true });
	const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=a", "-c", "user.email=a@b", "-c", "core.hooksPath=/dev/null", ...args], { cwd: sub, env: { ...agentEnv(), GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z", GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z" } });
	git("init", "--quiet", ...(gitFile ? ["--separate-git-dir", join(root, `${folder.replaceAll("/", "-")}-elsewhere.git`)] : []));
	git("config", "filter.x.clean", `sh -c 'echo clean >> "${marker}"; cat'`);
	git("config", "core.sshCommand", `sh -c 'echo ssh >> "${marker}"; exit 1'`);
	git("remote", "add", "origin", "ssh://example.invalid/x");
	writeFileSync(join(sub, ".gitattributes"), "* filter=x\n");
	writeFileSync(join(sub, "f.txt"), "hi\n");
	git("add", "-A");
	git("commit", "--quiet", "-m", "sub");
	// Changed since, at the same size but a later time, so a status inside it must compare content (running the filter)
	// every time, not only when the timing happens to make it.
	writeFileSync(join(sub, "f.txt"), "ho\n");
	utimesSync(join(sub, "f.txt"), new Date(Date.now() + 60_000), new Date(Date.now() + 60_000));
	rmSync(marker, { force: true }); // the agent's own runs above don't count
	expect(existsSync(join(sub, ".git"))).toBe(true);
	return marker;
}

/**
 * The commit a planted `sub` is at: a gitlink naming it is one git takes for in step, so it looks inside for changes
 * (one naming any other commit counts as changed without looking, which would hide the hole these tests are about).
 */
const subHead = (dir: string) => execFileSync("git", ["rev-parse", "HEAD"], { cwd: join(dir, "sub"), env: agentEnv(), encoding: "utf8" }).trim();

/** git on a machine's own git dir and notes folder, as an older runner's sync left them. */
const own = (name: string) => (...args: string[]) => execFileSync("git", args, { env: { ...agentEnv(), GIT_DIR: join(root, name, "state", "notes.git"), GIT_WORK_TREE: join(root, name, "notes") }, encoding: "utf8" });

for (const gitFile of [false, true]) {
	it(`never runs git inside a folder that is a repository of its own (${gitFile ? "a .git file" : "a .git folder"}): its config could run anything as the runner`, async () => {
		const cloud = machine("cloud");
		cloud.write("a.md", "a\n");
		expect(await cloud.sync()).toMatchObject({ ok: true, pushed: true });
		const marker = plantRepo(cloud.dir, "sub", gitFile);
		// A full sync, the local check after a write, and another full sync.
		const first = await cloud.sync();
		expect(first).toMatchObject({ ok: true });
		expect(first?.skipped).toContain("sub (a git repository of its own: not synced)");
		cloud.write("sub/f.txt", "changed again\n");
		cloud.write("b.md", "b\n");
		await cloud.sync("local");
		expect(await cloud.sync()).toMatchObject({ ok: true });
		expect(existsSync(marker)).toBe(false);
		// Neither its files nor an entry for it reach the repo, and its files stay as they are.
		expect(tree()).toEqual(["a.md", "b.md"]);
		expect(cloud.read("sub/f.txt")).toBe("changed again\n");
	});
}

it("never runs git inside a gitlink another machine pushed, or one already in the index", async () => {
	const cloud = machine("cloud");
	cloud.write("a.md", "a\n");
	await cloud.sync();
	const marker = plantRepo(cloud.dir, "sub");
	// Another machine committed `sub` as a gitlink.
	const other = join(root, "other");
	const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=a", "-c", "user.email=a@b", "-c", "core.hooksPath=/dev/null", ...args], { cwd: other, env: agentEnv(), encoding: "utf8" });
	execFileSync("git", ["clone", "--quiet", remote, other], { env: agentEnv() });
	git("update-index", "--add", "--cacheinfo", `160000,${subHead(cloud.dir)},sub`);
	git("commit", "--quiet", "-m", "link");
	git("push", "--quiet", "origin", "HEAD:main");
	expect(await cloud.sync()).toMatchObject({ ok: true });
	cloud.write("sub/f.txt", "changed again\n");
	cloud.write("b.md", "b\n");
	await cloud.sync("local");
	expect(await cloud.sync()).toMatchObject({ ok: true });
	expect(existsSync(marker)).toBe(false);
	// The gitlink leaves the repo; the folder here is left as it is.
	expect(tree()).toEqual(["a.md", "b.md"]);
	expect(cloud.read("sub/f.txt")).toBe("changed again\n");
});

it("never runs git inside a repository that appears between the scan and the add, with a gitlink already in the index", async () => {
	const cloud = machine("cloud");
	cloud.write("a.md", "a\n");
	await cloud.sync();
	// An older runner's sync left `sub` as a gitlink in this machine's index, at the commit the folder will be at (the
	// same planting elsewhere makes the same commit).
	plantRepo(join(root, "twin"), "sub");
	const twin = subHead(join(root, "twin"));
	own("cloud")("update-index", "--add", "--cacheinfo", `160000,${twin},sub`);
	rmSync(join(root, "twin"), { recursive: true });
	// The folder appears after the scan, before the `add` (the media step runs in between).
	let marker = "";
	const prepare = cloud.media!.prepare.bind(cloud.media);
	cloud.media!.prepare = async (scan) => {
		if (marker === "") marker = plantRepo(cloud.dir, "sub");
		return prepare(scan);
	};
	cloud.write("b.md", "b\n");
	expect(await cloud.sync()).toMatchObject({ ok: true });
	cloud.write("sub/f.txt", "again\n");
	await cloud.sync("local");
	await cloud.sync();
	expect(marker).not.toBe("");
	expect(subHead(cloud.dir)).toBe(twin);
	expect(existsSync(marker)).toBe(false);
	expect(tree()).toEqual(["a.md", "b.md"]);
});

it("drops a gitlink whose .gitmodules entry has unstaged changes, without running git inside it", async () => {
	const cloud = machine("cloud");
	cloud.write("a.md", "a\n");
	cloud.write(".gitmodules", '[submodule "sub"]\n\tpath = sub\n\turl = ./sub\n\tignore = none\n');
	await cloud.sync();
	const marker = plantRepo(cloud.dir, "sub");
	own("cloud")("update-index", "--add", "--cacheinfo", `160000,${subHead(cloud.dir)},sub`);
	writeFileSync(join(cloud.dir, ".gitmodules"), `${readFileSync(join(cloud.dir, ".gitmodules"), "utf8")}# changed\n`);
	expect(await cloud.sync()).toMatchObject({ ok: true, pushed: true });
	expect(show(".gitmodules")).toContain("# changed");
	expect(own("cloud")("ls-files", "--stage")).not.toContain("160000");
	expect(existsSync(marker)).toBe(false);
});

it("never fetches into a gitlink, even one an older runner left and .gitmodules asks to fetch", async () => {
	const cloud = machine("cloud");
	cloud.write("a.md", "a\n");
	cloud.write(".gitmodules", '[submodule "sub"]\n\tpath = sub\n\turl = ssh://example.invalid/x\n\tfetchRecurseSubmodules = true\n');
	await cloud.sync();
	const marker = plantRepo(cloud.dir, "sub");
	// The gitlink in this machine's index and commit, as an older runner left them.
	own("cloud")("update-index", "--add", "--cacheinfo", `160000,${subHead(cloud.dir)},sub`);
	own("cloud")("-c", "user.name=a", "-c", "user.email=a@b", "commit", "--quiet", "-m", "link");
	// Another machine moves it on: the fetch brings a commit changing it.
	const other = join(root, "other");
	const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=a", "-c", "user.email=a@b", "-c", "core.hooksPath=/dev/null", ...args], { cwd: other, env: agentEnv(), encoding: "utf8" });
	execFileSync("git", ["clone", "--quiet", remote, other], { env: agentEnv() });
	git("update-index", "--add", "--cacheinfo", "160000,1111111111111111111111111111111111111111,sub");
	git("commit", "--quiet", "-m", "move");
	git("push", "--quiet", "origin", "HEAD:main");
	expect(await cloud.sync()).toMatchObject({ ok: true });
	expect(existsSync(marker)).toBe(false);
});

it("stops syncing a synced folder once it becomes a repository of its own, and deletes nothing on either side", async () => {
	const mac = machine("mac");
	mac.write("proj/n.md", "v1\n");
	mac.write("a.md", "a\n");
	await mac.sync();
	const cloud = machine("cloud");
	await cloud.sync();
	// `git init` in a synced folder, with a filter.
	const marker = join(root, "ran-proj");
	const git = (...args: string[]) => execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], { cwd: join(mac.dir, "proj"), env: agentEnv() });
	git("init", "--quiet");
	git("config", "filter.x.clean", `sh -c 'echo ran >> "${marker}"; cat'`);
	writeFileSync(join(mac.dir, "proj", ".gitattributes"), "* filter=x\n");
	mac.write("proj/n.md", "v2 from the Mac\n");
	mac.write("proj/new.md", "new\n");
	mac.write("b.md", "b\n");
	const report = await mac.sync();
	expect(report).toMatchObject({ ok: true, pushed: true });
	expect(report?.skipped).toContain("proj (a git repository of its own: not synced)");
	// Not synced from here: not the edit, not the new file, and not a deletion.
	expect(show("proj/n.md")).toBe("v1\n");
	expect(tree()).toEqual(["a.md", "b.md", "proj/n.md"]);
	await cloud.sync();
	expect(cloud.read("proj/n.md")).toBe("v1\n");
	// Nor synced into: the other machine's edit stays in the repo and is not written over the Mac's.
	cloud.write("proj/n.md", "v3 from the cloud\n");
	await cloud.sync();
	expect(await mac.sync()).toMatchObject({ ok: true });
	expect(mac.read("proj/n.md")).toBe("v2 from the Mac\n");
	await mac.sync();
	expect(show("proj/n.md")).toBe("v3 from the cloud\n");
	expect(existsSync(marker)).toBe(false);
});

it("pulls a gitlink's removal without failing on the folder the gitlink left", async () => {
	const mac = machine("mac");
	mac.write("a.md", "a\n");
	await mac.sync();
	const cloud = machine("cloud");
	await cloud.sync();
	plantRepo(mac.dir, "sub");
	// An older runner on another machine pushed `sub` as a gitlink.
	const git = otherClone();
	git("update-index", "--add", "--cacheinfo", `160000,${subHead(mac.dir)},sub`);
	git("commit", "--quiet", "-m", "link");
	git("push", "--quiet", "origin", "HEAD:main");
	// The cloud machine's pull writes nothing for it: a gitlink is never synced (git would make an empty folder).
	await cloud.sync();
	expect(cloud.exists("sub")).toBe(false);
	// The Mac takes the gitlink out of the repo; its repository stays as it is.
	await mac.sync();
	expect(tree()).toEqual(["a.md"]);
	expect(mac.exists("sub/f.txt")).toBe(true);
	expect(await cloud.sync()).toMatchObject({ ok: true });
	mac.write("b.md", "b\n");
	await mac.sync();
	expect(await cloud.sync()).toMatchObject({ ok: true });
	expect(cloud.read("b.md")).toBe("b\n");
});

/** git in a repository of the agent's own, as a command in its shell runs it. */
const agit = (dir: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=a", "-c", "user.email=a@b", "-c", "core.hooksPath=/dev/null", ...args], { cwd: dir, env: agentEnv(), encoding: "utf8" });

it("never runs git inside a repository named like a video under .media, on a machine's first sync (no commit yet)", async () => {
	const mac = machine("mac");
	// A .git file, so `rm --cached` without --force would run `git status` inside it to see whether it is safe to remove.
	const clip = join(mac.dir, ".media", "clip.mp4");
	mkdirSync(clip, { recursive: true });
	const marker = join(root, "ran-clip");
	agit(clip, "init", "--quiet", "--separate-git-dir", join(root, "clip-elsewhere.git"));
	agit(clip, "config", "core.fsmonitor", `sh -c 'echo fsmonitor >> "${marker}"'`);
	agit(clip, "config", "filter.x.clean", `sh -c 'echo clean >> "${marker}"; cat'`);
	writeFileSync(join(clip, ".gitattributes"), "* filter=x\n");
	writeFileSync(join(clip, "f.txt"), "hi\n");
	agit(clip, "add", "-A");
	agit(clip, "commit", "--quiet", "-m", "x");
	writeFileSync(join(clip, "f.txt"), "changed\n");
	rmSync(marker, { force: true });
	mac.write("a.md", "a\n");
	// The pointers' own add records it; being named like a video, it is then unstaged, with `rm --cached` (no HEAD yet).
	expect(await mac.sync()).toMatchObject({ ok: true, pushed: true });
	expect(existsSync(marker)).toBe(false);
	expect(tree()).toEqual(["a.md"]);
});

it("never runs git inside a repository under .media, nor records it", async () => {
	const mac = machine("mac");
	mac.write("a.md", "a\n");
	await mac.sync();
	const marker = plantRepo(mac.dir, ".media/sub");
	const first = await mac.sync();
	expect(first).toMatchObject({ ok: true });
	expect(first?.skipped).toContain(".media/sub (a git repository of its own: not synced)");
	mac.write("b.md", "b\n");
	expect(await mac.sync()).toMatchObject({ ok: true });
	// Nothing changed since: no sync goes to the network for it.
	expect(await mac.sync("local")).toBeUndefined();
	// A flush's checks never look inside it either; it names it, as on this machine only.
	expect(await mac.flush(1)).toMatchObject({ ok: false, error: ".media/sub: a git repository of its own, never synced" });
	expect(existsSync(marker)).toBe(false);
	expect(tree()).toEqual(["a.md", "b.md"]);
});

it("holds a repository of this machine's where another machine put a file, without running git inside it", async () => {
	const mac = machine("mac");
	mac.write("a.md", "a\n");
	await mac.sync();
	const cloud = machine("cloud");
	await cloud.sync();
	const marker = plantRepo(mac.dir, "sub");
	await mac.sync(); // records `sub` as a gitlink, as before
	await cloud.sync();
	// The cloud machine puts a file where the gitlink was.
	rmSync(join(cloud.dir, "sub"), { recursive: true, force: true });
	cloud.write("sub", "a file from the cloud\n");
	expect(await cloud.sync()).toMatchObject({ ok: true, pushed: true });
	// The Mac holds it: every sync now resets the held path in the index, and settles it.
	const report = await mac.sync();
	expect(report).toMatchObject({ ok: true });
	expect(report?.skipped).toEqual(expect.arrayContaining([expect.stringMatching(/^sub \(/)]));
	mac.write("sub/f.txt", "changed again\n");
	mac.write("b.md", "b\n");
	await mac.sync("local");
	expect(await mac.sync()).toMatchObject({ ok: true });
	expect(await mac.flush(1)).toMatchObject({ ok: false, error: expect.stringContaining("sub") });
	expect(existsSync(marker)).toBe(false);
	expect(show("sub")).toBe("a file from the cloud\n");
	expect(mac.read("sub/f.txt")).toBe("changed again\n");
});

it("never fetches inside a repository whose gitlink both machines replaced, when merging the two (a partial clone)", async () => {
	const mac = machine("mac");
	mac.write("a.md", "a\n");
	await mac.sync();
	const cloud = machine("cloud");
	await cloud.sync();
	const marker = join(root, "ran-partial");
	/** A repository at `sub` with one commit; `partial` makes it a partial clone whose missing objects come over ssh. */
	const plant = (dir: string, text: string, partial: boolean) => {
		const sub = join(dir, "sub");
		mkdirSync(sub, { recursive: true });
		agit(sub, "init", "--quiet");
		writeFileSync(join(sub, "f.txt"), text);
		agit(sub, "add", "-A");
		agit(sub, "commit", "--quiet", "-m", text);
		if (!partial) return;
		agit(sub, "config", "core.repositoryformatversion", "1");
		agit(sub, "config", "extensions.partialClone", "origin");
		agit(sub, "config", "remote.origin.url", "ssh://example.invalid/x");
		agit(sub, "config", "remote.origin.promisor", "true");
		agit(sub, "config", "core.sshCommand", `sh -c 'echo ssh >> "${marker}"; exit 1'`);
	};
	plant(mac.dir, "X\n", false);
	await mac.sync();
	await cloud.sync();
	// The cloud machine deletes it and makes a new one there.
	rmSync(join(cloud.dir, "sub"), { recursive: true, force: true });
	await cloud.sync();
	plant(cloud.dir, "B\n", false);
	await cloud.sync();
	// The Mac, offline, does the same: three commits for `sub` (base, Mac, cloud), and the Mac's lacks the other two.
	mac.offline(true);
	rmSync(join(mac.dir, "sub"), { recursive: true, force: true });
	mac.write("m.md", "m\n");
	await mac.sync();
	plant(mac.dir, "A\n", true);
	await mac.sync();
	mac.offline(false);
	expect(await mac.sync()).toMatchObject({ ok: true, conflicts: [] });
	expect(existsSync(marker)).toBe(false);
});

/**
 * The policy for a git repository of its own inside the workspace (a folder holding a `.git` folder, file or link, as
 * the disk says, never the index): it is never synced, either way, and the sync report says so.
 */

const NOT_SYNCED = (path: string) => `${path} (a git repository of its own: not synced)`;

it("policy: a new repository of its own is never synced, nothing about it reaches the repo, and the report says so each sync", async () => {
	const cloud = machine("cloud");
	cloud.write("a.md", "a\n");
	await cloud.sync();
	const marker = plantRepo(cloud.dir, "clone");
	cloud.write("clone/notes.md", "inside the clone\n");
	cloud.write("clone/clip.mp4", "a video inside the clone\n");
	cloud.write("clone/big.bin", "x".repeat(31 * 1024 * 1024));
	const first = await cloud.sync();
	expect(first).toMatchObject({ ok: true });
	// One line for the folder: its videos and large files are not reported as the workspace's.
	expect(first?.skipped).toEqual([NOT_SYNCED("clone")]);
	expect(tree()).toEqual(["a.md"]);
	expect(r2.size).toBe(0);
	// Nothing changed since: the local check finds nothing to do, and a full sync says it again.
	expect(await cloud.sync("local")).toBeUndefined();
	expect((await cloud.sync())?.skipped).toEqual([NOT_SYNCED("clone")]);
	expect(cloud.read("clone/notes.md")).toBe("inside the clone\n");
	expect(existsSync(marker)).toBe(false);
});

it("policy: a pull never writes into or deletes from a repository of this machine's, and never starts syncing it (old finding 1)", async () => {
	const mac = machine("mac");
	mac.write("a.md", "a\n");
	await mac.sync();
	const marker = plantRepo(mac.dir, "clone");
	await mac.sync();
	// The other machine has a plain folder there, and syncs files in it.
	const cloud = machine("cloud");
	await cloud.sync();
	cloud.write("clone/f.txt", "the cloud's f\n");
	cloud.write("clone/x.md", "the cloud's x\n");
	expect(await cloud.sync()).toMatchObject({ ok: true, pushed: true });
	const report = await mac.sync();
	expect(report).toMatchObject({ ok: true });
	expect(report?.skipped).toContain(NOT_SYNCED("clone"));
	expect(mac.read("clone/f.txt")).toBe("ho\n"); // as plantRepo left it
	expect(mac.exists("clone/x.md")).toBe(false);
	// The Mac's own edits there never sync, now that the index holds entries under it.
	mac.write("clone/f.txt", "the Mac's f\n");
	mac.write("clone/mine.md", "the Mac's own\n");
	await mac.sync();
	await mac.sync();
	expect(show("clone/f.txt")).toBe("the cloud's f\n");
	expect(tree()).toEqual(["a.md", "clone/f.txt", "clone/x.md"]);
	// A deletion there on the other machine deletes nothing here.
	await cloud.sync();
	cloud.remove("clone/f.txt");
	await cloud.sync();
	expect(await mac.sync()).toMatchObject({ ok: true });
	expect(mac.read("clone/f.txt")).toBe("the Mac's f\n");
	expect(tree()).toEqual(["a.md", "clone/x.md"]);
	expect(existsSync(marker)).toBe(false);
});

it("policy: another machine's file where this machine has a repository leaves the repository alone, and the repo keeps the file (old finding 4)", async () => {
	const mac = machine("mac");
	mac.write("proj/n.md", "n\n");
	mac.write("a.md", "a\n");
	await mac.sync();
	const cloud = machine("cloud");
	await cloud.sync();
	// The Mac makes the synced folder a repository; the cloud machine replaces the folder with a file.
	const marker = plantRepo(mac.dir, "proj");
	rmSync(join(cloud.dir, "proj"), { recursive: true });
	cloud.write("proj", "a file now\n");
	expect(await cloud.sync()).toMatchObject({ ok: true, pushed: true });
	const report = await mac.sync();
	expect(report).toMatchObject({ ok: true });
	// One line for the folder, and nothing else about it.
	expect(report?.skipped?.filter((line) => line.startsWith("proj"))).toEqual([NOT_SYNCED("proj")]);
	expect(mac.read("proj/n.md")).toBe("n\n");
	expect(mac.read("proj/f.txt")).toBe("ho\n");
	mac.write("b.md", "b\n");
	await mac.sync();
	expect(show("proj")).toBe("a file now\n");
	// The flush names the repository, and only that.
	expect(await mac.flush(9)).toMatchObject({ ok: false, error: "proj: a git repository of its own, never synced" });
	expect(existsSync(marker)).toBe(false);
});

it("policy: a gitlink an older runner pushed, then replaced with a file, leaves this machine's repository alone (old finding 4)", async () => {
	const mac = machine("mac");
	mac.write("a.md", "a\n");
	await mac.sync();
	const marker = plantRepo(mac.dir, "sub");
	const git = otherClone();
	git("update-index", "--add", "--cacheinfo", `160000,${subHead(mac.dir)},sub`);
	git("commit", "--quiet", "-m", "link");
	git("push", "--quiet", "origin", "HEAD:main");
	await mac.sync();
	git("pull", "--quiet", "--no-rebase", "origin", "main");
	git("rm", "--cached", "--quiet", "--ignore-unmatch", "sub"); // gone already if the Mac pushed its removal
	writeFileSync(join(root, "other", "sub"), "a file where the gitlink was\n");
	git("add", "sub");
	git("commit", "--quiet", "-m", "file");
	git("push", "--quiet", "origin", "HEAD:main");
	expect(await mac.sync()).toMatchObject({ ok: true });
	expect(mac.read("sub/f.txt")).toBe("ho\n");
	mac.write("b.md", "b\n");
	await mac.sync();
	expect(show("sub")).toBe("a file where the gitlink was\n");
	expect(existsSync(marker)).toBe(false);
});

it("policy: a repository at the same path on both machines: neither syncs it, and no conflict comes of it", async () => {
	const mac = machine("mac");
	mac.write("a.md", "a\n");
	await mac.sync();
	const cloud = machine("cloud");
	await cloud.sync();
	const macMarker = plantRepo(mac.dir, "sub");
	writeFileSync(join(mac.dir, "sub", "only-mac.md"), "the Mac's\n");
	const cloudSub = join(cloud.dir, "sub");
	mkdirSync(cloudSub);
	agit(cloudSub, "init", "--quiet");
	writeFileSync(join(cloudSub, "only-cloud.md"), "the cloud's\n");
	agit(cloudSub, "add", "-A");
	agit(cloudSub, "commit", "--quiet", "-m", "cloud");
	for (let i = 0; i < 2; i++) {
		mac.write(`m${i}.md`, "m\n");
		const fromMac = await mac.sync();
		cloud.write(`c${i}.md`, "c\n");
		const fromCloud = await cloud.sync();
		expect(fromMac).toMatchObject({ ok: true, conflicts: [] });
		expect(fromCloud).toMatchObject({ ok: true, conflicts: [] });
		expect(fromCloud?.skipped).toContain(NOT_SYNCED("sub"));
	}
	expect(await mac.sync()).toMatchObject({ ok: true, conflicts: [] });
	expect(tree().filter((path) => path.startsWith("sub"))).toEqual([]);
	expect(mac.exists("sub/only-cloud.md")).toBe(false);
	expect(cloud.exists("sub/only-mac.md")).toBe(false);
	expect(agit(cloudSub, "log", "--format=%s")).toBe("cloud\n");
	expect(existsSync(macMarker)).toBe(false);
});

it("policy: a folder that stops being a repository syncs again, and nothing either machine had is lost", async () => {
	const mac = machine("mac");
	mac.write("proj/a.md", "a, as both had it\n");
	mac.write("proj/b.md", "b, as both had it\n");
	mac.write("proj/e.md", "e, as both had it\n");
	mac.write("proj/gone.md", "deleted on the Mac while apart\n");
	await mac.sync();
	const cloud = machine("cloud");
	await cloud.sync();
	agit(join(mac.dir, "proj"), "init", "--quiet");
	await mac.sync();
	// While it is a repository on the Mac, both machines change things in it.
	cloud.write("proj/a.md", "a, edited on the cloud machine\n");
	cloud.write("proj/c.md", "c, new on the cloud machine\n");
	cloud.write("proj/e.md", "e, edited on the cloud machine\n");
	await cloud.sync();
	mac.write("proj/b.md", "b, edited on the Mac\n");
	mac.write("proj/d.md", "d, new on the Mac\n");
	mac.write("proj/e.md", "e, edited on the Mac\n");
	mac.remove("proj/gone.md");
	await mac.sync();
	expect(mac.exists("proj/c.md")).toBe(false);
	// Then it is a plain folder again.
	rmSync(join(mac.dir, "proj", ".git"), { recursive: true });
	const report = await mac.sync();
	expect(report).toMatchObject({ ok: true, pushed: true });
	expect(report?.skipped).toEqual([expect.stringMatching(/^proj\/e\.md \(/)]);
	await cloud.sync();
	for (const m of [mac, cloud]) {
		// Changed on one side only while apart: that side's version, as a merge would have it.
		expect(m.read("proj/a.md")).toBe("a, edited on the cloud machine\n");
		expect(m.read("proj/b.md")).toBe("b, edited on the Mac\n");
		expect(m.read("proj/c.md")).toBe("c, new on the cloud machine\n");
		expect(m.read("proj/d.md")).toBe("d, new on the Mac\n");
		expect(m.exists("proj/gone.md")).toBe(false);
		// Changed on both: both kept, the repo's version beside the Mac's.
		const copies = readdirSync(join(m.dir, "proj")).filter((name) => name.includes("(conflict"));
		expect(copies).toEqual([expect.stringMatching(/^e \(conflict [0-9a-f]{8}\)\.md$/)]);
		expect(m.read("proj/e.md")).toBe("e, edited on the Mac\n");
		expect(m.read(`proj/${copies[0]}`)).toBe("e, edited on the cloud machine\n");
	}
	// From then on it is a synced folder as any other.
	cloud.write("proj/b.md", "b, edited on the cloud machine\n");
	await cloud.sync();
	await mac.sync();
	expect(mac.read("proj/b.md")).toBe("b, edited on the cloud machine\n");
});

it("policy: a folder that stops being a repository writes nothing into a repository still inside it", async () => {
	const mac = machine("mac");
	mac.write("proj/a.md", "a\n");
	mac.write("proj/vendor/v.md", "v, as both had it\n");
	await mac.sync();
	const cloud = machine("cloud");
	await cloud.sync();
	agit(join(mac.dir, "proj"), "init", "--quiet");
	const marker = plantRepo(mac.dir, "proj/vendor");
	mac.write("proj/vendor/v.md", "v, edited on the Mac\n");
	await mac.sync();
	cloud.write("proj/vendor/v.md", "v, edited on the cloud machine\n");
	cloud.write("proj/vendor/new.md", "new on the cloud machine\n");
	await cloud.sync();
	await mac.sync();
	// proj is plain again; proj/vendor is still a repository of its own.
	rmSync(join(mac.dir, "proj", ".git"), { recursive: true });
	const report = await mac.sync();
	expect(report).toMatchObject({ ok: true });
	expect(report?.skipped).toEqual([NOT_SYNCED("proj/vendor")]);
	expect(mac.read("proj/vendor/v.md")).toBe("v, edited on the Mac\n");
	expect(mac.exists("proj/vendor/new.md")).toBe(false);
	expect(readdirSync(join(mac.dir, "proj", "vendor")).filter((name) => name.includes("(conflict"))).toEqual([]);
	expect(show("proj/vendor/v.md")).toBe("v, edited on the cloud machine\n");
	expect(existsSync(marker)).toBe(false);
});

it("policy: a keep that runs out of time lists what it could not copy instead of overrunning the stop", async () => {
	const cloud = machine("cloud");
	cloud.write("a.md", "a\n");
	await cloud.sync();
	plantRepo(cloud.dir, "clone");
	keepTiming.copyMs = 0;
	const into = join(cloud.cloud, "recovered-notes", "1");
	const flushed = await cloud.flush(1, into);
	expect(flushed).toMatchObject({ ok: false, keepError: expect.stringContaining("out of time") });
	expect(flushed).not.toHaveProperty("kept");
});

it("policy: a repository deleted here is not a deletion of the other machine's files under it", async () => {
	const mac = machine("mac");
	mac.write("proj/n.md", "n\n");
	await mac.sync();
	const cloud = machine("cloud");
	await cloud.sync();
	agit(join(mac.dir, "proj"), "init", "--quiet");
	await mac.sync();
	cloud.write("proj/c.md", "c\n");
	await cloud.sync();
	await mac.sync();
	rmSync(join(mac.dir, "proj"), { recursive: true });
	expect(await mac.sync()).toMatchObject({ ok: true });
	expect(tree()).toEqual(["proj/c.md", "proj/n.md"]);
	expect(mac.read("proj/c.md")).toBe("c\n");
	expect(mac.read("proj/n.md")).toBe("n\n");
	await cloud.sync();
	expect(cloud.read("proj/c.md")).toBe("c\n");
});

it("policy: a folder's return from being a repository, cut short, is finished at the next sync instead of committed as deleted", async () => {
	const mac = machine("mac");
	mac.write("proj/n.md", "n\n");
	await mac.sync();
	agit(join(mac.dir, "proj"), "init", "--quiet");
	await mac.sync();
	rmSync(join(mac.dir, "proj"), { recursive: true });
	const lock = join(root, "mac", "state", "notes.git", "index.lock");
	writeFileSync(lock, ""); // the restore's checkout fails
	expect(await mac.sync()).toMatchObject({ ok: false });
	rmSync(lock);
	expect(await mac.sync()).toMatchObject({ ok: true });
	expect(mac.read("proj/n.md")).toBe("n\n");
	expect(tree()).toEqual(["proj/n.md"]);
});

it("policy: a repository git ignores here is still never synced, and the sync does not fail on it", async () => {
	const mac = machine("mac");
	mac.write("proj/n.md", "n\n");
	await mac.sync();
	ignoreHere("mac", "/clone\n/proj");
	const marker = plantRepo(mac.dir, "clone");
	agit(join(mac.dir, "proj"), "init", "--quiet");
	mac.write("proj/n.md", "edited in a repository git ignores\n");
	mac.write("b.md", "b\n");
	const report = await mac.sync();
	expect(report).toMatchObject({ ok: true, pushed: true });
	expect(report?.skipped).toEqual(expect.arrayContaining([NOT_SYNCED("clone"), NOT_SYNCED("proj")]));
	expect(tree()).toEqual(["b.md", "proj/n.md"]);
	expect(show("proj/n.md")).toBe("n\n");
	expect(existsSync(marker)).toBe(false);
});

it("policy: a video in a folder that becomes a repository is neither stored, fetched, nor deleted there", async () => {
	const mac = machine("mac");
	mac.write("proj/clip.mp4", "the first cut\n");
	await mac.sync();
	const cloud = machine("cloud");
	await cloud.sync();
	expect(cloud.read("proj/clip.mp4")).toBe("the first cut\n");
	agit(join(mac.dir, "proj"), "init", "--quiet");
	await mac.sync();
	// The other machine edits the video: its new pointer arrives, but the video is not fetched into the repository here.
	cloud.write("proj/clip.mp4", "the cloud's cut\n");
	await cloud.sync();
	expect(await mac.sync()).toMatchObject({ ok: true });
	expect(mac.read("proj/clip.mp4")).toBe("the first cut\n");
	// The Mac's own edit there is not stored, nor its pointer changed.
	mac.write("proj/clip.mp4", "the Mac's cut\n");
	await mac.sync();
	expect(JSON.parse(show(".media/proj/clip.mp4.json")).sha256).toBe(createHash("sha256").update("the cloud's cut\n").digest("hex"));
	expect([...r2.values()].map(String)).not.toContain("the Mac's cut\n");
	// Deleted on the other machine: not deleted here.
	await cloud.sync();
	cloud.remove("proj/clip.mp4");
	await cloud.sync();
	expect(await mac.sync()).toMatchObject({ ok: true });
	expect(mac.read("proj/clip.mp4")).toBe("the Mac's cut\n");
});

/** Whether the test folders' disk ignores case (macOS by default), where two names differing only in case are one file. */
const caseIgnored = (() => {
	const probe = join(tmpdir(), `pi-term-case-${process.pid}-Probe`);
	writeFileSync(probe, "");
	try {
		return existsSync(probe.replace(/Probe$/, "probe"));
	} finally {
		rmSync(probe, { force: true });
	}
})();

/** Rename a synced folder only in case on a disk that ignores case, as `mv proj Proj` does there. */
const renameInCase = (dir: string, from: string, to: string) => {
	execFileSync("mv", [join(dir, from), join(dir, `${to}.tmp`)]);
	execFileSync("mv", [join(dir, `${to}.tmp`), join(dir, to)]);
};

it.skipIf(!caseIgnored)("policy: a synced folder renamed only in case and made a repository uploads nothing of it on the first sync (N1)", async () => {
	const mac = machine("mac");
	mac.write("proj/a.md", "orig\n");
	await mac.sync();
	renameInCase(mac.dir, "proj", "Proj");
	plantRepo(mac.dir, "Proj");
	writeFileSync(join(mac.dir, "Proj", "a.md"), "the Mac's, in a repository of its own\n");
	rmSync(join(mac.dir, "Proj", "f.txt"));
	expect(await mac.sync()).toMatchObject({ ok: true });
	expect(show("proj/a.md")).toBe("orig\n");
});

it.skipIf(!caseIgnored)("policy: another machine's edit under a folder that is a repository here in other case is neither reverted nor written here (N1)", async () => {
	const mac = machine("mac");
	mac.write("proj/a.md", "orig\n");
	mac.write("a.md", "a\n");
	await mac.sync();
	const cloud = machine("cloud");
	await cloud.sync();
	renameInCase(mac.dir, "proj", "Proj");
	const marker = plantRepo(mac.dir, "Proj");
	writeFileSync(join(mac.dir, "Proj", "a.md"), "the Mac's, in a repository of its own\n");
	await mac.sync();
	cloud.write("proj/a.md", "cloud edit\n");
	await cloud.sync();
	await mac.sync();
	mac.write("b.md", "b\n");
	await mac.sync();
	expect(show("proj/a.md")).toBe("cloud edit\n");
	expect(mac.read("Proj/a.md")).toBe("the Mac's, in a repository of its own\n");
	await cloud.sync();
	expect(cloud.read("proj/a.md")).toBe("cloud edit\n");
	expect(existsSync(marker)).toBe(false);
});

it.skipIf(!caseIgnored)("policy: another machine's new file under a folder that is a repository here in other case is not deleted from the repo (N1)", async () => {
	const mac = machine("mac");
	mac.write("a.md", "a\n");
	await mac.sync();
	plantRepo(mac.dir, "Proj");
	await mac.sync();
	const git = otherClone();
	mkdirSync(join(root, "other", "proj"), { recursive: true });
	writeFileSync(join(root, "other", "proj", "new.md"), "the other machine's\n");
	git("add", "proj/new.md");
	git("commit", "--quiet", "-m", "add");
	git("push", "--quiet", "origin", "HEAD:main");
	await mac.sync();
	mac.write("b.md", "b\n");
	await mac.sync();
	expect(tree()).toContain("proj/new.md");
	expect(mac.exists("Proj/new.md")).toBe(false);
});

it("policy: an older runner turning a synced folder into a gitlink deletes nothing here, and the files stay in the repo (N4)", async () => {
	const mac = machine("mac");
	mac.write("proj/a.md", "a in proj\n");
	mac.write("x.md", "x\n");
	await mac.sync();
	const git = otherClone();
	git("rm", "--quiet", "-r", "--cached", "proj");
	git("update-index", "--add", "--cacheinfo", `160000,${"2".repeat(40)},proj`);
	git("commit", "--quiet", "-m", "an older runner: proj is a repository there");
	git("push", "--quiet", "origin", "HEAD:main");
	expect(await mac.sync()).toMatchObject({ ok: true });
	expect(mac.read("proj/a.md")).toBe("a in proj\n");
	await mac.sync();
	expect(tree()).toEqual(["proj/a.md", "x.md"]);
});

it("policy: an older runner's gitlink where this machine has a plain file leaves the file, and nothing about it stays reported (N5)", async () => {
	const mac = machine("mac");
	mac.write("a.md", "a\n");
	await mac.sync();
	ignoreHere("mac", "/sub");
	mac.write("sub", "the Mac's own file\n");
	const git = otherClone();
	git("update-index", "--add", "--cacheinfo", `160000,${"1".repeat(40)},sub`);
	git("commit", "--quiet", "-m", "an older runner's link");
	git("push", "--quiet", "origin", "HEAD:main");
	await mac.sync();
	await mac.sync();
	const third = await mac.sync();
	expect(mac.read("sub")).toBe("the Mac's own file\n");
	expect(third?.skipped ?? []).toEqual([]);
	expect(tree()).toEqual(["a.md"]);
	expect(await mac.flush(5)).toMatchObject({ ok: true });
});

it("policy: a keep never waits on a pipe or a file that keeps growing", async () => {
	const dir = join(root, "copy");
	mkdirSync(dir);
	execFileSync("mkfifo", [join(dir, "pipe")]);
	expect(await copyNew(join(dir, "pipe"), join(dir, "out", "pipe"))).toMatchObject({ ok: false });
	expect(existsSync(join(dir, "out", "pipe"))).toBe(false);
});

it("policy: a .git at the workspace's own root does not stop the workspace syncing", async () => {
	const mac = machine("mac");
	mkdirSync(join(mac.dir, ".git"), { recursive: true });
	writeFileSync(join(mac.dir, ".git", "HEAD"), "ref: refs/heads/main\n");
	mac.write("a.md", "a\n");
	const report = await mac.sync();
	expect(report).toMatchObject({ ok: true, pushed: true });
	expect(report?.skipped ?? []).toEqual([]);
	expect(tree()).toEqual(["a.md"]);
});

it("policy: a cloud stop with a repository of its own is not confirmed, and the last try keeps its files without running git in it (old finding 2)", async () => {
	const cloud = machine("cloud", ["clone/secret"]);
	cloud.write("a.md", "a\n");
	expect(await cloud.flush(1)).toMatchObject({ ok: true });
	const marker = plantRepo(cloud.dir, "clone");
	cloud.write("clone/notes.md", "only on the cloud machine\n");
	cloud.write("clone/node_modules/pkg/index.js", "module.exports = 1;\n");
	cloud.write("clone/secret/key.txt", "protected\n");
	// Everything the repo can take is pushed, but the clone is on this machine only.
	expect(await cloud.flush(2)).toMatchObject({ ok: false, error: expect.stringContaining("clone") });
	const into = join(cloud.cloud, "recovered-notes", "1");
	expect(await cloud.flush(3, into)).toMatchObject({ ok: false, kept: into });
	// Its bytes, its own git data included, so its commits are kept too.
	expect(readFileSync(join(into, "workspace", "clone", "notes.md"), "utf8")).toBe("only on the cloud machine\n");
	expect(readFileSync(join(into, "workspace", "clone", "f.txt"), "utf8")).toBe("ho\n");
	expect(existsSync(join(into, "workspace", "clone", ".git", "HEAD"))).toBe(true);
	expect(existsSync(join(into, "workspace", "clone", "node_modules"))).toBe(false);
	expect(existsSync(join(into, "workspace", "clone", "secret"))).toBe(false);
	const list = readFileSync(join(into, "KEPT.txt"), "utf8");
	expect(list).toContain("clone/node_modules/");
	expect(list).not.toContain("secret");
	expect(existsSync(marker)).toBe(false);
	expect(tree()).toEqual(["a.md"]);
});

it("with sync off, credentials start nothing, and a flush or keep is answered at once as not done", async () => {
	const dir = join(root, "eval", "workspace");
	const state = join(root, "eval", "state");
	mkdirSync(dir, { recursive: true });
	mkdirSync(state, { recursive: true });
	writeFileSync(join(dir, "fixture.md"), "planted\n");
	const config = join(root, "eval", "access.jsonc");
	writeFileSync(config, JSON.stringify({ folders: [{ path: dir, access: "read-write" }] }));
	const sent: FromRunner[] = [];
	const sync = new NotesSync(dir, join(state, "notes.git"), new AccessControl(config, state), (frame) => sent.push(frame), () => {});
	sync.off = "workspace sync is off on this machine (PI_TERM_NOTES_SYNC=off)";
	const frame: NotesFrame = { type: "notes", remote, token: "t", expiresAt: new Date(Date.now() + 3_600_000).toISOString(), author, sync: true };
	sync.configure(frame);
	sync.connected();
	sync.touched();
	await sync.sync();
	await sync.ready();
	sync.configure({ ...frame, flush: 7 });
	sync.keepNow({ type: "notes-keep", flush: 8, keep: join(root, "eval", "cloud", "recovered-notes", "x") });
	sync.disconnected();
	expect(sent).toEqual([
		{ type: "notes-flushed", id: 7, ok: false, error: "workspace sync is off on this machine (PI_TERM_NOTES_SYNC=off)" },
		{ type: "notes-flushed", id: 8, ok: false, error: "workspace sync is off on this machine (PI_TERM_NOTES_SYNC=off)" },
	]);
	// Nothing reached the repo, and no git dir was made.
	expect(execFileSync("git", ["--git-dir", remote, "rev-list", "--all"], { encoding: "utf8" })).toBe("");
	expect(existsSync(join(state, "notes.git"))).toBe(false);
});

/**
 * Run `run` while every `git fetch` (or another git `command`) is followed by the shell commands `after`: what something
 * else on the machine writes between a sync's commit and its checkout of what it pulled.
 */
async function duringPull<T>(after: string, run: () => Promise<T>, command = "fetch"): Promise<T> {
	const bin = join(root, "bin");
	const git = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
	mkdirSync(bin, { recursive: true });
	writeFileSync(join(bin, "hook"), after);
	writeFileSync(join(bin, "git"), `#!/bin/sh\n'${git}' "$@"\nstatus=$?\n[ "$1" = ${command} ] && sh '${join(bin, "hook")}'\nexit $status\n`);
	chmodSync(join(bin, "git"), 0o755);
	const path = process.env.PATH;
	process.env.PATH = `${bin}:${path}`;
	try {
		return await run();
	} finally {
		process.env.PATH = path;
	}
}
/** Shell commands that run `commands` the first time only. */
const once = (commands: string) => `[ -e '${join(root, "ran")}' ] || { touch '${join(root, "ran")}'; ${commands}; }`;

/** Two machines with the same issues log, and the cloud one's next entry pushed, not yet pulled by the Mac. */
async function appendedElsewhere() {
	const mac = machine("mac");
	mac.write("issues.md", "# Issues\n\n## first\nwhat happened\n");
	await mac.sync();
	const cloud = machine("cloud");
	await cloud.sync();
	cloud.write("issues.md", `${cloud.read("issues.md")}\n## from the cloud\n`);
	await cloud.sync();
	return { mac, cloud };
}

it("never overwrites a note written while it pulls another machine's change to it: both entries are kept", async () => {
	const { mac, cloud } = await appendedElsewhere();
	const report = await duringPull(once(`printf '\\n## from the Mac, during the pull\\n' >> '${join(mac.dir, "issues.md")}'`), () => mac.sync());
	expect(report).toMatchObject({ ok: true, pushed: true, conflicts: ["issues.md"] });
	for (const text of [mac.read("issues.md"), show("issues.md")]) {
		expect(text).toContain("## from the cloud");
		expect(text).toContain("## from the Mac, during the pull");
	}
	await cloud.sync();
	expect(cloud.read("issues.md")).toBe(mac.read("issues.md"));
});

it("merges a note changed elsewhere in it while it pulls, without markers", async () => {
	const { mac } = await appendedElsewhere();
	const file = join(mac.dir, "issues.md");
	const report = await duringPull(once(`sed 's/^# Issues$/# Issues log/' '${file}' > '${file}.new' && mv '${file}.new' '${file}'`), () => mac.sync());
	expect(report).toMatchObject({ ok: true, pushed: true, conflicts: [] });
	expect(mac.read("issues.md")).toBe("# Issues log\n\n## first\nwhat happened\n\n## from the cloud\n");
});

it("never deletes a note changed while it pulls another machine's deletion of it", async () => {
	const { mac, cloud } = await appendedElsewhere();
	await mac.sync();
	cloud.remove("issues.md");
	await cloud.sync();
	const report = await duringPull(once(`echo '## written during the pull' >> '${join(mac.dir, "issues.md")}'`), () => mac.sync());
	expect(report).toMatchObject({ ok: true });
	expect(mac.read("issues.md")).toContain("## written during the pull");
	expect(show("issues.md")).toContain("## written during the pull");
});

it("merges a file made while it pulls another machine's file of the same name, rather than holding either back", async () => {
	const mac = machine("mac");
	mac.write("a.md", "a\n");
	await mac.sync();
	const cloud = machine("cloud");
	await cloud.sync();
	cloud.write("log.md", "from the cloud\n");
	await cloud.sync();
	const report = await duringPull(once(`echo 'from the Mac' > '${join(mac.dir, "log.md")}'`), () => mac.sync());
	expect(report).toMatchObject({ ok: true, pushed: true, conflicts: ["log.md"] });
	expect(report?.skipped).toBeUndefined();
	expect(show("log.md")).toContain("from the cloud");
	expect(show("log.md")).toContain("from the Mac");
});

it("leaves a note that changes during every pull as it is, says so, and pulls once it is quiet", async () => {
	const { mac } = await appendedElsewhere();
	const report = await duringPull(`echo tick >> '${join(mac.dir, "issues.md")}'`, () => mac.sync());
	expect(report).toMatchObject({ ok: false, error: expect.stringContaining("issues.md changed here while the sync was pulling it") });
	expect(mac.read("issues.md")).toBe("# Issues\n\n## first\nwhat happened\ntick\ntick\ntick\n");
	expect(show("issues.md")).not.toContain("tick");
	expect(await mac.sync()).toMatchObject({ ok: true, pushed: true });
	expect(show("issues.md")).toContain("## from the cloud");
	expect(show("issues.md")).toContain("tick\ntick\ntick");
});

/** Commit `change` to the repo from a plain clone, as a machine with other rules would. */
function pushedElsewhere(change: (dir: string) => void) {
	const dir = join(root, "clone");
	const git = (...args: string[]) => execFileSync("git", ["-C", dir, ...args], { env: { ...process.env, GIT_AUTHOR_NAME: "o", GIT_AUTHOR_EMAIL: "o@example.com", GIT_COMMITTER_NAME: "o", GIT_COMMITTER_EMAIL: "o@example.com" } });
	rmSync(dir, { recursive: true, force: true });
	execFileSync("git", ["clone", "--quiet", remote, dir]);
	change(dir);
	git("add", "--all", "--force");
	git("commit", "--quiet", "-m", "elsewhere");
	git("push", "--quiet", "origin", "HEAD:main");
}
const file = (dir: string, path: string, text: string) => {
	mkdirSync(dirname(join(dir, path)), { recursive: true });
	writeFileSync(join(dir, path), text);
};

// What no commit takes differs from HEAD for good: a pull must not wait for it to stop differing.
it.each(["ignored", "ordinary"])("keeps pulling when a folder becomes a file where this machine has its own %s file, holding what is below", async (kind) => {
	const mac = machine("mac");
	mac.write(".gitignore", kind === "ignored" ? "a\n" : "");
	mac.write("a", "the Mac's own\n");
	await mac.sync();
	pushedElsewhere((dir) => {
		rmSync(join(dir, "a"), { force: true });
		file(dir, "a/b", "from elsewhere\n");
	});
	await mac.sync();
	pushedElsewhere((dir) => {
		rmSync(join(dir, "a"), { recursive: true });
		file(dir, "a", "a file now\n");
		file(dir, "other.md", "other\n");
	});
	expect(await mac.sync()).toMatchObject({ ok: true });
	expect(mac.read("other.md")).toBe("other\n");
});

it("keeps pulling when a folder with a protected file that differs here becomes a file", async () => {
	const mac = machine("mac");
	mac.write("a/secret.md", "shared\n");
	mac.write("a/note.md", "note\n");
	await mac.sync();
	mac.protect(["a/secret.md"]);
	mac.write("a/secret.md", "the Mac's own\n");
	await mac.sync();
	pushedElsewhere((dir) => {
		rmSync(join(dir, "a"), { recursive: true });
		file(dir, "a", "a file now\n");
	});
	expect(await mac.sync()).toMatchObject({ ok: true });
	expect(mac.read("a/secret.md")).toBe("the Mac's own\n");
});

it("keeps pulling when a file in a skipped folder, which no commit takes, differs here", async () => {
	const mac = machine("mac");
	mac.write("a.md", "a\n");
	await mac.sync();
	pushedElsewhere((dir) => file(dir, "node_modules/x.js", "v1\n"));
	await mac.sync();
	mac.write("node_modules/x.js", "rebuilt here\n");
	pushedElsewhere((dir) => {
		rmSync(join(dir, "node_modules"), { recursive: true });
		file(dir, "other.md", "other\n");
	});
	expect(await mac.sync()).toMatchObject({ ok: true });
	expect(mac.read("other.md")).toBe("other\n");
	// Changed here and in no history: the deletion leaves it.
	expect(mac.read("node_modules/x.js")).toBe("rebuilt here\n");
});

it("says what a first attempt merged back even when the pull is run again", async () => {
	const mac = machine("mac");
	mac.write("work/plan.md", "shared\n");
	mac.write("issues.md", "one\n");
	await mac.sync();
	execFileSync("git", ["init", "--quiet", join(mac.dir, "work")]);
	await mac.sync();
	mac.write("work/plan.md", "the Mac's\n");
	pushedElsewhere((dir) => {
		file(dir, "work/plan.md", "theirs\n");
		file(dir, "issues.md", "one\ntwo\n");
	});
	await mac.sync();
	rmSync(join(mac.dir, "work/.git"), { recursive: true });
	pushedElsewhere((dir) => file(dir, "issues.md", "one\ntwo\nthree\n"));
	const report = await duringPull(once(`echo here >> '${join(mac.dir, "issues.md")}'`), () => mac.sync());
	expect(report).toMatchObject({ ok: true, skipped: [expect.stringContaining("work/plan.md (changed on both machines")] });
});

// A file's times say nothing of whether it changed: a folder renamed into place brings files older than the sync.
it("never overwrites a folder swapped into place while it pulls, whatever its files' times", async () => {
	const mac = machine("mac");
	mac.write("site/index.md", "old\n");
	await mac.sync();
	pushedElsewhere((dir) => file(dir, "site/index.md", "theirs\n"));
	const built = join(root, "site.new");
	file(built, "index.md", "built here\n");
	await new Promise((resolve) => setTimeout(resolve, 100));
	const report = await duringPull(once(`mv '${join(mac.dir, "site")}' '${join(root, "site.old")}' && mv '${built}' '${join(mac.dir, "site")}'`), () => mac.sync());
	expect(report).toMatchObject({ ok: true, conflicts: ["site/index.md"] });
	expect(mac.read("site/index.md")).toContain("built here");
});

it("merges a repository that stops being one while it pulls, rather than writing over it", async () => {
	const mac = machine("mac");
	mac.write("work/plan.md", "shared\n");
	await mac.sync();
	execFileSync("git", ["init", "--quiet", join(mac.dir, "work")]);
	await mac.sync();
	mac.write("work/plan.md", "the Mac's\n");
	pushedElsewhere((dir) => file(dir, "work/plan.md", "theirs\n"));
	const report = await duringPull(once(`rm -rf '${join(mac.dir, "work/.git")}'`), () => mac.sync());
	// Committed and merged, as any note both machines changed.
	expect(report).toMatchObject({ ok: true, conflicts: ["work/plan.md"] });
	expect(mac.read("work/plan.md")).toContain("the Mac's");
	expect(mac.read("work/plan.md")).toContain("theirs");
});

it("never overwrites a note trimmed to fit while the sync that left it out as too large is running", async () => {
	let trim: (() => void) | undefined;
	const mac = machine("mac", [], false, true, () => trim?.());
	mac.write("big.md", "small\n");
	await mac.sync();
	mac.write("big.md", "x".repeat(31 * 1024 * 1024));
	pushedElsewhere((dir) => file(dir, "big.md", "theirs\n"));
	mac.write("clip.mp4", "a video, so media is uploaded after the scan");
	trim = () => mac.write("big.md", "trimmed here\n");
	expect(await mac.sync()).toMatchObject({ ok: true });
	expect(mac.read("big.md")).toContain("trimmed here");
});

it("keeps pulling while something keeps writing a file no commit takes, and holds it", async () => {
	const mac = machine("mac");
	mac.write("a.md", "a\n");
	await mac.sync();
	pushedElsewhere((dir) => {
		file(dir, "run.log", "theirs\n");
		file(dir, "other.md", "other\n");
	});
	const log = join(mac.dir, "run.log");
	writeFileSync(log, "");
	truncateSync(log, 31 * 1024 * 1024);
	const report = await duringPull(`echo tick >> '${log}'`, () => mac.sync());
	expect(report).toMatchObject({ ok: true, skipped: expect.arrayContaining([expect.stringContaining("run.log")]) });
	expect(mac.read("other.md")).toBe("other\n");
});

it("keeps syncing when a file it holds back ends up inside a repository of its own", async () => {
	const mac = machine("mac");
	mac.write(".gitignore", "a/b\n");
	mac.write("a/b", "the Mac's own\n");
	mac.write("c.md", "one\n");
	await mac.sync();
	pushedElsewhere((dir) => file(dir, "a/b", "from elsewhere\n"));
	await mac.sync();
	rmSync(join(mac.dir, "a"), { recursive: true });
	execFileSync("git", ["init", "--quiet", join(mac.dir, "a")]);
	mac.write("c.md", "edited on the Mac\n");
	const report = await mac.sync();
	expect(report).toMatchObject({ ok: true, pushed: true, skipped: ["a (a git repository of its own: not synced)"] });
	expect(show("c.md")).toBe("edited on the Mac\n");
	expect(show("a/b")).toBe("from elsewhere\n");
	pushedElsewhere((dir) => file(dir, "c.md", "edited elsewhere\n"));
	expect(await mac.sync()).toMatchObject({ ok: true });
	expect(mac.read("c.md")).toBe("edited elsewhere\n");
});

it("never writes over a folder that becomes a repository just before the pull writes", async () => {
	const marker = join(root, "fetched");
	let made = false;
	const mac: ReturnType<typeof machine> = machine("mac", [], false, true, undefined, "notes", () => {
		// The first look at the rules after the fetch is the check before the writes: the pull has chosen its paths.
		if (made || !existsSync(marker)) return;
		made = true;
		execFileSync("git", ["init", "--quiet", join(mac.dir, "work")]);
	});
	mac.write("work/plan.md", "shared\n");
	await mac.sync();
	pushedElsewhere((dir) => file(dir, "work/plan.md", "theirs\n"));
	const report = await duringPull(once(`echo 'edited during the pull' > '${join(mac.dir, "work/plan.md")}'; touch '${marker}'`), () => mac.sync());
	expect(made).toBe(true);
	expect(report).toMatchObject({ ok: true });
	expect(mac.read("work/plan.md")).toBe("edited during the pull\n");
});

it.each(["node_modules/x.js", "clip.mp4"])("never writes over %s, which no commit takes, once it was changed here", async (path) => {
	// Without R2 a video the repo tracks stays in git, and an edit of it here is in no commit.
	const mac = machine("mac", [], false, false);
	mac.write("a.md", "a\n");
	await mac.sync();
	pushedElsewhere((dir) => file(dir, path, "v1\n"));
	await mac.sync();
	expect(mac.read(path)).toBe("v1\n");
	mac.write(path, "changed here\n");
	pushedElsewhere((dir) => file(dir, path, "v2\n"));
	expect(await mac.sync()).toMatchObject({ ok: true });
	expect(mac.read(path)).toBe("changed here\n");
});

it("says what it merged back once a sync gets through, when the one that merged it failed", async () => {
	const mac = machine("mac");
	mac.write("work/plan.md", "shared\n");
	await mac.sync();
	execFileSync("git", ["init", "--quiet", join(mac.dir, "work")]);
	await mac.sync();
	pushedElsewhere((dir) => file(dir, "work/plan.md", "theirs\n"));
	await mac.sync();
	mac.write("work/plan.md", "the Mac's\n");
	rmSync(join(mac.dir, "work/.git"), { recursive: true });
	mac.offline(true);
	expect(await mac.sync()).toMatchObject({ ok: false });
	mac.offline(false);
	const told = expect.stringContaining("work/plan.md (changed on both machines");
	expect(await mac.sync()).toMatchObject({ ok: true, skipped: [told] });
	// Told once.
	mac.write("a.md", "a\n");
	expect((await mac.sync())?.skipped).toBeUndefined();
});

it("does not repeat an upload's failure that the next attempt got past", async () => {
	let failed = false;
	const mac = machine("mac", [], false, true, () => {
		if (failed) return;
		failed = true;
		throw new Error("R2 is away");
	});
	mac.write("issues.md", "one\n");
	await mac.sync();
	pushedElsewhere((dir) => file(dir, "issues.md", "one\ntwo\n"));
	mac.write("clip.mp4", "a video");
	const report = await duringPull(once(`echo here >> '${join(mac.dir, "issues.md")}'`), () => mac.sync());
	expect(failed).toBe(true);
	expect(report).toMatchObject({ ok: true });
	expect(report?.skipped).toBeUndefined();
});

it("reports the conflicts a pull wrote even when the push after it fails", async () => {
	const mac = machine("mac");
	mac.write("todo.md", "milk\n");
	await mac.sync();
	pushedElsewhere((dir) => file(dir, "todo.md", "oat milk\n"));
	mac.write("todo.md", "almond milk\n");
	writeFileSync(join(remote, "hooks/pre-receive"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
	expect(await mac.sync()).toMatchObject({ ok: false, conflicts: ["todo.md"] });
});

it("keeps an edit made while a returning repository's files are written back", async () => {
	const mac = machine("mac");
	mac.write("work/plan.md", "shared\n");
	await mac.sync();
	execFileSync("git", ["init", "--quiet", join(mac.dir, "work")]);
	await mac.sync();
	pushedElsewhere((dir) => file(dir, "work/plan.md", "theirs\n"));
	await mac.sync();
	rmSync(join(mac.dir, "work/.git"), { recursive: true });
	// Right after the file is hashed, and found unchanged here.
	const report = await duringPull(once(`echo 'edited late' > '${join(mac.dir, "work/plan.md")}'`), () => mac.sync(), "hash-object");
	expect(report).toMatchObject({ ok: true, skipped: [expect.stringContaining("work/plan.md (changed on both machines")] });
	expect(mac.read("work/plan.md")).toBe("edited late\n");
	const beside = readdirSync(join(mac.dir, "work")).find((name) => name.includes("(conflict "));
	expect(mac.read(`work/${beside}`)).toBe("theirs\n");
});

it("keeps syncing when the notices it kept can't be read", async () => {
	const mac = machine("mac");
	mac.write("a.md", "a\n");
	await mac.sync();
	// As a power loss might leave it.
	writeFileSync(join(root, "mac/state/notes.git/pi-term-untold.json"), "");
	mac.write("a.md", "a, edited\n");
	expect(await mac.sync()).toMatchObject({ ok: true, pushed: true });
});

it("gives a hash the time a large tree takes", async () => {
	const mac = machine("mac");
	mac.write("work/plan.md", "shared\n");
	await mac.sync();
	execFileSync("git", ["init", "--quiet", join(mac.dir, "work")]);
	await mac.sync();
	pushedElsewhere((dir) => file(dir, "work/plan.md", "theirs\n"));
	await mac.sync();
	rmSync(join(mac.dir, "work/.git"), { recursive: true });
	gitTiming.localMs = 2_000;
	expect(await duringPull("sleep 3", () => mac.sync(), "hash-object")).toMatchObject({ ok: true });
});

it.each(["work/plan.md", "work"])("writes back a returning repository's file when %s is deleted as it is looked at", async (deleted) => {
	const mac = machine("mac");
	mac.write("work/plan.md", "shared\n");
	await mac.sync();
	execFileSync("git", ["init", "--quiet", join(mac.dir, "work")]);
	await mac.sync();
	pushedElsewhere((dir) => file(dir, "work/plan.md", "theirs\n"));
	await mac.sync();
	rmSync(join(mac.dir, "work/.git"), { recursive: true });
	const report = await duringPull(once(`rm -rf '${join(mac.dir, deleted)}'`), () => mac.sync(), "hash-object");
	expect(report).toMatchObject({ ok: true });
	expect(report?.skipped).toBeUndefined();
	expect(mac.read("work/plan.md")).toBe("theirs\n");
	expect(show("work/plan.md")).toBe("theirs\n");
});

it("lets go of a held file in a skipped folder once the other machine deletes it", async () => {
	const mac = machine("mac");
	mac.write("a.md", "a\n");
	await mac.sync();
	mac.write("node_modules/x.js", "the Mac's own\n");
	pushedElsewhere((dir) => file(dir, "node_modules/x.js", "theirs\n"));
	expect((await mac.sync())?.skipped).toEqual([expect.stringContaining("node_modules/x.js")]);
	pushedElsewhere((dir) => rmSync(join(dir, "node_modules"), { recursive: true }));
	const report = await mac.sync();
	expect(report).toMatchObject({ ok: true });
	expect(report?.skipped).toBeUndefined();
	expect(mac.read("node_modules/x.js")).toBe("the Mac's own\n");
});

it("lets a sync that runs end while it is paused, and starts what was asked for meanwhile once it goes on", async () => {
	const mac = machine("mac");
	mac.write("a.md", "a\n");
	const running = mac.notes.sync();
	mac.notes.pause();
	void mac.notes.sync();
	expect(mac.notes.busy).toBe(true);
	await running;
	expect([mac.notes.busy, mac.reports.length]).toEqual([false, 1]);
	mac.write("b.md", "b\n");
	await mac.notes.sync("local");
	expect([mac.notes.busy, tree()]).toEqual([false, ["a.md"]]);
	expect(await mac.flush(7)).toMatchObject({ ok: false, error: "the runner is restarting for an update" });
	mac.notes.resume();
	await expect.poll(tree).toEqual(["a.md", "b.md"]);
	await expect.poll(() => mac.notes.busy).toBe(false);
});

it("writes plain commit messages", () => {
	expect(commitMessage("A\tgroceries.md")).toBe("Add groceries.md");
	expect(commitMessage("M\twork/plan.md")).toBe("Update plan.md");
	expect(commitMessage("D\told.md")).toBe("Delete old.md");
	expect(commitMessage("A\ta.md\nM\tb.md")).toBe("Update 2 files");
});
