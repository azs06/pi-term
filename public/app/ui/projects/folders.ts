/*
 * Manages the Files view's dual tree: the cloud workspace (`scope: "cloud"`, backed by `/workspace/*`) beside any
 * connected machine's folders (`scope: "machine"`, backed by `GET /browse`). Each side keeps its own `dirs` and
 * `expanded` maps so identical paths (e.g. `/home/pi/workspace` on a Linux machine) never collide.
 */
import { flushSync } from "react-dom";
import { createStore } from "zustand/vanilla";
import { app } from "../../store/app.ts";
import type { BrowseFile, BrowseFolder, BrowseRoots, Repo } from "../../store/projects.ts";
import { authHeaders } from "../../store/queries.ts";
import { askToConfirm } from "../common/confirm.ts";
import { type BrowseEntry, type BrowseRoot, findReadme, mediaKind, owningRoot, pickRepoChangeFocus, rootKey, trimSlash } from "./files.ts";
import {
	CLOUD_ROOT,
	refusedFor,
	workspaceDelete,
	workspaceList,
	workspaceMkdir,
	workspaceRead,
	workspaceRename,
	workspaceRestore,
	workspaceRestoreBatch,
	workspaceSave,
} from "./workspaceApi.ts";

export type FileScope = "cloud" | "machine";

export const CLOUD_ROOTS: readonly BrowseRoot[] = [{ path: "~/workspace", resolvedPath: CLOUD_ROOT, access: "read-write" }];

export type FileBody =
	| { kind: "pick" }
	| { kind: "note"; text: string }
	| { kind: "media"; path: string; media: "image" | "video" | "audio" }
	| { kind: "text"; text: string };

/** A file's size in bytes and when it last changed (ms), from its folder's listing or read response. */
export type FileFacts = { size?: number; modified?: number };

export type DirState =
	| { status: "loading"; gen: number; entries: readonly BrowseEntry[]; more: boolean }
	| { status: "ready"; gen: number; entries: readonly BrowseEntry[]; more: boolean }
	| { status: "error"; gen: number; error: string; entries: readonly BrowseEntry[]; more: boolean };

export type ReadmeState = {
	scope: FileScope;
	dirPath: string;
	filePath: string;
	name: string;
	gen: number;
	status: "loading" | "ready" | "error";
	text?: string;
};

export type FilesSelection = { kind: "dir"; scope: FileScope; path: string } | { kind: "file"; scope: FileScope; path: string };

export type FilesStore = {
	status: "idle" | "loading" | "ready" | "empty" | "error";
	error?: string;
	/** Non-fatal refresh error while previously loaded data stays on screen. */
	refreshError?: string;
	/** The machine is what could not be refreshed (its badge says offline), not only the cloud. */
	machineLost?: boolean;
	/** Whether the Worker exposes `/workspace/*` and whether the Cloud section is shown (has files/deleted or no machine paired). */
	cloudAvailable: boolean;
	cloudVisible: boolean;
	/** Kept true once the user interacts with Cloud in this session so deleting the last file doesn't hide Undo/Deleted. */
	cloudPinned: boolean;
	cloudExpanded: Record<string, true>;
	cloudDirs: Record<string, DirState>;
	machine?: string;
	/** The runner id of the machine the folders were listed on (GET /browse says it): later reads ask that one, by `?runner=`. */
	runnerId?: string;
	/** Machine whose initial root auto-expansion has already run (so manually collapsing all roots sticks). */
	initializedForMachine?: string;
	initializedCloud?: boolean;
	roots: readonly BrowseRoot[];
	listed: boolean;
	/** On a phone (< 720px), which pane takes the screen. */
	view: "tree" | "file";
	/** Expanded directory paths (canonical) for the machine tree, preserved across refreshes on the same machine. */
	expanded: Record<string, true>;
	dirs: Record<string, DirState>;
	selection?: FilesSelection;
	/** Currently open file path (mirror when selection.kind === "file"). */
	path?: string;
	facts?: FileFacts;
	/** Exact version metadata from `GET /workspace/read` for conflict-checked saves (409). */
	fileMeta?: { mtimeMs: number; size: number };
	body: FileBody;
	readme?: ReadmeState;
	filter: string;
	/** Filter the machine file tree to only paths with uncommitted git changes. */
	changedOnly: boolean;
	/** For a changed file in the right pane: show its git diff or its full file body. */
	fileView: "file" | "diff";
};

export const files = createStore<FilesStore>(() => ({
	status: "idle",
	cloudAvailable: false,
	cloudVisible: false,
	cloudPinned: false,
	cloudExpanded: {},
	cloudDirs: {},
	roots: [],
	listed: false,
	view: "tree",
	expanded: {},
	dirs: {},
	body: { kind: "pick" },
	filter: "",
	changedOnly: false,
	fileView: "file",
}));

/** DOM refs used for focus management and refresh button wiring in Bar.tsx. */
export const treeList: { current: HTMLElement | null } = { current: null };
export const filesPath: { current: HTMLElement | null } = { current: null };
export const refreshButton: { current: HTMLButtonElement | null } = { current: null };

let generation = 0;
let fileSeq = 0;
let readmeSeq = 0;
let dirRequestSeq = 0;
const latestDirSeq = new Map<string, number>();
/** Directories already dispatched in the current generation, preventing duplicate fetches during refresh. */
const dispatchedInGen = new Map<string, number>();

const reqKey = (scope: FileScope, path: string) => `${scope}:${trimSlash(path)}`;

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

function findFacts(path: string, dirs: Record<string, DirState>): FileFacts | undefined {
	for (const dir of Object.values(dirs)) {
		const hit = dir.entries.find((entry) => entry.kind !== "directory" && trimSlash(entry.path) === path);
		if (hit) return { size: hit.size, modified: hit.mtimeMs };
	}
	return undefined;
}

export async function loadDir(
	rawPath: string,
	{ force = false, gen = generation, scope = "machine" }: { force?: boolean; gen?: number; scope?: FileScope } = {},
): Promise<void> {
	const path = trimSlash(rawPath);
	const key = reqKey(scope, path);
	const state0 = files.getState();
	const map = scope === "cloud" ? state0.cloudDirs : state0.dirs;
	const current = map[path];
	const fresh = current?.gen === gen;

	if (!force && fresh && (current.status === "loading" || current.status === "ready")) {
		const sel = state0.selection;
		if (current.status === "ready" && sel?.kind === "dir" && sel.scope === scope && trimSlash(sel.path) === path) {
			void maybeLoadReadme(scope, path, current.entries, { force: false, gen });
		}
		return;
	}
	if (force && dispatchedInGen.get(key) === gen) return;
	dispatchedInGen.set(key, gen);

	const reqSeq = ++dirRequestSeq;
	latestDirSeq.set(key, reqSeq);

	const loadingDir: DirState = { status: "loading", gen, entries: current?.entries ?? [], more: current?.more ?? false };
	files.setState((s) =>
		scope === "cloud" ? { cloudDirs: { ...s.cloudDirs, [path]: loadingDir } } : { dirs: { ...s.dirs, [path]: loadingDir } },
	);

	try {
		const result: { path: string; entries: readonly BrowseEntry[]; more: boolean } =
			scope === "cloud" ? await workspaceList(path) : await browseApi<BrowseFolder>({ path });
		if (gen !== generation || latestDirSeq.get(key) !== reqSeq) return;
		const resolvedPath = trimSlash(result.path);
		if (scope === "cloud") {
			files.setState((s) => ({
				cloudDirs: { ...s.cloudDirs, [resolvedPath]: { status: "ready", gen, entries: result.entries, more: result.more } },
			}));
		} else {
			files.setState((s) => {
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
						if (s.selection?.kind === "dir" && s.selection.scope === "machine" && trimSlash(s.selection.path) === path) {
							nextSelection = { kind: "dir", scope: "machine", path: resolvedPath };
						}
					}
				}
				const nextDirs = { ...s.dirs };
				if (resolvedPath !== path) delete nextDirs[path];
				nextDirs[resolvedPath] = { status: "ready", gen, entries: result.entries, more: result.more };
				return { roots: nextRoots, expanded: nextExpanded, selection: nextSelection, dirs: nextDirs };
			});
		}

		const state = files.getState();
		if (state.selection?.kind === "dir" && state.selection.scope === scope && trimSlash(state.selection.path) === resolvedPath) {
			void maybeLoadReadme(scope, resolvedPath, result.entries, { force, gen });
		}
		const expandedMap = scope === "cloud" ? state.cloudExpanded : state.expanded;
		for (const entry of result.entries) {
			if (entry.kind === "directory" && expandedMap[trimSlash(entry.path)]) {
				void loadDir(entry.path, { force, gen, scope });
			}
		}
	} catch (error) {
		if (gen !== generation || latestDirSeq.get(key) !== reqSeq) return;
		const failedDir: DirState = { status: "error", gen, error: errorText(error), entries: current?.entries ?? [], more: false };
		files.setState((s) =>
			scope === "cloud" ? { cloudDirs: { ...s.cloudDirs, [path]: failedDir } } : { dirs: { ...s.dirs, [path]: failedDir } },
		);
	}
}

async function maybeLoadReadme(
	scope: FileScope,
	dirPath: string,
	entries: readonly BrowseEntry[],
	{ force = false, gen = generation }: { force?: boolean; gen?: number } = {},
): Promise<void> {
	const readmeEntry = findReadme(entries);
	const existing = files.getState().readme;
	if (!readmeEntry) {
		if (existing?.scope === scope && existing.dirPath === dirPath) files.setState({ readme: undefined });
		return;
	}
	if (
		!force &&
		existing?.scope === scope &&
		existing.dirPath === dirPath &&
		existing.filePath === readmeEntry.path &&
		existing.gen === gen &&
		(existing.status === "ready" || existing.status === "loading")
	) {
		return;
	}
	const seq = ++readmeSeq;
	files.setState({
		readme: {
			scope,
			dirPath,
			filePath: readmeEntry.path,
			name: readmeEntry.name,
			gen,
			status: "loading",
			text: existing?.scope === scope && existing.dirPath === dirPath ? existing.text : undefined,
		},
	});
	try {
		const { text } = scope === "cloud" ? await workspaceRead(readmeEntry.path) : await browseApi<BrowseFile>({ path: readmeEntry.path, read: "1" });
		if (seq !== readmeSeq || gen !== generation) return;
		const sel = files.getState().selection;
		if (sel?.kind !== "dir" || sel.scope !== scope || trimSlash(sel.path) !== dirPath) return;
		files.setState({
			readme: { scope, dirPath, filePath: readmeEntry.path, name: readmeEntry.name, gen, status: "ready", text },
		});
	} catch {
		if (seq !== readmeSeq || gen !== generation) return;
		files.setState({
			readme: { scope, dirPath, filePath: readmeEntry.path, name: readmeEntry.name, gen, status: "error" },
		});
	}
}

export async function loadTree(options: { hasPairedMachine?: boolean } = {}): Promise<void> {
	const gen = ++generation;
	dispatchedInGen.clear();
	const prev = files.getState();
	if (!prev.listed) {
		files.setState({ status: "loading", error: undefined, refreshError: undefined });
	}
	const hasPairedMachine = options.hasPairedMachine ?? app.getState().conv.runners.some((r) => r.runnerId !== "cloud");

	const [cloudOutcome, machineOutcome] = await Promise.allSettled([workspaceList(CLOUD_ROOT), browseApi<BrowseRoots>({})]);
	if (gen !== generation) return;

	const prevState = files.getState();
	const cloudOk = cloudOutcome.status === "fulfilled";
	const cloudList = cloudOk ? cloudOutcome.value : undefined;
	const cloudHasContent = cloudList !== undefined && (cloudList.entries.length > 0 || cloudList.hasDeleted === true);
	// Shown only when it holds files/deleted items or no personal machine is paired (or user interacted with Cloud this session).
	// One that can't be read now keeps what was loaded, and the file open in it.
	const cloudFileOpen = prevState.selection?.kind === "file" && prevState.selection.scope === "cloud";
	const keepCloud = !cloudOk && prevState.listed && prevState.cloudVisible;
	const cloudVisible = keepCloud || (cloudOk && (cloudHasContent || !hasPairedMachine || prevState.cloudPinned || cloudFileOpen));

	const machineOk = machineOutcome.status === "fulfilled";
	const machineResult = machineOk ? machineOutcome.value : undefined;
	// A file open on a machine that just went away stays readable, with its folders as they were.
	const keepMachine = !machineOk && cloudVisible && prevState.listed && prevState.roots.length > 0 && prevState.selection?.kind === "file" && prevState.selection.scope === "machine";
	const nextMachine = keepMachine ? prevState.machine : machineResult?.machine || undefined;
	const runnerId = keepMachine ? prevState.runnerId : machineResult?.runnerId || undefined;
	const roots = keepMachine
		? prevState.roots
		: (machineResult?.roots ?? []).map((r) => ({
				...r,
				path: trimSlash(r.path),
				...(r.resolvedPath && { resolvedPath: trimSlash(r.resolvedPath) }),
			}));

	// Neither Cloud nor any machine root is available: fall back to AloneState.
	if (!cloudVisible && roots.length === 0) {
		if (machineOk) {
			fileSeq += 1;
			readmeSeq += 1;
			files.setState({
				status: "empty",
				error: undefined,
				refreshError: undefined,
				cloudAvailable: cloudOk,
				cloudVisible: false,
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
				fileMeta: undefined,
				body: { kind: "pick" },
				readme: undefined,
				changedOnly: false,
				fileView: "file",
			});
			return;
		}
		const msg = errorText(machineOutcome.reason);
		if (prevState.listed && prevState.selection?.kind === "file" && prevState.body.kind !== "pick") {
			files.setState({ refreshError: msg, machineLost: true, cloudAvailable: cloudOk, cloudVisible: false });
			return;
		}
		fileSeq += 1;
		readmeSeq += 1;
		files.setState({
			status: "error",
			error: msg,
			refreshError: undefined,
			cloudAvailable: cloudOk,
			cloudVisible: false,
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
			fileMeta: undefined,
			body: { kind: "pick" },
			readme: undefined,
		});
		return;
	}

	const machineChanged =
		(prevState.machine !== undefined && nextMachine !== prevState.machine) ||
		(prevState.runnerId !== undefined && runnerId !== prevState.runnerId);

	const baseExpanded: Record<string, true> = machineChanged ? {} : { ...prevState.expanded };
	const needsMachineInit = roots.length > 0 && (machineChanged || prevState.initializedForMachine !== (nextMachine ?? "__local__"));
	if (needsMachineInit && !roots.some((root) => baseExpanded[rootKey(root)])) {
		baseExpanded[rootKey(roots[0]!)] = true;
	}

	const baseCloudExpanded: Record<string, true> = { ...prevState.cloudExpanded };
	if (cloudVisible && !prevState.initializedCloud && !baseCloudExpanded[CLOUD_ROOT]) {
		baseCloudExpanded[CLOUD_ROOT] = true;
	}

	const nextCloudDirs: Record<string, DirState> = { ...prevState.cloudDirs };
	if (cloudList !== undefined) {
		nextCloudDirs[CLOUD_ROOT] = { status: "ready", gen, entries: cloudList.entries, more: cloudList.more };
	}

	let selection = prevState.selection;
	if (selection?.scope === "machine") {
		if (machineChanged || roots.length === 0 || !owningRoot(selection.path, roots)) selection = undefined;
	} else if (selection?.scope === "cloud") {
		if (!cloudVisible) selection = undefined;
	}
	if (!selection) {
		selection = cloudVisible
			? { kind: "dir", scope: "cloud", path: CLOUD_ROOT }
			: { kind: "dir", scope: "machine", path: rootKey(roots[0]!) };
	}

	const keepOpenFile = selection.kind === "file" && (selection.scope === "cloud" || !machineChanged);
	if (!keepOpenFile && prevState.selection?.kind === "file") {
		fileSeq += 1;
		readmeSeq += 1;
	}

	files.setState({
		status: "ready",
		error: undefined,
		refreshError: keepMachine ? errorText((machineOutcome as PromiseRejectedResult).reason) : keepCloud ? errorText((cloudOutcome as PromiseRejectedResult).reason) : undefined,
		machineLost: keepMachine,
		cloudAvailable: cloudOk,
		cloudVisible,
		cloudExpanded: baseCloudExpanded,
		cloudDirs: nextCloudDirs,
		initializedCloud: cloudVisible || prevState.initializedCloud,
		machine: roots.length > 0 ? nextMachine : undefined,
		runnerId: roots.length > 0 ? runnerId : undefined,
		initializedForMachine: roots.length > 0 ? (nextMachine ?? "__local__") : undefined,
		roots,
		listed: true,
		expanded: baseExpanded,
		dirs: machineChanged || roots.length === 0 ? {} : prevState.dirs,
		selection,
		readme: selection.kind !== "dir" || (selection.scope === "machine" && machineChanged) ? undefined : prevState.readme,
		...(machineChanged || roots.length === 0 ? { changedOnly: false, fileView: "file" as const } : {}),
		...(keepOpenFile ? {} : { path: undefined, facts: undefined, fileMeta: undefined, body: { kind: "pick" } }),
	});

	// Refresh expanded machine directories.
	if (roots.length > 0 && !keepMachine) {
		const toLoad = new Set<string>();
		for (const root of roots) {
			const key = rootKey(root);
			if (baseExpanded[key]) toLoad.add(key);
		}
		if (selection.kind === "dir" && selection.scope === "machine") toLoad.add(trimSlash(selection.path));
		for (const dir of toLoad) void loadDir(dir, { force: true, gen, scope: "machine" });
	}

	// Refresh expanded Cloud subdirectories & root README.
	if (cloudVisible && cloudList !== undefined) {
		if (selection.kind === "dir" && selection.scope === "cloud" && trimSlash(selection.path) === CLOUD_ROOT) {
			void maybeLoadReadme("cloud", CLOUD_ROOT, cloudList.entries, { force: true, gen });
		}
		for (const entry of cloudList.entries) {
			if (entry.kind === "directory" && baseCloudExpanded[trimSlash(entry.path)]) {
				void loadDir(entry.path, { force: true, gen, scope: "cloud" });
			}
		}
		if (selection.kind === "dir" && selection.scope === "cloud" && trimSlash(selection.path) !== CLOUD_ROOT) {
			void loadDir(selection.path, { force: true, gen, scope: "cloud" });
		}
	}

	if (keepOpenFile && selection.kind === "file") {
		void refreshOpenFile(selection.scope, selection.path, gen);
	}
}

async function refreshOpenFile(scope: FileScope, rawPath: string, gen: number): Promise<void> {
	const path = trimSlash(rawPath);
	if (mediaKind(path)) return;
	const seq = ++fileSeq;
	try {
		if (scope === "cloud") {
			const res = await workspaceRead(path);
			if (seq !== fileSeq || gen !== generation) return;
			const s = files.getState();
			if (s.selection?.kind !== "file" || s.selection.scope !== "cloud" || trimSlash(s.selection.path) !== path) return;
			files.setState({ body: { kind: "text", text: res.text }, facts: { size: res.size, modified: res.mtimeMs }, fileMeta: { mtimeMs: res.mtimeMs, size: res.size } });
		} else {
			const { text } = await browseApi<BrowseFile>({ path, read: "1" });
			if (seq !== fileSeq || gen !== generation) return;
			const s = files.getState();
			if (s.selection?.kind !== "file" || s.selection.scope !== "machine" || trimSlash(s.selection.path) !== path) return;
			files.setState({ body: { kind: "text", text } });
		}
	} catch {
		// Leave existing rendered content intact if a refresh read fails.
	}
}

/** Expand or collapse a folder in the left tree without changing the right-pane selection. */
export function toggleFolder(rawPath: string, scope: FileScope = "machine"): void {
	const path = trimSlash(rawPath);
	const current = scope === "cloud" ? files.getState().cloudExpanded : files.getState().expanded;
	const wasOpen = Boolean(current[path]);
	files.setState((s) => {
		const next = { ...(scope === "cloud" ? s.cloudExpanded : s.expanded) };
		if (wasOpen) delete next[path];
		else next[path] = true;
		return scope === "cloud" ? { cloudExpanded: next } : { expanded: next };
	});
	if (!wasOpen) void loadDir(path, { scope });
}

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

/** The cloud file with edits not saved yet, if one is open: showing anything else asks first. */
let unsaved: { path: string; name: string } | undefined;

export function setUnsaved(edit: { path: string; name: string } | undefined): void {
	unsaved = edit;
}

/** Whether `go` has to wait for the person to give up their edits (asked here). */
function asksFirst(scope: FileScope, path: string, go: () => unknown): boolean {
	if (unsaved === undefined || (scope === "cloud" && path === unsaved.path)) return false;
	askToConfirm({
		title: "Discard unsaved changes?",
		body: `Your edits to ${unsaved.name} will be lost.`,
		keep: "Keep editing",
		action: "Discard",
		run: () => {
			unsaved = undefined;
			void go();
		},
	});
	return true;
}

export function openFolder(rawPath: string, { switchPhoneView = false, focusHeader = false, scope = "machine" }: { switchPhoneView?: boolean; focusHeader?: boolean; scope?: FileScope } = {}): void {
	const path = trimSlash(rawPath);
	if (asksFirst(scope, path, () => openFolder(path, { switchPhoneView, focusHeader, scope }))) return;
	fileSeq += 1;
	const s = files.getState();
	const roots = scope === "cloud" ? CLOUD_ROOTS : s.roots;
	const expanded = expandAncestors(path, roots, scope === "cloud" ? s.cloudExpanded : s.expanded);
	flushSync(() =>
		files.setState({
			...(scope === "cloud" ? { cloudExpanded: expanded } : { expanded }),
			selection: { kind: "dir", scope, path },
			path: undefined,
			facts: undefined,
			fileMeta: undefined,
			body: { kind: "pick" },
			readme: s.readme?.scope === scope && s.readme.dirPath === path ? s.readme : undefined,
			...(switchPhoneView ? { view: "file" } : {}),
		}),
	);
	if (focusHeader || switchPhoneView) filesPath.current?.focus();
	void loadDir(path, { scope });
}

export async function openFile(
	rawPath: string,
	factsOverride?: FileFacts,
	{ focusHeader = false, preferDiff = false, keepPhoneTree = false, scope = "machine" }: { focusHeader?: boolean; preferDiff?: boolean; keepPhoneTree?: boolean; scope?: FileScope } = {},
): Promise<void> {
	const path = trimSlash(rawPath);
	if (asksFirst(scope, path, () => openFile(path, factsOverride, { focusHeader, preferDiff, keepPhoneTree, scope }))) return;
	const seq = ++fileSeq;
	const gen = generation;
	const state = files.getState();
	const media = mediaKind(path);
	const dirs = scope === "cloud" ? state.cloudDirs : state.dirs;
	const facts = factsOverride ?? findFacts(path, dirs);

	flushSync(() =>
		files.setState({
			selection: { kind: "file", scope, path },
			path,
			facts,
			fileMeta: undefined,
			body: media ? { kind: "media", path, media } : { kind: "note", text: "Loading…" },
			fileView: scope === "machine" && preferDiff ? "diff" : "file",
			...(keepPhoneTree ? { view: "tree" } : { view: "file" }),
		}),
	);
	if (focusHeader) filesPath.current?.focus();
	if (media) return;
	try {
		if (scope === "cloud") {
			const res = await workspaceRead(path);
			if (seq !== fileSeq || gen !== generation) return;
			files.setState({
				body: { kind: "text", text: res.text },
				facts: { size: res.size, modified: res.mtimeMs },
				fileMeta: { mtimeMs: res.mtimeMs, size: res.size },
			});
		} else {
			const { text } = await browseApi<BrowseFile>({ path, read: "1" });
			if (seq !== fileSeq || gen !== generation) return;
			files.setState({ body: { kind: "text", text } });
		}
	} catch (error) {
		if (seq !== fileSeq || gen !== generation) return;
		files.setState({ body: { kind: "note", text: `Can't show this file: ${errorText(error)}` } });
	}
}

// ---- Cloud workspace mutations

function parentOfPath(path: string): string {
	const clean = trimSlash(path);
	const idx = clean.lastIndexOf("/");
	return idx <= CLOUD_ROOT.length ? CLOUD_ROOT : clean.slice(0, idx);
}

async function reloadCloudDirs(paths: readonly string[]): Promise<void> {
	const unique = [...new Set(paths.map(trimSlash))];
	for (const p of unique) dispatchedInGen.delete(reqKey("cloud", p));
	await Promise.all(unique.map((p) => loadDir(p, { force: true, scope: "cloud" })));
}

export async function createCloudFile(dirPath: string, name: string): Promise<string> {
	const cleanName = name.trim().replace(/^\/+|\/+$/g, "");
	if (!cleanName || cleanName.includes("/")) throw new Error("Invalid file name");
	const full = `${trimSlash(dirPath)}/${cleanName}`;
	await workspaceSave(full, "", { exclusive: true });
	files.setState({ cloudPinned: true, cloudVisible: true });
	await reloadCloudDirs([dirPath, CLOUD_ROOT]);
	await openFile(full, undefined, { scope: "cloud", focusHeader: true });
	return full;
}

export async function createCloudFolder(dirPath: string, name: string): Promise<string> {
	const cleanName = name.trim().replace(/^\/+|\/+$/g, "");
	if (!cleanName || cleanName.includes("/")) throw new Error("Invalid folder name");
	const full = `${trimSlash(dirPath)}/${cleanName}`;
	await workspaceMkdir(full, false);
	files.setState({ cloudPinned: true, cloudVisible: true });
	await reloadCloudDirs([dirPath, CLOUD_ROOT]);
	openFolder(full, { scope: "cloud", focusHeader: true });
	return full;
}

/** Uploads into a folder; the files whose name is taken there come back, not uploaded, unless `replace`. */
export async function uploadCloudFiles(dirPath: string, picked: readonly File[], replace = false): Promise<File[]> {
	const base = trimSlash(dirPath);
	const taken: File[] = [];
	try {
		for (const file of picked) {
			try {
				await workspaceSave(`${base}/${file.name}`, file, { exclusive: !replace });
			} catch (error) {
				if (!refusedFor(error, "EEXIST")) throw error;
				taken.push(file);
			}
		}
	} finally {
		// Those before a failed one are there.
		files.setState({ cloudPinned: true, cloudVisible: true });
		await reloadCloudDirs([base, CLOUD_ROOT]);
	}
	return taken;
}

export async function saveCloudFile(
	path: string,
	text: string,
	expected?: { mtimeMs: number; size: number },
): Promise<{ size?: number; mtimeMs?: number }> {
	const saved = await workspaceSave(path, text, expected ? { expected } : { parents: true });
	const s = files.getState();
	if (s.selection?.kind === "file" && s.selection.scope === "cloud" && trimSlash(s.selection.path) === trimSlash(path)) {
		files.setState({
			body: { kind: "text", text },
			facts: { size: saved.size ?? s.facts?.size, modified: saved.mtimeMs ?? s.facts?.modified },
			...(saved.mtimeMs !== undefined && saved.size !== undefined && { fileMeta: { mtimeMs: saved.mtimeMs, size: saved.size } }),
		});
	}
	void reloadCloudDirs([parentOfPath(path), CLOUD_ROOT]);
	return saved;
}

export async function renameCloudEntry(from: string, newName: string, kind: "file" | "dir"): Promise<string> {
	const cleanName = newName.trim().replace(/^\/+|\/+$/g, "");
	if (!cleanName || cleanName.includes("/")) throw new Error("Invalid name");
	const parent = parentOfPath(from);
	const to = `${parent}/${cleanName}`;
	if (trimSlash(from) === trimSlash(to)) return to;
	await workspaceRename(from, to);
	await reloadCloudDirs([parent, CLOUD_ROOT]);
	if (kind === "dir") openFolder(to, { scope: "cloud", focusHeader: true });
	else await openFile(to, undefined, { scope: "cloud", focusHeader: true });
	return to;
}

export async function deleteCloudEntry(path: string, recursive = false): Promise<string> {
	const parent = parentOfPath(path);
	const { batch } = await workspaceDelete(path, recursive);
	files.setState({ cloudPinned: true, cloudVisible: true });
	await reloadCloudDirs([parent, CLOUD_ROOT]);
	const sel = files.getState().selection;
	if (sel?.scope === "cloud" && (trimSlash(sel.path) === trimSlash(path) || trimSlash(sel.path).startsWith(`${trimSlash(path)}/`))) {
		openFolder(parent, { scope: "cloud" });
	}
	return batch;
}

export async function restoreCloudVersion(id: number): Promise<string> {
	const { path } = await workspaceRestore(id);
	files.setState({ cloudPinned: true, cloudVisible: true });
	await reloadCloudDirs([parentOfPath(path), CLOUD_ROOT]);
	const sel = files.getState().selection;
	if (sel?.kind === "file" && sel.scope === "cloud" && trimSlash(sel.path) === trimSlash(path)) {
		await openFile(path, undefined, { scope: "cloud" });
	}
	return path;
}

export async function restoreCloudBatch(batch: string): Promise<string[]> {
	const { paths } = await workspaceRestoreBatch(batch);
	if (paths.length === 0) throw new Error("Nothing could be restored.");
	files.setState({ cloudPinned: true, cloudVisible: true });
	const parents = paths.map(parentOfPath);
	await reloadCloudDirs([CLOUD_ROOT, ...parents]);
	return paths;
}

export function setFilter(filter: string): void {
	files.setState({ filter });
}

export function setChangedOnly(changedOnly: boolean): void {
	files.setState({ changedOnly });
}

export function setFileView(fileView: "file" | "diff"): void {
	files.setState({ fileView });
}

/**
 * Focus a git repository in the Files tree after navigating from its changes link:
 * collapses unrelated folders inside that repo, auto-expands ancestor folders of changes,
 * and selects the first changed file in diff view.
 */
export function focusRepoChanges(repoPath: string, repos: readonly Repo[]): boolean {
	const s = files.getState();
	const plan = pickRepoChangeFocus(repoPath, s.roots, repos);
	if (!plan) return false;

	const targetPrefix = plan.targetDir === "/" ? "/" : `${plan.targetDir}/`;
	const nextExpanded: Record<string, true> = {};
	for (const key of Object.keys(s.expanded)) {
		if (!key.startsWith(targetPrefix)) nextExpanded[key] = true;
	}
	for (const dir of plan.expandDirs) nextExpanded[dir] = true;

	files.setState({ expanded: nextExpanded, filter: "", changedOnly: false });
	for (const dir of plan.expandDirs) void loadDir(dir, { scope: "machine" });

	if (plan.selectedFile) {
		void openFile(plan.selectedFile, undefined, { preferDiff: true, keepPhoneTree: true, scope: "machine" });
	} else {
		openFolder(plan.targetDir, { scope: "machine" });
	}
	return true;
}

export function backToFolders(): void {
	flushSync(() => files.setState({ view: "tree" }));
	const selected =
		treeList.current?.querySelector<HTMLElement>('[aria-current="true"]') ??
		treeList.current?.querySelector<HTMLElement>("button");
	if (selected) selected.focus();
	else refreshButton.current?.focus();
}
