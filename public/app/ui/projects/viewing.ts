/*
 * A shared file opens in the app, over whatever was showing: followed as a link, it would replace the app (an app added
 * to the Home Screen has no back button). The viewer itself (Viewer.tsx) loads with the projects' chunk; what opens it
 * is here, so a link followed before that chunk is in still opens in the app.
 */
import { sizeLabel } from "../../state.js";
import { when } from "../pages/when.ts";
import { downloadProjectFile, local, projectFileBlob, saveProjectFile } from "./data.ts";

export const FILE_TYPES: Record<string, string> = {
	png: "image/png",
	jpg: "image/jpeg",
	jpeg: "image/jpeg",
	gif: "image/gif",
	webp: "image/webp",
	avif: "image/avif",
	svg: "image/svg+xml",
	mp4: "video/mp4",
	m4v: "video/mp4",
	mov: "video/quicktime",
	webm: "video/webm",
	mp3: "audio/mpeg",
	m4a: "audio/mp4",
	aac: "audio/aac",
	wav: "audio/wav",
	ogg: "audio/ogg",
	flac: "audio/flac",
	pdf: "application/pdf",
	txt: "text/plain",
	md: "text/plain",
	markdown: "text/plain",
	csv: "text/plain",
	tsv: "text/plain",
	log: "text/plain",
	json: "text/plain",
	yaml: "text/plain",
	yml: "text/plain",
	toml: "text/plain",
	xml: "text/plain",
	css: "text/plain",
	js: "text/plain",
	ts: "text/plain",
	tsx: "text/plain",
	jsx: "text/plain",
	py: "text/plain",
	sh: "text/plain",
	sql: "text/plain",
	diff: "text/plain",
	patch: "text/plain",
};

export type Kind = "image" | "video" | "audio" | "frame" | "text";

const BINARY_EXTENSIONS = new Set([
	"zip", "tar", "gz", "tgz", "bz2", "xz", "7z", "rar",
	"dmg", "pkg", "exe", "msi", "dll", "so", "dylib", "wasm", "bin", "iso", "ico",
	"woff", "woff2", "ttf", "otf", "eot",
	"doc", "docx", "xls", "xlsx", "ppt", "pptx",
	"sqlite", "sqlite3", "db", "pyc", "class", "o", "a",
]);

const NON_TEXT_MEDIA_TYPES: Record<string, string> = {
	png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", avif: "image/avif",
	mp4: "video/mp4", m4v: "video/mp4", mov: "video/quicktime", webm: "video/webm",
	mp3: "audio/mpeg", m4a: "audio/mp4", aac: "audio/aac", wav: "audio/wav", ogg: "audio/ogg", flac: "audio/flac",
	pdf: "application/pdf",
};

/**
 * MIME type for opening a project folder file inline or in #viewer, or undefined for known binaries (which download).
 * SVG, HTML, code, config and extensionless files open safely as text/plain in the code editor rather than executing.
 */
export function projectFileType(path: string): string | undefined {
	const name = path.split("/").at(-1) ?? path;
	const dot = name.lastIndexOf(".");
	const ext = dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
	if (ext && NON_TEXT_MEDIA_TYPES[ext]) return NON_TEXT_MEDIA_TYPES[ext];
	if (ext && BINARY_EXTENSIONS.has(ext)) return undefined;
	return "text/plain";
}

export function isBinaryBytes(bytes: Uint8Array): boolean {
	for (let i = 0; i < bytes.length; i++) if (bytes[i] === 0) return true;
	return false;
}

export function viewerKind(type: string): Kind | undefined {
	if (/^(image|video|audio)\//.test(type)) return type.split("/")[0] as Kind;
	if (type === "application/pdf") return "frame";
	if (/^text\/(plain|markdown|csv|tab-separated-values)\b/.test(type)) return "text";
	return undefined;
}

/**
 * How a text file reads: Markdown drawn as a reply is, CSV and TSV as a table, anything else as written. By its name:
 * the server sends Markdown and CSV as text/plain.
 */
export function textMode(name: string): "markdown" | "table" | "text" {
	if (/\.(md|markdown)$/i.test(name)) return "markdown";
	if (/\.(csv|tsv|tab)$/i.test(name)) return "table";
	return "text";
}

let seq = 0;

/** `revoke`: a blob URL of this page's, let go of when the viewer closes */
export function openViewer(url: string, name: string, type: string, { revoke = false, onSave }: { revoke?: boolean; onSave?: (content: string) => Promise<void> } = {}): void {
	const was = local.getState().viewer;
	if (was?.revoke && was.url !== url) URL.revokeObjectURL(was.url);
	local.setState({ viewer: { url, name, type, seq: ++seq, revoke, onSave } });
}

/** Any link to a shared file, on the Artifacts page or in the chat (/files/<id>/<name>, or its public /s/ link). */
export function installSharedLinks(): () => void {
	const click = (event: MouseEvent) => {
		const link = event.target instanceof Element ? event.target.closest<HTMLAnchorElement>("a[href]") : null;
		if (!link || event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || link.hasAttribute("download")) return;
		const url = new URL(link.href, location.href);
		const match = url.origin === location.origin && /^\/(?:files|s)\/[A-Za-z0-9_-]+\/([^/]+)$/.exec(url.pathname);
		if (!match) return;
		let name: string;
		try {
			name = decodeURIComponent(match[1] ?? "");
		} catch {
			return;
		}
		const type = link.dataset.type || FILE_TYPES[name.split(".").at(-1)?.toLowerCase() ?? ""] || "";
		if (!viewerKind(type)) return;
		event.preventDefault();
		openViewer(url.href, name, type);
	};
	document.addEventListener("click", click);
	return () => document.removeEventListener("click", click);
}

export function fileFacts(facts: { size?: number; modified?: number } | undefined, now = Date.now(), locale?: string): { modified?: string; size?: string } {
	return {
		...(facts?.modified !== undefined && { modified: when(facts.modified, undefined, now, locale) }),
		...(facts?.size !== undefined && { size: sizeLabel(facts.size) }),
	};
}

/**
 * A file the viewer can show (a picture, video, audio, a PDF, text) opens there; any other downloads. An SVG downloads
 * too: the agent or the machine may have written it, and on a blob URL of the app's own origin, opened as a page
 * ("Open image in new tab"), its scripts would run beside the token.
 */
export async function viewProjectFile(id: string, path: string): Promise<void> {
	const name = path.split("/").at(-1) ?? path;
	const type = projectFileType(path) ?? "";
	const kind = viewerKind(type);
	if (!kind) return downloadProjectFile(id, path);
	const blob = await projectFileBlob(id, path);
	openViewer(URL.createObjectURL(blob.slice(0, blob.size, type)), name, type, {
		revoke: true,
		onSave: kind === "text" ? (content) => saveProjectFile(id, path, content) : undefined,
	});
}
