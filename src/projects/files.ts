import { contentTypeFor } from "../files/shares.ts";
import {
	type Listing,
	type Project,
	PROJECT_PREFIX,
	type ProjectFile,
	projectLimits,
	projectPath,
	type ProjectToken,
	REMOVED_PREFIX,
	type Removed,
	TOKEN_PREFIX,
	TRASH_KEPT_MS,
} from "./projects.ts";

/**
 * A folder project's files in R2 (bucket FILES): the master copy at `projects/<id>/files/<path>`, each written by a
 * single put (never a multipart upload), so its etag is its MD5 and the cloud machine compares with md5sum. A replaced
 * or deleted file is copied to `projects/<id>/trash/<epochMs>/<path>` first and kept TRASH_KEPT_MS; R2 has no rename.
 */

export type Writer = ProjectFile["by"];
export type TrashReason = "replaced" | "deleted" | "removed";
export type TrashedFile = { readonly key: string; readonly path: string; readonly size: number; readonly deletedAt: number; readonly reason: string };

export const filesPrefix = (id: string) => `projects/${id}/files/`;
export const trashPrefix = (id: string) => `projects/${id}/trash/`;
const fileKey = (id: string, path: string) => filesPrefix(id) + path;

/** An object's MD5 (hex): its etag, as every project object is written by one put. */
export function md5Of(object: Pick<R2Object, "etag" | "customMetadata">): string {
	return object.customMetadata?.md5 ?? object.etag;
}

/** The MD5 (hex) of bytes in memory. Workers' crypto.subtle digests MD5 too. */
export async function md5(bytes: Uint8Array): Promise<string> {
	return [...new Uint8Array(await crypto.subtle.digest("MD5", bytes))].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function fileOf(id: string, object: R2Object): ProjectFile {
	const by = object.customMetadata?.by;
	return {
		path: object.key.slice(filesPrefix(id).length),
		size: object.size,
		md5: md5Of(object),
		updatedAt: Date.parse(object.customMetadata?.updatedAt ?? "") || object.uploaded.getTime(),
		by: by === "agent" || by === "machine" ? by : "user",
	};
}

/** Every object under `prefix`, page by page. */
async function* listAll(bucket: R2Bucket, prefix: string): AsyncGenerator<R2Object> {
	let cursor: string | undefined;
	do {
		const page = await bucket.list({ prefix, cursor, include: ["customMetadata"] });
		yield* page.objects;
		cursor = page.truncated ? page.cursor : undefined;
	} while (cursor);
}

/** A folder's files, sorted by path, and their total size. */
export async function listFiles(bucket: R2Bucket, id: string): Promise<Listing> {
	const files: ProjectFile[] = [];
	for await (const object of listAll(bucket, filesPrefix(id))) files.push(fileOf(id, object));
	files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
	return { files, bytes: files.reduce((sum, file) => sum + file.size, 0) };
}

export function readFile(bucket: R2Bucket, id: string, path: string, options?: R2GetOptions): Promise<R2ObjectBody | null> {
	return bucket.get(fileKey(id, path), options) as Promise<R2ObjectBody | null>;
}

/** The MD5 R2 holds at `path` now, or null when there is no file there. */
export async function currentMd5(bucket: R2Bucket, id: string, path: string): Promise<string | null> {
	const object = await bucket.head(fileKey(id, path));
	return object === null ? null : md5Of(object);
}

const metadata = (path: string, by: Writer) => ({ httpMetadata: { contentType: contentTypeFor(path) }, customMetadata: { path, by, updatedAt: new Date().toISOString() } });

/**
 * Copy the file at `path` to the trash, before it is replaced or deleted; returns the trash copy's key, or undefined
 * when there is no such file. A copy that fails throws, so the caller changes nothing.
 */
export async function trashObject(bucket: R2Bucket, id: string, path: string, reason: TrashReason): Promise<{ key: string; md5: string } | undefined> {
	const object = await readFile(bucket, id, path);
	if (object === null) return undefined;
	const key = `${trashPrefix(id)}${Date.now()}/${path}`;
	await bucket.put(key, object.body.pipeThrough(new FixedLengthStream(object.size)), {
		httpMetadata: object.httpMetadata,
		customMetadata: { ...object.customMetadata, path, deletedAt: new Date().toISOString(), reason },
	});
	return { key, md5: md5Of(object) };
}

/** Why a write would take the folder over its limits, if it would. */
export function overLimits(listing: Listing, path: string, size: number): { error: string; status: number } | undefined {
	if (size > projectLimits.fileBytes) return { error: `A file is at most ${Math.floor(projectLimits.fileBytes / 1024 / 1024)} MB.`, status: 413 };
	const current = listing.files.find((file) => file.path === path);
	if (listing.bytes - (current?.size ?? 0) + size > projectLimits.folderBytes) return { error: `A folder holds at most ${limitText(projectLimits.folderBytes)}.`, status: 413 };
	if (current === undefined && listing.files.length + 1 > projectLimits.folderFiles) return { error: `A folder holds at most ${projectLimits.folderFiles} files.`, status: 409 };
	return undefined;
}

const limitText = (size: number) => (size >= 1024 ** 3 ? `${size / 1024 ** 3} GB` : `${Math.round(size / 1024 / 1024)} MB`);

/**
 * Write a file (`path` already checked), keeping the copy it replaces in the trash. Bytes in memory that match the
 * current file change nothing; a stream (the app's upload, the machine's write-back) can't be hashed before it is
 * stored, so its trash copy is dropped again when it turns out the same.
 */
export async function putFile(
	bucket: R2Bucket,
	id: string,
	path: string,
	body: Uint8Array | { stream: ReadableStream<Uint8Array>; length: number },
	by: Writer,
	listing: Listing,
): Promise<{ file: ProjectFile; unchanged: boolean } | { error: string; status: number }> {
	const length = body instanceof Uint8Array ? body.byteLength : body.length;
	const over = overLimits(listing, path, length);
	if (over !== undefined) return over;
	if (body instanceof Uint8Array) {
		const current = await bucket.head(fileKey(id, path));
		if (current !== null && md5Of(current) === (await md5(body))) return { file: fileOf(id, current), unchanged: true };
	}
	const trashed = await trashObject(bucket, id, path, "replaced");
	const data = body instanceof Uint8Array ? body : length === 0 ? new Uint8Array() : body.stream.pipeThrough(new FixedLengthStream(length));
	const stored = await bucket.put(fileKey(id, path), data, metadata(path, by));
	const unchanged = trashed !== undefined && md5Of(stored) === trashed.md5;
	if (unchanged) await bucket.delete(trashed.key);
	return { file: fileOf(id, stored), unchanged };
}

/** Delete a file into the trash; false when there was none. */
export async function deleteFile(bucket: R2Bucket, id: string, path: string): Promise<boolean> {
	if ((await trashObject(bucket, id, path, "deleted")) === undefined) return false;
	await bucket.delete(fileKey(id, path));
	return true;
}

/** A folder's trash, newest first. `key` is the R2 key after `trash/`: `<epochMs>/<path>`. */
export async function listTrash(bucket: R2Bucket, id: string): Promise<TrashedFile[]> {
	const files: TrashedFile[] = [];
	for await (const object of listAll(bucket, trashPrefix(id))) {
		const key = object.key.slice(trashPrefix(id).length);
		const slash = key.indexOf("/");
		files.push({ key, path: key.slice(slash + 1), size: object.size, deletedAt: Number(key.slice(0, slash)), reason: object.customMetadata?.reason ?? "deleted" });
	}
	return files.sort((a, b) => b.deletedAt - a.deletedAt);
}

/** Put a trashed copy back at its path (a current file there goes to the trash first); the copy leaves the trash. */
export async function restoreFile(bucket: R2Bucket, id: string, key: unknown, listing: Listing): Promise<{ file: ProjectFile } | { error: string; status: number }> {
	const match = typeof key === "string" ? key.match(/^(\d{1,15})\/(.+)$/) : null;
	const path = match === null ? undefined : projectPath(match[2]);
	if (path === undefined) return { error: "That is not a key from the trash.", status: 400 };
	const object = await bucket.get(trashPrefix(id) + key);
	if (object === null) return { error: "That file is not in the trash.", status: 404 };
	const over = overLimits(listing, path, object.size);
	if (over !== undefined) return over;
	await trashObject(bucket, id, path, "replaced");
	const stored = await bucket.put(fileKey(id, path), object.body.pipeThrough(new FixedLengthStream(object.size)), metadata(path, "user"));
	await bucket.delete(trashPrefix(id) + key);
	return { file: fileOf(id, stored) };
}

/**
 * The daily sweep (from the AgentDO's alarm): trash older than TRASH_KEPT_MS, the files of projects removed that long
 * ago, and one-time tokens left behind by a sync that never finished. Returns how many objects went.
 */
export async function sweepProjects(bucket: R2Bucket, kv: Pick<SyncKvStorage, "get" | "delete" | "list">, now = Date.now()): Promise<number> {
	let removed = 0;
	const drop = async (keys: string[]) => {
		for (let i = 0; i < keys.length; i += 1000) await bucket.delete(keys.slice(i, i + 1000));
		removed += keys.length;
	};
	for (const [, project] of kv.list<Project>({ prefix: PROJECT_PREFIX })) {
		if (project.kind !== "folder") continue;
		const old: string[] = [];
		for await (const object of listAll(bucket, trashPrefix(project.id))) {
			const at = Number(object.key.slice(trashPrefix(project.id).length).split("/")[0]);
			if (Number.isFinite(at) && now - at > TRASH_KEPT_MS) old.push(object.key);
		}
		await drop(old);
	}
	for (const [key, tombstone] of kv.list<Removed>({ prefix: REMOVED_PREFIX })) {
		if (now - tombstone.removedAt <= TRASH_KEPT_MS) continue;
		const all: string[] = [];
		for await (const object of listAll(bucket, `projects/${key.slice(REMOVED_PREFIX.length)}/`)) all.push(object.key);
		await drop(all);
		kv.delete(key);
	}
	for (const [key, grant] of kv.list<ProjectToken>({ prefix: TOKEN_PREFIX })) if (grant.expires < now) kv.delete(key);
	return removed;
}
