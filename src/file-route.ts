import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { RemoteExecutionEnv } from "./runner/remote-env.ts";
import type { WorkspaceEnv } from "./workspace/env.ts";

/**
 * Serves an image, video, or audio file from a machine to the chat, so media the agent made (a chart, a GIF, a clip)
 * shows where it is mentioned: the web app points media in the agent's Markdown at `/file?path=…`. Only media types are
 * served, never HTML or scripts, since the response comes from the app's own origin; the runner's access rules decide
 * which paths may be read.
 *
 * The file is read from the machine a slice at a time: a Range request (how browsers fetch video, and how they seek)
 * gets one slice, and a plain request streams the whole file slice by slice, so no size limit applies.
 */

/** One read from the machine; it crosses the runner's WebSocket as one frame. */
export const SLICE_BYTES = 4 * 1024 * 1024;

const MEDIA_TYPES: Record<string, string> = {
	gif: "image/gif",
	png: "image/png",
	jpg: "image/jpeg",
	jpeg: "image/jpeg",
	webp: "image/webp",
	avif: "image/avif",
	svg: "image/svg+xml",
	mp4: "video/mp4",
	m4v: "video/mp4",
	webm: "video/webm",
	mov: "video/quicktime",
	ogv: "video/ogg",
	mp3: "audio/mpeg",
	m4a: "audio/mp4",
	aac: "audio/aac",
	wav: "audio/wav",
	ogg: "audio/ogg",
	oga: "audio/ogg",
	flac: "audio/flac",
};

export type FileSource = Pick<RemoteExecutionEnv, "fileInfo" | "readRange"> | Pick<WorkspaceEnv, "fileInfo" | "readRange">;

/** `~/x` against the machine's home; anything else must already be absolute. */
export function machinePath(raw: string, home: string | undefined): string | undefined {
	if (raw.startsWith("file://")) raw = decodeURIComponent(raw.slice("file://".length));
	if (raw === "~" || raw.startsWith("~/")) return home === undefined ? undefined : `${home}${raw.slice(1)}`;
	return raw.startsWith("/") ? raw : undefined;
}

/** A single `bytes=` range as inclusive offsets, "unsatisfiable", or undefined for none (or one not understood). */
export function byteRange(header: string | null, size: number): { start: number; end: number } | "unsatisfiable" | undefined {
	const match = header === null ? null : /^bytes=(\d*)-(\d*)$/.exec(header.trim());
	if (match === null || (match[1] === "" && match[2] === "")) return undefined;
	if (match[1] === "") {
		const suffix = Number(match[2]);
		return suffix === 0 || size === 0 ? "unsatisfiable" : { start: Math.max(0, size - suffix), end: size - 1 };
	}
	const start = Number(match[1]);
	const end = match[2] === "" ? size - 1 : Math.min(Number(match[2]), size - 1);
	return start >= size || end < start ? "unsatisfiable" : { start, end };
}

export async function serveFile(request: Request, raw: string, env: FileSource | undefined, home: string | undefined): Promise<Response> {
	const text = (status: number, message: string, extra: Record<string, string> = {}) =>
		new Response(message, { status, headers: { "content-type": "text/plain; charset=utf-8", ...extra } });
	if (env === undefined) return text(503, "No machine is connected to read this file from.");
	const path = machinePath(raw, home);
	if (path === undefined) return text(400, "The path must be absolute or start with ~/.");
	const type = MEDIA_TYPES[path.split(".").at(-1)?.toLowerCase() ?? ""];
	if (type === undefined) return text(415, "Only images, video, and audio can be shown in the chat.");

	const failed = (error: { code?: string; message?: string }) =>
		text(error.code === "not_found" ? 404 : error.code === "permission_denied" ? 403 : 502, error.message ?? "the file could not be read");
	const info = await env.fileInfo(path, BACKGROUND_CONTEXT);
	if (!info.ok) return failed(info.error);
	if (info.value.kind !== "file") return text(404, `${path} is not a file.`);
	const size = info.value.size;
	// A regenerated file keeps its path, so the browser revalidates instead of caching blindly.
	const etag = `"${size}-${Math.trunc(info.value.mtimeMs)}"`;
	const headers: Record<string, string> = {
		"content-type": type,
		etag,
		"accept-ranges": "bytes",
		"cache-control": "private, no-cache",
		"x-content-type-options": "nosniff",
		// An SVG opened directly still cannot run script on the app's origin.
		"content-security-policy": "default-src 'none'; img-src data:; style-src 'unsafe-inline'; sandbox",
	};
	if (request.headers.get("if-none-match") === etag) return new Response(null, { status: 304, headers });

	const range = byteRange(request.headers.get("range"), size);
	if (range === "unsatisfiable") return text(416, "That range is outside the file.", { "content-range": `bytes */${size}` });
	if (range !== undefined) {
		// One slice per request; the browser asks again from where this one ends.
		const slice = await env.readRange(path, range.start, Math.min(range.end - range.start + 1, SLICE_BYTES), BACKGROUND_CONTEXT);
		if (!slice.ok) return failed(slice.error);
		const end = range.start + slice.value.length - 1;
		return new Response(slice.value, {
			status: 206,
			headers: { ...headers, "content-range": `bytes ${range.start}-${end}/${size}`, "content-length": String(slice.value.length) },
		});
	}

	let offset = 0;
	const body = new ReadableStream<Uint8Array>({
		async pull(controller) {
			if (offset >= size) return controller.close();
			const slice = await env.readRange(path, offset, Math.min(SLICE_BYTES, size - offset), BACKGROUND_CONTEXT);
			if (!slice.ok || slice.value.length === 0) return controller.error(new Error(slice.ok ? `${path} got shorter while it was read` : slice.error.message));
			offset += slice.value.length;
			controller.enqueue(slice.value);
		},
	});
	return new Response(size === 0 ? null : body.pipeThrough(new FixedLengthStream(size)), { headers });
}
