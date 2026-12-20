import type { BrowseFolder, BrowseRoots, Git, Repo } from "../../store/projects.ts";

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

export function trimSlash(path: string): string {
	return path.length > 1 ? path.replace(/\/+$/, "") : path;
}

export function rootKey(root: BrowseRoot): string {
	return trimSlash(root.resolvedPath ?? root.path);
}

/** A root's short display name, disambiguated with "(2)" if two roots share a basename. */
export function rootDisplayName(root: BrowseRoot, all: readonly BrowseRoot[]): string {
	const clean = trimSlash(root.path);
	const base = clean === "/" ? "/" : clean.split("/").at(-1) || clean;
	let seen = 0;
	for (const other of all) {
		const otherClean = trimSlash(other.path);
		const otherBase = otherClean === "/" ? "/" : otherClean.split("/").at(-1) || otherClean;
		if (otherBase === base) {
			seen += 1;
			if (rootKey(other) === rootKey(root) && other.path === root.path) return seen === 1 ? base : `${base} (${seen})`;
		}
	}
	return base;
}

/** Parent directory of a root path for display (e.g. "~/code/pi-term" -> "~/code", "/" -> ""). */
export function parentPathDisplay(path: string): string {
	const clean = trimSlash(path);
	if (clean === "/") return "";
	const idx = clean.lastIndexOf("/");
	if (idx < 0) return "";
	if (idx === 0) return "/";
	return clean.slice(0, idx);
}

export function accessLabel(access: string): string {
	return access === "read-write" ? "Read & write" : "Read only";
}

function prefixMatches(path: string, rootPrefix: string): boolean {
	if (path === rootPrefix) return true;
	if (rootPrefix === "/") return path.startsWith("/");
	return path.startsWith(`${rootPrefix}/`);
}

/** Find the mounted root that owns `path` (longest matching prefix against canonical or display path). */
export function owningRoot(path: string, roots: readonly BrowseRoot[]): BrowseRoot | undefined {
	const clean = trimSlash(path);
	let best: BrowseRoot | undefined;
	let bestLen = -1;
	for (const root of roots) {
		const canonical = rootKey(root);
		const display = trimSlash(root.path);
		for (const candidate of canonical === display ? [canonical] : [canonical, display]) {
			if (prefixMatches(clean, candidate) && candidate.length > bestLen) {
				best = root;
				bestLen = candidate.length;
			}
		}
	}
	return best;
}

function matchedRootPrefix(clean: string, root: BrowseRoot): string {
	const canonical = rootKey(root);
	if (prefixMatches(clean, canonical)) return canonical;
	return trimSlash(root.path);
}

export function splitBreadcrumbs(path: string, roots: readonly BrowseRoot[]): PathCrumbs {
	const clean = trimSlash(path);
	const root = owningRoot(clean, roots);
	if (!root) {
		const name = clean === "/" ? "/" : clean.split("/").at(-1) || clean;
		return { rootName: name, parentDisplay: parentPathDisplay(clean), segments: [{ label: name, path: clean }], name };
	}
	const prefix = matchedRootPrefix(clean, root);
	const rootName = rootDisplayName(root, roots);
	const parentDisplay = parentPathDisplay(root.path);
	const segments: BreadcrumbSegment[] = [{ label: rootName, path: rootKey(root) }];
	if (clean !== prefix) {
		const rel = prefix === "/" ? clean.slice(1) : clean.slice(prefix.length + 1);
		let acc = prefix === "/" ? "" : prefix;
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
	const prefix = matchedRootPrefix(clean, root);
	if (clean === prefix) return undefined;
	const idx = clean.lastIndexOf("/");
	if (idx <= prefix.length) return rootKey(root);
	return clean.slice(0, idx) || "/";
}

/** Path relative to its owning root (e.g. "src/browse.ts"), or the entry name if outside any root. */
export function relativeToRoot(path: string, root: BrowseRoot): string {
	const clean = trimSlash(path);
	const prefix = matchedRootPrefix(clean, root);
	if (clean === prefix) return "";
	return prefix === "/" ? clean.slice(1) : clean.slice(prefix.length + 1);
}

/** Find a Markdown README entry (README.md or README.markdown) in a folder's listing, preferring README.md. */
export function findReadme(entries: readonly BrowseEntry[]): BrowseEntry | undefined {
	let fallback: BrowseEntry | undefined;
	for (const entry of entries) {
		if (entry.kind === "directory") continue;
		const lower = entry.name.toLowerCase();
		if (lower === "readme.md") return entry;
		if (!fallback && lower === "readme.markdown") fallback = entry;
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

export function codeLanguage(name: string): { lang: string; label: string } | undefined {
	const base = name.split("/").at(-1)?.toLowerCase() ?? "";
	if (SPECIAL_FILENAMES[base]) return SPECIAL_FILENAMES[base];
	const dot = base.lastIndexOf(".");
	if (dot <= 0) return undefined;
	return CODE_LANGUAGES[base.slice(dot + 1)];
}

/** Case-insensitive match against an entry's name or root-relative path (never against machine ancestor paths). */
export function matchesFileFilter(name: string, relativePath: string, query: string): boolean {
	const q = query.trim().toLowerCase();
	if (!q) return true;
	return name.toLowerCase().includes(q) || relativePath.toLowerCase().includes(q);
}

/** Whether any already-loaded descendant inside `dirPath` matches `query` (never implies an unloaded folder is loading). */
export function hasLoadedDescendantMatch(
	dirPath: string,
	root: BrowseRoot,
	dirs: Record<string, { entries: readonly BrowseEntry[] }>,
	query: string,
): boolean {
	const q = query.trim();
	if (!q) return false;
	const dir = dirs[trimSlash(dirPath)];
	if (!dir) return false;
	return dir.entries.some((entry) => {
		const rel = relativeToRoot(entry.path, root);
		if (matchesFileFilter(entry.name, rel, q)) return true;
		return entry.kind === "directory" && hasLoadedDescendantMatch(entry.path, root, dirs, q);
	});
}

export function subtreeMatches(
	dirPath: string,
	name: string,
	root: BrowseRoot,
	dirs: Record<string, { entries: readonly BrowseEntry[] }>,
	query: string,
): boolean {
	const q = query.trim();
	if (!q) return true;
	const rel = relativeToRoot(dirPath, root);
	if (matchesFileFilter(name, rel, q)) return true;
	return hasLoadedDescendantMatch(dirPath, root, dirs, q);
}

export type FileGitStatus = "untracked" | "deleted" | "renamed" | "added" | "modified";

export type FileGitChange = {
	repo: string;
	relPath: string;
	code: string;
	status: FileGitStatus;
	letter: string;
};

export type DirGitChange = {
	total: number;
	untracked: number;
	primary: FileGitStatus;
};

export type GitChangeIndex = {
	files: Map<string, FileGitChange>;
	dirs: Map<string, DirGitChange>;
	total: number;
	more: boolean;
};

const GIT_LETTERS: Record<FileGitStatus, string> = {
	modified: "M",
	added: "A",
	renamed: "R",
	deleted: "D",
	untracked: "U",
};

const STATUS_PRIORITY: Record<FileGitStatus, number> = {
	modified: 5,
	deleted: 4,
	renamed: 3,
	added: 2,
	untracked: 1,
};

export function gitStatusKind(code: string): FileGitStatus {
	if (code.startsWith("?")) return "untracked";
	if (code.includes("D")) return "deleted";
	if (code.includes("R")) return "renamed";
	if (code.startsWith("A")) return "added";
	return "modified";
}

export function gitStatusLetter(status: FileGitStatus): string {
	return GIT_LETTERS[status];
}

/** Pick the repos from GET /git that belong to the machine currently browsed in Files. */
export function reposForBrowseMachine(git: Git | undefined, machine: string | undefined, runnerId: string | undefined): readonly Repo[] {
	if (!git) return [];
	if (runnerId) {
		if (git.runnerId === runnerId) return git.repos;
		const other = git.others?.find((clone) => clone.runnerId === runnerId);
		if (other) return other.repos;
		// Older servers without `runnerId` on /git still match by machine name.
		if (!git.runnerId && machine && git.machine === machine) return git.repos;
		return [];
	}
	if (!machine || git.machine === machine) return git.repos;
	return [];
}

type RepoRootMapping = {
	root: BrowseRoot;
	/** Canonical path of the repo (or browsed root if the root sits inside the repo). */
	basePath: string;
	/** Relative prefix inside the repo when the browsed root is a subdirectory of the repo. */
	stripPrefix: string;
};

/** Map a git repo's display path (e.g. `~/code/pi-term`) onto the browsed roots that overlap it. */
function mapRepoToRoots(repoPath: string, roots: readonly BrowseRoot[]): RepoRootMapping[] {
	const repoClean = trimSlash(repoPath);
	const out: RepoRootMapping[] = [];
	for (const root of roots) {
		const canonical = rootKey(root);
		const display = trimSlash(root.path);
		const candidates = canonical === display ? [canonical] : [canonical, display];
		let matched = false;
		for (const candidate of candidates) {
			if (repoClean === candidate) {
				out.push({ root, basePath: canonical, stripPrefix: "" });
				matched = true;
				break;
			}
			if (prefixMatches(repoClean, candidate)) {
				const tail = candidate === "/" ? repoClean.slice(1) : repoClean.slice(candidate.length + 1);
				const basePath = canonical === "/" ? `/${tail}` : `${canonical}/${tail}`;
				out.push({ root, basePath, stripPrefix: "" });
				matched = true;
				break;
			}
			if (prefixMatches(candidate, repoClean)) {
				const stripPrefix = repoClean === "/" ? candidate.slice(1) : candidate.slice(repoClean.length + 1);
				out.push({ root, basePath: canonical, stripPrefix: `${stripPrefix}/` });
				matched = true;
				break;
			}
		}
		if (matched) continue;
	}
	return out;
}

function joinCanonical(base: string, rel: string): string {
	return base === "/" ? `/${rel}` : `${base}/${rel}`;
}

/**
 * Index git changes from `repos` against the canonical paths used by `FilesPanel`,
 * marking both changed files and every ancestor directory up to the browsed root.
 */
export function indexRepoChanges(roots: readonly BrowseRoot[], repos: readonly Repo[]): GitChangeIndex {
	const files = new Map<string, FileGitChange>();
	const dirs = new Map<string, DirGitChange>();
	let more = false;

	const markDir = (dirPath: string, status: FileGitStatus) => {
		const prev = dirs.get(dirPath);
		if (!prev) {
			dirs.set(dirPath, { total: 1, untracked: status === "untracked" ? 1 : 0, primary: status });
			return;
		}
		prev.total += 1;
		if (status === "untracked") prev.untracked += 1;
		if (STATUS_PRIORITY[status] > STATUS_PRIORITY[prev.primary]) prev.primary = status;
	};

	for (const repo of repos) {
		if (!repo.changes.length) continue;
		const mappings = mapRepoToRoots(repo.path, roots);
		if (!mappings.length) continue;
		if (repo.more) more = true;

		for (const mapping of mappings) {
			const rc = rootKey(mapping.root);
			for (const change of repo.changes) {
				const rawRel = trimSlash(change.path);
				if (!rawRel) continue;
				if (mapping.stripPrefix && !rawRel.startsWith(mapping.stripPrefix)) continue;
				const subRel = mapping.stripPrefix ? rawRel.slice(mapping.stripPrefix.length) : rawRel;
				if (!subRel) continue;
				const status = gitStatusKind(change.code);
				const fullPath = joinCanonical(mapping.basePath, subRel);
				// Legacy untracked directory entry (trailing slash) still marks the directory cleanly.
				const isDirEntry = change.path.endsWith("/");
				if (isDirEntry) {
					markDir(fullPath, status);
				} else {
					if (files.has(fullPath)) continue;
					files.set(fullPath, {
						repo: repo.path,
						relPath: change.path,
						code: change.code,
						status,
						letter: GIT_LETTERS[status],
					});
				}
				// Walk ancestor directories up to and including the browsed root.
				let cur = fullPath;
				while (cur !== rc) {
					const idx = cur.lastIndexOf("/");
					if (idx < 0) break;
					const parent = idx === 0 ? "/" : cur.slice(0, idx);
					markDir(parent, status);
					if (parent === rc || parent === "/") break;
					cur = parent;
				}
			}
		}
	}

	return { files, dirs, total: files.size, more };
}

const MAX_AUTO_EXPAND_DIRS = 8;

export type RepoFocusPlan = {
	/** Root directory to expand and select if no file is selected. */
	targetDir: string;
	/** Ancestor directories to expand (including targetDir and root). */
	expandDirs: string[];
	/** First changed file to open in diff view (if any). */
	selectedFile?: string;
};

/**
 * Compute which directories to auto-expand when navigating from a repo's changes link into Files:
 * expands tracked changes first (keeping purely-untracked folders collapsed with their `NU` badge),
 * or expands the first untracked folder when all changes are untracked.
 */
export function pickRepoChangeFocus(repoPath: string, roots: readonly BrowseRoot[], repos: readonly Repo[]): RepoFocusPlan | undefined {
	const mappings = mapRepoToRoots(repoPath, roots);
	const primary = mappings[0];
	if (!primary) return undefined;

	const rc = rootKey(primary.root);
	const expand = new Set<string>([rc]);
	if (primary.basePath !== rc) {
		const rel = rc === "/" ? primary.basePath.slice(1) : primary.basePath.slice(rc.length + 1);
		let acc = rc === "/" ? "" : rc;
		for (const part of rel.split("/").filter(Boolean)) {
			acc = `${acc}/${part}`;
			expand.add(acc);
		}
	}

	const repo = repos.find((r) => trimSlash(r.path) === trimSlash(repoPath));
	if (!repo || !repo.changes.length) {
		return { targetDir: primary.basePath, expandDirs: [...expand] };
	}

	const entries: { fullPath: string; parentDirs: string[]; status: FileGitStatus; isDir: boolean }[] = [];
	for (const change of repo.changes) {
		const rawRel = trimSlash(change.path);
		if (!rawRel) continue;
		if (primary.stripPrefix && !rawRel.startsWith(primary.stripPrefix)) continue;
		const subRel = primary.stripPrefix ? rawRel.slice(primary.stripPrefix.length) : rawRel;
		if (!subRel) continue;
		const fullPath = joinCanonical(primary.basePath, subRel);
		const isDir = change.path.endsWith("/");
		const parts = subRel.split("/").filter(Boolean);
		const parentParts = isDir ? parts : parts.slice(0, -1);
		const parentDirs: string[] = [];
		let acc = primary.basePath === "/" ? "" : primary.basePath;
		for (const part of parentParts) {
			acc = `${acc}/${part}`;
			parentDirs.push(acc);
		}
		entries.push({ fullPath, parentDirs, status: gitStatusKind(change.code), isDir });
	}

	const tracked = entries.filter((e) => !e.isDir && e.status !== "untracked");
	const untracked = entries.filter((e) => !e.isDir && e.status === "untracked");
	const toExpand = tracked.length > 0 ? tracked : untracked.slice(0, 1);

	let addedDirs = 0;
	for (const item of toExpand) {
		for (const dir of item.parentDirs) {
			if (!expand.has(dir) && addedDirs < MAX_AUTO_EXPAND_DIRS) {
				expand.add(dir);
				addedDirs += 1;
			}
		}
	}

	const selected = (tracked[0] ?? untracked[0])?.fullPath;
	return { targetDir: primary.basePath, expandDirs: [...expand], selectedFile: selected };
}
