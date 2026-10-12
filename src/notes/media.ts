import { type FileShares, partSizeFor, randomId } from "../files/shares.ts";

/**
 * Notes media (videos) live in R2, never in the notes repo: a runner keeps them out of git and commits a small pointer
 * instead (runner/media.ts). The blobs are content-addressed, `notes-media/<sha256>`, so a video both machines have is
 * stored once and a rename uploads nothing. They are never deleted here: an older pointer in the notes history can
 * still bring a video back.
 *
 * A runner asks with its own credential (`POST /runner/media`): whether a blob is here, where to send one (the parts
 * go to a one-time upload URL, as for shared files), and where to fetch one (a one-time `GET /runner/media/<token>`,
 * so the runner's sandboxed file helper, which holds no credential, can download it). The Worker cannot hash a
 * multipart upload, so it checks only the size; the machine that downloads a blob checks its hash.
 */

export const MEDIA_PREFIX = "notes-media/";
export const SHA256 = /^[0-9a-f]{64}$/;
/** A download link stops working after this long. */
const DOWNLOAD_TTL_MS = 60 * 60_000;
const TOKEN = /^[A-Za-z0-9_-]{43}$/;

export type MediaRequest =
	| { readonly op: "put"; readonly sha256: string; readonly size: number }
	| { readonly op: "finish"; readonly token: string; readonly sha256: string; readonly size: number; readonly parts: number }
	| { readonly op: "get"; readonly sha256: string };

/** `put`: the blob is already stored, or where to send it. `finish`: stored. `get`: where to fetch it. */
export type MediaAnswer =
	| { readonly exists: true }
	| { readonly token: string; readonly url: string; readonly partSize: number }
	| { readonly stored: true }
	| { readonly url: string; readonly size: number }
	| { readonly error: string };

/** Where download tokens are kept: the AgentDO's storage, so a link survives the object being evicted. */
export type TokenStore = {
	get<T>(key: string): T | undefined;
	put(key: string, value: unknown): void;
	delete(key: string): unknown;
};

type Download = { readonly key: string; readonly expires: number };

export class NotesMedia {
	private readonly bucket: R2Bucket;
	private readonly shares: Pick<FileShares, "begin" | "finish" | "abort">;
	private readonly tokens: TokenStore;
	private readonly baseUrl: string;
	private readonly agent: string;

	constructor(bucket: R2Bucket, shares: Pick<FileShares, "begin" | "finish" | "abort">, tokens: TokenStore, baseUrl: string, agent: string) {
		this.bucket = bucket;
		this.shares = shares;
		this.tokens = tokens;
		this.baseUrl = baseUrl.replace(/\/$/, "");
		this.agent = agent;
	}

	/** One request from an authenticated runner. */
	async answer(request: MediaRequest): Promise<MediaAnswer> {
		if (typeof request?.sha256 !== "string" || !SHA256.test(request.sha256)) return { error: "sha256 must be 64 lowercase hex digits" };
		const key = MEDIA_PREFIX + request.sha256;
		if (request.op === "get") {
			const head = await this.bucket.head(key);
			if (head === null) return { error: `no media ${request.sha256}` };
			const token = randomId(32);
			this.tokens.put(`media-token:${token}`, { key, expires: Date.now() + DOWNLOAD_TTL_MS } satisfies Download);
			return { url: `${this.baseUrl}/runner/media/${token}?agent=${encodeURIComponent(this.agent)}`, size: head.size };
		}
		if (!Number.isSafeInteger(request.size) || request.size < 0) return { error: "size must be a byte count" };
		if (request.op === "put") {
			const head = await this.bucket.head(key);
			if (head !== null && head.size === request.size) return { exists: true };
			const partSize = partSizeFor(request.size);
			if (partSize === undefined) return { error: `${request.size} bytes is too large to store` };
			const { token, url } = await this.shares.begin(key, { httpMetadata: { contentType: "application/octet-stream" } });
			return { token, url, partSize };
		}
		if (request.op === "finish") {
			if (!Number.isSafeInteger(request.parts) || request.parts < 1) return { error: "parts must be a count" };
			try {
				const size = await this.shares.finish(request.token, request.parts);
				if (size !== request.size) {
					await this.bucket.delete(key);
					return { error: `stored ${size} bytes, expected ${request.size}` };
				}
				return { stored: true };
			} catch (error) {
				return { error: error instanceof Error ? error.message : String(error) };
			}
		}
		return { error: "unknown op" };
	}

	/** `GET /runner/media/<token>`: the blob behind a download link, once. */
	async serve(token: string): Promise<Response> {
		if (!TOKEN.test(token)) return new Response("unknown or expired", { status: 404 });
		const download = this.tokens.get<Download>(`media-token:${token}`);
		this.tokens.delete(`media-token:${token}`);
		if (download === undefined || download.expires < Date.now()) return new Response("unknown or expired", { status: 404 });
		const object = await this.bucket.get(download.key);
		if (object === null) return new Response("no such media", { status: 404 });
		return new Response(object.body, { headers: { "content-type": "application/octet-stream", "content-length": String(object.size) } });
	}
}
