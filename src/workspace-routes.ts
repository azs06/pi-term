import { otherOrigin } from "./auth.ts";
import { MAX_TEXT_BYTES } from "./browse.ts";
import { byteRange } from "./file-route.ts";
import { contentTypeFor } from "./files/meta.ts";
import { crossSiteRefusal } from "./runner/pairing.ts";
import type { WorkspaceDO } from "./workspace/do.ts";
import { absolute, isInside, nameOf, ROOT } from "./workspace/paths.ts";
import type { Failure } from "./workspace/protocol.ts";
import type { Writer } from "./workspace/store.ts";

/**
 * HTTP routes for the web app's Files view over the cloud workspace (`/workspace/*`), handled directly in the Worker
 * so large R2 uploads/downloads stream without transiting AgentDO and Files works with no machine paired.
 */

export const MAX_UPLOAD_BYTES = 95 * 1024 * 1024;
const MAX_ENTRIES = 500;
const INLINE = /^(image|video|audio)\/|^application\/pdf$/;

function workspacePath(raw: string | null): string | undefined {
	if (raw === null || raw === "") return undefined;
	const resolved = absolute(raw, ROOT);
	return isInside(resolved, ROOT) ? resolved : undefined;
}

function errorStatus(error: Failure): number {
	if (error.errno === "CONFLICT" || error.errno === "EEXIST" || error.errno === "ENOTEMPTY") return 409;
	switch (error.code) {
		case "not_found":
			return 404;
		case "permission_denied":
			return 403;
		case "is_directory":
		case "not_directory":
		case "invalid":
			return 400;
		case "not_supported":
			return 501;
		default:
			return 500;
	}
}

function fail(error: Failure): Response {
	return Response.json({ error: error.message, ...(error.errno !== undefined && { code: error.errno }) }, { status: errorStatus(error) });
}

/** Origin / Sec-Fetch-Site guard for non-JSON state-changing routes (PUT / DELETE), matching `otherOrigin` and `crossSiteRefusal`. */
function mutationOriginRefusal(request: Request): string | undefined {
	const site = request.headers.get("sec-fetch-site");
	if (site !== null && site !== "same-origin" && site !== "none") return `a ${site} request can't do this`;
	if (otherOrigin(request)) return "a request from another origin can't do this";
	return undefined;
}

function parseNonNegInt(raw: string | null): number | undefined {
	if (raw === null || !/^\d+$/.test(raw)) return undefined;
	const value = Number(raw);
	return Number.isSafeInteger(value) ? value : undefined;
}

/** Stream wrapper that aborts if an upload body without Content-Length exceeds `limit` bytes. */
function cappedStream(body: ReadableStream<Uint8Array>, limit: number): ReadableStream<Uint8Array> {
	let seen = 0;
	return body.pipeThrough(
		new TransformStream<Uint8Array, Uint8Array>({
			transform(chunk, controller) {
				seen += chunk.byteLength;
				if (seen > limit) return controller.error(new UploadTooLarge());
				controller.enqueue(chunk);
			},
		}),
	);
}

class UploadTooLarge extends Error {
	constructor() {
		super("Files up to 95 MB only.");
	}
}

function userWriter(): Writer {
	return { by: "user", batch: crypto.randomUUID() };
}

const OUTSIDE = "Path must stay inside ~/workspace";

/** Refuses a path that a link takes out of ~/workspace; `last`: when the change follows a link at the path itself too. */
async function outside(workspace: DurableObjectStub<WorkspaceDO>, path: string, last: boolean): Promise<Response | undefined> {
	const real = await workspace.resolved(path, last);
	if (!real.ok) return fail(real.error);
	return isInside(real.value, ROOT) ? undefined : Response.json({ error: OUTSIDE }, { status: 403 });
}

export async function workspaceRoute(request: Request, url: URL, workspace: DurableObjectStub<WorkspaceDO>): Promise<Response> {
	const sub = url.pathname.slice("/workspace".length);

	// ---- Read routes (GET / HEAD)

	if (request.method === "GET" && sub === "/list") {
		const path = workspacePath(url.searchParams.get("path") ?? ROOT);
		if (path === undefined) return Response.json({ error: OUTSIDE }, { status: 403 });
		const away = await outside(workspace, path, true);
		if (away !== undefined) return away;
		const listed = await workspace.list(path);
		if (!listed.ok) return fail(listed.error);
		const visible = listed.value.filter((entry) => !entry.name.startsWith("."));
		const sorted = visible.sort((a, b) => Number(b.kind === "directory") - Number(a.kind === "directory") || a.name.localeCompare(b.name));
		const entries = sorted.slice(0, MAX_ENTRIES).map(({ name, path: p, kind, size, mtimeMs }) => ({ name, path: p, kind, size, mtimeMs }));
		let hasDeleted: boolean | undefined;
		if (path === ROOT) {
			const deleted = await workspace.deletedBatches(ROOT, 1);
			hasDeleted = deleted.ok && deleted.value.length > 0;
		}
		return Response.json({ path, entries, more: sorted.length > MAX_ENTRIES, ...(hasDeleted !== undefined && { hasDeleted }) });
	}

	if (request.method === "GET" && sub === "/read") {
		const path = workspacePath(url.searchParams.get("path"));
		if (path === undefined) return Response.json({ error: OUTSIDE }, { status: 403 });
		const opened = await workspace.open(path);
		if (!opened.ok) return fail(opened.error);
		const { entry, blob } = opened.value;
		if (!isInside(entry.path, ROOT)) return Response.json({ error: OUTSIDE }, { status: 403 });
		if (entry.size > MAX_TEXT_BYTES) return Response.json({ error: `too large to show here (${Math.round(entry.size / 1024)} KB)` }, { status: 413 });
		const read = await workspace.readBlob(blob, 0, entry.size);
		if (!read.ok) return fail(read.error);
		const text = new TextDecoder().decode(read.value);
		if (text.includes("\u0000")) return Response.json({ error: "not a text file" }, { status: 415 });
		return Response.json({ path, text, size: entry.size, mtimeMs: entry.mtimeMs });
	}

	if ((request.method === "GET" || request.method === "HEAD") && sub === "/raw") {
		const path = workspacePath(url.searchParams.get("path"));
		if (path === undefined) return new Response(OUTSIDE, { status: 403 });
		const stat = await workspace.stat(path);
		if (!stat.ok) return new Response(stat.error.message, { status: errorStatus(stat.error) });
		const entry = stat.value;
		if (!isInside(entry.path, ROOT)) return new Response(OUTSIDE, { status: 403 });
		if (entry.kind !== "file") return new Response("not a file", { status: 404 });

		const name = nameOf(path);
		const type = contentTypeFor(name);
		const download = url.searchParams.get("download") === "1";
		const etag = `"${entry.size}-${Math.trunc(entry.mtimeMs)}"`;
		const headers = new Headers({
			"content-type": type,
			etag,
			"accept-ranges": "bytes",
			"content-disposition": `${download || !INLINE.test(type) ? "attachment" : "inline"}; filename*=UTF-8''${encodeURIComponent(name)}`,
			"x-content-type-options": "nosniff",
			"content-security-policy": "default-src 'none'; img-src data:; media-src data:; style-src 'unsafe-inline'; sandbox",
			"cache-control": "private, no-cache",
		});
		if (request.headers.get("if-none-match") === etag) return new Response(null, { status: 304, headers });

		// A download carried on after the file changed gets the whole new file, not its end on the old start.
		const ifRange = request.headers.get("if-range");
		const range = byteRange(ifRange === null || ifRange === etag ? request.headers.get("range") : null, entry.size);
		if (range === "unsatisfiable") {
			headers.set("content-range", `bytes */${entry.size}`);
			return new Response("That range is outside the file.", { status: 416, headers });
		}
		const length = range === undefined ? entry.size : range.end - range.start + 1;
		headers.set("content-length", String(length));
		if (range !== undefined) headers.set("content-range", `bytes ${range.start}-${range.end}/${entry.size}`);
		if (request.method === "HEAD") return new Response(null, { status: range === undefined ? 200 : 206, headers });

		const streamed = await workspace.stream(path, range === undefined ? undefined : { offset: range.start, length });
		if (!streamed.ok) return new Response(streamed.error.message, { status: errorStatus(streamed.error) });
		const now = streamed.value.entry;
		if (now.size !== entry.size || now.mtimeMs !== entry.mtimeMs) {
			// Written between the two reads: the headers above are for the file before.
			await streamed.value.body.cancel();
			return new Response("The file changed. Try again.", { status: 503, headers: { "retry-after": "1" } });
		}
		return new Response(length === 0 ? null : streamed.value.body, { status: range === undefined ? 200 : 206, headers });
	}

	if (request.method === "GET" && sub === "/versions") {
		const path = workspacePath(url.searchParams.get("path"));
		if (path === undefined) return Response.json({ error: OUTSIDE }, { status: 403 });
		const result = await workspace.versions(path, 50);
		if (!result.ok) return fail(result.error);
		return Response.json({ versions: result.value.filter((v) => v.path === path) });
	}

	if (request.method === "GET" && sub === "/version") {
		const id = parseNonNegInt(url.searchParams.get("id"));
		if (id === undefined || id < 1) return Response.json({ error: "bad version id" }, { status: 400 });
		const result = await workspace.readVersion(id, MAX_TEXT_BYTES);
		if (!result.ok) {
			if (result.error.code === "invalid") return Response.json({ error: result.error.message }, { status: 413 });
			return fail(result.error);
		}
		if (!isInside(result.value.version.path, ROOT)) return Response.json({ error: "not found" }, { status: 404 });
		const text = new TextDecoder().decode(result.value.bytes);
		if (text.includes("\u0000")) return Response.json({ error: "not a text file" }, { status: 415 });
		return Response.json({ version: result.value.version, text });
	}

	if (request.method === "GET" && sub === "/deleted") {
		const path = workspacePath(url.searchParams.get("path") ?? ROOT);
		if (path === undefined) return Response.json({ error: OUTSIDE }, { status: 403 });
		const result = await workspace.deletedBatches(path, 100);
		if (!result.ok) return fail(result.error);
		return Response.json({ batches: result.value });
	}

	// ---- State-changing routes (PUT / DELETE / POST)

	if (request.method === "PUT" && sub === "/file") {
		const refused = mutationOriginRefusal(request);
		if (refused !== undefined) return Response.json({ error: refused }, { status: 403 });
		const path = workspacePath(url.searchParams.get("path"));
		if (path === undefined || path === ROOT) return Response.json({ error: OUTSIDE }, { status: 403 });
		const declared = request.headers.get("content-length");
		if (declared !== null) {
			const bytes = parseNonNegInt(declared);
			if (bytes === undefined || bytes > MAX_UPLOAD_BYTES) return Response.json({ error: "Files up to 95 MB only." }, { status: 413 });
		}
		const expMtimeRaw = request.headers.get("x-expected-mtime");
		const expSizeRaw = request.headers.get("x-expected-size");
		let expected: { readonly mtimeMs: number; readonly size: number } | undefined;
		if (expMtimeRaw !== null || expSizeRaw !== null) {
			const mtimeMs = parseNonNegInt(expMtimeRaw);
			const size = parseNonNegInt(expSizeRaw);
			if (mtimeMs === undefined || size === undefined) return Response.json({ error: "invalid expected version" }, { status: 400 });
			expected = { mtimeMs, size };
		}
		const away = await outside(workspace, path, true);
		if (away !== undefined) return away;
		const exclusive = url.searchParams.get("exclusive") === "1";
		const parents = url.searchParams.get("parents") === "1";
		const content: Uint8Array | ReadableStream<Uint8Array> =
			request.body === null ? new Uint8Array(0) : cappedStream(request.body, MAX_UPLOAD_BYTES);
		const writer = userWriter();
		let written: Awaited<ReturnType<typeof workspace.write>>;
		try {
			written = await workspace.write(path, content, writer, { parents, exclusive, ...(expected !== undefined && { expected }) });
		} catch (error) {
			if (error instanceof UploadTooLarge) return Response.json({ error: error.message }, { status: 413 });
			throw error;
		}
		if (!written.ok) {
			if (/Files up to 95 MB only/.test(written.error.message)) return Response.json({ error: "Files up to 95 MB only." }, { status: 413 });
			return fail(written.error);
		}
		const stat = await workspace.stat(path);
		if (!stat.ok) return Response.json({ path });
		return Response.json({ path, size: stat.value.size, mtimeMs: stat.value.mtimeMs });
	}

	if (request.method === "DELETE" && sub === "/file") {
		const refused = mutationOriginRefusal(request);
		if (refused !== undefined) return Response.json({ error: refused }, { status: 403 });
		const path = workspacePath(url.searchParams.get("path"));
		if (path === undefined || path === ROOT) return Response.json({ error: OUTSIDE }, { status: 403 });
		const away = await outside(workspace, path, false);
		if (away !== undefined) return away;
		const writer = userWriter();
		const recursive = url.searchParams.get("recursive") === "1";
		const removed = await workspace.remove(path, writer, { recursive });
		if (!removed.ok) return fail(removed.error);
		return Response.json({ deleted: true, batch: writer.batch });
	}

	if (request.method === "POST") {
		const refused = crossSiteRefusal(request);
		if (refused !== undefined) return Response.json({ error: refused }, { status: 403 });
		const body = (await request.json().catch(() => undefined)) as Record<string, unknown> | undefined;
		if (body === undefined || body === null || typeof body !== "object" || Array.isArray(body)) {
			return Response.json({ error: "expected JSON object" }, { status: 400 });
		}

		if (sub === "/mkdir") {
			const path = workspacePath(typeof body.path === "string" ? body.path : null);
			if (path === undefined || path === ROOT) return Response.json({ error: OUTSIDE }, { status: 403 });
			const away = await outside(workspace, path, true);
			if (away !== undefined) return away;
			const made = await workspace.mkdir(path, body.recursive === true);
			if (!made.ok) return fail(made.error);
			return Response.json({ path });
		}

		if (sub === "/rename") {
			const from = workspacePath(typeof body.from === "string" ? body.from : null);
			const to = workspacePath(typeof body.to === "string" ? body.to : null);
			if (from === undefined || to === undefined || from === ROOT || to === ROOT) {
				return Response.json({ error: OUTSIDE }, { status: 403 });
			}
			const away = (await outside(workspace, from, false)) ?? (await outside(workspace, to, false));
			if (away !== undefined) return away;
			// Never over something already there.
			const moved = await workspace.rename(from, to, userWriter(), { exclusive: true });
			if (!moved.ok) return fail(moved.error);
			return Response.json({ from, to });
		}

		if (sub === "/restore") {
			const id = typeof body.id === "number" && Number.isInteger(body.id) && body.id >= 1 ? body.id : undefined;
			if (id === undefined) return Response.json({ error: "id is required" }, { status: 400 });
			const restored = await workspace.restore(id, userWriter(), ROOT);
			if (!restored.ok) return fail(restored.error);
			return Response.json({ path: restored.value });
		}

		if (sub === "/restore-batch") {
			const batch = typeof body.batch === "string" && body.batch.trim() !== "" ? body.batch.trim() : undefined;
			if (batch === undefined) return Response.json({ error: "batch is required" }, { status: 400 });
			const restored = await workspace.restoreBatch(batch, userWriter(), ROOT);
			if (!restored.ok) return fail(restored.error);
			return Response.json({ paths: restored.value });
		}
	}

	return Response.json({ error: "not found" }, { status: 404 });
}
