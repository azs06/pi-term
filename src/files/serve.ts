import { FILE_ID } from "./shares.ts";

/**
 * Serving shared files from R2, in the Worker itself: `/files/<id>/<name>` for the user (behind Access), `/s/<id>/<name>`
 * for anyone while the user has made it public, and `/share/<id>` for the user to see or change that.
 *
 * Both links are on the app's own origin, so nothing is ever rendered as a page that could run script there: only
 * media, PDFs, and plain text open in the browser, everything else downloads, and a sandboxing CSP covers the rest.
 */

const INLINE = /^(image|video|audio)\/|^application\/pdf$|^text\/plain/;

/** Splits `/<prefix>/<id>/<name>` into its id and (decoded) name. */
export function fileRoute(pathname: string, prefix: string): { id: string; name: string } | undefined {
	const rest = pathname.slice(prefix.length);
	const slash = rest.indexOf("/");
	if (slash < 0) return undefined;
	const id = rest.slice(0, slash);
	let name: string;
	try {
		name = decodeURIComponent(rest.slice(slash + 1));
	} catch {
		return undefined;
	}
	return FILE_ID.test(id) && name !== "" && !name.includes("/") ? { id, name } : undefined;
}

export async function serveFile(request: Request, bucket: R2Bucket, id: string, name: string, visibility: "private" | "public"): Promise<Response> {
	if (request.method !== "GET" && request.method !== "HEAD") return new Response("method not allowed", { status: 405 });
	if (visibility === "public" && (await bucket.head(`public/${id}`)) === null) return new Response("not found", { status: 404 });
	const object = await bucket.get(`files/${id}/${name}`, { range: request.headers, onlyIf: request.headers });
	if (object === null) return new Response("not found", { status: 404 });

	const headers = new Headers();
	object.writeHttpMetadata(headers);
	const type = headers.get("content-type") ?? "application/octet-stream";
	headers.set("content-type", type);
	headers.set("etag", object.httpEtag);
	headers.set("accept-ranges", "bytes");
	headers.set("content-disposition", `${INLINE.test(type) ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(name)}`);
	headers.set("x-content-type-options", "nosniff");
	headers.set("content-security-policy", "default-src 'none'; img-src data:; media-src data:; style-src 'unsafe-inline'; sandbox");
	// Revalidated each time, so turning a public link off takes effect at once.
	headers.set("cache-control", visibility === "public" ? "public, no-cache" : "private, no-cache");

	if (!("body" in object)) return new Response(null, { status: 304, headers }); // a precondition matched
	const range = object.range as { offset: number; length: number } | undefined;
	const partial = request.headers.has("range") && range !== undefined;
	if (partial) headers.set("content-range", `bytes ${range.offset}-${range.offset + range.length - 1}/${object.size}`);
	headers.set("content-length", String(partial ? range.length : object.size));
	return new Response(request.method === "HEAD" ? null : object.body, { status: partial ? 206 : 200, headers });
}

/** `GET` whether a file is public, `POST` to make it public, `DELETE` to stop: answers `{public, url?}`. */
export async function shareRoute(request: Request, bucket: R2Bucket, baseUrl: string, id: string): Promise<Response> {
	if (!FILE_ID.test(id)) return Response.json({ error: "not found" }, { status: 404 });
	const listed = await bucket.list({ prefix: `files/${id}/`, limit: 1 });
	const object = listed.objects[0];
	if (object === undefined) return Response.json({ error: "not found" }, { status: 404 });
	const name = object.key.slice(`files/${id}/`.length);
	const url = `${baseUrl.replace(/\/$/, "")}/s/${id}/${encodeURIComponent(name)}`;
	if (request.method === "POST") {
		await bucket.put(`public/${id}`, new Uint8Array(), { customMetadata: { key: object.key, since: new Date().toISOString() } });
		return Response.json({ public: true, url });
	}
	if (request.method === "DELETE") {
		await bucket.delete(`public/${id}`);
		return Response.json({ public: false });
	}
	if (request.method === "GET") {
		const shared = (await bucket.head(`public/${id}`)) !== null;
		return Response.json(shared ? { public: true, url } : { public: false });
	}
	return Response.json({ error: "method not allowed" }, { status: 405 });
}
