/*
 * ---------- Files: a read-only browser of the agent's folders on the connected machine ----------
 * Reactive Zustand store shared by the left folder tree and the right directory/file viewer:
 * - Mounted roots load via GET /browse; roots are keyed by their canonical resolved path (`rootKey`) so `~/…` roots
 *   match the absolute entry paths returned by `/browse`.
 * - Each `loadTree()` stamps a new `generation`, invalidating stale collapsed caches and README previews; switching
 *   machines clears cached listings, README, and any open file from the previous machine.
 * - Per-directory request tokens prevent duplicate or out-of-order refresh responses from overwriting newer entries.
 * - Transient refresh errors keep an already-open file readable instead of wiping the reader.
 */
import { flushSync } from "react-dom";
import { createStore } from "zustand/vanilla";
import type { BrowseFile, BrowseFolder, BrowseRoots } from "../../store/projects.ts";
import { authHeaders } from "../../store/queries.ts";
import { type BrowseEntry, type BrowseRoot, findReadme, mediaKind, owningRoot, rootKey, trimSlash } from "./files.ts";

/** What the file reader shows when a file is selected. */
export type FileBody =
	| { kind: "pick" }
	| { kind: "note"; text: string }
	| { kind: "media"; path: string; media: "image" | "video" | "audio" }
	| { kind: "text"; text: string };

/** A file's size in bytes and when it last changed (ms), from its folder's listing. */
export type FileFacts = { size?: number; modified?: number };

export type DirState =
	| { status: "loading"; gen: number; entries: readonly BrowseEntry[]; more: boolean }
	| { status: "ready"; gen: number; entries: readonly BrowseEntry[]; more: boolean }
	| { status: "error"; gen: number; error: string; entries: readonly BrowseEntry[]; more: boolean };

export type ReadmeState = {
	dirPath: string;
	filePath: string;
	name: string;
	gen: number;
	status: "loading" | "ready" | "error";
	text?: string;
};

export type FilesSelection = { kind: "dir"; path: string } | { kind: "file"; path: string };

export type FilesStore = {
	status: "idle" | "loading" | "ready" | "empty" | "error";
	error?: string;
	/** Non-fatal refresh error while previously loaded data stays on screen. */
	refreshError?: string;
	machine?: string;
	/** The runner id of the machine the folders were listed on (GET /browse says it): later reads ask that one, by `?runner=`. */
	runnerId?: string;
	/** Machine whose initial root auto-expansion has already run (so manually collapsing all roots sticks). */
	initializedForMachine?: string;
	roots: readonly BrowseRoot[];
	listed: boolean;
	/** On a phone (< 720px), which pane takes the screen. */
	view: "tree" | "file";
	/** Expanded directory paths (canonical), preserved across refreshes on the same machine. */
	expanded: Record<string, true>;
	/** Cached folder listings keyed by canonical normalized path. */
	dirs: Record<string, DirState>;
	/** Active folder or file shown in the right pane. */
	selection?: FilesSelection;
	/** Currently open file path (mirror when selection.kind === "file"). */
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

/** DOM refs used for focus management and refresh button wiring in Bar.tsx. */
export const treeList: { current: HTMLElement | null } = { current: null };
export const filesPath: { current: HTMLElement | null } = { current: null };
export const refreshButton: { current: HTMLButtonElement | null } = { current: null };

/** Monotonic refresh generation & per-operation request guards. */
let generation = 0;
let fileSeq = 0;
let readmeSeq = 0;
let dirRequestSeq = 0;
/** Latest request sequence per canonical directory path. */
const latestDirSeq = new Map<string, number>();
/** Directories already dispatched in the current generation, preventing duplicate fetches during refresh. */
const dispatchedInGen = new Map<string, number>();

/** A file of the Files panel's machine as GET /file serves it: from the machine its folders were listed on. */
export function machineFileUrl(path: string, runnerId = files.getState().runnerId): string {
	return `/file?${runnerId ? `runner=${encodeURIComponent(runnerId)}&` : ""}path=${encodeURIComponent(path)}`;
}

/**
 * GET /browse. A folder or file read after the roots asks the machine they were listed on (`?runner=`), so another
 * machine waking meanwhile can't answer with its own file at the same path; the roots ask whichever machine serves now.
 */
async function browseApi<T>(params: Record<string, string>): Promise<T> {
	const runnerId = files.getState().runnerId;
	const query = new URLSearchParams(params.path !== undefined && runnerId ? { ...params, runner: runnerId } : params).toString();
	const response = await fetch(`/browse${query ? `?${query}` : ""}`, { headers: authHeaders() });
	const result = (await response.json().catch(() => ({}))) as { error?: string };
	if (!response.ok) throw new Error(result.error ?? `${response.status}`);
	return result as T;
}

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** Look up a file's size/mtime from any current-generation cached folder listing. */
function findFacts(path: string, dirs: Record<string, DirState>): FileFacts | undefined {
	for (const dir of Object.values(dirs)) {
		const hit = dir.entries.find((entry) => entry.kind !== "directory" && trimSlash(entry.path) === path);
		if (hit) return { size: hit.size, modified: hit.mtimeMs };
	}
	return undefined;
}

/** Load (or reload) a single directory's entries and, if it is the active directory, its inline README preview. */
export async function loadDir(
	rawPath: string,
	{ force = false, gen = generation }: { force?: boolean; gen?: number } = {},
): Promise<void> {
	const path = trimSlash(rawPath);
	const current = files.getState().dirs[path];
	const fresh = current?.gen === gen;

	if (!force && fresh && (current.status === "loading" || current.status === "ready")) {
		const sel = files.getState().selection;
		if (current.status === "ready" && sel?.kind === "dir" && trimSlash(sel.path) === path) {
			void maybeLoadReadme(path, current.entries, { force: false, gen });
		}
		return;
	}
	// Avoid dispatching a duplicate forced fetch for the same path in the same refresh generation.
	if (force && dispatchedInGen.get(path) === gen) return;
	dispatchedInGen.set(path, gen);

	const reqSeq = ++dirRequestSeq;
	latestDirSeq.set(path, reqSeq);

	files.setState((s) => ({
		dirs: {
			...s.dirs,
			[path]: { status: "loading", gen, entries: current?.entries ?? [], more: current?.more ?? false },
		},
	}));

	try {
		const result = await browseApi<BrowseFolder>({ path });
		if (gen !== generation || latestDirSeq.get(path) !== reqSeq) return;
		const resolvedPath = trimSlash(result.path);
		files.setState((s) => {
			// If a legacy server didn't provide `resolvedPath` on a `~/` root, learn it once its listing arrives.
			let nextRoots = s.roots;
			let nextExpanded = s.expanded;
			let nextSelection = s.selection;
			if (resolvedPath !== path) {
				const idx = s.roots.findIndex((r) => rootKey(r) === path);
				if (idx >= 0) {
					nextRoots = s.roots.map((r, i) => (i === idx ? { ...r, resolvedPath } : r));
					if (s.expanded[path]) {
						nextExpanded = { ...s.expanded, [resolvedPath]: true };
						delete nextExpanded[path];
					}
					if (s.selection?.kind === "dir" && trimSlash(s.selection.path) === path) {
						nextSelection = { kind: "dir", path: resolvedPath };
					}
				}
			}
			const nextDirs = { ...s.dirs };
			if (resolvedPath !== path) delete nextDirs[path];
			nextDirs[resolvedPath] = { status: "ready", gen, entries: result.entries, more: result.more };
			return { roots: nextRoots, expanded: nextExpanded, selection: nextSelection, dirs: nextDirs };
		});

		const state = files.getState();
		if (state.selection?.kind === "dir" && trimSlash(state.selection.path) === resolvedPath) {
			void maybeLoadReadme(resolvedPath, result.entries, { force, gen });
		}
		// Refresh any subdirectories that are currently expanded (deduplicated via dispatchedInGen).
		for (const entry of result.entries) {
			if (entry.kind === "directory" && state.expanded[trimSlash(entry.path)]) {
				void loadDir(entry.path, { force, gen });
			}
		}
	} catch (error) {
		if (gen !== generation || latestDirSeq.get(path) !== reqSeq) return;
		files.setState((s) => ({
			dirs: {
				...s.dirs,
				[path]: { status: "error", gen, error: errorText(error), entries: current?.entries ?? [], more: false },
			},
		}));
	}
}

/** Load an inline README preview for `dirPath` when its listing contains a Markdown README file. */
async function maybeLoadReadme(
	dirPath: string,
	entries: readonly BrowseEntry[],
	{ force = false, gen = generation }: { force?: boolean; gen?: number } = {},
): Promise<void> {
	const readmeEntry = findReadme(entries);
	const existing = files.getState().readme;
	if (!readmeEntry) {
		if (existing?.dirPath === dirPath) files.setState({ readme: undefined });
		return;
	}
	if (
		!force &&
		existing?.dirPath === dirPath &&
		existing.filePath === readmeEntry.path &&
		existing.gen === gen &&
		(existing.status === "ready" || existing.status === "loading")
	) {
		return;
	}
	const seq = ++readmeSeq;
	files.setState({
		readme: { dirPath, filePath: readmeEntry.path, name: readmeEntry.name, gen, status: "loading", text: existing?.dirPath === dirPath ? existing.text : undefined },
	});
	try {
		const { text } = await browseApi<BrowseFile>({ path: readmeEntry.path, read: "1" });
		if (seq !== readmeSeq || gen !== generation) return;
		const sel = files.getState().selection;
		if (sel?.kind !== "dir" || trimSlash(sel.path) !== dirPath) return;
		files.setState({
			readme: { dirPath, filePath: readmeEntry.path, name: readmeEntry.name, gen, status: "ready", text },
		});
	} catch {
		if (seq !== readmeSeq || gen !== generation) return;
		files.setState({
			readme: { dirPath, filePath: readmeEntry.path, name: readmeEntry.name, gen, status: "error" },
		});
	}
}

/** List the agent's mounted folders afresh (Files opened, Refresh, or another machine connecting). */
export async function loadTree(): Promise<void> {
	const gen = ++generation;
	dispatchedInGen.clear();
	const prev = files.getState();
	if (!prev.listed) {
		files.setState({ status: "loading", error: undefined, refreshError: undefined });
	}
	try {
		const result = await browseApi<BrowseRoots>({});
		if (gen !== generation) return;
		const nextMachine = result.machine || undefined;
		const runnerId = result.runnerId || undefined;
		const roots = result.roots.map((r) => ({
			...r,
			path: trimSlash(r.path),
			...(r.resolvedPath && { resolvedPath: trimSlash(r.resolvedPath) }),
		}));

		const prevState = files.getState();
		const machineChanged = (prevState.machine !== undefined && nextMachine !== prevState.machine) || (prevState.runnerId !== undefined && runnerId !== prevState.runnerId);

		if (!roots.length) {
			fileSeq += 1;
			readmeSeq += 1;
			files.setState({
				status: "empty",
				error: undefined,
				refreshError: undefined,
				machine: nextMachine,
				runnerId,
				initializedForMachine: undefined,
				roots: [],
				listed: false,
				expanded: {},
				dirs: {},
				selection: undefined,
				path: undefined,
				facts: undefined,
				body: { kind: "pick" },
				readme: undefined,
			});
			return;
		}

		// When switching machines (e.g. Mac <-> cloud), wipe cached state & open file even if paths collide.
		if (machineChanged) {
			fileSeq += 1;
			readmeSeq += 1;
		}
		const baseExpanded: Record<string, true> = machineChanged ? {} : { ...prevState.expanded };
		const firstRootKey = rootKey(roots[0]!);

		// Auto-expand the first root only once per machine session, so manually collapsing all roots persists across Refresh.
		const needsInit = machineChanged || prevState.initializedForMachine !== (nextMachine ?? "__local__");
		if (needsInit && !roots.some((root) => baseExpanded[rootKey(root)])) {
			baseExpanded[firstRootKey] = true;
		}

		let selection = machineChanged ? undefined : prevState.selection;
		if (!selection || !owningRoot(selection.path, roots)) {
			selection = { kind: "dir", path: firstRootKey };
		}

		const keepOpenFile = !machineChanged && selection.kind === "file";
		files.setState({
			status: "ready",
			error: undefined,
			refreshError: undefined,
			machine: nextMachine,
			runnerId,
			initializedForMachine: nextMachine ?? "__local__",
			roots,
			listed: true,
			expanded: baseExpanded,
			// Drop stale collapsed caches on machine switch; on same-machine refresh, older `gen` entries refetch on demand.
			dirs: machineChanged ? {} : prevState.dirs,
			selection,
			readme: machineChanged || selection.kind !== "dir" ? undefined : prevState.readme,
			...(keepOpenFile ? {} : { path: undefined, facts: undefined, body: { kind: "pick" } }),
		});

		// Refresh all expanded roots (and the selected directory if not already covered).
		const toLoad = new Set<string>();
		for (const root of roots) {
			const key = rootKey(root);
			if (baseExpanded[key]) toLoad.add(key);
		}
		if (selection.kind === "dir") toLoad.add(trimSlash(selection.path));
		for (const dir of toLoad) void loadDir(dir, { force: true, gen });

		// Refresh an already-open file on the same machine so edits on disk show up after Refresh.
		if (keepOpenFile && selection.kind === "file") {
			void refreshOpenFile(selection.path, gen);
		}
	} catch (error) {
		if (gen !== generation) return;
		const current = files.getState();
		const msg = errorText(error);
		// Keep an already-open file readable on a transient refresh failure instead of wiping the reader.
		if (current.listed && current.selection?.kind === "file" && current.body.kind !== "pick") {
			files.setState({ refreshError: msg });
			return;
		}
		fileSeq += 1;
		readmeSeq += 1;
		files.setState({
			status: "error",
			error: msg,
			refreshError: undefined,
			machine: undefined,
			runnerId: undefined,
			initializedForMachine: undefined,
			roots: [],
			listed: false,
			expanded: {},
			dirs: {},
			selection: undefined,
			path: undefined,
			facts: undefined,
			body: { kind: "pick" },
			readme: undefined,
		});
	}
}

/** Quietly re-read the currently open text file after a manual Refresh on the same machine. */
async function refreshOpenFile(rawPath: string, gen: number): Promise<void> {
	const path = trimSlash(rawPath);
	if (mediaKind(path)) return;
	const seq = ++fileSeq;
	try {
		const { text } = await browseApi<BrowseFile>({ path, read: "1" });
		if (seq !== fileSeq || gen !== generation) return;
		const s = files.getState();
		if (s.selection?.kind !== "file" || trimSlash(s.selection.path) !== path) return;
		files.setState({ body: { kind: "text", text } });
	} catch {
		// Leave existing rendered content intact if a refresh read fails.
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
	const rc = rootKey(root);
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
export function openFolder(rawPath: string, { switchPhoneView = false, focusHeader = false } = {}): void {
	const path = trimSlash(rawPath);
	// Invalidate any in-flight file read so it cannot overwrite state after switching to a directory.
	fileSeq += 1;
	const s = files.getState();
	const expanded = expandAncestors(path, s.roots, s.expanded);
	flushSync(() =>
		files.setState({
			expanded,
			selection: { kind: "dir", path },
			path: undefined,
			facts: undefined,
			body: { kind: "pick" },
			readme: s.readme?.dirPath === path ? s.readme : undefined,
			...(switchPhoneView ? { view: "file" } : {}),
		}),
	);
	if (focusHeader || switchPhoneView) filesPath.current?.focus();
	void loadDir(path);
}

/** Open a file in the right pane's File Reader (text/code/markdown/csv or inline media). */
export async function openFile(rawPath: string, factsOverride?: FileFacts, { focusHeader = false } = {}): Promise<void> {
	const path = trimSlash(rawPath);
	const seq = ++fileSeq;
	const gen = generation;
	const state = files.getState();
	const media = mediaKind(path);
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
	if (focusHeader) filesPath.current?.focus();
	if (media) return;
	try {
		const { text } = await browseApi<BrowseFile>({ path, read: "1" });
		if (seq !== fileSeq || gen !== generation) return;
		files.setState({ body: { kind: "text", text } });
	} catch (error) {
		if (seq !== fileSeq || gen !== generation) return;
		files.setState({ body: { kind: "note", text: `Can't show this file: ${errorText(error)}` } });
	}
}

export function setFilter(filter: string): void {
	files.setState({ filter });
}

/** Folders, on a phone: switch back from the file/folder view to the tree rail, focusing the active item first. */
export function backToFolders(): void {
	flushSync(() => files.setState({ view: "tree" }));
	const selected =
		treeList.current?.querySelector<HTMLElement>('[aria-current="true"]') ??
		treeList.current?.querySelector<HTMLElement>("button");
	if (selected) selected.focus();
	else refreshButton.current?.focus();
}
