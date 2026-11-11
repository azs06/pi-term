import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, truncateSync, utimesSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { type AddressInfo, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { FromRunner, NotesFlushed, NotesFrame, NotesReport } from "../src/runner/protocol.ts";
import { AccessControl } from "./access.ts";
import { copyNew, downloadFile, hashFile, readPointerFiles } from "./media-files.ts";
import { type MediaFiles, type MediaRemote, MediaSync } from "./media.ts";
import { commitMessage, gitTiming, keepTiming, NotesSync, treeBytes } from "./notes.ts";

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
		copy: async (from, to) => {
			const result = await copyNew(from, to);
			if (!result.ok) throw result.error;
		},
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
	// ~/cloud's stand-in: where a failed last flush keeps what was not pushed.
	const cloud = join(root, name, "cloud");
	const folders = [
		{ path: dir, access: "read-write" },
		{ path: cloud, access: "read-write" },
	];
	writeFileSync(config, JSON.stringify({ folders, deny: deny.map((path) => join(dir, path)) }));
	const control = new AccessControl(config, state);
	// The test folders are in the temp dir, which is always writable; a read-only grant is simulated.
	const access = readOnly ? { policy: () => control.policy(), check: (path: string, mode: "read" | "write") => (mode === "write" ? `${path} is read-only` : undefined) } : control;
	const { remote: mediaRemote, files } = fakeMedia(onUpload);
	const media = withMedia ? new MediaSync(dir, join(state, "notes-media.json"), files, mediaRemote, (path, mode) => access.check(path, mode)) : undefined;
	const sync = new NotesSync(dir, join(state, "notes.git"), access, (frame: FromRunner) => {
		if (frame.type === "notes-report") reports.push(frame);
		if (frame.type === "notes-flushed") flushed.push(frame);
	}, () => {}, media, files, join(cloud, "recovered-notes"));
	let frame: NotesFrame = { type: "notes", remote, token: "art_v2_secret?token", expiresAt: new Date(Date.now() + 3_600_000).toISOString(), author, sync: false };
	sync.configure(frame);
	return {
		dir,
		media,
		cloud,
		reports,
		/** Ask for a flush, as the agent does before the cloud machine is stopped (the last with `keep`), and wait for the answer. */
		flush: async (id: number, keep?: string) => {
			sync.configure({ ...frame, sync: true, flush: id, ...(keep !== undefined && { keep }) });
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

it("answers a flush only once every local note is pushed", async () => {
	const cloud = machine("cloud");
	cloud.write("a.md", "written in the cloud\n");
	expect(await cloud.flush(1)).toEqual({ type: "notes-flushed", id: 1, ok: true });
	expect(show("a.md")).toBe("written in the cloud\n");

	execFileSync("rm", ["-rf", remote]);
	cloud.write("b.md", "not pushed\n");
	expect(await cloud.flush(2)).toMatchObject({ id: 2, ok: false, error: expect.stringContaining("git fetch") });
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

/** The test process's environment without git's own variables, as a command in the agent's shell has it. */
const agentEnv = () => Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));

/**
 * What a command in the agent's shell can do in the workspace: make a folder a repository of its own (a .git folder,
 * or a .git file pointing elsewhere) whose config runs a clean filter, a script of the agent's, on any file git compares
 * there. Returns the marker that filter writes, outside the workspace, if git ever runs it as the runner.
 */
function plantFilterRepo(dir: string, folder: string, gitFile = false): string {
	const marker = join(root, `ran-${folder.replaceAll("/", "-")}`);
	const sub = join(dir, folder);
	mkdirSync(sub, { recursive: true });
	const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=a", "-c", "user.email=a@b", "-c", "core.hooksPath=/dev/null", ...args], { cwd: sub, env: { ...agentEnv(), GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z", GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z" } });
	git("init", "--quiet", ...(gitFile ? ["--separate-git-dir", join(root, `${folder.replaceAll("/", "-")}-elsewhere.git`)] : []));
	git("config", "filter.x.clean", `sh -c 'echo ran >> "${marker}"; cat'`);
	writeFileSync(join(sub, ".gitattributes"), "* filter=x\n");
	writeFileSync(join(sub, "f.txt"), "hi\n");
	git("add", "-A");
	git("commit", "--quiet", "-m", "sub");
	// Changed since, so a status inside it compares content (and runs the filter).
	writeFileSync(join(sub, "f.txt"), "changed\n");
	rmSync(marker, { force: true }); // the agent's own runs above don't count
	expect(existsSync(join(sub, ".git"))).toBe(true);
	return marker;
}

/**
 * The commit a planted `sub` is at: a gitlink naming it is one git takes for in step, so it looks inside for changes
 * (one naming any other commit counts as changed without looking, which would hide the hole these tests are about).
 */
const subHead = (dir: string) => execFileSync("git", ["rev-parse", "HEAD"], { cwd: join(dir, "sub"), env: agentEnv(), encoding: "utf8" }).trim();

for (const gitFile of [false, true]) {
	it(`never runs git inside a folder that is a repository of its own (${gitFile ? "a .git file" : "a .git folder"}): its config could run anything as the runner`, async () => {
		const cloud = machine("cloud");
		cloud.write("a.md", "a\n");
		expect(await cloud.sync()).toMatchObject({ ok: true, pushed: true });
		const marker = plantFilterRepo(cloud.dir, "sub", gitFile);
		// A full sync, the local check after a write (hasChanges), and another full sync.
		const report = await cloud.sync();
		cloud.write("sub/f.txt", "changed again\n");
		await cloud.sync("local");
		await cloud.sync();
		expect(existsSync(marker)).toBe(false);
		// It is left out, and said so.
		expect(report).toMatchObject({ ok: true });
		expect(report?.skipped).toContainEqual("sub (a git repository of its own: not synced)");
		expect(tree()).toEqual(["a.md"]);
		// A failed last flush's keep.
		execFileSync("rm", ["-rf", remote]);
		cloud.write("b.md", "b\n");
		const into = join(cloud.cloud, "recovered-notes", "1");
		expect(await cloud.flush(1, into)).toMatchObject({ ok: false, kept: into, keptFiles: 1 });
		expect(existsSync(join(into, "workspace", "sub"))).toBe(false);
		expect(existsSync(marker)).toBe(false);
	});
}

it("drops a gitlink already in the index or the repo (an older runner's, another machine's) without looking inside it", async () => {
	const cloud = machine("cloud");
	cloud.write("a.md", "a\n");
	await cloud.sync();
	const marker = plantFilterRepo(cloud.dir, "sub");
	// Another machine committed `sub` as a gitlink, as a runner before this rule did.
	const other = join(root, "other");
	const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=a", "-c", "user.email=a@b", "-c", "core.hooksPath=/dev/null", ...args], { cwd: other, env: agentEnv(), encoding: "utf8" });
	execFileSync("git", ["clone", "--quiet", remote, other], { env: agentEnv() });
	git("update-index", "--add", "--cacheinfo", `160000,${subHead(cloud.dir)},sub`);
	git("commit", "--quiet", "-m", "link");
	git("push", "--quiet", "origin", "HEAD:main");
	expect(tree()).toEqual(["a.md", "sub"]);
	expect(await cloud.sync()).toMatchObject({ ok: true });
	cloud.write("sub/f.txt", "changed again\n");
	await cloud.sync("local");
	await cloud.sync();
	expect(existsSync(marker)).toBe(false);
	// Taken out of the repo by the next commit.
	expect(tree()).toEqual(["a.md"]);

	// One put in this machine's own index (an older runner's sync recorded it) goes the same way.
	const own = (...args: string[]) => execFileSync("git", args, { env: { ...agentEnv(), GIT_DIR: join(root, "cloud", "state", "notes.git"), GIT_WORK_TREE: cloud.dir }, encoding: "utf8" });
	own("update-index", "--add", "--cacheinfo", `160000,${subHead(cloud.dir)},sub`);
	cloud.write("sub/f.txt", "and again\n");
	cloud.write("c.md", "c\n");
	await cloud.sync("local");
	expect(await cloud.sync()).toMatchObject({ ok: true });
	expect(existsSync(marker)).toBe(false);
	expect(tree()).toEqual(["a.md", "c.md"]);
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

/** Make `folder` (already holding notes) a repository of its own with a clean filter, as a command of the agent's could. */
function initFilterRepo(folder: string): string {
	const marker = join(root, "ran-tracked");
	const git = (...args: string[]) => execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], { cwd: folder, env: agentEnv() });
	git("init", "--quiet");
	git("config", "filter.x.clean", `sh -c 'echo ran >> "${marker}"; cat'`);
	writeFileSync(join(folder, ".gitattributes"), "* filter=x\n");
	return marker;
}

it("keeps syncing notes the repo tracks in a folder that later becomes a repository of its own, without running git inside it", async () => {
	const cloud = machine("cloud");
	cloud.write("proj/n.md", "v1\n");
	cloud.write("a.md", "a\n");
	expect(await cloud.sync()).toMatchObject({ ok: true, pushed: true });
	const marker = initFilterRepo(join(cloud.dir, "proj"));
	cloud.write("proj/n.md", "v2 edited on the cloud machine\n");
	cloud.write("proj/new.md", "new\n");
	const report = await cloud.sync();
	expect(report).toMatchObject({ ok: true, pushed: true });
	expect(report?.skipped ?? []).not.toContainEqual(expect.stringContaining("proj"));
	expect(show("proj/n.md")).toBe("v2 edited on the cloud machine\n");
	expect(show("proj/new.md")).toBe("new\n");
	expect(tree()).not.toContainEqual(expect.stringMatching(/^proj\/\.git(\/|$)/));
	// Everything is pushed, so a flush says so.
	expect(await cloud.flush(1)).toMatchObject({ ok: true });
	// A later edit is kept by a failed last flush, never answered "nothing to keep".
	execFileSync("rm", ["-rf", remote]);
	cloud.write("proj/n.md", "v3 not pushed\n");
	const into = join(cloud.cloud, "recovered-notes", "1");
	expect(await cloud.flush(2, into)).toMatchObject({ ok: false, kept: into });
	expect(readFileSync(join(into, "workspace", "proj", "n.md"), "utf8")).toBe("v3 not pushed\n");
	expect(existsSync(marker)).toBe(false);
});

it("a pull never overwrites a local edit left out of the commit, on the other machine either", async () => {
	const mac = machine("mac");
	mac.write("proj/n.md", "v1\n");
	mac.write("big.md", "small\n");
	await mac.sync();
	const cloud = machine("cloud");
	await cloud.sync();
	// The Mac runs `git init` in a synced folder and edits a note there: it syncs as before, and merges with the cloud's.
	initFilterRepo(join(mac.dir, "proj"));
	mac.write("proj/n.md", "MAC EDIT\n");
	await mac.sync();
	cloud.write("proj/n.md", "cloud edit\n");
	await cloud.sync();
	expect(await mac.sync()).toMatchObject({ ok: true });
	expect(mac.read("proj/n.md")).toContain("MAC EDIT");

	// A note grown too large for the repo is left out; the cloud's edit to it is not written over the Mac's.
	writeFileSync(join(mac.dir, "big.md"), Buffer.alloc(31 * 1024 * 1024, 120));
	cloud.write("big.md", "cloud's small edit\n");
	await cloud.sync();
	const report = await mac.sync();
	expect(report?.skipped).toContainEqual(expect.stringContaining("big.md (changed here and left out of the repo"));
	expect(readFileSync(join(mac.dir, "big.md")).length).toBe(31 * 1024 * 1024);

	// A repository of its own the repo never tracked is left out; a note the cloud adds there is not written over the Mac's.
	plantFilterRepo(mac.dir, "clone");
	mac.write("clone/x.md", "the Mac's own\n");
	await mac.sync();
	cloud.write("clone/x.md", "the cloud's\n");
	cloud.write("clone/only-cloud.md", "arrives\n");
	await cloud.sync();
	const again = await mac.sync();
	expect(again?.skipped).toContainEqual(expect.stringContaining("clone/x.md (changed here and left out of the repo"));
	expect(mac.read("clone/x.md")).toBe("the Mac's own\n");
	// What the Mac lacks there is written as any other note.
	expect(mac.read("clone/only-cloud.md")).toBe("arrives\n");
});

it("never runs git inside a repository that appears between the scan and the add, with a gitlink already in the index", async () => {
	const cloud = machine("cloud");
	cloud.write("a.md", "a\n");
	await cloud.sync();
	// An older runner's sync left `sub` as a gitlink in this machine's index, at the commit the folder will be at (the
	// same planting elsewhere makes the same commit).
	plantFilterRepo(join(root, "twin"), "sub");
	const own = (...args: string[]) => execFileSync("git", args, { env: { ...agentEnv(), GIT_DIR: join(root, "cloud", "state", "notes.git"), GIT_WORK_TREE: cloud.dir }, encoding: "utf8" });
	const twin = subHead(join(root, "twin"));
	own("update-index", "--add", "--cacheinfo", `160000,${twin},sub`);
	rmSync(join(root, "twin"), { recursive: true });
	// The folder appears after the scan, before the `add` (the media step runs in between).
	let marker = "";
	const prepare = cloud.media!.prepare.bind(cloud.media);
	cloud.media!.prepare = async (scan) => {
		if (marker === "") marker = plantFilterRepo(cloud.dir, "sub");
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

it("drops a gitlink whose .gitmodules entry has unstaged changes, instead of failing every sync", async () => {
	const cloud = machine("cloud");
	cloud.write("a.md", "a\n");
	cloud.write(".gitmodules", '[submodule "sub"]\n\tpath = sub\n\turl = ./sub\n');
	await cloud.sync();
	const marker = plantFilterRepo(cloud.dir, "sub");
	const own = (...args: string[]) => execFileSync("git", args, { env: { ...agentEnv(), GIT_DIR: join(root, "cloud", "state", "notes.git"), GIT_WORK_TREE: cloud.dir }, encoding: "utf8" });
	own("update-index", "--add", "--cacheinfo", `160000,${subHead(cloud.dir)},sub`);
	writeFileSync(join(cloud.dir, ".gitmodules"), `${readFileSync(join(cloud.dir, ".gitmodules"), "utf8")}# changed\n`);
	expect(await cloud.sync()).toMatchObject({ ok: true, pushed: true });
	expect(own("ls-files", "--stage")).not.toContain("160000");
	expect(show(".gitmodules")).toContain("# changed");
	expect(existsSync(marker)).toBe(false);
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

it("writes plain commit messages", () => {
	expect(commitMessage("A\tgroceries.md")).toBe("Add groceries.md");
	expect(commitMessage("M\twork/plan.md")).toBe("Update plan.md");
	expect(commitMessage("D\told.md")).toBe("Delete old.md");
	expect(commitMessage("A\ta.md\nM\tb.md")).toBe("Update 2 files");
});
