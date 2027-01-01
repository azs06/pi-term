/**
 * What the workspace sync takes, the same on the server (sync.ts) and on a machine (runner/workspace-sync.ts), which
 * both check every path the other names (docs/workspace-sync.md). No imports: the runner's bundle carries this file.
 */

/** A file longer than this syncs neither way yet. */
export const SYNC_FILE_BYTES = 1024 * 1024;
/** A machine lists at most this many files a pass; past it, the rest of the folder waits (and is said to). */
export const SYNC_MAX_FILES = 5_000;
/** Files in one frame of a machine's list. */
export const SYNC_CHUNK = 1_000;
/** What one pass moves at most, each way: the rest goes with the next, soon after. */
export const SYNC_PASS_FILES = 200;
export const SYNC_PASS_BYTES = 20 * 1024 * 1024;
/** Conflict copies of one file from one machine; with all the names taken, its upload is refused and the file stays as it is. */
export const SYNC_COPIES = 20;

/** Folders of generated files, and git's own: nothing under one syncs (the machines' notes sync skips the same). */
export const SYNC_SKIPPED_DIRS: ReadonlySet<string> = new Set(["node_modules", ".npm", ".npmcache", ".wrangler", ".venv", "__pycache__", ".next", ".turbo", ".git"]);
/** Videos go to R2 by the machines' own sync (runner/media.ts), with pointers in this folder at the top. */
const VIDEO = /\.(mp4|m4v|mov|webm|mkv|avi|wmv|flv|mpg|mpeg|3gp|ogv|mts|m2ts)$/i;
const POINTERS = ".media";
/** The standing instructions have a sync of their own, with the server's copy outside the workspace (src/instructions.ts). */
const INSTRUCTIONS = "pi-term/USER.md";
/** A file this sync is still writing (`name.<16 hex>.part`), and what a system leaves about. */
const PASSING = /\.[0-9a-f]{16}\.part$|^\.DS_Store$|^Thumbs\.db$/;
const HASH = /^[0-9a-f]{64}$/;

export const isHash = (value: unknown): value is string => typeof value === "string" && HASH.test(value);

/**
 * Whether a path relative to the workspace folder may sync: plain parts joined by `/`, never leading out of the folder,
 * and none of the names left out above. Each side asks this of every path the other sends before it reads or writes.
 */
export function syncable(path: unknown): path is string {
	if (typeof path !== "string" || path === "" || path.length > 1024 || /[\u0000-\u001f\u007f\\]/.test(path)) return false;
	const parts = path.split("/");
	if (parts.some((part) => part === "" || part === "." || part === ".." || SYNC_SKIPPED_DIRS.has(part))) return false;
	if (parts[0] === POINTERS || path === INSTRUCTIONS) return false;
	const name = parts.at(-1)!;
	return !VIDEO.test(name) && !PASSING.test(name);
}

/** Whether `path` is `folder` or in it. */
export const under = (path: string, folder: string): boolean => path === folder || path.startsWith(`${folder}/`);

const encoder = new TextEncoder();
/** Paths in the order of their UTF-8 bytes, which is SQLite's: both sides cut a list into the same ranges by it. */
export function byBytes(a: string, b: string): number {
	const [x, y] = [encoder.encode(a), encoder.encode(b)];
	for (let at = 0; at < x.length && at < y.length; at++) if (x[at] !== y[at]) return x[at]! - y[at]!;
	return x.length - y.length;
}

/** SHA-256 of a file's bytes, in hex: which version of a file one has. */
export async function contentHash(bytes: Uint8Array): Promise<string> {
	const digest = await crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>);
	return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** Where a machine's version of a file both sides changed is kept: `notes/plan (conflict from mac).md`, then `… mac 2).md`. */
export function conflictCopy(path: string, machine: string, n = 1): string {
	const slash = path.lastIndexOf("/");
	const name = path.slice(slash + 1);
	const dot = name.lastIndexOf(".");
	const [stem, ext] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ""];
	const who = machine.replace(/[^\w.-]+/g, " ").trim().slice(0, 40) || "machine";
	return `${path.slice(0, slash + 1)}${stem} (conflict from ${who}${n > 1 ? ` ${n}` : ""})${ext}`;
}

export function toBase64(bytes: Uint8Array): string {
	let binary = "";
	for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
	return btoa(binary);
}

/** The bytes, or none when the text is not base64. */
export function fromBase64(text: string): Uint8Array | undefined {
	try {
		const binary = atob(text);
		const bytes = new Uint8Array(binary.length);
		for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
		return bytes;
	} catch {
		return undefined;
	}
}
