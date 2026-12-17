/**
 * Shared file metadata helpers with no Worker/gallery imports so both pi-term and the lightweight apps host
 * (apps/worker.ts) can share them without circular dependencies.
 */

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

export const FILE_ID = /^[A-Za-z0-9_-]{22}$/;

/** A shared file's id from the id itself or either of its links (`/files/<id>/…`, `/s/<id>/…`). */
export function sharedFileId(text: string): string | undefined {
	const id = text.trim().match(/(?:^|\/(?:files|s)\/)([A-Za-z0-9_-]{22})(?:\/|$)/)?.[1];
	return id !== undefined && FILE_ID.test(id) ? id : undefined;
}
