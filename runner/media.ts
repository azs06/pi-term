import { type Dirent, lstatSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { join, posix, relative, sep } from "node:path";
import { decode, encode, type ResultFrame } from "../src/runner/protocol.ts";
import type { HelperMethod } from "./confined-files.ts";
import type { HashedFile } from "./media-files.ts";

/**
 * Videos in the notes folder never go into the notes repo (an Artifacts repo, which refuses files over 32 MB and
 * keeps every version forever): they are stored in R2 (src/notes/media.ts), and the repo gets a small pointer instead,
 * `.media/<path>.json` holding the video's SHA-256 and size. Pointers travel with the notes, so a video added, changed,
 * moved, or deleted on one machine follows on the others, and the notes history still names every version.
 *
 * Each machine records what it last had in step with the pointers (`notes-media.json` in the runner's state folder),
 * since a pointer without its video is otherwise ambiguous: deleted here, or not yet downloaded?
 *
 * Other files git should not carry are skipped and reported, uploaded nowhere: package caches and build output
 * (`node_modules`, `.npm`, ...), and any other file over MAX_NOTE_BYTES.
 *
 * File contents are read and written by the confined file helper (runner/media-files.ts): the notes folder is the
 * agent's, so a symlink there must not lead the runner outside it. Pointers are the agent's to edit too, so each is
 * checked before it names a download: a valid hash, a video's name, and a path inside the notes folder the agent may
 * write. A bad pointer or a failed transfer is reported for that file and never stops the notes sync.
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

/** Pathspecs leaving the skipped folders out of `git add`. */
export const SKIPPED_PATHSPECS = [...SKIPPED_DIRS].map((name) => `:(top,exclude,glob)**/${name}/**`);

type Pointer = { readonly sha256: string; readonly size: number };
type Recorded = Pointer & { readonly mtimeMs: number };
type Local = { readonly size: number; readonly mtimeMs: number };

/** The R2 side, through the Worker (src/notes/media.ts). */
export type MediaRemote = {
	put(sha256: string, size: number): Promise<{ exists: true } | { token: string; url: string; partSize: number }>;
	finish(token: string, sha256: string, size: number, parts: number): Promise<void>;
	get(sha256: string): Promise<{ url: string; size: number }>;
};

/** The file side, confined (runner/media-files.ts). Paths are absolute. */
export type MediaFiles = {
	hash(path: string): Promise<HashedFile>;
	upload(path: string, url: string, partSize: number): Promise<{ size: number; parts: number }>;
	download(url: string, path: string, expected: Pointer): Promise<void>;
	write(path: string, text: string): Promise<void>;
	remove(path: string): Promise<void>;
};

/** What a scan of the notes folder found. Paths are relative to it, with `/`. */
export type Scan = {
	readonly videos: ReadonlyMap<string, Local>;
	/** Files left out of git and uploaded nowhere, with why. */
	readonly skipped: readonly string[];
	/** Pathspecs leaving videos and skipped files out of `git add`. */
	readonly excludes: readonly string[];
};

/** Walk the notes folder without following symlinks, leaving out `excluded` (absolute: the protected paths). */
export async function scanNotes(dir: string, excluded: readonly string[]): Promise<Scan> {
	const videos = new Map<string, Local>();
	const skipped: string[] = [];
	const excludes: string[] = [];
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
				if (rel === POINTERS || SKIPPED_DIRS.has(entry.name)) continue;
				await walk(path);
			} else if (entry.isFile()) {
				let stat;
				try {
					stat = lstatSync(path);
				} catch {
					continue;
				}
				if (isVideo(rel)) {
					videos.set(rel, { size: stat.size, mtimeMs: stat.mtimeMs });
					excludes.push(`:(top,literal,exclude)${rel}`);
				} else if (stat.size > MAX_NOTE_BYTES) {
					skipped.push(`${rel} (${Math.round(stat.size / 1024 ** 2)} MB, over the ${MAX_NOTE_BYTES / 1024 ** 2} MB a note may be; only videos are kept in R2)`);
					excludes.push(`:(top,literal,exclude)${rel}`);
				}
			}
		}
	};
	await walk(dir);
	return { videos, skipped, excludes: [...SKIPPED_PATHSPECS, ...excludes] };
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
		this.check = check;
	}

	/** Whether local videos differ from what was last in step (a cheap check: sizes and times only). */
	changed(scan: Scan): boolean {
		const state = this.load();
		const pointers = this.pointers();
		if (scan.videos.size !== Object.keys(state).length) return true;
		for (const [rel, local] of scan.videos) {
			const recorded = state[rel];
			if (recorded === undefined || recorded.size !== local.size || recorded.mtimeMs !== local.mtimeMs || pointers.get(rel)?.sha256 !== recorded.sha256) return true;
		}
		return false;
	}

	/**
	 * Before committing: store new and changed videos in R2 and point to them, and drop the pointers of videos deleted
	 * here. Returns the problems, one per file.
	 */
	async prepare(scan: Scan): Promise<string[]> {
		const state = this.load();
		const pointers = this.pointers();
		const problems: string[] = [];
		this.pending = 0;
		for (const [rel, local] of scan.videos) {
			const recorded = state[rel];
			const pointer = pointers.get(rel);
			if (recorded !== undefined && recorded.size === local.size && recorded.mtimeMs === local.mtimeMs) {
				// Unchanged here. A changed pointer is the other machine's edit (materialize brings it); a missing one is
				// written again, since a video still here should not lose its pointer.
				if (pointer === undefined) await this.writePointer(rel, recorded).catch((error) => problems.push(`${rel}: ${message(error)}`));
				continue;
			}
			try {
				const absolute = join(this.dir, rel);
				const hashed = await this.files.hash(absolute);
				if (pointer?.sha256 !== hashed.sha256) {
					const answer = await this.remote.put(hashed.sha256, hashed.size);
					if ("token" in answer) {
						const sent = await this.files.upload(absolute, answer.url, answer.partSize);
						await this.remote.finish(answer.token, hashed.sha256, hashed.size, sent.parts);
					}
					// The upload read the file again; if it changed meanwhile, R2 may hold other bytes under this hash.
					if ((await this.files.hash(absolute)).sha256 !== hashed.sha256) throw new Error("changed while uploading; trying again at the next sync");
					await this.writePointer(rel, hashed);
				}
				state[rel] = { sha256: hashed.sha256, size: hashed.size, mtimeMs: local.mtimeMs };
			} catch (error) {
				this.pending++;
				problems.push(`${rel}: not stored in R2 (${message(error)})`);
			}
		}
		for (const [rel, pointer] of pointers) {
			if (scan.videos.has(rel)) continue;
			// Deleted here (it was in step, and the pointer has not changed since): delete its pointer.
			if (state[rel]?.sha256 === pointer.sha256) {
				await this.files.remove(this.pointerPath(rel)).catch((error) => problems.push(`${rel}: ${message(error)}`));
				delete state[rel];
			}
		}
		for (const rel of Object.keys(state)) if (!scan.videos.has(rel) && !pointers.has(rel)) delete state[rel];
		this.save(state);
		return problems;
	}

	/**
	 * After the notes moved to a new commit: download the videos whose pointers are new or changed, and delete the ones
	 * whose pointers are gone (unless edited here since). Returns the problems, one per file.
	 */
	async materialize(): Promise<string[]> {
		const state = this.load();
		const problems: string[] = [];
		const pointers = this.pointers(problems);
		for (const [rel, pointer] of pointers) {
			const absolute = join(this.dir, rel);
			const refused = this.check(absolute, "write");
			if (refused !== undefined) continue; // a protected path: left as it is, like a note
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
				await this.files.download(url, absolute, pointer);
				state[rel] = { ...pointer, mtimeMs: statOf(absolute)?.mtimeMs ?? 0 };
			} catch (error) {
				problems.push(`${rel}: not downloaded (${message(error)})`);
			}
		}
		for (const [rel, recorded] of Object.entries(state)) {
			if (pointers.has(rel)) continue;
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
		return problems;
	}

	/** The pointers in the notes folder, by video path; a malformed one is reported and left out. */
	pointers(problems: string[] = []): Map<string, Pointer> {
		const found = new Map<string, Pointer>();
		const root = join(this.dir, POINTERS);
		const walk = (folder: string): void => {
			let entries: Dirent[];
			try {
				entries = readdirSync(folder, { withFileTypes: true });
			} catch {
				return;
			}
			for (const entry of entries) {
				const path = join(folder, entry.name);
				if (entry.isDirectory()) walk(path);
				if (!entry.isFile() || !entry.name.endsWith(POINTER_SUFFIX)) continue;
				const rel = relative(root, path).split(sep).join("/").slice(0, -POINTER_SUFFIX.length);
				const pointer = readPointer(path);
				if (!isVideo(rel) || posix.normalize(rel) !== rel || rel.startsWith("../") || rel.split("/").some((part) => SKIPPED_DIRS.has(part) || part === POINTERS)) {
					problems.push(`${POINTERS}/${rel}${POINTER_SUFFIX}: not a pointer to a video in the notes folder`);
				} else if (pointer === undefined) {
					problems.push(`${POINTERS}/${rel}${POINTER_SUFFIX}: not a valid pointer (expected {"sha256": "<64 hex digits>", "size": <bytes>})`);
				} else found.set(rel, pointer);
			}
		};
		walk(root);
		return found;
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

/** A pointer file's contents, read without following a symlink; undefined unless it is a valid pointer. */
function readPointer(path: string): Pointer | undefined {
	try {
		const stat = lstatSync(path);
		if (!stat.isFile() || stat.size > 1024) return undefined;
		const value = JSON.parse(readFileSync(path, "utf8")) as Partial<Pointer>;
		if (typeof value.sha256 !== "string" || !SHA256.test(value.sha256) || !Number.isSafeInteger(value.size) || value.size! < 0) return undefined;
		return { sha256: value.sha256, size: value.size! };
	} catch {
		return undefined;
	}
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
		download: async (url, path, expected) => void (await run("downloadFile", [url, path, expected])),
		write: async (path, text) => {
			await run("createDir", [join(path, ".."), { recursive: true }]);
			await run("writeFile", [path, text]);
		},
		remove: async (path) => void (await run("remove", [path, { force: true }])),
	};
}

/** MediaRemote through the Worker, with the runner's credential. */
export function workerMedia(baseUrl: string, query: { agent: string; runner: string }, headers: () => Record<string, string>): MediaRemote {
	const url = `${baseUrl.replace(/\/$/, "")}/runner/media?agent=${encodeURIComponent(query.agent)}&runner=${encodeURIComponent(query.runner)}`;
	const post = async <T>(body: unknown): Promise<T> => {
		const response = await fetch(url, { method: "POST", headers: { ...headers(), "content-type": "application/json" }, body: JSON.stringify(body) });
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
