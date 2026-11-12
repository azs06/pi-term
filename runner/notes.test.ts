import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, truncateSync, utimesSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { FromRunner, NotesFlushed, NotesFrame, NotesReport } from "../src/runner/protocol.ts";
import { AccessControl } from "./access.ts";
import { downloadFile, hashFile, readPointerFiles } from "./media-files.ts";
import { type MediaFiles, type MediaRemote, MediaSync } from "./media.ts";
import { commitMessage, NotesSync } from "./notes.ts";

let root: string;
let remote: string;
/** The fake R2 behind every machine's media: blobs by SHA-256. */
let r2: Map<string, Buffer>;

const author = { name: "Test User", email: "test@example.com" };

beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "pi-term-notes-"));
	remote = join(root, "remote.git");
	r2 = new Map();
	execFileSync("git", ["init", "--quiet", "--bare", "--initial-branch=main", remote]);
});

afterEach(async () => {
	await rm(root, { recursive: true, force: true });
});

/** One machine: its notes folder (granted read-write, minus `deny`), its protected git dir, and the reports it sent. */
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
	};
	return { remote, files };
}

function machine(name: string, deny: string[] = [], readOnly = false, withMedia = true, onUpload?: () => void, folder = "notes") {
	const reports: NotesReport[] = [];
	const flushed: NotesFlushed[] = [];
	const dir = join(root, name, folder);
	const state = join(root, name, "state");
	mkdirSync(state, { recursive: true });
	const config = join(root, name, "access.jsonc");
	writeFileSync(config, JSON.stringify({ folders: [{ path: dir, access: "read-write" }], deny: deny.map((path) => join(dir, path)) }));
	const control = new AccessControl(config, state);
	// The test folders are in the temp dir, which is always writable; a read-only grant is simulated.
	const access = readOnly ? { policy: () => control.policy(), check: (path: string, mode: "read" | "write") => (mode === "write" ? `${path} is read-only` : undefined) } : control;
	const { remote: mediaRemote, files } = fakeMedia(onUpload);
	const media = withMedia ? new MediaSync(dir, join(state, "notes-media.json"), files, mediaRemote, (path, mode) => access.check(path, mode)) : undefined;
	const sync = new NotesSync(dir, join(state, "notes.git"), access, (frame: FromRunner) => {
		if (frame.type === "notes-report") reports.push(frame);
		if (frame.type === "notes-flushed") flushed.push(frame);
	}, () => {}, media);
	const frame: NotesFrame = { type: "notes", remote, token: "art_v2_secret?token", expiresAt: new Date(Date.now() + 3_600_000).toISOString(), author, sync: false };
	sync.configure(frame);
	return {
		dir,
		media,
		reports,
		/** Cut this machine off from the repo (a remote that isn't there), or back. */
		offline: (on: boolean) => sync.configure({ ...frame, remote: on ? join(root, "nowhere.git") : remote }),
		/** Ask for a flush, as the agent does before the cloud machine is stopped, and wait for the answer. */
		flush: async (id: number) => {
			sync.configure({ ...frame, sync: true, flush: id });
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
		protect: (paths: string[]) => writeFileSync(config, JSON.stringify({ folders: [{ path: dir, access: "read-write" }], deny: paths.map((path) => join(dir, path)) })),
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

it("keeps a video that appears during a sync out of the repo, and anything too large under .media", async () => {
	let mac: ReturnType<typeof machine>;
	mac = machine("mac", [], false, true, () => mac.write("late.mp4", "late video\n"));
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

it("restores a missing folder from the repo instead of deleting every file", async () => {
	const mac = machine("mac");
	mac.write("a.md", "a\n");
	mac.write("clip.mp4", "video\n");
	await mac.sync();
	rmSync(mac.dir, { recursive: true, force: true });
	expect(await mac.sync()).toMatchObject({ ok: true, pushed: false });
	expect(tree()).toEqual([".media/clip.mp4.json", "a.md"]);
	expect(mac.read("a.md")).toBe("a\n");
	expect(mac.read("clip.mp4")).toBe("video\n");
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

it("answers a flush only once every local note is pushed", async () => {
	const cloud = machine("cloud");
	cloud.write("a.md", "written in the cloud\n");
	expect(await cloud.flush(1)).toEqual({ type: "notes-flushed", id: 1, ok: true });
	expect(show("a.md")).toBe("written in the cloud\n");

	execFileSync("rm", ["-rf", remote]);
	cloud.write("b.md", "not pushed\n");
	expect(await cloud.flush(2)).toMatchObject({ id: 2, ok: false, error: expect.stringContaining("git fetch") });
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
		// A full sync (which records the gitlink, as always), the local check after a write, and another full sync.
		expect(await cloud.sync()).toMatchObject({ ok: true });
		cloud.write("sub/f.txt", "changed again\n");
		cloud.write("b.md", "b\n");
		await cloud.sync("local");
		expect(await cloud.sync()).toMatchObject({ ok: true });
		expect(existsSync(marker)).toBe(false);
		// Its files stay out of the repo, and as they are.
		expect(tree()).toEqual(["a.md", "b.md", "sub"]);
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
	expect(tree()).toEqual(["a.md", "b.md", "sub"]);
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
	expect(tree()).toEqual(["a.md", "b.md", "sub"]);
});

it("syncs a gitlink whose .gitmodules entry has unstaged changes, without running git inside it", async () => {
	const cloud = machine("cloud");
	cloud.write("a.md", "a\n");
	cloud.write(".gitmodules", '[submodule "sub"]\n\tpath = sub\n\turl = ./sub\n\tignore = none\n');
	await cloud.sync();
	const marker = plantRepo(cloud.dir, "sub");
	own("cloud")("update-index", "--add", "--cacheinfo", `160000,${subHead(cloud.dir)},sub`);
	writeFileSync(join(cloud.dir, ".gitmodules"), `${readFileSync(join(cloud.dir, ".gitmodules"), "utf8")}# changed\n`);
	expect(await cloud.sync()).toMatchObject({ ok: true, pushed: true });
	expect(show(".gitmodules")).toContain("# changed");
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

it("keeps syncing notes the repo tracks in a folder that later becomes a repository of its own, without running git inside it", async () => {
	const mac = machine("mac");
	mac.write("proj/n.md", "v1\n");
	mac.write("a.md", "a\n");
	await mac.sync();
	const cloud = machine("cloud");
	await cloud.sync();
	// `git init` in a synced folder, with a filter: git takes the folder for a plain one (its files are in the index).
	const marker = join(root, "ran-proj");
	const git = (...args: string[]) => execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], { cwd: join(mac.dir, "proj"), env: agentEnv() });
	git("init", "--quiet");
	git("config", "filter.x.clean", `sh -c 'echo ran >> "${marker}"; cat'`);
	mac.write("proj/n.md", "v2 from the Mac\n");
	mac.write("proj/new.md", "new\n");
	expect(await mac.sync()).toMatchObject({ ok: true, pushed: true });
	expect(show("proj/n.md")).toBe("v2 from the Mac\n");
	expect(show("proj/new.md")).toBe("new\n");
	expect(tree()).not.toContainEqual(expect.stringMatching(/^proj\/\.git(\/|$)/));
	await cloud.sync();
	cloud.write("proj/n.md", "v3 from the cloud\n");
	await cloud.sync();
	expect(await mac.sync()).toMatchObject({ ok: true });
	expect(mac.read("proj/n.md")).toBe("v3 from the cloud\n");
	expect(existsSync(marker)).toBe(false);
});

it("pulls a gitlink's removal without failing on the folder the gitlink left", async () => {
	const mac = machine("mac");
	mac.write("a.md", "a\n");
	await mac.sync();
	const cloud = machine("cloud");
	await cloud.sync();
	plantRepo(mac.dir, "sub");
	await mac.sync();
	// The cloud machine's pull makes `sub` an empty folder, as git does for a gitlink.
	await cloud.sync();
	expect(cloud.exists("sub")).toBe(true);
	// The repository is deleted on the Mac: its gitlink leaves the repo.
	rmSync(join(mac.dir, "sub"), { recursive: true });
	await mac.sync();
	expect(tree()).toEqual(["a.md"]);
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

it("never runs git inside a repository under .media: not at the pointers' add, nor at a flush's pointer check", async () => {
	const mac = machine("mac");
	mac.write("a.md", "a\n");
	await mac.sync();
	const marker = plantRepo(mac.dir, ".media/sub");
	expect(await mac.sync()).toMatchObject({ ok: true });
	mac.write("b.md", "b\n");
	expect(await mac.sync()).toMatchObject({ ok: true });
	expect(await mac.flush(1)).toMatchObject({ ok: true });
	expect(existsSync(marker)).toBe(false);
	expect(tree()).toEqual([".media/sub", "a.md", "b.md"]);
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
	expect(await mac.sync()).toMatchObject({ ok: true, conflicts: ["sub"] });
	expect(existsSync(marker)).toBe(false);
});

it("writes plain commit messages", () => {
	expect(commitMessage("A\tgroceries.md")).toBe("Add groceries.md");
	expect(commitMessage("M\twork/plan.md")).toBe("Update plan.md");
	expect(commitMessage("D\told.md")).toBe("Delete old.md");
	expect(commitMessage("A\ta.md\nM\tb.md")).toBe("Update 2 files");
});
