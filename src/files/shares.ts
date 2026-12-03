import type { Context } from "@earendil-works/chord/context";
import type { FileError, FileInfo, Result } from "@earendil-works/pi-durable/env";
import type { UploadResult } from "../runner/protocol.ts";
import { type GalleryItem, sharedFiles } from "../gallery.ts";

/**
 * Files the agent shares with the user: uploaded from a machine into R2 (`files/<id>/<name>`), kept until deleted, and
 * reachable at a private link (behind Access). The user can also make a public link (`public/<id>` marks it), which only
 * the user can turn on or off; the agent cannot.
 *
 * The machine sends the file itself, in parts, to a one-time upload URL (`/runner/upload/<token>`), so a large file
 * never passes through the runner's WebSocket or sits in memory; each part streams into an R2 multipart upload.
 */

/** Parts are this size, or larger for a file that would otherwise need more than MAX_PARTS of them. */
export const PART_BYTES = 64 * 1024 * 1024;
/** A part is one request to the Worker, whose body limit is 100 MB. */
export const MAX_PART_BYTES = 95 * 1024 * 1024;
/** R2's limit on parts per upload. */
export const MAX_PARTS = 10_000;
/** An upload URL stops working after this long. */
const UPLOAD_TTL_MS = 24 * 60 * 60_000;

/** The part size for a file, or undefined when it is too large to upload (about 950 GB). */
export function partSizeFor(size: number): number | undefined {
	const part = Math.max(PART_BYTES, Math.ceil(size / MAX_PARTS));
	return part > MAX_PART_BYTES ? undefined : part;
}

const TYPES: Record<string, string> = {
	gif: "image/gif",
	png: "image/png",
	jpg: "image/jpeg",
	jpeg: "image/jpeg",
	webp: "image/webp",
	avif: "image/avif",
	svg: "image/svg+xml",
	mp4: "video/mp4",
	m4v: "video/mp4",
	mov: "video/quicktime",
	webm: "video/webm",
	mp3: "audio/mpeg",
	m4a: "audio/mp4",
	wav: "audio/wav",
	ogg: "audio/ogg",
	pdf: "application/pdf",
	txt: "text/plain; charset=utf-8",
	md: "text/plain; charset=utf-8",
	csv: "text/plain; charset=utf-8",
	log: "text/plain; charset=utf-8",
	json: "application/json",
	html: "text/html; charset=utf-8",
	zip: "application/zip",
};

export function contentTypeFor(name: string): string {
	const extension = name.includes(".") ? name.split(".").at(-1)!.toLowerCase() : "";
	return TYPES[extension] ?? "application/octet-stream";
}

/** A random URL-safe id: 16 bytes (22 characters) for a file, more for an upload token. */
export function randomId(bytes = 16): string {
	const raw = crypto.getRandomValues(new Uint8Array(bytes));
	return btoa(String.fromCharCode(...raw)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

export const FILE_ID = /^[A-Za-z0-9_-]{22}$/;

/** Remove a shared file and its public link, if it had one; false when there was no such file. */
export async function deleteSharedFile(bucket: R2Bucket, id: string): Promise<boolean> {
	if (!FILE_ID.test(id)) return false;
	const listed = await bucket.list({ prefix: `files/${id}/` });
	await bucket.delete([...listed.objects.map((object) => object.key), `public/${id}`]);
	return listed.objects.length > 0;
}

/** A shared file's id from the id itself or either of its links (`/files/<id>/…`, `/s/<id>/…`). */
export function sharedFileId(text: string): string | undefined {
	const id = text.trim().match(/(?:^|\/(?:files|s)\/)([A-Za-z0-9_-]{22})(?:\/|$)/)?.[1];
	return id !== undefined && FILE_ID.test(id) ? id : undefined;
}

/** The file's own name, kept readable but without characters that would confuse a URL or a download. */
export function fileName(path: string): string {
	const base = path.split("/").filter(Boolean).at(-1) ?? "file";
	const clean = base.replace(/[\u0000-\u001f\u007f"\\]/g, "_").slice(0, 200);
	return clean === "" || clean === "." || clean === ".." ? "file" : clean;
}

/** The machine a file comes from: the run's chosen machine. */
export type Uploader = {
	absolutePath(path: string, context: Context): Promise<Result<string, FileError>>;
	fileInfo(path: string, context: Context): Promise<Result<FileInfo, FileError>>;
	uploadFile(path: string, url: string, partSize: number, context: Context): Promise<{ runnerId: string; result: Result<UploadResult, FileError> }>;
};

export type Shared = { readonly url: string; readonly name: string; readonly size: number; readonly runnerId?: string };

type Upload = { readonly key: string; readonly uploadId: string; readonly parts: Map<number, R2UploadedPart>; readonly expires: number };

export class FileShares {
	/** Uploads in progress, by their one-time token. */
	private readonly uploads = new Map<string, Upload>();
	private readonly bucket: R2Bucket;
	private readonly baseUrl: string;
	private readonly agent: string;

	constructor(bucket: R2Bucket, baseUrl: string, agent: string) {
		this.bucket = bucket;
		this.baseUrl = baseUrl.replace(/\/$/, "");
		this.agent = agent;
	}

	/** The shared files, newest first (the Artifacts page's list). */
	list(): Promise<GalleryItem[]> {
		return sharedFiles(this.bucket, this.baseUrl);
	}

	/** Delete a shared file by its id; false when there was none. */
	remove(id: string): Promise<boolean> {
		return deleteSharedFile(this.bucket, id);
	}

	/** Upload a file from the machine; returns its private link. Throws with a message for the agent. */
	async share(machine: Uploader, path: string, context: Context): Promise<Shared> {
		const absolute = await machine.absolutePath(path, context);
		if (!absolute.ok) throw new Error(absolute.error.message);
		const info = await machine.fileInfo(absolute.value, context);
		if (!info.ok) throw new Error(info.error.message);
		if (info.value.kind !== "file") throw new Error(`${absolute.value} is not a file`);
		const size = info.value.size;
		const partSize = partSizeFor(size);
		if (partSize === undefined) throw new Error(`${absolute.value} is too large to upload (${size} bytes)`);

		const id = randomId();
		const name = fileName(absolute.value);
		const key = `files/${id}/${name}`;
		const options = { httpMetadata: { contentType: contentTypeFor(name) }, customMetadata: { path: absolute.value, sharedAt: new Date().toISOString() } };
		const url = `${this.baseUrl}/files/${id}/${encodeURIComponent(name)}`;
		if (size === 0) {
			await this.bucket.put(key, new Uint8Array(), options);
			return { url, name, size };
		}

		const sent = await this.upload(machine, absolute.value, partSize, key, options, context);
		return { url, name, ...sent };
	}

	/**
	 * Save a file from the machine under a fixed key of the bucket (not a share: no link), replacing what is there once
	 * the whole file has arrived. Used for the cloud machine's workspace (src/cloud/workspace.ts) and a demo's files
 * (src/apps/demo.ts).
	 */
	async store(machine: Uploader, absolutePath: string, size: number, key: string, context: Context, contentType = "application/octet-stream"): Promise<number> {
		const partSize = partSizeFor(size);
		if (partSize === undefined) throw new Error(`${absolutePath} is too large to upload (${size} bytes)`);
		return (await this.upload(machine, absolutePath, partSize, key, { httpMetadata: { contentType } }, context)).size;
	}

	/** Stream a file from the machine into an R2 multipart upload at `key`, in parts sent to a one-time URL. */
	private async upload(machine: Uploader, path: string, partSize: number, key: string, options: R2MultipartOptions, context: Context): Promise<{ size: number; runnerId: string }> {
		const { token, url } = await this.begin(key, options);
		try {
			const { runnerId, result } = await machine.uploadFile(path, url, partSize, context);
			if (!result.ok) throw new Error(result.error.message);
			await this.finish(token, result.value.parts);
			return { size: result.value.size, runnerId };
		} catch (error) {
			await this.abort(token);
			throw error;
		}
	}

	/**
	 * Start an upload to `key`: the one-time URL the machine sends its parts to (`PUT url&part=N`), and the token that
	 * finishes it. A runner syncing notes media starts its own (src/notes/media.ts); `share` and `store` use it too.
	 */
	async begin(key: string, options: R2MultipartOptions): Promise<{ token: string; url: string }> {
		const upload = await this.bucket.createMultipartUpload(key, options);
		const token = randomId(32);
		this.uploads.set(token, { key, uploadId: upload.uploadId, parts: new Map(), expires: Date.now() + UPLOAD_TTL_MS });
		return { token, url: `${this.baseUrl}/runner/upload/${token}?agent=${encodeURIComponent(this.agent)}` };
	}

	/** Complete an upload once the machine says it sent `parts` parts; returns the stored object's size. */
	async finish(token: string, parts: number): Promise<number> {
		const entry = this.uploads.get(token);
		if (entry === undefined) throw new Error("unknown or finished upload");
		try {
			const arrived = [...entry.parts.values()].sort((a, b) => a.partNumber - b.partNumber);
			if (arrived.length !== parts) throw new Error(`the machine sent ${parts} parts, but ${arrived.length} arrived`);
			return (await this.bucket.resumeMultipartUpload(entry.key, entry.uploadId).complete(arrived)).size;
		} catch (error) {
			await this.abort(token);
			throw error;
		} finally {
			this.uploads.delete(token);
		}
	}

	/** Give up on an upload: its parts are dropped. */
	async abort(token: string): Promise<void> {
		const entry = this.uploads.get(token);
		this.uploads.delete(token);
		if (entry !== undefined) await this.bucket.resumeMultipartUpload(entry.key, entry.uploadId).abort().catch(() => {});
	}

	/** One part from the machine: `PUT /runner/upload/<token>?part=N`, streamed into R2. */
	async receive(request: Request, token: string): Promise<Response> {
		const entry = this.uploads.get(token);
		if (entry === undefined || entry.expires < Date.now()) return new Response("unknown or finished upload", { status: 404 });
		if (request.method !== "PUT") return new Response("expected PUT", { status: 405 });
		const part = Number(new URL(request.url).searchParams.get("part"));
		if (!Number.isInteger(part) || part < 1 || part > MAX_PARTS) return new Response("bad part number", { status: 400 });
		const length = Number(request.headers.get("content-length"));
		if (!Number.isSafeInteger(length) || length < 0 || length > MAX_PART_BYTES) return new Response("a part needs its length", { status: 411 });
		const body = request.body === null || length === 0 ? new Uint8Array() : request.body.pipeThrough(new FixedLengthStream(length));
		const uploaded = await this.bucket.resumeMultipartUpload(entry.key, entry.uploadId).uploadPart(part, body);
		entry.parts.set(part, uploaded);
		return new Response(null, { status: 200 });
	}
}
