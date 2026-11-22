/*
 * Pure helpers for the Files browser (FilesPanel.tsx, folders.ts, FileText.tsx): breadcrumb resolution against mounted
 * roots, language & media detection, README lookup, line counts, and tree filtering.
 */
import type { BrowseFolder, BrowseRoots } from "../../store/projects.ts";

export type BrowseRoot = BrowseRoots["roots"][number];
export type BrowseEntry = BrowseFolder["entries"][number];

export type BreadcrumbSegment = { label: string; path: string };

export type PathCrumbs = {
	root?: BrowseRoot;
	rootName: string;
	parentDisplay: string;
	segments: BreadcrumbSegment[];
	name: string;
};

/** Remove trailing slashes except for "/". */
export function trimSlash(path: string): string {
	return path.length > 1 ? path.replace(/\/+$/, "") : path;
}

/** A root's short display name, disambiguated with "(2)" if two roots share a basename. */
export function rootDisplayName(root: BrowseRoot, all: readonly BrowseRoot[]): string {
	const clean = trimSlash(root.path);
	const base = clean.split("/").at(-1) || clean;
	let seen = 0;
	for (const other of all) {
		const otherClean = trimSlash(other.path);
		const otherBase = otherClean.split("/").at(-1) || otherClean;
		if (otherBase === base) {
			seen += 1;
			if (other.path === root.path) return seen === 1 ? base : `${base} (${seen})`;
		}
	}
	return base;
}

/** Parent directory of a root path for display (e.g. "~/code/pi-term" -> "~/code"). */
export function parentPathDisplay(path: string): string {
	const clean = trimSlash(path);
	const idx = clean.lastIndexOf("/");
	if (idx <= 0) return clean.startsWith("/") ? "/" : "";
	return clean.slice(0, idx);
}

/** Human-readable label for a root's access level. */
export function accessLabel(access: string): string {
	return access === "read-write" ? "Read & write" : "Read only";
}

/** Find the mounted root that owns `path` (longest matching prefix). */
export function owningRoot(path: string, roots: readonly BrowseRoot[]): BrowseRoot | undefined {
	const clean = trimSlash(path);
	let best: BrowseRoot | undefined;
	for (const root of roots) {
		const rc = trimSlash(root.path);
		if (clean === rc || clean.startsWith(`${rc}/`) || (rc === "/" && clean.startsWith("/"))) {
			if (!best || rc.length > trimSlash(best.path).length) best = root;
		}
	}
	return best;
}

/** Split `path` into clickable breadcrumb segments starting at its owning root. */
export function splitBreadcrumbs(path: string, roots: readonly BrowseRoot[]): PathCrumbs {
	const clean = trimSlash(path);
	const root = owningRoot(clean, roots);
	if (!root) {
		const name = clean.split("/").at(-1) || clean;
		return { rootName: name, parentDisplay: parentPathDisplay(clean), segments: [{ label: name, path: clean }], name };
	}
	const rc = trimSlash(root.path);
	const rootName = rootDisplayName(root, roots);
	const parentDisplay = parentPathDisplay(rc);
	const segments: BreadcrumbSegment[] = [{ label: rootName, path: rc }];
	if (clean !== rc) {
		const rel = rc === "/" ? clean.slice(1) : clean.slice(rc.length + 1);
		let acc = rc === "/" ? "" : rc;
		for (const part of rel.split("/").filter(Boolean)) {
			acc = `${acc}/${part}`;
			segments.push({ label: part, path: acc });
		}
	}
	return { root, rootName, parentDisplay, segments, name: segments.at(-1)?.label ?? rootName };
}

/** Parent directory of `path`, stopping at its mounted root (never escaping above a root). */
export function parentDirOf(path: string, roots: readonly BrowseRoot[]): string | undefined {
	const clean = trimSlash(path);
	const root = owningRoot(clean, roots);
	if (!root) return undefined;
	const rc = trimSlash(root.path);
	if (clean === rc) return undefined;
	const idx = clean.lastIndexOf("/");
	if (idx < rc.length) return rc;
	return clean.slice(0, idx) || "/";
}

/** Find a README.md / README.markdown entry in a folder's listing, preferring README.md. */
export function findReadme(entries: readonly BrowseEntry[]): BrowseEntry | undefined {
	let fallback: BrowseEntry | undefined;
	for (const entry of entries) {
		if (entry.kind === "directory") continue;
		const lower = entry.name.toLowerCase();
		if (lower === "readme.md") return entry;
		if (!fallback && (lower === "readme.markdown" || lower === "readme.txt")) fallback = entry;
	}
	return fallback;
}

/** Count lines in text (an empty file has 0 lines; a single trailing newline doesn't add an extra blank line). */
export function countLines(text: string): number {
	if (text.length === 0) return 0;
	const trimmed = text.endsWith("\n") ? text.slice(0, -1) : text;
	return trimmed.split("\n").length;
}

const IMAGE_EXT = new Set(["png", "jpg", "jpeg", "gif", "webp", "avif", "svg"]);
const VIDEO_EXT = new Set(["mp4", "m4v", "webm", "mov", "ogv"]);
const AUDIO_EXT = new Set(["mp3", "m4a", "aac", "wav", "ogg", "oga", "flac"]);

/** Inline media kind for `/file?path=…` rendering, or undefined for non-media files. */
export function mediaKind(name: string): "image" | "video" | "audio" | undefined {
	const ext = name.split(".").at(-1)?.toLowerCase() ?? "";
	if (IMAGE_EXT.has(ext)) return "image";
	if (VIDEO_EXT.has(ext)) return "video";
	if (AUDIO_EXT.has(ext)) return "audio";
	return undefined;
}

const CODE_LANGUAGES: Record<string, { lang: string; label: string }> = {
	ts: { lang: "ts", label: "TypeScript" },
	tsx: { lang: "tsx", label: "TSX" },
	mts: { lang: "ts", label: "TypeScript" },
	cts: { lang: "ts", label: "TypeScript" },
	js: { lang: "js", label: "JavaScript" },
	jsx: { lang: "jsx", label: "JSX" },
	mjs: { lang: "js", label: "JavaScript" },
	cjs: { lang: "js", label: "JavaScript" },
	json: { lang: "json", label: "JSON" },
	jsonc: { lang: "jsonc", label: "JSONC" },
	css: { lang: "css", label: "CSS" },
	scss: { lang: "scss", label: "SCSS" },
	html: { lang: "html", label: "HTML" },
	htm: { lang: "html", label: "HTML" },
	xml: { lang: "xml", label: "XML" },
	svg: { lang: "xml", label: "SVG" },
	md: { lang: "markdown", label: "Markdown" },
	markdown: { lang: "markdown", label: "Markdown" },
	sh: { lang: "bash", label: "Shell" },
	bash: { lang: "bash", label: "Bash" },
	zsh: { lang: "bash", label: "Zsh" },
	py: { lang: "python", label: "Python" },
	rs: { lang: "rust", label: "Rust" },
	go: { lang: "go", label: "Go" },
	rb: { lang: "ruby", label: "Ruby" },
	java: { lang: "java", label: "Java" },
	kt: { lang: "kotlin", label: "Kotlin" },
	swift: { lang: "swift", label: "Swift" },
	c: { lang: "c", label: "C" },
	h: { lang: "c", label: "C Header" },
	cpp: { lang: "cpp", label: "C++" },
	cc: { lang: "cpp", label: "C++" },
	hpp: { lang: "cpp", label: "C++" },
	sql: { lang: "sql", label: "SQL" },
	yaml: { lang: "yaml", label: "YAML" },
	yml: { lang: "yaml", label: "YAML" },
	toml: { lang: "toml", label: "TOML" },
	ini: { lang: "ini", label: "INI" },
	csv: { lang: "csv", label: "CSV" },
	tsv: { lang: "tsv", label: "TSV" },
	txt: { lang: "text", label: "Text" },
	log: { lang: "text", label: "Log" },
};

const SPECIAL_FILENAMES: Record<string, { lang: string; label: string }> = {
	dockerfile: { lang: "dockerfile", label: "Dockerfile" },
	makefile: { lang: "makefile", label: "Makefile" },
	".env": { lang: "dotenv", label: "Env" },
};

/** Shiki grammar name and display label for a file name, or undefined if unknown. */
export function codeLanguage(name: string): { lang: string; label: string } | undefined {
	const base = name.split("/").at(-1)?.toLowerCase() ?? "";
	if (SPECIAL_FILENAMES[base]) return SPECIAL_FILENAMES[base];
	const dot = base.lastIndexOf(".");
	if (dot <= 0) return undefined;
	return CODE_LANGUAGES[base.slice(dot + 1)];
}

/** Case-insensitive match against a file/folder name or path. */
export function matchesFileFilter(name: string, path: string, query: string): boolean {
	const q = query.trim().toLowerCase();
	if (!q) return true;
	return name.toLowerCase().includes(q) || path.toLowerCase().includes(q);
}
