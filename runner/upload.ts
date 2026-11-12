import { open } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { err, FileError, ok, type Result } from "@earendil-works/pi-durable/env";
import type { UploadResult } from "../src/runner/protocol.ts";

/** A part that fails is sent again this many times before the upload gives up. */
const PART_ATTEMPTS = 3;
/**
 * How long one part may take before it is given up (and sent again): a floor, or the part's size at a slow but working
 * rate, whichever is longer. Per part, so a multi-GB upload is never cut off for its size, while a stalled connection
 * cannot hold the notes sync, or a save of ~/cloud, forever.
 */
export const partTiming = { minMs: 120_000, bytesPerSecond: 128 * 1024 };

function partTimeoutMs(bytes: number): number {
	return Math.max(partTiming.minMs, Math.ceil((bytes / partTiming.bytesPerSecond) * 1000));
}

function fileError(error: unknown, path: string): FileError {
	const code = (error as NodeJS.ErrnoException).code;
	const kind = code === "ENOENT" ? "not_found" : code === "EACCES" || code === "EPERM" ? "permission_denied" : code === "EISDIR" ? "is_directory" : "unknown";
	return new FileError(kind, error instanceof Error ? error.message : String(error), path);
}

/**
 * Send the file at `path` to `url` in parts of `partSize` bytes (`PUT url&part=N`, from 1). The file is opened once and
 * every part is read from that descriptor, so the file that passed the access check is the one sent, whatever happens
 * to the path meanwhile. Each part streams from disk; none is held in memory whole.
 */
export async function uploadFile(path: string, url: string, partSize: number, signal?: AbortSignal): Promise<Result<UploadResult, FileError>> {
	if (!Number.isSafeInteger(partSize) || partSize < 1) return err(new FileError("invalid", "the part size must be a positive integer", path));
	let handle: FileHandle;
	try {
		handle = await open(path, "r");
	} catch (error) {
		return err(fileError(error, path));
	}
	try {
		const stat = await handle.stat();
		if (!stat.isFile()) return err(new FileError("invalid", `${path} is not a regular file`, path));
		const parts = Math.max(1, Math.ceil(stat.size / partSize));
		for (let part = 1; part <= parts; part++) {
			const start = (part - 1) * partSize;
			const end = Math.min(stat.size, start + partSize);
			for (let attempt = 1; ; attempt++) {
				if (signal?.aborted) return err(new FileError("aborted", "the upload was cancelled", path));
				try {
					// The caller's signal alone decides whether to go on: a part that timed out is sent again.
					const limit = AbortSignal.timeout(partTimeoutMs(end - start));
					await putPart(url, part, handle, start, end, signal === undefined ? limit : AbortSignal.any([signal, limit]));
					break;
				} catch (error) {
					if (attempt >= PART_ATTEMPTS || signal?.aborted) {
						return err(new FileError("unknown", `uploading part ${part} of ${parts} failed: ${error instanceof Error ? error.message : error}`, path));
					}
				}
			}
		}
		return ok({ size: stat.size, parts });
	} catch (error) {
		return err(fileError(error, path));
	} finally {
		await handle.close().catch(() => {});
	}
}

/** A range is read in one piece, so it is capped; a caller wanting more asks again from where it stopped. */
export const MAX_RANGE_BYTES = 8 * 1024 * 1024;

/** Up to `length` bytes of the file at `path` from `offset` (fewer at the end of the file; none past it). */
export async function readRange(path: string, offset: number, length: number): Promise<Result<Uint8Array, FileError>> {
	if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) || length < 0) {
		return err(new FileError("invalid", "the offset and length must be non-negative integers", path));
	}
	let handle: FileHandle;
	try {
		handle = await open(path, "r");
	} catch (error) {
		return err(fileError(error, path));
	}
	try {
		if (!(await handle.stat()).isFile()) return err(new FileError("invalid", `${path} is not a regular file`, path));
		const buffer = new Uint8Array(Math.min(length, MAX_RANGE_BYTES));
		let filled = 0;
		while (filled < buffer.length) {
			const { bytesRead } = await handle.read(buffer, filled, buffer.length - filled, offset + filled);
			if (bytesRead === 0) break;
			filled += bytesRead;
		}
		return ok(buffer.subarray(0, filled));
	} catch (error) {
		return err(fileError(error, path));
	} finally {
		await handle.close().catch(() => {});
	}
}

/** One part: bytes [start, end) of the open file, streamed with its exact length. */
function putPart(url: string, part: number, handle: FileHandle, start: number, end: number, signal?: AbortSignal): Promise<void> {
	return new Promise((resolve, reject) => {
		const target = new URL(url);
		target.searchParams.set("part", String(part));
		const send = target.protocol === "https:" ? httpsRequest : httpRequest;
		const request = send(
			target,
			{ method: "PUT", headers: { "content-length": String(end - start), "content-type": "application/octet-stream" }, signal },
			(response) => {
				let body = "";
				response.setEncoding("utf8");
				response.on("data", (chunk: string) => {
					if (body.length < 500) body += chunk;
				});
				response.on("end", () => (response.statusCode === 200 ? resolve() : reject(new Error(`HTTP ${response.statusCode} ${body.trim().slice(0, 200)}`))));
				response.on("error", reject);
			},
		);
		request.on("error", reject);
		if (end === start) {
			request.end();
			return;
		}
		// The descriptor stays open for the next part.
		const stream = handle.createReadStream({ start, end: end - 1, autoClose: false });
		stream.on("error", (error) => request.destroy(error));
		stream.pipe(request);
	});
}
