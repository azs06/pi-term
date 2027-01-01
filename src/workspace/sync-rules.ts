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
/** Videos go to R2 by the machines' own sync (runner/media.ts). */
const VIDEO = /\.(mp4|m4v|mov|webm|mkv|avi|wmv|flv|mpg|mpeg|3gp|ogv|mts|m2ts)$/;
/** The standing instructions have a sync of their own, with the server's copy outside the workspace (src/instructions.ts). */
const INSTRUCTIONS = "pi-term/user.md";
/** A file this sync is still writing (`name.<16 hex>.part`). */
export const PART = /\.[0-9a-f]{16}\.part$/;
/** What an editor or a system leaves about: `name~`, `name.swp`, `#name#`, `Thumbs.db`. */
const PASSING = /~$|\.sw[nop]$|^#.*#$|^thumbs\.db$|^desktop\.ini$/;
/** Characters a Mac's disk leaves out when it compares names: with one, `.g\u200cit` is `.git` there. */
const IGNORED_ON_DISK = /[\u200c-\u200f\u202a-\u202e\u206a-\u206f\ufeff]/;
const HASH = /^[0-9a-f]{64}$/;

export const isHash = (value: unknown): value is string => typeof value === "string" && HASH.test(value);

/**
 * A name or path as a disk that ignores case and the form of accents compares it (a Mac's): composed, lower case.
 * Every rule below is asked of this form, so `.GIT` is `.git` and `USER.md` is `user.md` on both sides, whatever disk
 * the machine has.
 */
export const folded = (name: string): string => name.normalize("NFC").toLowerCase();

/**
 * Whether a path relative to the workspace folder may sync: plain parts joined by `/`, never leading out of the folder,
 * and none of the names left out. Each side asks this of every path the other sends before it reads or writes.
 *
 * No part may begin with a dot: dotfiles hold secrets and settings (`.env`), and a program acts on some where it finds
 * them (`.git`, `.envrc`, `.vscode/tasks.json`), so none leaves a machine and the cloud can place none on one.
 */
export function syncable(path: unknown): path is string {
	if (typeof path !== "string" || path === "" || path.length > 1024 || /[\u0000-\u001f\u007f\\]/.test(path) || IGNORED_ON_DISK.test(path)) return false;
	const parts = folded(path).split("/");
	// A dot or a space at a name's end is dropped by some disks, and `git~1` is a short name for `.git` on others.
	if (parts.some((part) => part === "" || part.startsWith(".") || part.endsWith(".") || part.endsWith(" ") || /^git~\d+$/.test(part) || SYNC_SKIPPED_DIRS.has(part))) return false;
	if (parts.join("/") === INSTRUCTIONS) return false;
	const name = parts.at(-1)!;
	return !VIDEO.test(name) && !PART.test(name) && !PASSING.test(name);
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
