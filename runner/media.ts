import { type Dirent, lstatSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { join, posix, relative, sep } from "node:path";
import { decode, encode, type ResultFrame } from "../src/runner/protocol.ts";
import type { HelperMethod } from "./confined-files.ts";
import type { Destination, HashedFile, PointerFile } from "./media-files.ts";

/**
 * Videos in the notes folder never go into the notes repo (an Artifacts repo, which refuses files over 32 MB and
 * keeps every version forever): they are stored in R2 (src/notes/media.ts), and the repo gets a small pointer instead,
 * `.media/<path>.json` holding the video's SHA-256 and size. Pointers travel with the notes, so a video added, changed,
 * moved, or deleted on one machine follows on the others, and the notes history still names every version.
 *
 * Each machine records what it last had in step with the pointers (`notes-media.json` in the runner's state folder),
 * since a pointer without its video is otherwise ambiguous: deleted here, or not yet downloaded? Only a confirmed
 * absence counts as a deletion: a video that is protected, or in a folder that could not be read, is left alone, and
 * so is one whose pointer is unreadable (a merge conflict, or the agent's edit).
 *
 * A video edited on two machines at once leaves its pointer with both sides between conflict markers. Every machine
 * resolves it the same way, so their answers agree: the version with the smaller hash keeps the name, and the other is
 * kept beside it as `<name> (conflict <hash>).<ext>`. Nothing is lost.
 *
 * Other files git should not carry are skipped and reported, uploaded nowhere: package caches and build output
 * (`node_modules`, `.npm`, ...), and any other file over MAX_NOTE_BYTES. A folder that is a git repository of its own
 * is never synced at all (runner/notes.ts): its videos are neither stored, fetched nor deleted (repoAt).
 *
 * File contents, pointers included, are read and written by the confined file helper (runner/media-files.ts): the notes
 * folder is the agent's, so a symlink there must not lead the runner outside it. Pointers are the agent's to edit too,
 * so each is checked before it names a download: a valid hash, a video's name, and a path inside the notes folder the
 * agent may write. A bad pointer or a failed transfer is reported for that file and never stops the notes sync.
 */

export const POINTERS = ".media";
const POINTER_SUFFIX = ".json";
/** Larger files are skipped: Artifacts refuses blobs over 32 MB. */
export const MAX_NOTE_BYTES = 30 * 1024 * 1024;
export const VIDEO_EXTENSIONS = new Set(["mp4", "m4v", "mov", "webm", "mkv", "avi", "wmv", "flv", "mpg", "mpeg", "3gp", "ogv", "mts", "m2ts"]);
/** Folders of generated files, never notes: skipped wherever they appear. */
export const SKIPPED_DIRS = new Set(["node_modules", ".npm", ".npmcache", ".wrangler", ".venv", "__pycache__", ".next", ".turbo", ".git"]);
const SHA256 = /^[0-9a-f]{64}$/;

export function isVideo(path: string): boolean {
	const name = path.split("/").at(-1) ?? "";
	return name.includes(".") && VIDEO_EXTENSIONS.has(name.split(".").at(-1)!.toLowerCase());
}

/**
 * Pathspecs that always leave out of `git add`: the skipped folders, and every video (by name, so one created after a
 * scan is left out too). The pointers folder is staged on its own, with force (NotesSync).
 */
export const ALWAYS_EXCLUDED = [
	...[...SKIPPED_DIRS].map((name) => `:(top,exclude,glob)**/${name}/**`),
	...[...VIDEO_EXTENSIONS].map((extension) => `:(top,exclude,glob,icase)**/*.${extension}`),
];

type Pointer = { readonly sha256: string; readonly size: number };
type Recorded = Pointer & { readonly mtimeMs: number };
type Local = { readonly size: number; readonly mtimeMs: number };

/** The R2 side, through the Worker (src/notes/media.ts). */
export type MediaRemote = {
	put(sha256: string, size: number): Promise<{ exists: true } | { token: string; url: string; partSize: number }>;
	/** Stores the upload under its hash once the Worker has checked the bytes match it; throws otherwise. */
	finish(token: string, sha256: string, size: number, parts: number): Promise<void>;
	get(sha256: string): Promise<{ url: string; size: number }>;
};

/** The file side, confined (runner/media-files.ts). Paths are absolute. */
export type MediaFiles = {
	hash(path: string): Promise<HashedFile>;
	upload(path: string, url: string, partSize: number): Promise<{ size: number; parts: number }>;
	download(url: string, path: string, expected: Pointer, destination: Destination): Promise<void>;
	pointerFiles(root: string): Promise<PointerFile[]>;
	write(path: string, text: string): Promise<void>;
	remove(path: string): Promise<void>;
	/** Copy a regular file to a new path (runner/notes.ts `keep`). */
	copy(from: string, to: string): Promise<void>;
};

/** What a scan of the notes folder found. Paths are relative to it, with `/`. */
export type Scan = {
	readonly videos: ReadonlyMap<string, Local>;
	/** Files left out of git and uploaded nowhere, with why. */
	readonly skipped: readonly string[];
	/** Pathspecs leaving out what `git add` should not take: ALWAYS_EXCLUDED, and the oversized files found. */
	readonly excludes: readonly string[];
	/** Folders that are git repositories of their own (repoAt), not walked: NotesSync never syncs them. */
	readonly nested: readonly string[];
};

/** The pointers folder, read: what each video's pointer says, and what could not be used. Keys are video paths. */
export type Pointers = {
	readonly valid: Map<string, Pointer>;
	/** Pointers left with both sides of a merge between conflict markers. */
	readonly conflicted: Map<string, Pointer[]>;
	/** Every video with a pointer file of any kind: it is not deleted, whatever the file says. */
	readonly present: Set<string>;
	/** Pointer files not to commit (unusable), relative to the notes folder. */
	readonly unusable: Set<string>;
	readonly problems: string[];
};

/** How a folder that is a git repository of its own is reported: one line for the folder, nothing for what is in it. */
export const NESTED_REPO = "a git repository of its own: not synced";

/** Whether `folder` holds a `.git` entry (a folder, a file pointing elsewhere, or a link), as the disk says. */
function holdsRepo(folder: string): boolean {
	try {
		return lstatSync(join(folder, ".git"), { throwIfNoEntry: false }) !== undefined;
	} catch {
		return false; // not a folder
	}
}

/**
 * The folder at or above `path` (absolute, inside `dir`) that is a git repository of its own, relative to `dir` with
 * `/`; none if there is none. `dir` itself never counts: a `.git` at the workspace's root is not a repository in it.
 * Read from the disk each time, never from the index, so what another machine committed there changes nothing.
 */
export function repoAt(dir: string, path: string): string | undefined {
	const rel = relative(dir, path);
	if (rel === "" || rel.startsWith("..")) return undefined;
	const parts = rel.split(sep);
	for (let i = 1; i <= parts.length; i++) {
		if (holdsRepo(join(dir, ...parts.slice(0, i)))) return parts.slice(0, i).join("/");
	}
	return undefined;
}

/** Walk the notes folder without following symlinks, leaving out `excluded` (absolute: the protected paths). */
export async function scanNotes(dir: string, excluded: readonly string[]): Promise<Scan> {
	const videos = new Map<string, Local>();
	const skipped: string[] = [];
	const excludes: string[] = [];
	const nested: string[] = [];
	// The pointers folder holds no notes, but a repository of its own can be made there too: found, never walked.
	const repos = async (folder: string): Promise<void> => {
		let entries: Dirent[];
		try {
			entries = await readdir(folder, { withFileTypes: true });
		} catch {
			return;
		}
		for (const entry of entries) {
			if (!entry.isDirectory()) continue;
			const path = join(folder, entry.name);
			if (excluded.some((root) => path === root || path.startsWith(`${root}${sep}`))) continue;
			if (holdsRepo(path)) nested.push(relative(dir, path).split(sep).join("/"));
			else await repos(path);
		}
	};
	const walk = async (folder: string): Promise<void> => {
		let entries: Dirent[];
		try {
			entries = await readdir(folder, { withFileTypes: true });
		} catch {
			return;
		}
		for (const entry of entries) {
			const path = join(folder, entry.name);
			if (excluded.some((root) => path === root || path.startsWith(`${root}${sep}`))) continue;
			const rel = relative(dir, path).split(sep).join("/");
			if (entry.isDirectory()) {
				if (rel === POINTERS) await repos(path);
				if (rel === POINTERS || SKIPPED_DIRS.has(entry.name)) continue;
				// Not walked: none of it syncs, so none of it is reported but the folder.
				if (holdsRepo(path)) {
					nested.push(rel);
					continue;
				}
				await walk(path);
			} else if (entry.isFile()) {
				let stat;
				try {
					stat = lstatSync(path);
				} catch {
					continue;
				}
				if (isVideo(rel)) videos.set(rel, { size: stat.size, mtimeMs: stat.mtimeMs });
				else if (stat.size > MAX_NOTE_BYTES) {
					skipped.push(`${rel} (${Math.round(stat.size / 1024 ** 2)} MB, over the ${MAX_NOTE_BYTES / 1024 ** 2} MB a note may be; only videos are kept in R2)`);
					excludes.push(`:(top,literal,exclude)${rel}`);
				}
			}
		}
	};
	await walk(dir);
	return { videos, skipped, excludes: [...ALWAYS_EXCLUDED, ...excludes], nested };
}

/** Where the losing side of a conflicted video is kept: `clips/talk (conflict 1a2b3c4d).mp4`. */
export function conflictName(rel: string, sha256: string): string {
	const slash = rel.lastIndexOf("/");
	const name = rel.slice(slash + 1);
	const dot = name.lastIndexOf(".");
	return `${rel.slice(0, slash + 1)}${name.slice(0, dot)} (conflict ${sha256.slice(0, 8)})${name.slice(dot)}`;
}

export class MediaSync {
	private readonly dir: string;
	private readonly statePath: string;
	private readonly files: MediaFiles;
	private readonly remote: MediaRemote;
	/** Why the agent may not write `path` (absolute), if it may not. */
	private readonly check: (path: string, mode: "read" | "write") => string | undefined;
	/** Videos this machine has that are not yet in R2 with a pointer: a flush is not complete until they are. */
	pending = 0;

	constructor(dir: string, statePath: string, files: MediaFiles, remote: MediaRemote, check: (path: string, mode: "read" | "write") => string | undefined) {
		this.dir = dir;
		this.statePath = statePath;
		this.files = files;
		this.remote = remote;
		// A video in a git repository of its own is left as it is, like a protected one: never synced either way.
		this.check = (path, mode) => check(path, mode) ?? (repoAt(dir, path) !== undefined ? `${path} is in a git repository of its own` : undefined);
	}

	/** Whether local videos differ from what was last in step (a cheap check: sizes and times only). */
	async changed(scan: Scan): Promise<boolean> {
		const state = this.load();
		const pointers = await this.pointers();
		if (pointers.conflicted.size > 0) return true;
		for (const [rel, local] of scan.videos) {
			const recorded = state[rel];
			if (recorded === undefined || recorded.size !== local.size || recorded.mtimeMs !== local.mtimeMs || pointers.valid.get(rel)?.sha256 !== recorded.sha256) return true;
		}
		for (const rel of Object.keys(state)) if (!scan.videos.has(rel) && this.missing(rel)) return true;
		return false;
	}

	/**
	 * Before committing: settle conflicted pointers, store new and changed videos in R2 and point to them, and drop the
	 * pointers of videos deleted here. Returns the problems, one per file, the pointer files not to stage, and what was
	 * settled: said once, as no later sync finds it again.
	 */
	async prepare(scan: Scan): Promise<{ problems: string[]; unusable: Set<string>; settled: string[] }> {
		const state = this.load();
		const pointers = await this.pointers();
		const problems = [...pointers.problems];
		const settled: string[] = [];
		this.pending = 0;
		for (const [rel, sides] of pointers.conflicted) {
			const [kept, ...others] = [...new Map(sides.map((side) => [side.sha256, side])).values()].sort((a, b) => (a.sha256 < b.sha256 ? -1 : 1));
			try {
				for (const other of others) {
					const copy = conflictName(rel, other.sha256);
					await this.writePointer(copy, other);
					pointers.valid.set(copy, other);
				}
				await this.writePointer(rel, kept);
				pointers.valid.set(rel, kept);
				if (others.length > 0) settled.push(`${rel}: edited on two machines; both are kept (${others.map((other) => conflictName(rel, other.sha256)).join(", ")})`);
			} catch (error) {
				problems.push(`${rel}: ${message(error)}`);
			}
		}
		for (const [rel, local] of scan.videos) {
			const recorded = state[rel];
			const pointer = pointers.valid.get(rel);
			if (recorded !== undefined && recorded.size === local.size && recorded.mtimeMs === local.mtimeMs) {
				// Unchanged here. A changed pointer is the other machine's edit (materialize brings it); a missing one is
				// written again, since a video still here should not lose its pointer.
				if (pointer === undefined && !pointers.present.has(rel)) await this.writePointer(rel, recorded).catch((error) => problems.push(`${rel}: ${message(error)}`));
				continue;
			}
			try {
				const absolute = join(this.dir, rel);
				const hashed = await this.files.hash(absolute);
				if (pointer?.sha256 !== hashed.sha256) {
					const answer = await this.remote.put(hashed.sha256, hashed.size);
					if ("token" in answer) {
						const sent = await this.files.upload(absolute, answer.url, answer.partSize);
						// The Worker keeps it only if the bytes that arrived have this hash (the file may have changed since).
						await this.remote.finish(answer.token, hashed.sha256, hashed.size, sent.parts);
					}
					await this.writePointer(rel, hashed);
				}
				state[rel] = { sha256: hashed.sha256, size: hashed.size, mtimeMs: local.mtimeMs };
			} catch (error) {
				this.pending++;
				problems.push(`${rel}: not stored in R2 (${message(error)})`);
			}
		}
		for (const [rel, pointer] of pointers.valid) {
			if (scan.videos.has(rel)) continue;
			// Deleted here: it was in step, its pointer has not changed since, and it is confirmed gone (not merely
			// protected, or in a folder that could not be read). Delete its pointer.
			if (state[rel]?.sha256 === pointer.sha256 && this.missing(rel)) {
				await this.files.remove(this.pointerPath(rel)).catch((error) => problems.push(`${rel}: ${message(error)}`));
				delete state[rel];
			}
		}
		for (const rel of Object.keys(state)) if (!scan.videos.has(rel) && !pointers.present.has(rel) && this.missing(rel)) delete state[rel];
		this.save(state);
		return { problems, unusable: pointers.unusable, settled };
	}

	/**
	 * After the notes moved to a new commit: download the videos whose pointers are new or changed, and delete the ones
	 * whose pointers are gone (unless edited here since). Returns the problems, one per file, and whether a pointer is
	 * conflicted (the next sync settles it).
	 */
	async materialize(): Promise<{ problems: string[]; conflicted: boolean }> {
		const state = this.load();
		const pointers = await this.pointers();
		const problems: string[] = [];
		for (const [rel, pointer] of pointers.valid) {
			const absolute = join(this.dir, rel);
			if (this.check(absolute, "write") !== undefined) continue; // a protected path: left as it is, like a note
			const recorded = state[rel];
			const local = statOf(absolute);
			if (recorded?.sha256 === pointer.sha256 && local !== undefined) continue;
			try {
				if (local !== undefined) {
					const unchanged = recorded !== undefined && recorded.size === local.size && recorded.mtimeMs === local.mtimeMs;
					if (!unchanged) {
						// Never recorded here, or edited since: keep this machine's copy unless it is the same video.
						const hashed = await this.files.hash(absolute);
						if (hashed.sha256 === pointer.sha256) state[rel] = { ...pointer, mtimeMs: local.mtimeMs };
						continue;
					}
				}
				const { url } = await this.remote.get(pointer.sha256);
				await this.files.download(url, absolute, pointer, local ?? null);
				state[rel] = { ...pointer, mtimeMs: statOf(absolute)?.mtimeMs ?? 0 };
			} catch (error) {
				problems.push(`${rel}: not downloaded (${message(error)})`);
			}
		}
		for (const [rel, recorded] of Object.entries(state)) {
			if (pointers.valid.has(rel) || pointers.present.has(rel)) continue;
			const absolute = join(this.dir, rel);
			const local = statOf(absolute);
			// The pointer was deleted on another machine: so is the video, unless it was edited here since.
			if (local !== undefined && local.size === recorded.size && local.mtimeMs === recorded.mtimeMs && this.check(absolute, "write") === undefined) {
				try {
					await this.files.remove(absolute);
				} catch (error) {
					problems.push(`${rel}: not deleted (${message(error)})`);
					continue;
				}
			}
			if (local === undefined || local.mtimeMs === recorded.mtimeMs) delete state[rel];
		}
		this.save(state);
		return { problems, conflicted: pointers.conflicted.size > 0 };
	}

	/** The pointers folder, read by the confined helper. */
	async pointers(): Promise<Pointers> {
		const valid = new Map<string, Pointer>();
		const conflicted = new Map<string, Pointer[]>();
		const present = new Set<string>();
		const unusable = new Set<string>();
		const problems: string[] = [];
		let files: PointerFile[];
		try {
			files = await this.files.pointerFiles(join(this.dir, POINTERS));
		} catch (error) {
			// Unreadable: nothing counts as deleted, and nothing new is staged from it.
			return { valid, conflicted, present: new Set(Object.keys(this.load())), unusable, problems: [`${POINTERS}: ${message(error)}`] };
		}
		for (const file of files) {
			const shown = `${POINTERS}/${file.rel}`;
			const rel = file.rel.endsWith(POINTER_SUFFIX) ? file.rel.slice(0, -POINTER_SUFFIX.length) : undefined;
			const usable = rel !== undefined && isVideo(rel) && posix.normalize(rel) === rel && !rel.startsWith("../") && !rel.split("/").some((part) => SKIPPED_DIRS.has(part));
			if (rel !== undefined && isVideo(rel)) present.add(rel);
			const sides = file.text === undefined ? [] : parsePointers(file.text);
			if (!usable) {
				problems.push(`${shown}: not a pointer to a video in the workspace`);
			} else if (file.text !== undefined && file.text.includes("<<<<<<<") && sides.length > 0) {
				conflicted.set(rel, sides);
			} else if (file.text !== undefined && sides.length === 1 && !file.text.includes("<<<<<<<")) {
				valid.set(rel, sides[0]);
				continue;
			} else {
				problems.push(`${shown}: not a valid pointer (expected {"sha256": "<64 hex digits>", "size": <bytes>})`);
			}
			unusable.add(shown);
		}
		return { valid, conflicted, present, unusable, problems };
	}

	/** Forget what was in step: every pointed-to video is then fetched again, and none counts as deleted here. */
	forget(): void {
		this.save({});
	}

	/** Gone for sure: absent, in a folder that could be read, at a path the agent may write. */
	private missing(rel: string): boolean {
		const absolute = join(this.dir, rel);
		if (this.check(absolute, "write") !== undefined) return false;
		try {
			lstatSync(absolute);
			return false;
		} catch (error) {
			return (error as NodeJS.ErrnoException).code === "ENOENT";
		}
	}

	private pointerPath(rel: string): string {
		return join(this.dir, POINTERS, `${rel}${POINTER_SUFFIX}`);
	}

	private writePointer(rel: string, pointer: Pointer): Promise<void> {
		return this.files.write(this.pointerPath(rel), `${JSON.stringify({ sha256: pointer.sha256, size: pointer.size })}\n`);
	}

	private load(): Record<string, Recorded> {
		try {
			const state = JSON.parse(readFileSync(this.statePath, "utf8"));
			return state !== null && typeof state === "object" ? state : {};
		} catch {
			return {};
		}
	}

	private save(state: Record<string, Recorded>): void {
		const temp = `${this.statePath}.tmp`;
		writeFileSync(temp, JSON.stringify(state), { mode: 0o600 });
		renameSync(temp, this.statePath);
	}
}

/** The valid pointers in a pointer file's text: one, or each side of a merge conflict. */
function parsePointers(text: string): Pointer[] {
	const candidates = text.includes("<<<<<<<") ? text.split("\n").filter((line) => line.trim().startsWith("{")) : [text];
	const found: Pointer[] = [];
	for (const candidate of candidates) {
		try {
			const value = JSON.parse(candidate) as Partial<Pointer>;
			if (typeof value.sha256 === "string" && SHA256.test(value.sha256) && Number.isSafeInteger(value.size) && value.size! >= 0) found.push({ sha256: value.sha256, size: value.size! });
		} catch {
			// Not a pointer.
		}
	}
	return found;
}

function statOf(path: string): Local | undefined {
	try {
		const stat = lstatSync(path);
		return stat.isFile() ? { size: stat.size, mtimeMs: stat.mtimeMs } : undefined;
	} catch {
		return undefined;
	}
}

function message(error: unknown): string {
	return (error instanceof Error ? error.message : String(error)).split("\n")[0].slice(0, 200);
}

/** MediaFiles through the confined file helper. */
export function helperFiles(call: (method: HelperMethod, args: unknown[]) => Promise<ResultFrame>): MediaFiles {
	const run = async <T>(method: HelperMethod, args: unknown[]): Promise<T> => {
		const frame = await call(method, encode(args) as unknown[]);
		if ("thrown" in frame) throw new Error(frame.thrown);
		if (!frame.ok) throw new Error(frame.error.message);
		return decode(frame.value) as T;
	};
	return {
		hash: (path) => run("hashFile", [path]),
		upload: (path, url, partSize) => run("uploadFile", [path, url, partSize]),
		download: async (url, path, expected, destination) => void (await run("downloadFile", [url, path, expected, destination])),
		pointerFiles: (root) => run("readPointerFiles", [root]),
		write: async (path, text) => {
			await run("createDir", [join(path, ".."), { recursive: true }]);
			await run("writeFile", [path, text]);
		},
		remove: async (path) => void (await run("remove", [path, { force: true }])),
		copy: async (from, to) => void (await run("copyFile", [from, to])),
	};
}

/** A request to the Worker's media API (src/notes/media.ts) is given up after this long. */
const MEDIA_REQUEST_MS = 60_000;

/** MediaRemote through the Worker, with the runner's credential. */
export function workerMedia(baseUrl: string, query: { agent: string; runner: string }, headers: () => Record<string, string>): MediaRemote {
	const url = `${baseUrl.replace(/\/$/, "")}/runner/media?agent=${encodeURIComponent(query.agent)}&runner=${encodeURIComponent(query.runner)}`;
	const post = async <T>(body: unknown): Promise<T> => {
		// Small requests, answered at once: one that hangs must not hold the notes sync (and tool calls behind it).
		const response = await fetch(url, { method: "POST", headers: { ...headers(), "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(MEDIA_REQUEST_MS) });
		if (!response.ok) throw new Error(`notes media: HTTP ${response.status}`);
		const answer = (await response.json()) as T & { error?: string };
		if (answer.error !== undefined) throw new Error(answer.error);
		return answer;
	};
	return {
		put: (sha256, size) => post({ op: "put", sha256, size }),
		finish: async (token, sha256, size, parts) => void (await post({ op: "finish", token, sha256, size, parts })),
		get: (sha256) => post({ op: "get", sha256 }),
	};
}
