import { createReadStream, createWriteStream, existsSync, renameSync, rmSync, statSync } from "node:fs";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGunzip } from "node:zlib";

/** A backup's counts, from its last line (src/backup/export.ts). */
export type BackupEnd = { readonly tables: number; readonly rows: number; readonly keys: number; readonly files: number; readonly skipped: number };

/**
 * Whether the backup file at `path` is whole: it unpacks, and its last line is the `end` line. The server closes the
 * connection the same way for a backup that failed part way, so the file itself is the only proof.
 */
export async function checkBackup(path: string): Promise<BackupEnd> {
	let tail = "";
	const unpacked = createReadStream(path).pipe(createGunzip());
	try {
		for await (const chunk of unpacked.setEncoding("utf8") as AsyncIterable<string>) {
			tail += chunk;
			// Only the last line matters, and a line may be long: keep what follows the last full line but one.
			const cut = tail.lastIndexOf("\n", tail.length - 2);
			if (cut >= 0) tail = tail.slice(cut + 1);
		}
	} catch {
		throw new Error("the backup was cut short");
	}
	let last: (Partial<BackupEnd> & { end?: boolean; error?: string }) | undefined;
	try {
		last = JSON.parse(tail.trim()) as typeof last;
	} catch {
		last = undefined;
	}
	if (last?.end === true) return last as BackupEnd;
	throw new Error(typeof last?.error === "string" ? `the backup failed part way: ${last.error}` : "the backup was cut short");
}

/**
 * Saves a backup's bytes at `path`, never over a file that is there, and only once it is known whole: it is written
 * beside it as `<path>.part` first, and that is removed if anything goes wrong.
 */
export async function saveBackup(body: ReadableStream<Uint8Array>, path: string): Promise<BackupEnd & { readonly bytes: number }> {
	if (existsSync(path)) throw new Error(`${path} is already there`);
	const part = `${path}.part`;
	try {
		// Everything the install knows is in it: readable by this user only.
		await pipeline(Readable.fromWeb(body as never), createWriteStream(part, { mode: 0o600, flags: "wx" }));
		const end = await checkBackup(part);
		renameSync(part, path);
		return { ...end, bytes: statSync(path).size };
	} catch (error) {
		rmSync(part, { force: true });
		throw error;
	}
}
