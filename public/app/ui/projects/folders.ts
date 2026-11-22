/*
 * ---------- Files: a read-only browser of the agent's folders on the connected machine ----------
 * Reactive Zustand store shared by the left folder tree and the right directory/file viewer:
 * - Mounted roots load via GET /browse; the first root auto-expands and opens in directory view on first load so
 *   there is no blank "Pick a file" void.
 * - Folder listings are cached by path (`dirs`) so both the left tree and right directory table stay in sync with
 *   a single fetch per folder, and an inline README preview loads automatically when a directory contains one.
 * - Expanded folders and the current selection survive Refresh.
 */
import { flushSync } from "react-dom";
import { createStore } from "zustand/vanilla";
import { MEDIA, mediaQuery } from "../../lib/media.ts";
import type { BrowseFile, BrowseFolder, BrowseRoots } from "../../store/projects.ts";
import { authHeaders } from "../../store/queries.ts";
import { type BrowseEntry, type BrowseRoot, findReadme, mediaKind, owningRoot, trimSlash } from "./files.ts";

/** What the file reader shows when a file is selected. */
export type FileBody =
	| { kind: "pick" }
	| { kind: "note"; text: string }
	| { kind: "media"; path: string; media: "image" | "video" | "audio" }
	| { kind: "text"; text: string };

/** A file's size in bytes and when it last changed (ms), from its folder's listing. */
export type FileFacts = { size?: number; modified?: number };

export type DirState =
	| { status: "loading"; entries: readonly BrowseEntry[]; more: boolean }
	| { status: "ready"; entries: readonly BrowseEntry[]; more: boolean }
	| { status: "error"; error: string; entries: readonly BrowseEntry[]; more: boolean };

export type ReadmeState = {
	dirPath: string;
	filePath: string;
	name: string;
	status: "loading" | "ready" | "error";
	text?: string;
};

export type FilesSelection = { kind: "dir"; path: string } | { kind: "file"; path: string };

export type FilesStore = {
	status: "idle" | "loading" | "ready" | "empty" | "error";
	error?: string;
	machine?: string;
	roots: readonly BrowseRoot[];
	listed: boolean;
	/** On a phone (< 720px), which pane takes the screen. */
	view: "tree" | "file";
	/** Expanded directory paths, preserved across refreshes. */
	expanded: Record<string, true>;
	/** Cached folder listings keyed by normalized path. */
	dirs: Record<string, DirState>;
	/** Active folder or file shown in the right pane. */
	selection?: FilesSelection;
	/** Currently open file path (convenience mirror when selection.kind === "file"). */
	path?: string;
	facts?: FileFacts;
	body: FileBody;
	/** Inline README preview for the currently selected directory, if one exists. */
	readme?: ReadmeState;
	/** Live filter text for the tree rail. */
	filter: string;
};

export const files = createStore<FilesStore>(() => ({
	status: "idle",
	roots: [],
	listed: false,
	view: "tree",
	expanded: {},
	dirs: {},
	body: { kind: "pick" },
	filter: "",
}));

/** DOM refs used for focus restoration on mobile and refresh button wiring in Bar.tsx. */
export const treeList: { current: HTMLElement | null } = { current: null };
export const filesPath: { current: HTMLElement | null } = { current: null };
export const refreshButton: { current: HTMLButtonElement | null } = { current: null };

/** Request sequence counters to drop stale responses after a refresh or fast navigation. */
let treeListing = 0;
let fileSeq = 0;
let readmeSeq = 0;

async function browseApi<T>(params: Record<string, string>): Promise<T> {
	const query = new URLSearchParams(params).toString();
	const response = await fetch(`/browse${query ? `?${query}` : ""}`, { headers: authHeaders() });
	const result = (await response.json().catch(() => ({}))) as { error?: string };
	if (!response.ok) throw new Error(result.error ?? `${response.status}`);
	return result as T;
}

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** Look up a file's size/mtime from any cached folder listing. */
function findFacts(path: string, dirs: Record<string, DirState>): FileFacts | undefined {
	for (const dir of Object.values(dirs)) {
		const hit = dir.entries.find((entry) => entry.kind !== "directory" && entry.path === path);
		if (hit) return { size: hit.size, modified: hit.mtimeMs };
	}
	return undefined;
}

/** Load (or reload) a single directory's entries and, if it is the active directory, its inline README preview. */
export async function loadDir(rawPath: string, { force = false, listing = treeListing }: { force?: boolean; listing?: number } = {}): Promise<void> {
	const path = trimSlash(rawPath);
	const current = files.getState().dirs[path];
	if (!force && (current?.status === "loading" || current?.status === "ready")) {
		if (current.status === "ready" && files.getState().selection?.kind === "dir" && files.getState().selection?.path === path) {
			void maybeLoadReadme(path, current.entries);
		}
		return;
	}
	files.setState((s) => ({
		dirs: {
			...s.dirs,
			[path]: { status: "loading", entries: current?.entries ?? [], more: current?.more ?? false },
		},
	}));
	try {
		const result = await browseApi<BrowseFolder>({ path });
		if (listing !== treeListing) return;
		files.setState((s) => ({
			dirs: {
				...s.dirs,
				[path]: { status: "ready", entries: result.entries, more: result.more },
			},
		}));
		const state = files.getState();
		if (state.selection?.kind === "dir" && trimSlash(state.selection.path) === path) {
			void maybeLoadReadme(path, result.entries);
		}
		// Re-expand any subdirectories that were open before a refresh.
		for (const entry of result.entries) {
			if (entry.kind === "directory" && state.expanded[trimSlash(entry.path)]) {
				void loadDir(entry.path, { force, listing });
			}
		}
	} catch (error) {
		if (listing !== treeListing) return;
		files.setState((s) => ({
			dirs: {
				...s.dirs,
				[path]: { status: "error", error: errorText(error), entries: current?.entries ?? [], more: false },
			},
		}));
	}
}

/** Load an inline README preview for `dirPath` when its listing contains a README file. */
async function maybeLoadReadme(dirPath: string, entries: readonly BrowseEntry[]): Promise<void> {
	const readmeEntry = findReadme(entries);
	const existing = files.getState().readme;
	if (!readmeEntry) {
		if (existing?.dirPath === dirPath) files.setState({ readme: undefined });
		return;
	}
	if (existing?.dirPath === dirPath && existing.filePath === readmeEntry.path && (existing.status === "ready" || existing.status === "loading")) {
		return;
	}
	const seq = ++readmeSeq;
	files.setState({
		readme: { dirPath, filePath: readmeEntry.path, name: readmeEntry.name, status: "loading" },
	});
	try {
		const { text } = await browseApi<BrowseFile>({ path: readmeEntry.path, read: "1" });
		if (seq !== readmeSeq) return;
		const sel = files.getState().selection;
		if (sel?.kind !== "dir" || trimSlash(sel.path) !== dirPath) return;
		files.setState({
			readme: { dirPath, filePath: readmeEntry.path, name: readmeEntry.name, status: "ready", text },
		});
	} catch {
		if (seq !== readmeSeq) return;
		files.setState({
			readme: { dirPath, filePath: readmeEntry.path, name: readmeEntry.name, status: "error" },
		});
	}
}

/** List the agent's mounted folders afresh (Files opened, Refresh, or another machine connecting). */
export async function loadTree(): Promise<void> {
	const listing = ++treeListing;
	const prev = files.getState();
	// Keep an already-loaded tree on screen during a refresh instead of flashing a loading screen.
	if (!prev.listed) {
		files.setState({ status: "loading", error: undefined });
	}
	try {
		const result = await browseApi<BrowseRoots>({});
		if (listing !== treeListing) return;
		const roots = result.roots.map((r) => ({ ...r, path: trimSlash(r.path) }));
		if (!roots.length) {
			files.setState({
				status: "empty",
				error: undefined,
				machine: result.machine || undefined,
				roots: [],
				listed: false,
				selection: undefined,
				path: undefined,
				facts: undefined,
				body: { kind: "pick" },
				readme: undefined,
			});
			return;
		}
		const prevState = files.getState();
		const expanded: Record<string, true> = { ...prevState.expanded };
		// Auto-expand the first root on first load so files are immediately visible.
		const hasAnyExpanded = roots.some((root) => expanded[root.path]);
		if (!hasAnyExpanded) expanded[roots[0]!.path] = true;

		// Preserve valid existing selection; otherwise auto-select the first root to eliminate empty right-pane space.
		let selection = prevState.selection;
		if (!selection || !owningRoot(selection.path, roots)) {
			selection = { kind: "dir", path: roots[0]!.path };
		}

		files.setState({
			status: "ready",
			error: undefined,
			machine: result.machine || undefined,
			roots,
			listed: true,
			expanded,
			selection,
			...(selection.kind === "dir" ? { path: undefined, facts: undefined, body: { kind: "pick" } } : {}),
		});

		// Refresh all expanded roots (and the selected directory if different).
		const toLoad = new Set<string>();
		for (const root of roots) if (expanded[root.path]) toLoad.add(root.path);
		if (selection.kind === "dir") toLoad.add(trimSlash(selection.path));
		for (const dir of toLoad) void loadDir(dir, { force: true, listing });
	} catch (error) {
		if (listing !== treeListing) return;
		files.setState({
			status: "error",
			error: errorText(error),
			machine: undefined,
			roots: [],
			listed: false,
			selection: undefined,
			path: undefined,
			facts: undefined,
			body: { kind: "pick" },
			readme: undefined,
		});
	}
}

/** Expand or collapse a folder in the left tree without changing the right-pane selection. */
export function toggleFolder(rawPath: string): void {
	const path = trimSlash(rawPath);
	const wasOpen = Boolean(files.getState().expanded[path]);
	files.setState((s) => {
		const next = { ...s.expanded };
		if (wasOpen) delete next[path];
		else next[path] = true;
		return { expanded: next };
	});
	if (!wasOpen) void loadDir(path);
}

/** Expand every ancestor of `dirPath` up to its mounted root so the tree reflects directory navigation. */
function expandAncestors(dirPath: string, roots: readonly BrowseRoot[], current: Record<string, true>): Record<string, true> {
	const next = { ...current };
	const root = owningRoot(dirPath, roots);
	if (!root) {
		next[dirPath] = true;
		return next;
	}
	const rc = trimSlash(root.path);
	next[rc] = true;
	if (dirPath !== rc) {
		const rel = rc === "/" ? dirPath.slice(1) : dirPath.slice(rc.length + 1);
		let acc = rc === "/" ? "" : rc;
		for (const part of rel.split("/").filter(Boolean)) {
			acc = `${acc}/${part}`;
			next[acc] = true;
		}
	}
	return next;
}

/** Select a folder in the right pane's Directory View, expanding it and loading its entries + README. */
export function openFolder(rawPath: string, { switchPhoneView = false } = {}): void {
	const path = trimSlash(rawPath);
	const s = files.getState();
	const twoPanes = typeof window !== "undefined" && mediaQuery(MEDIA.twoPanes).matches;
	// On a phone while browsing the tree, tapping an already-expanded folder collapses it cleanly.
	if (!twoPanes && !switchPhoneView && s.view === "tree" && s.expanded[path]) {
		toggleFolder(path);
		return;
	}
	const expanded = expandAncestors(path, s.roots, s.expanded);
	files.setState({
		expanded,
		selection: { kind: "dir", path },
		path: undefined,
		facts: undefined,
		body: { kind: "pick" },
		readme: s.readme?.dirPath === path ? s.readme : undefined,
		...(switchPhoneView ? { view: "file" } : {}),
	});
	void loadDir(path);
}

/** Open a file in the right pane's File Reader (text/code/markdown/csv or inline media). */
export async function openFile(rawPath: string, factsOverride?: FileFacts): Promise<void> {
	const path = trimSlash(rawPath);
	const seq = ++fileSeq;
	const state = files.getState();
	const media = mediaKind(path);
	const fromTree = Boolean(treeList.current?.contains(document.activeElement));
	const facts = factsOverride ?? findFacts(path, state.dirs);

	flushSync(() =>
		files.setState({
			selection: { kind: "file", path },
			path,
			facts,
			body: media ? { kind: "media", path, media } : { kind: "note", text: "Loading…" },
			view: "file",
		}),
	);
	if (fromTree && !mediaQuery(MEDIA.twoPanes).matches) filesPath.current?.focus();
	if (media) return;
	try {
		const { text } = await browseApi<BrowseFile>({ path, read: "1" });
		if (seq !== fileSeq) return;
		files.setState({ body: { kind: "text", text } });
	} catch (error) {
		if (seq !== fileSeq) return;
		files.setState({ body: { kind: "note", text: `Can't show this file: ${errorText(error)}` } });
	}
}

export function setFilter(filter: string): void {
	files.setState({ filter });
}

/** Folders, on a phone: switch back from the file/folder view to the tree rail. */
export function backToFolders(): void {
	flushSync(() => files.setState({ view: "tree" }));
	const selected = treeList.current?.querySelector<HTMLElement>('[aria-current="true"], button');
	if (selected) selected.focus();
	else refreshButton.current?.focus();
}
