import { createHash, randomBytes } from "node:crypto";
import { constants, type Dirent, readdirSync } from "node:fs";
import { type FileHandle, link, lstat, mkdir, open, rename, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { err, FileError, ok, type Result } from "@earendil-works/pi-durable/env";

/**
 * File operations for notes media (runner/media.ts) that run in the confined file helper, like the agent's own file
 * methods: the notes folder is the agent's to write, so a symlink planted there must not lead the runner to hash,
 * upload, or overwrite a file outside it. Neither follows a symlink at the path itself, and the sandbox covers the rest.
 */

export type HashedFile = { readonly sha256: string; readonly size: number };
/** What the destination of a download must still be when it is installed: absent (null), or this size and time. */
export type Destination = { readonly size: number; readonly mtimeMs: number } | null;
/** A file under the pointers folder: its path relative to that folder, and its text if it is small enough to be one. */
export type PointerFile = { readonly rel: string; readonly size: number; readonly text?: string };

/** Pointer files are tiny; anything larger is not one, and is not read. */
export const MAX_POINTER_BYTES = 4096;

/**
 * A download that receives nothing for this long is given up (and tried again at the next sync): a stalled transfer
 * would otherwise hold the notes sync, and every tool call waiting on it, forever. Tests shorten it.
 */
export const mediaTiming = { stallMs: 60_000 };

function fileError(error: unknown, path: string): FileError {
	const code = (error as NodeJS.ErrnoException).code;
	const kind = code === "ENOENT" ? "not_found" : code === "EACCES" || code === "EPERM" ? "permission_denied" : code === "ELOOP" ? "invalid" : "unknown";
	return new FileError(kind, error instanceof Error ? error.message : String(error), path);
}

/** The SHA-256 and size of the regular file at `path`, read from one open descriptor. */
export async function hashFile(path: string): Promise<Result<HashedFile, FileError>> {
	let handle: FileHandle;
	try {
		handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
	} catch (error) {
		return err(fileError(error, path));
	}
	try {
		const stat = await handle.stat();
		if (!stat.isFile()) return err(new FileError("invalid", `${path} is not a regular file`, path));
		const hash = createHash("sha256");
		let size = 0;
		for await (const chunk of handle.createReadStream({ autoClose: false })) {
			hash.update(chunk as Buffer);
			size += (chunk as Buffer).length;
		}
		return ok({ sha256: hash.digest("hex"), size });
	} catch (error) {
		return err(fileError(error, path));
	} finally {
		await handle.close().catch(() => {});
	}
}

/**
 * Copy the regular file at `from` to `to`, a new file (its folders made as needed): never over anything already there,
 * and never through a symlink at either path. For keeping the workspace's unpushed notes (runner/notes.ts `keep`).
 */
export async function copyNew(from: string, to: string): Promise<Result<{ size: number }, FileError>> {
	let source: FileHandle | undefined;
	let target: FileHandle | undefined;
	try {
		// O_NONBLOCK: a pipe swapped in is opened at once, not waited on, and refused below.
		source = await open(from, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
		const stat = await source.stat();
		if (!stat.isFile()) return err(new FileError("invalid", `${from} is not a regular file`, from));
		await mkdir(dirname(to), { recursive: true });
		target = await open(to, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, stat.mode & 0o777);
		// No more than its size when opened: a file still growing is copied as it was, not followed.
		if (stat.size > 0) for await (const chunk of source.createReadStream({ autoClose: false, start: 0, end: stat.size - 1 })) await target.write(chunk as Buffer);
		return ok({ size: stat.size });
	} catch (error) {
		// Made here (O_EXCL) and cut short (the disk filled, say): a partial copy must not pass for a kept file.
		if (target !== undefined) {
			await target.close().catch(() => {});
			target = undefined;
			await rm(to, { force: true }).catch(() => {});
		}
		return err(fileError(error, to));
	} finally {
		await source?.close().catch(() => {});
		await target?.close().catch(() => {});
	}
}

/**
 * Every regular file under `root` (the pointers folder), without following symlinks (a symlinked root lists nothing),
 * with the text of the small ones, each read from a descriptor opened without following a symlink.
 */
export async function readPointerFiles(root: string): Promise<Result<PointerFile[], FileError>> {
	const found: PointerFile[] = [];
	try {
		if (!(await lstat(root)).isDirectory()) return ok(found);
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "ENOENT" ? ok(found) : err(fileError(error, root));
	}
	const walk = async (folder: string, prefix: string): Promise<void> => {
		let entries: Dirent[];
		try {
			entries = readdirSync(folder, { withFileTypes: true });
		} catch {
			return;
		}
		for (const entry of entries) {
			const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
			const path = join(folder, entry.name);
			if (entry.isDirectory()) await walk(path, rel);
			if (!entry.isFile()) continue;
			let handle: FileHandle | undefined;
			try {
				handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
				const { size } = await handle.stat();
				found.push({ rel, size, ...(size <= MAX_POINTER_BYTES && { text: await handle.readFile("utf8") }) });
			} catch {
				// Gone, or swapped for a symlink since the listing: not a pointer.
			} finally {
				await handle?.close().catch(() => {});
			}
		}
	};
	await walk(root, "");
	return ok(found);
}

/**
 * Fetch `url` into `path`, replacing what is there only once the whole file has arrived with the expected size and
 * hash: it is written beside the target under a temporary name, then put in place, but only if the target is still
 * what the caller saw (`destination`), so an edit made during the download is never overwritten.
 */
export async function downloadFile(url: string, path: string, expected: HashedFile, destination: Destination, signal?: AbortSignal): Promise<Result<HashedFile, FileError>> {
	const temp = join(dirname(path), `.${basename(path)}.download-${randomBytes(6).toString("hex")}`);
	let handle: FileHandle | undefined;
	// Given up after mediaTiming.stallMs without a byte, not after a fixed time for the whole file (a video can be large).
	const stall = new AbortController();
	let timer: ReturnType<typeof setTimeout> | undefined;
	const rearm = () => {
		clearTimeout(timer);
		timer = setTimeout(() => stall.abort(new Error(`download stalled: nothing for ${mediaTiming.stallMs / 1000} s`)), mediaTiming.stallMs);
	};
	try {
		await mkdir(dirname(path), { recursive: true });
		handle = await open(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o644);
		rearm();
		const response = await fetch(url, { signal: signal === undefined ? stall.signal : AbortSignal.any([signal, stall.signal]) });
		if (!response.ok || response.body === null) throw new Error(`download failed: HTTP ${response.status}`);
		const hash = createHash("sha256");
		let size = 0;
		for await (const chunk of response.body) {
			rearm();
			hash.update(chunk);
			size += chunk.length;
			if (size > expected.size) throw new Error(`download is larger than the expected ${expected.size} bytes`);
			await handle.write(chunk);
		}
		clearTimeout(timer);
		await handle.close();
		handle = undefined;
		const sha256 = hash.digest("hex");
		if (size !== expected.size || sha256 !== expected.sha256) throw new Error(`download does not match its pointer (got ${size} bytes, sha256 ${sha256})`);
		if (destination === null) {
			// Only if nothing appeared there meanwhile: a link fails when the name is taken.
			await link(temp, path);
			await rm(temp, { force: true });
		} else {
			const now = await lstat(path).catch(() => undefined);
			if (now === undefined || !now.isFile() || now.size !== destination.size || now.mtimeMs !== destination.mtimeMs) throw new Error("changed here during the download; kept this machine's copy");
			await rename(temp, path);
		}
		return ok({ sha256, size });
	} catch (error) {
		await handle?.close().catch(() => {});
		await rm(temp, { force: true }).catch(() => {});
		return err(fileError(error, path));
	} finally {
		clearTimeout(timer);
	}
}
