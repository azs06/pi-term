import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";

/**
 * Serves an image from a machine to the chat, so a picture the agent made (a chart, a GIF) shows where it is mentioned:
 * the web app points images in the agent's Markdown at `/file?path=…`. Only images are served, never HTML or scripts,
 * since the response comes from the app's own origin; the runner's access rules decide which paths may be read.
 */

/** Larger files are refused: the bytes cross the runner's WebSocket in one frame. */
export const MAX_FILE_BYTES = 16 * 1024 * 1024;

const IMAGE_TYPES: Record<string, string> = {
	gif: "image/gif",
	png: "image/png",
	jpg: "image/jpeg",
	jpeg: "image/jpeg",
	webp: "image/webp",
	avif: "image/avif",
	svg: "image/svg+xml",
};

/** `~/x` against the machine's home; anything else must already be absolute. */
export function machinePath(raw: string, home: string | undefined): string | undefined {
	if (raw.startsWith("file://")) raw = decodeURIComponent(raw.slice("file://".length));
	if (raw === "~" || raw.startsWith("~/")) return home === undefined ? undefined : `${home}${raw.slice(1)}`;
	return raw.startsWith("/") ? raw : undefined;
}

export async function serveFile(request: Request, raw: string, env: ExecutionEnv | undefined, home: string | undefined): Promise<Response> {
	const text = (status: number, message: string) => new Response(message, { status, headers: { "content-type": "text/plain; charset=utf-8" } });
	if (env === undefined) return text(503, "No machine is connected to read this file from.");
	const path = machinePath(raw, home);
	if (path === undefined) return text(400, "The path must be absolute or start with ~/.");
	const type = IMAGE_TYPES[path.split(".").at(-1)?.toLowerCase() ?? ""];
	if (type === undefined) return text(415, "Only images can be shown in the chat.");

	const failed = (error: { code?: string; message?: string }) =>
		text(error.code === "not_found" ? 404 : error.code === "permission_denied" ? 403 : 502, error.message ?? "the file could not be read");
	const info = await env.fileInfo(path, BACKGROUND_CONTEXT);
	if (!info.ok) return failed(info.error);
	if (info.value.kind !== "file") return text(404, `${path} is not a file.`);
	if (info.value.size > MAX_FILE_BYTES) return text(413, `${path} is larger than ${MAX_FILE_BYTES / 1024 / 1024} MB.`);
	// A regenerated file keeps its path, so the browser revalidates instead of caching blindly.
	const etag = `"${info.value.size}-${Math.trunc(info.value.mtimeMs)}"`;
	const headers = {
		"content-type": type,
		etag,
		"cache-control": "private, no-cache",
		"x-content-type-options": "nosniff",
		// An SVG opened directly still cannot run script on the app's origin.
		"content-security-policy": "default-src 'none'; img-src data:; style-src 'unsafe-inline'; sandbox",
	};
	if (request.headers.get("if-none-match") === etag) return new Response(null, { status: 304, headers });
	const bytes = await env.readBinaryFile(path, BACKGROUND_CONTEXT);
	if (!bytes.ok) return failed(bytes.error);
	return new Response(bytes.value, { headers });
}
