/* What an artifact's card says (ArtifactsPage.tsx): its kind and age, its public badge, and what deleting it loses. */

/** One of GET /gallery's items, newest first: an app (a page if it has no script or worker), or a shared file. */
export type GalleryItem =
	| { kind: "app" | "page"; demo?: boolean; name: string; version: number; url: string; publicUrl: string | null; publicVersion?: number | null; updatedAt: number }
	| { kind: "file"; id: string; name: string; url: string; publicUrl: string | null; contentType: string; size: number; updatedAt: number };

const KIND_NAMES: Record<GalleryItem["kind"], string> = { app: "App", page: "Page", file: "File" };

export function sinceText(at: number, now = Date.now()): string {
	const minutes = Math.max(0, Math.round((now - at) / 60_000));
	if (minutes < 1) return "just now";
	if (minutes < 60) return `${minutes}m ago`;
	if (minutes < 48 * 60) return `${Math.round(minutes / 60)}h ago`;
	return `${Math.round(minutes / 1440)}d ago`;
}

/** The page's summary in its header: how many, and how many of them anyone with the link can open ("9 artifacts, 3 public"). */
export function galleryCount(items: readonly GalleryItem[]): string {
	const open = items.filter((item) => item.publicUrl).length;
	return `${items.length} ${items.length === 1 ? "artifact" : "artifacts"}${open ? `, ${open} public` : ""}`;
}

/** The card's line under its name: what it is and when it last changed ("App · 2h ago"). */
export function artifactMeta(item: GalleryItem, now = Date.now()): string {
	return `${item.kind !== "file" && item.demo ? "Demo" : KIND_NAMES[item.kind]} · ${sinceText(item.updatedAt, now)}`;
}

/**
 * The badge on the card's corner, and a hint under its line when the public link is behind: an app's public link stays
 * on the version the user approved, so "Public · v3" with "Latest is v4" (the tooltip and `label`, for a screen reader,
 * say the rest).
 */
export function publicBadge(item: GalleryItem): { text: string; hint?: string; label: string; title: string } {
	if (!item.publicUrl) return { text: "Private", label: `${item.name} is private`, title: "Only you can open it" };
	const behind = item.kind !== "file" && typeof item.publicVersion === "number" && item.publicVersion < item.version ? item.publicVersion : undefined;
	if (behind === undefined || item.kind === "file") return { text: "Public", label: `Open the public version of ${item.name}`, title: "Anyone with the link can open it" };
	return {
		text: `Public · v${behind}`,
		hint: `Latest is v${item.version}`,
		label: `Open the public version of ${item.name}, v${behind}. The latest is v${item.version}, not public yet`,
		title: `The public link shows v${behind}. The latest, v${item.version}, is only yours until you publish it.`,
	};
}

/**
 * What a card's preview shows. A picture shows itself; a small text file a few of its first lines (read with a Range
 * request: its first PREVIEW_BYTES); a CSV or TSV the corner of its table. Apps and pages are never loaded on the list
 * (their scripts would run, and a dozen frames is no cheap list): each kind has its own drawn tile, as does a PDF
 * (drawing one needs a PDF renderer) and any other file (by its extension).
 */
export type PreviewKind = "image" | "markdown" | "table" | "text" | "pdf" | "app" | "page" | "file";

/** The bytes a text preview reads from the start of the file. */
export const PREVIEW_BYTES = 2048;
/** Text files past this size get the file tile: a preview of a large log isn't worth the request. */
const PREVIEW_MAX_SIZE = 1024 * 1024;
const TEXT_EXTENSIONS = new Set(["txt", "log", "json", "jsonl", "yaml", "yml", "toml", "ini", "ts", "tsx", "js", "jsx", "mjs", "py", "rb", "go", "rs", "swift", "kt", "java", "c", "h", "cpp", "sh", "css", "sql", "xml", "diff", "patch"]);

export function extension(name: string): string {
	return name.includes(".") ? (name.split(".").at(-1) ?? "").toLowerCase() : "";
}

export function previewKind(item: GalleryItem): PreviewKind {
	if (item.kind !== "file") return item.kind;
	const type = item.contentType.toLowerCase();
	const ext = extension(item.name);
	// An SVG too: drawn by an <img>, its scripts never run.
	if (type.startsWith("image/")) return "image";
	if (type === "application/pdf" || ext === "pdf") return "pdf";
	const text = type.startsWith("text/plain") || type.startsWith("application/json") || TEXT_EXTENSIONS.has(ext) || ["md", "markdown", "csv", "tsv"].includes(ext);
	if (!text || item.size > PREVIEW_MAX_SIZE || item.size === 0) return "file";
	if (ext === "md" || ext === "markdown") return "markdown";
	if (ext === "csv" || ext === "tsv") return "table";
	return "text";
}

/**
 * The whole lines of a file's first bytes: when the read stopped short of the file's end (`cut`), its last line, cut
 * mid-way, is dropped (unless it is the only one).
 */
export function wholeLines(text: string, cut: boolean): string {
	const end = text.lastIndexOf("\n");
	return cut && end > 0 ? text.slice(0, end) : text;
}

/**
 * A Markdown file's first lines as a preview reads them, as plain text (nothing drawn as HTML): headings marked as such,
 * list markers, emphasis, links' addresses, quotes' marks and code fences dropped, blank lines skipped.
 */
export function markdownExcerpt(text: string, count = 8): { text: string; heading: boolean }[] {
	const lines = text.replace(/\r\n?/g, "\n").split("\n");
	const out: { text: string; heading: boolean }[] = [];
	for (const raw of lines) {
		if (out.length >= count) break;
		const line = raw.trim();
		if (!line || /^(```|~~~|---+$|\*\*\*+$|\|?\s*:?-{3,})/.test(line) || /^<[^>]+>/.test(line)) continue;
		const heading = /^#{1,6}\s/.test(line);
		const plain = line
			.replace(/^#{1,6}\s+/, "")
			.replace(/^>\s?/, "")
			.replace(/^([-*+]|\d+[.)])\s+(\[[ xX]\]\s+)?/, "")
			.replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
			.replace(/(\*\*|__|\*|_|~~|`)(?=\S)([^]*?\S)\1/g, "$2")
			.replace(/^\|\s*|\s*\|$/g, "")
			.replace(/\s*\|\s*/g, " · ");
		if (plain) out.push({ text: plain, heading });
	}
	return out;
}

/** A text file's first lines, leading blank lines skipped, tabs as two spaces. */
export function textExcerpt(text: string, count = 9): string[] {
	const lines = text.replace(/\r\n?/g, "\n").replaceAll("\t", "  ").split("\n");
	while (lines.length && !lines[0]!.trim()) lines.shift();
	return lines.slice(0, count);
}

/** The question before deleting it, and what goes with it. */
export function artifactDeleteAsk(item: GalleryItem): { title: string; body: string } {
	const link = item.publicUrl ? " and its public link stops working" : "";
	const body = item.kind === "file" ? `The file is deleted${link}. This can't be undone.` : `Every version is deleted${link}. This can't be undone.`;
	return { title: `Delete ${item.name}?`, body };
}
