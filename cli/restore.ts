import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";
import { createGunzip } from "node:zlib";
import { checkBackup } from "./backup.ts";

/** Lines sent at once: as many as make this much text, so no request is large or long. */
const BATCH_CHARS = 4_000_000;

export type RestoreCounts = { readonly tables: number; readonly rows: number; readonly keys: number; readonly files: number };

/** How a step is asked of the server: `path` with its query, and the lines for a batch. Throws with the server's words. */
export type RestorePost = (path: string, body?: string) => Promise<unknown>;

/**
 * Puts the backup file at `path` into the install `post` reaches (src/backup/restore.ts): the file is checked whole
 * first, then its lines go in numbered batches, and the install starts again over them. `told` hears how far it is.
 */
export async function sendRestore(path: string, post: RestorePost, told: (lines: number) => void = () => {}): Promise<RestoreCounts> {
	await checkBackup(path);
	await post("/restore?step=begin");
	let batch: string[] = [];
	let chars = 0;
	let n = 0;
	let sent = 0;
	const flush = async () => {
		if (batch.length === 0) return;
		await post(`/restore?step=lines&n=${n++}`, batch.join("\n"));
		sent += batch.length;
		told(sent);
		batch = [];
		chars = 0;
	};
	try {
		for await (const line of createInterface({ input: createReadStream(path).pipe(createGunzip()), crlfDelay: Number.POSITIVE_INFINITY })) {
			if (line === "") continue;
			if (chars + line.length > BATCH_CHARS) await flush();
			batch.push(line);
			chars += line.length;
		}
		await flush();
		return ((await post("/restore?step=finish")) as { counts: RestoreCounts }).counts;
	} catch (error) {
		// What was staged is of no use half done; the install itself is untouched.
		await post("/restore?step=cancel").catch(() => undefined);
		throw error;
	}
}
