import { createHash, randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { type FileHandle, mkdir, open, rename, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { err, FileError, ok, type Result } from "@earendil-works/pi-durable/env";

/**
 * File operations for notes media (runner/media.ts) that run in the confined file helper, like the agent's own file
 * methods: the notes folder is the agent's to write, so a symlink planted there must not lead the runner to hash,
 * upload, or overwrite a file outside it. Neither follows a symlink at the path itself, and the sandbox covers the rest.
 */

export type HashedFile = { readonly sha256: string; readonly size: number };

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
 * Fetch `url` into `path`, replacing what is there only once the whole file has arrived with the expected size and
 * hash: it is written beside the target under a temporary name, then renamed over it.
 */
export async function downloadFile(url: string, path: string, expected: HashedFile, signal?: AbortSignal): Promise<Result<HashedFile, FileError>> {
	const temp = join(dirname(path), `.${basename(path)}.download-${randomBytes(6).toString("hex")}`);
	let handle: FileHandle | undefined;
	try {
		await mkdir(dirname(path), { recursive: true });
		handle = await open(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o644);
		const response = await fetch(url, { signal });
		if (!response.ok || response.body === null) throw new Error(`download failed: HTTP ${response.status}`);
		const hash = createHash("sha256");
		let size = 0;
		for await (const chunk of response.body) {
			hash.update(chunk);
			size += chunk.length;
			if (size > expected.size) throw new Error(`download is larger than the expected ${expected.size} bytes`);
			await handle.write(chunk);
		}
		await handle.close();
		handle = undefined;
		const sha256 = hash.digest("hex");
		if (size !== expected.size || sha256 !== expected.sha256) throw new Error(`download does not match its pointer (got ${size} bytes, sha256 ${sha256})`);
		await rename(temp, path);
		return ok({ sha256, size });
	} catch (error) {
		await handle?.close().catch(() => {});
		await rm(temp, { force: true }).catch(() => {});
		return err(fileError(error, path));
	}
}
