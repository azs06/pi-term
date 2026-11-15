/*
 * ---------- Files: a read-only tree of the agent's folders on the connected machine ----------
 * The tree is @pierre/trees' (as for changed files), driven here as app.js drove it: #tree's children are this file's,
 * never React's. What React draws around it (the machine's line, the file picked, which pane a phone shows) is in
 * `files`, a store of its own.
 */
import type { FileTree, FileTreeDirectoryHandle } from "@pierre/trees";
import { flushSync } from "react-dom";
import { createStore } from "zustand/vanilla";
import { MEDIA, mediaQuery } from "../../lib/media.ts";
import { authHeaders } from "../../store/queries.ts";
import { clickedFile, loadTrees, TREE_CSS } from "./trees.tsx";
import type { BrowseFile, BrowseFolder, BrowseRoots } from "../../store/projects.ts";

/** What the file pane shows: the picker's prompt, a line, a media file's link, or a text file (FileText: Markdown drawn, CSV as a table). */
export type FileBody = { kind: "pick" } | { kind: "note"; text: string } | { kind: "media"; path: string } | { kind: "text"; text: string };

type Files = {
	/** The machine the folders are on, while a listing says so. */
	machine?: string;
	/** Whether the tree has folders in it: until then (listing, no machine, none) the panel shows that state alone. */
	listed: boolean;
	/** On a phone, which of the two takes the panel (side by side on a wide screen). */
	view: "tree" | "file";
	/** The file being shown. */
	path?: string;
	/** Its size and when it last changed, as its folder's listing gave them (a file opened before its folder listed has none). */
	facts?: FileFacts;
	body: FileBody;
};

/** A file's size in bytes and when it last changed (ms), from its folder's listing. */
export type FileFacts = { size?: number; modified?: number };

export const files = createStore<Files>(() => ({ view: "tree", listed: false, body: { kind: "pick" } }));

/** #tree, #files-path and #tree-refresh, while they are mounted. */
export const treeList: { current: HTMLElement | null } = { current: null };
export const filesPath: { current: HTMLElement | null } = { current: null };
export const refreshButton: { current: HTMLButtonElement | null } = { current: null };

const MEDIA_FILE = /\.(png|jpe?g|gif|webp|avif|svg|mp4|m4v|webm|mov|mp3|m4a|aac|wav|ogg|flac)$/i;
/** Which folders are open (their real paths), kept across a refresh. */
const treeOpen = new Set<string>();
/** Each listing's number: one overtaken by a newer listing (a refresh, another machine) is dropped. */
let treeListing = 0;
/** The file being shown: a slower read of one picked earlier must not replace it. */
let shownPath: string | undefined;

async function browseApi<T>(params: Record<string, string>): Promise<T> {
	const query = new URLSearchParams(params).toString();
	const response = await fetch(`/browse${query ? `?${query}` : ""}`, { headers: authHeaders() });
	const result = (await response.json().catch(() => ({}))) as { error?: string };
	if (!response.ok) throw new Error(result.error ?? `${response.status}`);
	return result as T;
}

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const TREE_ICON = `<svg class="icon" viewBox="0 0 20 20" aria-hidden="true"><path d="M4 3.5v11h5M4 8h5M10.5 6h5.5v4h-5.5zM10.5 12.5h5.5v4h-5.5z" /></svg>`;

/** The whole view's state while there is no tree to show: the Files icon over a muted line, centered (Amp). */
function treeState(text: string): HTMLDivElement {
	const div = Object.assign(document.createElement("div"), { className: "tree-state" });
	div.innerHTML = TREE_ICON;
	div.append(Object.assign(document.createElement("p"), { textContent: text }));
	return div;
}

/*
 * The folders as a tree. It is keyed by its own paths: each root by its name (two roots can share one), then the names
 * below it; `folderKeys` maps each back to the real path. A folder's entries load the first time it opens, a "Loading…"
 * row standing in until then so it has something to open onto.
 */
let folders: FileTree | undefined;
const foldersMount = Object.assign(document.createElement("div"), { className: "changed-tree folders-tree" });
type FolderEntry = { path: string; kind: "root" | "directory" | "file"; sub?: string; facts?: FileFacts } | { path?: undefined; kind: "note"; sub?: undefined; facts?: undefined };
/** Tree path → { path, kind: "root" | "directory" | "file" | "note", sub? }. */
const folderKeys = new Map<string, FolderEntry>();
/** Folders whose entries are loaded or loading, by tree path. */
const foldersLoaded = new Set<string>();
/**
 * Folders seen open, by tree path. Only one of these closing counts as the user closing it: rows the tree has just
 * added (a refresh, a folder's entries coming in) are closed until reopened, and must not wipe `treeOpen`.
 */
const foldersSeenOpen = new Set<string>();
const LOADING_ROW = "Loading…";

/** A folder's handle (a file's can't expand). */
function folderAt(tree: FileTree, key: string): FileTreeDirectoryHandle | undefined {
	const item = tree.getItem(key);
	return item && "expand" in item ? item : undefined;
}

function fitFolders(): void {
	if (folders) foldersMount.style.height = `${folders.getVisibleCount() * folders.getItemHeight()}px`;
}

async function makeFolders(): Promise<FileTree> {
	const { FileTree } = await loadTrees();
	if (folders) return folders;
	const order = (key: string) => [...folderKeys.keys()].indexOf(key);
	const tree = new FileTree({
		paths: [],
		density: "compact",
		// The file types' icons in the text's grey, not their own colours: colour on a page says a state, never a kind.
		icons: { colored: false },
		// The roots in the server's order (the workspace first); below them folders first, then by name.
		sort: (a, b) => (a.depth === 0 && b.depth === 0 ? order(a.path) - order(b.path) : a.isDirectory !== b.isDirectory ? (a.isDirectory ? -1 : 1) : a.basename.localeCompare(b.basename)),
		renderRowDecoration: ({ item }) => {
			const entry = folderKeys.get(item.path);
			return entry?.sub ? { text: entry.sub, title: entry.path } : null;
		},
		unsafeCSS: `${TREE_CSS}
[data-item-section="decoration"] { color: var(--muted); font: var(--type-hint); padding-left: 8px; }
[data-item-selected="true"] { box-shadow: inset 0 0 0 1px var(--sel-edge, transparent); }`,
	});
	folders = tree;
	tree.render({ containerWrapper: foldersMount });
	tree.subscribe(() => {
		fitFolders();
		for (const [key, entry] of folderKeys) {
			if (entry.kind !== "root" && entry.kind !== "directory") continue;
			const open = folderAt(tree, key)?.isExpanded() ?? false;
			if (open) {
				foldersSeenOpen.add(key);
				treeOpen.add(entry.path);
				if (!foldersLoaded.has(key)) void loadFolder(key);
			} else if (foldersSeenOpen.delete(key)) treeOpen.delete(entry.path);
		}
	});
	// A click, not a selection change: the file already shown is opened again from a phone's folder view.
	foldersMount.addEventListener("click", (event) => {
		const path = clickedFile(event);
		const entry = path === undefined ? undefined : folderKeys.get(path);
		if (entry?.kind === "file") void showFile(entry.path);
	});
	return tree;
}

/** The rows a folder's tree path stands on until its entries load. */
function placeholder(key: string, entry: FolderEntry): string[] {
	folderKeys.set(key, entry);
	folderKeys.set(`${key}${LOADING_ROW}`, { kind: "note" });
	return [key, `${key}${LOADING_ROW}`];
}

async function loadFolder(key: string): Promise<void> {
	foldersLoaded.add(key);
	const path = folderKeys.get(key)?.path ?? "";
	const notes = [...folderKeys].filter(([child, entry]) => entry.kind === "note" && child.startsWith(key) && !child.slice(key.length).includes("/")).map(([child]) => child);
	let rows: string[];
	try {
		const result = await browseApi<BrowseFolder>({ path });
		rows = result.entries.flatMap((entry) => {
			if (entry.kind === "directory") return placeholder(`${key}${entry.name}/`, { path: entry.path, kind: "directory" });
			folderKeys.set(`${key}${entry.name}`, { path: entry.path, kind: "file", facts: { size: entry.size, modified: entry.mtimeMs } });
			return [`${key}${entry.name}`];
		});
		const note = !rows.length ? "Empty folder" : result.more ? "… more not shown" : undefined;
		if (note) {
			folderKeys.set(`${key}${note}`, { kind: "note" });
			rows.push(`${key}${note}`);
		}
	} catch (error) {
		// Opened again, it tries again.
		foldersLoaded.delete(key);
		const note = `Can't open this: ${errorText(error)}`.replaceAll("/", "∕");
		folderKeys.set(`${key}${note}`, { kind: "note" });
		rows = [`${key}${note}`];
	}
	const tree = folders;
	if (!tree?.getItem(key)) return;
	tree.batch([...notes.map((note) => ({ type: "remove" as const, path: note })), ...rows.map((row) => ({ type: "add" as const, path: row }))]);
	for (const note of notes) folderKeys.delete(note);
	// Folders that were open before a refresh open again, once their parent's entries are in.
	for (const row of rows) {
		const entry = folderKeys.get(row);
		if (row.endsWith("/") && entry?.path !== undefined && treeOpen.has(entry.path)) folderAt(tree, row)?.expand();
	}
	if (shownPath) for (const [child, entry] of folderKeys) if (entry.path === shownPath) tree.getItem(child)?.select();
}

/** List the agent's folders afresh (Files opened, Reload, another machine serving them); the open folders reopen. */
export async function loadTree(): Promise<void> {
	const listing = ++treeListing;
	const list = treeList.current;
	// A tree already on screen stays until the new one is ready, instead of blinking to "Loading…".
	if (list && !list.contains(foldersMount)) {
		list.replaceChildren(treeState("Listing the agent's folders…"));
		files.setState({ listed: false });
	}
	try {
		const result = await browseApi<BrowseRoots>({});
		const tree = await makeFolders();
		if (listing !== treeListing) return;
		files.setState({ machine: result.machine || undefined, listed: result.roots.length > 0 });
		if (!result.roots.length) return void treeList.current?.replaceChildren(treeState(`The agent has no folders on ${result.machine}.`));
		folderKeys.clear();
		foldersLoaded.clear();
		foldersSeenOpen.clear();
		const taken = new Set<string>();
		const paths = result.roots.flatMap((root) => {
			// The parent stays visible: two roots can share a name (~/code/app, ~/work/app), and a phone shows no tooltips.
			const base = root.path.split("/").at(-1) || root.path;
			let name = base;
			for (let n = 2; taken.has(name); n++) name = `${base} (${n})`;
			taken.add(name);
			const parent = root.path.replace(/\/[^/]*\/?$/, "") || "/";
			return placeholder(`${name}/`, { path: root.path, kind: "root", sub: `${parent} · ${root.access === "read-write" ? "read & write" : "read only"}${root.note ? ` · ${root.note}` : ""}` });
		});
		tree.resetPaths(paths);
		treeList.current?.replaceChildren(foldersMount);
		fitFolders();
		for (const [key, entry] of folderKeys) if (entry.kind === "root" && treeOpen.has(entry.path)) folderAt(tree, key)?.expand();
	} catch (error) {
		// No machine yet: listed again when one comes online, on Refresh, or when Files opens again.
		if (listing !== treeListing) return;
		files.setState({ machine: undefined, listed: false });
		treeList.current?.replaceChildren(treeState(`Can't list folders: ${errorText(error)}`));
	}
}

function filesMessage(text: string): void {
	files.setState({ body: { kind: "note", text } });
}

async function showFile(path: string): Promise<void> {
	shownPath = path;
	if (folders) {
		for (const selected of folders.getSelectedPaths()) if (folderKeys.get(selected)?.path !== path) folders.getItem(selected)?.deselect();
		for (const [key, entry] of folderKeys) if (entry.path === path && entry.kind === "file") folders.getItem(key)?.select();
	}
	// The body first: the path is hidden while the "pick a file" placeholder is there, and couldn't take focus.
	const media = MEDIA_FILE.test(path);
	// Side by side on a wide screen; on a phone the file takes the panel, with a way back to the folders.
	const fromTree = Boolean(treeList.current?.contains(document.activeElement));
	const facts = [...folderKeys.values()].find((entry) => entry.kind === "file" && entry.path === path)?.facts;
	flushSync(() => files.setState({ path, facts, body: media ? { kind: "media", path } : { kind: "note", text: "Loading…" }, view: "file" }));
	if (fromTree && !mediaQuery(MEDIA.twoPanes).matches) filesPath.current?.focus();
	if (media) return;
	try {
		const { text } = await browseApi<BrowseFile>({ path, read: "1" });
		if (shownPath !== path) return;
		files.setState({ body: { kind: "text", text } });
	} catch (error) {
		if (shownPath === path) filesMessage(`Can't show this file: ${errorText(error)}`);
	}
}

/** Folders, on a phone: back to the file's row, or, if a refresh or a closed folder took it away, to the top of the tree. */
export function backToFolders(): void {
	// Shown before focus moves into it.
	flushSync(() => files.setState({ view: "tree" }));
	const tree = folders;
	const current = tree && [...folderKeys].find(([key, entry]) => entry.path === shownPath && tree.getItem(key))?.[0];
	if (tree && current) tree.focusPath(current);
	else if (tree?.getVisibleCount()) tree.focusFirstItem();
	else refreshButton.current?.focus();
}
