import { createHash } from "node:crypto";
import { closeSync, constants, cpSync, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import {
	decodeExactUtf8,
	MAX_SKILL_DESCRIPTION,
	MAX_SKILLS,
	SKILL_MAX_BODY_BYTES,
	SKILL_MAX_FILE_BYTES,
	SKILL_MAX_FILES,
	SKILL_MAX_PATH_SEGMENTS,
	SKILL_MAX_TOTAL_BYTES,
	SKILL_SLUG_RE,
	SKILLS_DIR,
	type SkillSummary,
	type SkillsFrame,
	validateSkillFilePath,
} from "../src/runner/protocol.ts";
import type { AccessControl } from "./access.ts";
import { readInstructions } from "./instructions.ts";

/** Maximum number of synced skills whose local disappearance will automatically propagate DELETE in one pass. */
const MAX_AUTO_DELETES_PER_SYNC = 3;
const RETRY_MIN_MS = 30_000;
const RETRY_MAX_MS = 5 * 60_000;

/**
 * Reports the user's skills (SKILLS_DIR in the notes folder: `<name>/SKILL.md` each) to the agent, as names and
 * descriptions only; used as fallback for legacy servers and to detect local changes for `SkillsSync`.
 */
export class SkillsWatch {
	readonly dir: string;
	private readonly access: Pick<AccessControl, "check">;
	private readonly log: (message: string) => void;
	private stamp: string | undefined;

	constructor(notesDir: string, access: Pick<AccessControl, "check">, log: (message: string) => void = () => {}) {
		this.dir = join(notesDir, SKILLS_DIR);
		this.access = access;
		this.log = log;
	}

	reset(): void {
		this.stamp = undefined;
	}

	/** Send the list if anything in the skills folder changed since the last check. Returns true when a change was noticed. */
	check(send: (frame: SkillsFrame) => void): boolean {
		const files = this.files();
		const stamp = files.map(({ folder, stamp }) => `${folder}:${stamp}`).join("|");
		if (stamp === this.stamp) return false;
		this.stamp = stamp;
		const skills: SkillSummary[] = [];
		for (const { folder, path } of files.slice(0, MAX_SKILLS)) {
			const read = readInstructions(path, this.access);
			if ("error" in read) {
				this.log(`skill ${folder} skipped: ${read.error}`);
				continue;
			}
			skills.push({ ...parseSkill(read.text, folder), file: `${SKILLS_DIR}/${folder}/SKILL.md` });
		}
		send({ type: "skills", skills });
		return true;
	}

	/** Each skill folder's SKILL.md with a stamp of its folder contents, sorted; links are skipped. */
	private files(): { folder: string; path: string; stamp: string }[] {
		let entries;
		try {
			entries = readdirSync(this.dir, { withFileTypes: true });
		} catch {
			return [];
		}
		const found: { folder: string; path: string; stamp: string }[] = [];
		for (const entry of entries
			.filter((e) => e.isDirectory() && SKILL_SLUG_RE.test(e.name) && !e.name.includes(".."))
			.sort((a, b) => a.name.localeCompare(b.name))) {
			const folderDir = join(this.dir, entry.name);
			const path = join(folderDir, "SKILL.md");
			try {
				const stat = lstatSync(path);
				if (stat.isFile()) {
					const extraStamp = folderStamp(folderDir);
					found.push({ folder: entry.name, path, stamp: `${stat.ino}:${stat.size}:${stat.mtimeMs}:${extraStamp}` });
				}
			} catch {
				// A folder without SKILL.md is not a skill.
			}
		}
		return found;
	}
}

function folderStamp(folderDir: string): string {
	const parts: string[] = [];
	const walk = (dir: string, depth: number) => {
		if (depth >= SKILL_MAX_PATH_SEGMENTS) return;
		let entries;
		try {
			entries = readdirSync(dir, { withFileTypes: true });
		} catch {
			return;
		}
		for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
			if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
			const full = join(dir, entry.name);
			if (entry.isDirectory()) {
				walk(full, depth + 1);
			} else if (entry.isFile()) {
				try {
					const stat = lstatSync(full);
					if (stat.isFile()) parts.push(`${relative(folderDir, full)}:${stat.size}:${stat.mtimeMs}`);
				} catch {
					// Gone since.
				}
			}
		}
	};
	walk(folderDir, 0);
	return parts.join(",");
}

/** Name and description from a SKILL.md's frontmatter; else the folder's name and the first line of text. */
export function parseSkill(text: string, folder: string): Omit<SkillSummary, "file"> {
	const front = text.match(/^---\r?\n([\s\S]*?)\r?\n---/);
	const field = (key: string) => front?.[1].match(new RegExp(`^${key}:\\s*(.+)$`, "m"))?.[1].trim().replace(/^(["'])(.*)\1$/, "$2");
	const body = front ? text.slice(front[0].length) : text;
	const firstLine = body.split(/\r?\n/).map((line) => line.replace(/^#+\s*/, "").trim()).find((line) => line !== "") ?? "";
	const oneLine = (value: string) => value.replace(/\s+/g, " ").slice(0, MAX_SKILL_DESCRIPTION);
	return { name: oneLine(field("name") ?? folder).slice(0, 64), description: oneLine(field("description") ?? firstLine) };
}

export type RemoteManifestItem = {
	readonly slug: string;
	readonly contentHash: string;
	readonly updatedAt: number;
	readonly deletedAt?: number;
};

export type RemoteSkillFile = {
	readonly path: string;
	readonly content: string;
	readonly encoding: "utf8" | "base64";
};

export type RemoteSkill = {
	readonly slug: string;
	readonly body: string;
	readonly files: readonly RemoteSkillFile[];
	readonly contentHash: string;
	readonly updatedAt: number;
};

export type PutResult =
	| { readonly ok: true; readonly contentHash: string }
	| { readonly ok: false; readonly conflict: true };

export type SkillsRemote = {
	manifest(): Promise<readonly RemoteManifestItem[]>;
	get(slug: string): Promise<RemoteSkill>;
	put(
		slug: string,
		payload: { body: string; files: readonly RemoteSkillFile[]; mtime: number; contentHash: string; baseHash: string | null },
	): Promise<PutResult>;
	remove(slug: string, lastSyncedHash: string): Promise<{ deleted: boolean; conflict?: boolean }>;
};

export function workerSkills(
	baseUrl: string,
	query: { agent: string; runner: string },
	headers: () => Record<string, string>,
	fetcher: typeof fetch = fetch,
): SkillsRemote {
	const root = baseUrl.replace(/\/$/, "");
	const qs = `agent=${encodeURIComponent(query.agent)}&runner=${encodeURIComponent(query.runner)}`;
	const request = async (path: string, init?: RequestInit): Promise<Response> => {
		const reqHeaders = new Headers(headers());
		if (init?.body) reqHeaders.set("content-type", "application/json");
		if (init?.headers) new Headers(init.headers).forEach((value, key) => reqHeaders.set(key, value));
		return fetcher(`${root}${path}${path.includes("?") ? "&" : "?"}${qs}`, {
			...init,
			headers: reqHeaders,
		});
	};
	return {
		async manifest() {
			const res = await request("/runner/skills");
			if (!res.ok) throw new Error(`skills sync HTTP ${res.status}`);
			const data = (await res.json()) as { skills?: RemoteManifestItem[] };
			return data.skills ?? [];
		},
		async get(slug) {
			const res = await request(`/runner/skills/${encodeURIComponent(slug)}`);
			if (!res.ok) throw new Error(`skills sync GET HTTP ${res.status}`);
			return (await res.json()) as RemoteSkill;
		},
		async put(slug, payload) {
			const res = await request(`/runner/skills/${encodeURIComponent(slug)}`, {
				method: "PUT",
				body: JSON.stringify(payload),
			});
			if (res.status === 409) return { ok: false, conflict: true };
			if (!res.ok) {
				const text = await res.text().catch(() => "");
				throw new Error(`skills sync PUT HTTP ${res.status}: ${text.slice(0, 200)}`);
			}
			const data = (await res.json()) as { contentHash: string };
			return { ok: true, contentHash: data.contentHash };
		},
		async remove(slug, lastSyncedHash) {
			const res = await request(`/runner/skills/${encodeURIComponent(slug)}?hash=${encodeURIComponent(lastSyncedHash)}`, {
				method: "DELETE",
			});
			if (res.status === 409) return { deleted: false, conflict: true };
			if (!res.ok) throw new Error(`skills sync DELETE HTTP ${res.status}`);
			return (await res.json()) as { deleted: boolean; conflict?: boolean };
		},
	};
}

type LocalSkill = {
	readonly slug: string;
	readonly body: string;
	readonly files: readonly RemoteSkillFile[];
	readonly filePaths: readonly string[];
	readonly contentHash: string;
	readonly mtime: number;
	/** True when any supporting file inside the skill folder was unreadable/oversized/denied — never PUT a partial package. */
	readonly incomplete: boolean;
};

type SyncEntry = {
	readonly localHash: string;
	readonly remoteHash: string;
	/** Supporting file paths last synced by SkillsSync (only these are pruned on pull/delete; untracked local files stay intact). */
	readonly files: readonly string[];
	readonly syncedAt: number;
};

type SyncState = Record<string, SyncEntry>;

type ScanResult =
	| { readonly ok: true; readonly dirMissing: boolean; readonly skills: Map<string, LocalSkill>; readonly unreadable: Set<string> }
	| { readonly ok: false; readonly error: string };

function sha256(data: Uint8Array | string): string {
	return createHash("sha256").update(data).digest("hex");
}

function skillHash(body: string, files: readonly { path: string; sha256: string }[]): string {
	const manifest = [
		`SKILL.md:${sha256(body)}`,
		...[...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)).map((f) => `${f.path}:${f.sha256}`),
	].join("\n");
	return sha256(manifest);
}

/** Read a plain, non-symlink, single-link file safely with O_NOFOLLOW + fstat. */
function readPlainFile(path: string, maxBytes: number): { ok: true; bytes: Buffer; mtimeMs: number } | { ok: false; reason: string } {
	let fd: number;
	try {
		fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
	} catch (error) {
		return { ok: false, reason: (error as NodeJS.ErrnoException).code ?? String(error) };
	}
	try {
		const stat = fstatSync(fd);
		if (!stat.isFile()) return { ok: false, reason: "not a regular file" };
		if (stat.nlink > 1) return { ok: false, reason: "hard link" };
		if (stat.size > maxBytes) return { ok: false, reason: "exceeds size limit" };
		return { ok: true, bytes: readFileSync(fd), mtimeMs: stat.mtimeMs };
	} catch (error) {
		return { ok: false, reason: String(error) };
	} finally {
		closeSync(fd);
	}
}

/** Write bytes to `target` without following symlinks or overwriting hard links. */
function writePlainFile(target: string, bytes: Uint8Array): boolean {
	try {
		const stat = lstatSync(target);
		if (!stat.isFile() || stat.nlink > 1) return false;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") return false;
	}
	mkdirSync(dirname(target), { recursive: true });
	writeFileSync(target, bytes);
	return true;
}

export type SkillsAccess = Pick<AccessControl, "check"> & Partial<Pick<AccessControl, "protectedInside">>;

/**
 * Bidirectional 3-way sync between `~/workspace/pi-term/skills/` on disk and AgentDO's `SkillsStore` (`/runner/skills`).
 *
 * Safety invariants:
 * - Never propagates deletes after an unreadable directory scan, missing workspace root, or mass disappearance.
 * - Never PUTs an incomplete package (if any file was skipped/unreadable).
 * - Sends `baseHash` on every PUT/DELETE so concurrent UI or multi-machine edits return 409 rather than overwriting.
 * - Preserves the entire conflicting local folder in `.conflicts/<slug>-<machine>-<ts>/` before replacing with remote.
 * - Prunes and deletes ONLY tracked files (preserving untracked local files and respecting `AccessControl.protectedInside`).
 */
export class SkillsSync {
	readonly dir: string;
	private readonly stateFile: string;
	private readonly access: SkillsAccess;
	private readonly remote: SkillsRemote;
	private readonly log: (message: string) => void;
	private readonly onDiskChanged: () => void;
	private readonly machine: string;
	private running: Promise<void> | undefined;
	private again = false;
	private paused = false;
	private retryTimer: ReturnType<typeof setTimeout> | undefined;
	private retryMs = RETRY_MIN_MS;

	constructor(
		notesDir: string,
		stateFile: string,
		access: SkillsAccess,
		remote: SkillsRemote,
		log: (message: string) => void = () => {},
		onDiskChanged: () => void = () => {},
		machine = "local",
	) {
		this.dir = join(notesDir, SKILLS_DIR);
		this.stateFile = stateFile;
		this.access = access;
		this.remote = remote;
		this.log = log;
		this.onDiskChanged = onDiskChanged;
		this.machine = machine;
	}

	/** Request a sync run; concurrent requests coalesce into one trailing pass. */
	sync(): Promise<void> {
		clearTimeout(this.retryTimer);
		this.retryTimer = undefined;
		if (this.running) {
			this.again = true;
			return this.running;
		}
		if (this.paused) {
			this.again = true;
			return Promise.resolve();
		}
		this.running = this.runOnce().finally(() => {
			this.running = undefined;
			if (this.again && !this.paused) {
				this.again = false;
				void this.sync();
			}
		});
		return this.running;
	}

	/** Start no sync until `resume`: the runner is about to be restarted, and syncs as it connects again. */
	pause(): void {
		this.paused = true;
	}

	resume(): void {
		this.paused = false;
		if (!this.again || this.running !== undefined) return;
		this.again = false;
		void this.sync();
	}

	get busy(): boolean {
		return this.running !== undefined;
	}

	disconnected(): void {
		clearTimeout(this.retryTimer);
		this.retryTimer = undefined;
	}

	private scheduleRetry(): void {
		clearTimeout(this.retryTimer);
		this.retryTimer = setTimeout(() => void this.sync(), this.retryMs);
		this.retryTimer.unref?.();
		this.retryMs = Math.min(this.retryMs * 2, RETRY_MAX_MS);
	}

	private readState(): SyncState {
		try {
			const parsed = JSON.parse(readFileSync(this.stateFile, "utf8")) as Record<string, unknown>;
			if (!parsed || typeof parsed !== "object") return {};
			const out: SyncState = {};
			for (const [slug, val] of Object.entries(parsed)) {
				if (!val || typeof val !== "object") continue;
				const rec = val as Record<string, unknown>;
				const remoteHash = typeof rec.remoteHash === "string" ? rec.remoteHash : typeof rec.contentHash === "string" ? rec.contentHash : "";
				const localHash = typeof rec.localHash === "string" ? rec.localHash : remoteHash;
				if (!remoteHash) continue;
				const files = Array.isArray(rec.files) ? rec.files.filter((f): f is string => typeof f === "string") : [];
				out[slug] = { localHash, remoteHash, files, syncedAt: typeof rec.syncedAt === "number" ? rec.syncedAt : 0 };
			}
			return out;
		} catch {
			return {};
		}
	}

	private writeState(state: SyncState): void {
		try {
			mkdirSync(dirname(this.stateFile), { recursive: true });
			writeFileSync(this.stateFile, JSON.stringify(state, null, 2));
		} catch (error) {
			this.log(`skills sync state write failed: ${String(error)}`);
		}
	}

	private scanSingleFolder(slug: string): { status: "ok"; skill: LocalSkill } | { status: "unreadable"; reason: string } | { status: "not-a-skill" } {
		const folderDir = join(this.dir, slug);
		const skillPath = join(folderDir, "SKILL.md");
		let existsStat;
		try {
			existsStat = lstatSync(skillPath);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return { status: "not-a-skill" };
			return { status: "unreadable", reason: String(error) };
		}
		if (!existsStat.isFile()) return { status: "unreadable", reason: "SKILL.md is not a plain file" };
		if (this.access.check(skillPath, "read") !== undefined) return { status: "unreadable", reason: "access denied" };
		const read = readPlainFile(skillPath, SKILL_MAX_BODY_BYTES);
		if (!read.ok) return { status: "unreadable", reason: read.reason };
		const bodyBytes =
			read.bytes.length >= 3 && read.bytes[0] === 0xef && read.bytes[1] === 0xbb && read.bytes[2] === 0xbf
				? read.bytes.subarray(3)
				: read.bytes;
		const body = decodeExactUtf8(bodyBytes);
		if (body === undefined) return { status: "unreadable", reason: "SKILL.md is not valid UTF-8" };

		let mtime = read.mtimeMs;
		let totalBytes = Buffer.byteLength(body, "utf8");
		const files: RemoteSkillFile[] = [];
		const filePaths: string[] = [];
		const fileHashes: { path: string; sha256: string }[] = [];
		let incomplete = false;

		const walk = (dir: string, depth: number) => {
			if (depth >= SKILL_MAX_PATH_SEGMENTS) {
				incomplete = true;
				return;
			}
			let children;
			try {
				children = readdirSync(dir, { withFileTypes: true });
			} catch {
				incomplete = true;
				return;
			}
			for (const child of children.sort((a, b) => a.name.localeCompare(b.name))) {
				if (child.name.startsWith(".") || child.name === "node_modules") continue;
				const full = join(dir, child.name);
				if (child.isDirectory()) {
					walk(full, depth + 1);
					continue;
				}
				if (!child.isFile()) {
					// Symlink or special file inside skill folder: never upload partial package.
					incomplete = true;
					continue;
				}
				const rel = relative(folderDir, full).replace(/\\/g, "/");
				if (rel.toLowerCase() === "skill.md") continue;
				if (/ \(conflict from [^)]+\)\.md$/i.test(child.name)) continue;
				const validated = validateSkillFilePath(rel);
				if (!validated.ok) {
					incomplete = true;
					continue;
				}
				if (files.length >= SKILL_MAX_FILES) {
					incomplete = true;
					continue;
				}
				if (this.access.check(full, "read") !== undefined) {
					incomplete = true;
					continue;
				}
				const fread = readPlainFile(full, SKILL_MAX_FILE_BYTES);
				if (!fread.ok) {
					incomplete = true;
					continue;
				}
				if (totalBytes + fread.bytes.length > SKILL_MAX_TOTAL_BYTES) {
					incomplete = true;
					continue;
				}
				totalBytes += fread.bytes.length;
				if (fread.mtimeMs > mtime) mtime = fread.mtimeMs;
				const exact = decodeExactUtf8(fread.bytes);
				const binary = exact === undefined;
				files.push({
					path: validated.path,
					content: binary ? fread.bytes.toString("base64") : exact,
					encoding: binary ? "base64" : "utf8",
				});
				filePaths.push(validated.path);
				fileHashes.push({ path: validated.path, sha256: sha256(fread.bytes) });
			}
		};
		walk(folderDir, 0);

		return {
			status: "ok",
			skill: {
				slug,
				body,
				files,
				filePaths: filePaths.sort(),
				contentHash: skillHash(body, fileHashes),
				mtime,
				incomplete,
			},
		};
	}

	private scanLocal(): ScanResult {
		let entries;
		try {
			entries = readdirSync(this.dir, { withFileTypes: true });
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") {
				return { ok: true, dirMissing: true, skills: new Map(), unreadable: new Set() };
			}
			return { ok: false, error: String(error) };
		}
		const skills = new Map<string, LocalSkill>();
		const unreadable = new Set<string>();
		for (const entry of entries) {
			if (entry.name.startsWith(".")) continue;
			if (!entry.isDirectory() || !SKILL_SLUG_RE.test(entry.name) || entry.name.includes("..")) continue;
			const scanned = this.scanSingleFolder(entry.name);
			if (scanned.status === "ok") skills.set(entry.name, scanned.skill);
			else if (scanned.status === "unreadable") {
				unreadable.add(entry.name);
				this.log(`skills sync: skipping unreadable skill "${entry.name}" (${scanned.reason})`);
			}
		}
		return { ok: true, dirMissing: false, skills, unreadable };
	}

	/** Copy the entire conflicting local skill folder aside into `.conflicts/<slug>-<machine>-<timestamp>/`. */
	private backupConflictFolder(slug: string): boolean {
		const folderDir = join(this.dir, slug);
		if (!existsSync(folderDir)) return true;
		const safeMachine = this.machine.replace(/[^\w.-]+/g, "-").slice(0, 32) || "local";
		const stamp = new Date().toISOString().replace(/[:.]/g, "-");
		const conflictsRoot = join(this.dir, ".conflicts");
		let dest = join(conflictsRoot, `${slug}-${safeMachine}-${stamp}`);
		let n = 2;
		while (existsSync(dest)) dest = join(conflictsRoot, `${slug}-${safeMachine}-${stamp}-${n++}`);
		if (this.access.check(dest, "write") !== undefined) {
			this.log(`skills sync: cannot write conflict backup ${dest}`);
			return false;
		}
		try {
			mkdirSync(conflictsRoot, { recursive: true });
			cpSync(folderDir, dest, { recursive: true, dereference: false, verbatimSymlinks: true });
			this.log(`skills sync: saved conflicting local copy of "${slug}" to ${dest}`);
			return true;
		} catch (error) {
			this.log(`skills sync: failed backing up conflict for "${slug}": ${String(error)}`);
			return false;
		}
	}

	/** Write a remote skill to disk, pruning ONLY previously tracked supporting files, and return the rescanned local state. */
	private writeLocalSkill(skill: RemoteSkill, prevTrackedFiles: readonly string[], backupConflict: boolean): SyncEntry | undefined {
		const folderDir = join(this.dir, skill.slug);
		const skillPath = join(folderDir, "SKILL.md");
		if (this.access.check(skillPath, "write") !== undefined) {
			this.log(`skills sync: cannot write ${skillPath} (denied by access policy)`);
			return undefined;
		}
		if (backupConflict && !this.backupConflictFolder(skill.slug)) {
			// Refuse to overwrite local changes if backup failed.
			return undefined;
		}

		// Validate every incoming supporting path using the shared validator before writing.
		const validFiles: { path: string; bytes: Uint8Array }[] = [];
		for (const file of skill.files) {
			const validated = validateSkillFilePath(file.path);
			if (!validated.ok) continue;
			const target = join(folderDir, validated.path);
			if (this.access.check(target, "write") !== undefined) {
				this.log(`skills sync: cannot write ${target} (denied by access policy)`);
				return undefined;
			}
			const bytes = file.encoding === "base64" ? Buffer.from(file.content, "base64") : Buffer.from(file.content, "utf8");
			validFiles.push({ path: validated.path, bytes });
		}

		mkdirSync(folderDir, { recursive: true });
		if (!writePlainFile(skillPath, Buffer.from(skill.body, "utf8"))) {
			this.log(`skills sync: refused to overwrite non-plain file ${skillPath}`);
			return undefined;
		}

		const nextPaths = new Set<string>();
		for (const f of validFiles) {
			const target = join(folderDir, f.path);
			if (!writePlainFile(target, f.bytes)) {
				this.log(`skills sync: refused to overwrite non-plain file ${target}`);
				return undefined;
			}
			nextPaths.add(f.path);
		}

		// Prune ONLY files that SkillsSync previously synced (never touch untracked local files!).
		for (const oldPath of prevTrackedFiles) {
			if (nextPaths.has(oldPath)) continue;
			const validated = validateSkillFilePath(oldPath);
			if (!validated.ok) continue;
			const target = join(folderDir, validated.path);
			if (this.access.check(target, "write") === undefined) {
				try {
					const st = lstatSync(target);
					if (st.isFile()) rmSync(target, { force: true });
				} catch {
					// Already gone.
				}
				this.pruneEmptyParents(dirname(target), folderDir);
			}
		}

		const rescanned = this.scanSingleFolder(skill.slug);
		const localHash = rescanned.status === "ok" ? rescanned.skill.contentHash : skill.contentHash;
		return {
			localHash,
			remoteHash: skill.contentHash,
			files: [...nextPaths].sort(),
			syncedAt: Date.now(),
		};
	}

	private pruneEmptyParents(dir: string, stopAt: string): void {
		let cur = dir;
		while (cur !== stopAt && cur.startsWith(stopAt)) {
			try {
				if (readdirSync(cur).length === 0) rmSync(cur, { recursive: true, force: true });
				else break;
			} catch {
				break;
			}
			cur = dirname(cur);
		}
	}

	/** Remove ONLY `SKILL.md` and tracked synced files inside `slug` (checking `protectedInside`, preserving unknown local files). */
	private removeLocalSkill(slug: string, trackedFiles: readonly string[]): boolean {
		const folderDir = join(this.dir, slug);
		if (!existsSync(folderDir)) return true;
		if (this.access.protectedInside?.(folderDir) !== undefined) {
			this.log(`skills sync: refused to remove "${slug}" (protected descendant inside folder)`);
			return false;
		}
		const skillPath = join(folderDir, "SKILL.md");
		if (this.access.check(skillPath, "write") !== undefined) return false;
		try {
			const st = lstatSync(skillPath);
			if (st.isFile()) rmSync(skillPath, { force: true });
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") return false;
		}
		for (const rel of trackedFiles) {
			const validated = validateSkillFilePath(rel);
			if (!validated.ok) continue;
			const target = join(folderDir, validated.path);
			if (this.access.check(target, "write") !== undefined) continue;
			try {
				const st = lstatSync(target);
				if (st.isFile()) rmSync(target, { force: true });
				this.pruneEmptyParents(dirname(target), folderDir);
			} catch {
				// Already gone.
			}
		}
		// Remove the skill folder itself ONLY if it is now completely empty (preserves any unknown local files).
		try {
			if (readdirSync(folderDir).length === 0) rmSync(folderDir, { recursive: true, force: true });
		} catch {
			// Ignore.
		}
		return !existsSync(skillPath);
	}

	private async runOnce(): Promise<void> {
		let manifest: readonly RemoteManifestItem[];
		try {
			manifest = await this.remote.manifest();
		} catch (error) {
			this.log(`skills sync failed: ${String(error)}`);
			this.scheduleRetry();
			return;
		}

		const scan = this.scanLocal();
		if (!scan.ok) {
			this.log(`skills sync aborted: could not scan ${this.dir} (${scan.error})`);
			this.scheduleRetry();
			return;
		}

		const state = this.readState();
		const remoteBySlug = new Map(manifest.map((item) => [item.slug, item]));
		const allSlugs = new Set([...scan.skills.keys(), ...remoteBySlug.keys(), ...Object.keys(state)]);

		// Safety check: if the skills directory disappeared while we had synced skills, or too many synced skills
		// vanished at once, refuse to propagate destructive deletes (likely unmounted/moved workspace).
		const pendingLocalDeletes: string[] = [];
		for (const slug of allSlugs) {
			const rem = remoteBySlug.get(slug);
			const prev = state[slug];
			if (rem && rem.deletedAt === undefined && !scan.skills.has(slug) && !scan.unreadable.has(slug) && prev && prev.remoteHash === rem.contentHash) {
				pendingLocalDeletes.push(slug);
			}
		}
		const blockDeletes =
			(scan.dirMissing && Object.keys(state).length > 0) || pendingLocalDeletes.length > MAX_AUTO_DELETES_PER_SYNC;
		if (blockDeletes && pendingLocalDeletes.length > 0) {
			this.log(
				`skills sync: refused to propagate ${pendingLocalDeletes.length} local deletions at once (${scan.dirMissing ? "skills directory is missing" : "exceeds safety cap"})`,
			);
		}

		let diskChanged = false;
		let stateChanged = false;
		let hadError = false;

		for (const slug of allSlugs) {
			if (!SKILL_SLUG_RE.test(slug) || slug.includes("..")) continue;
			if (scan.unreadable.has(slug)) continue; // Never delete or overwrite an unreadable skill!
			const loc = scan.skills.get(slug);
			const rem = remoteBySlug.get(slug);
			const prev = state[slug];

			try {
				// Cleanup stale sync state when remote is deleted/missing and local is already gone.
				if (!loc && (!rem || rem.deletedAt !== undefined)) {
					if (prev) {
						delete state[slug];
						stateChanged = true;
					}
					continue;
				}

				// Case 1: Remote is live, nothing on disk.
				if (rem && rem.deletedAt === undefined && !loc) {
					if (prev && prev.remoteHash === rem.contentHash) {
						if (blockDeletes) continue;
						const res = await this.remote.remove(slug, prev.remoteHash);
						if (res.deleted) {
							delete state[slug];
							stateChanged = true;
						} else if (res.conflict) {
							const full = await this.remote.get(slug);
							const entry = this.writeLocalSkill(full, prev.files, false);
							if (entry) {
								diskChanged = true;
								state[slug] = entry;
								stateChanged = true;
							}
						}
					} else {
						const full = await this.remote.get(slug);
						const entry = this.writeLocalSkill(full, prev?.files ?? [], false);
						if (entry) {
							diskChanged = true;
							state[slug] = entry;
							stateChanged = true;
						}
					}
					continue;
				}

				// Case 2: Local exists, remote missing or tombstoned.
				if (loc && (!rem || rem.deletedAt !== undefined)) {
					if (rem?.deletedAt !== undefined) {
						const unchangedSinceSync = prev !== undefined && prev.localHash === loc.contentHash;
						const olderThanDelete = prev === undefined && loc.mtime <= rem.deletedAt;
						if (unchangedSinceSync || olderThanDelete) {
							// Deleted in UI (either unchanged locally or from before this machine synced): remove tracked files.
							if (this.removeLocalSkill(slug, prev?.files ?? loc.filePaths)) {
								diskChanged = true;
								if (prev) {
									delete state[slug];
									stateChanged = true;
								}
							}
							continue;
						}
					}
					if (loc.incomplete) {
						this.log(`skills sync: skipping upload of incomplete local skill "${slug}"`);
						continue;
					}
					const put = await this.remote.put(slug, {
						body: loc.body,
						files: loc.files,
						mtime: loc.mtime,
						contentHash: loc.contentHash,
						baseHash: null,
					});
					if (put.ok) {
						state[slug] = { localHash: loc.contentHash, remoteHash: put.contentHash, files: loc.filePaths, syncedAt: Date.now() };
						stateChanged = true;
					} else {
						// Concurrent create on server: preserve local folder in .conflicts/ and pull server's version.
						const full = await this.remote.get(slug);
						const entry = this.writeLocalSkill(full, prev?.files ?? [], true);
						if (entry) {
							diskChanged = true;
							state[slug] = entry;
							stateChanged = true;
						}
					}
					continue;
				}

				// Case 3: Both live.
				if (loc && rem && rem.deletedAt === undefined) {
					if (loc.contentHash === rem.contentHash) {
						if (!prev || prev.localHash !== loc.contentHash || prev.remoteHash !== rem.contentHash) {
							state[slug] = { localHash: loc.contentHash, remoteHash: rem.contentHash, files: loc.filePaths, syncedAt: Date.now() };
							stateChanged = true;
						}
						continue;
					}
					const localUnchanged = prev !== undefined && loc.contentHash === prev.localHash;
					const remoteUnchanged = prev !== undefined && rem.contentHash === prev.remoteHash;

					if (localUnchanged) {
						const full = await this.remote.get(slug);
						const entry = this.writeLocalSkill(full, prev.files, false);
						if (entry) {
							diskChanged = true;
							state[slug] = entry;
							stateChanged = true;
						}
					} else if (remoteUnchanged) {
						if (loc.incomplete) {
							this.log(`skills sync: skipping upload of incomplete local skill "${slug}"`);
							continue;
						}
						const put = await this.remote.put(slug, {
							body: loc.body,
							files: loc.files,
							mtime: loc.mtime,
							contentHash: loc.contentHash,
							baseHash: prev.remoteHash,
						});
						if (put.ok) {
							state[slug] = { localHash: loc.contentHash, remoteHash: put.contentHash, files: loc.filePaths, syncedAt: Date.now() };
							stateChanged = true;
						} else {
							// Concurrent server edit between manifest and PUT: back up full local folder and pull remote.
							const full = await this.remote.get(slug);
							const entry = this.writeLocalSkill(full, prev.files, true);
							if (entry) {
								diskChanged = true;
								state[slug] = entry;
								stateChanged = true;
							}
						}
					} else {
						// Both changed (or first sync with differing copies): back up entire local folder and pull remote.
						const full = await this.remote.get(slug);
						const entry = this.writeLocalSkill(full, prev?.files ?? [], true);
						if (entry) {
							diskChanged = true;
							state[slug] = entry;
							stateChanged = true;
						}
					}
				}
			} catch (error) {
				hadError = true;
				this.log(`skills sync (${slug}): ${String(error)}`);
			}
		}

		if (stateChanged) this.writeState(state);
		if (diskChanged) this.onDiskChanged();
		if (hadError) this.scheduleRetry();
		else this.retryMs = RETRY_MIN_MS;
	}
}
