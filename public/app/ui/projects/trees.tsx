/*
 * Files as a tree (@pierre/trees): changed files in the repos of the sidebar and a project's page, and down the diff
 * view's left; a folder project's files on its page.
 */
import type { FileTree } from "@pierre/trees";
import { useEffect, useMemo, useRef } from "react";
import type { Change } from "../../store/projects.ts";
import type { Rect } from "../common/Menu.tsx";

type Trees = typeof import("@pierre/trees");
/** Loaded on first use, a chunk of its own: the sidebar can show before it, and a repo with no changes never needs it. */
let treesLib: Promise<Trees> | undefined;
export const loadTrees = (): Promise<Trees> => (treesLib ??= import("@pierre/trees"));

/**
 * Inside the tree's shadow root: a long name scrolls the tree sideways rather than being cut short, the git letters
 * staying at the visible edge; the page's corners and type. The tree splits a name in two to cut it in the middle; each
 * half's grid is laid out as a block, or its columns stay 0px wide and the half after them draws over what follows.
 */
export const TREE_CSS = `
[data-file-tree-virtualized-list], [data-file-tree-virtualized-sticky] { min-width: 100%; width: max-content; }
[data-type="item"] { min-width: 100%; width: max-content; }
[data-item-section="content"] { color: var(--color-text); }
[data-item-section="content"], [data-item-section="content"] * { overflow: visible !important; flex-shrink: 0 !important; min-width: max-content !important; }
[data-truncate-marker-cell], [data-truncate-content="overflow"] { display: none !important; }
[data-item-section="content"] [data-truncate-grid] { display: block !important; }
[data-item-section="git"] { position: sticky; right: 0; z-index: var(--z-raised); padding-left: var(--space-2); background: var(--color-surface); font-weight: 600; }
`;

type GitStatus = "untracked" | "deleted" | "renamed" | "added" | "modified";

/** A porcelain code ("M", "AM", "R", "?", "UU"…) as the tree's git status. */
export function treeStatus(code: string): GitStatus {
	if (code.startsWith("?")) return "untracked";
	if (code.includes("D")) return "deleted";
	if (code.includes("R")) return "renamed";
	if (code.startsWith("A")) return "added";
	return "modified";
}

/** The file row a click inside a tree's shadow root landed on, by its path. */
export function clickedFile(event: Event): string | undefined {
	const row = event.composedPath().find((el): el is HTMLElement => el instanceof HTMLElement && el.dataset.itemType === "file");
	return row?.dataset.itemPath;
}

/**
 * A tree of changed files, made once (while mounted) and updated in place; `onPick(path)` when a file is clicked.
 * `selected`: the file to mark as open (none in the sidebar).
 */
export function ChangedTree({ changes, selected, onPick }: { changes: readonly Change[]; selected?: string; onPick: (path: string) => void }) {
	const mount = useRef<HTMLDivElement>(null);
	const tree = useRef<FileTree | undefined>(undefined);
	/** The paths the tree shows now, as `code path` lines. */
	const shown = useRef("");
	const signature = useMemo(() => changes.map((c) => `${c.code} ${c.path}`).join("\n"), [changes]);
	const latest = useRef({ changes, selected, signature, onPick });
	latest.current = { changes, selected, signature, onPick };

	const sync = () => {
		const t = tree.current;
		if (!t || !mount.current) return;
		const { changes: next, selected: current, signature: lines } = latest.current;
		if (lines !== shown.current) {
			shown.current = lines;
			t.resetPaths(next.map((c) => c.path));
			t.setGitStatus(next.map((c) => ({ path: c.path, status: treeStatus(c.code) })));
			fit();
		}
		for (const path of t.getSelectedPaths()) if (path !== current) t.getItem(path)?.deselect();
		if (current && !t.getItem(current)?.isSelected()) t.getItem(current)?.select();
	};
	const fit = () => {
		const t = tree.current;
		if (t && mount.current) mount.current.style.height = `${t.getVisibleCount() * t.getItemHeight()}px`;
	};

	useEffect(() => {
		const el = mount.current;
		if (!el) return;
		let gone = false;
		// A click, not a selection change: picking the file already selected (the diff closed since) opens it again.
		const click = (event: MouseEvent) => {
			const path = clickedFile(event);
			if (path !== undefined) latest.current.onPick(path);
		};
		el.addEventListener("click", click);
		void loadTrees().then(({ FileTree }) => {
			if (gone) return;
			const t = new FileTree({ paths: [], flattenEmptyDirectories: true, initialExpansion: "open", density: "compact", unsafeCSS: TREE_CSS });
			t.render({ containerWrapper: el });
			t.subscribe(fit);
			tree.current = t;
			sync();
		});
		return () => {
			gone = true;
			el.removeEventListener("click", click);
			tree.current?.cleanUp();
			tree.current = undefined;
			shown.current = "";
		};
	}, []);
	useEffect(sync, [signature, selected]);

	return <div className="changed-tree" ref={mount}></div>;
}

/** A folder project's file as its tree shows it: its path and its line at the row's end (size, who wrote it, when). */
export type TreeFile = { path: string; meta: string };

/** How many of `files` are under the folder `dir` (a tree path, with or without its trailing slash). */
const filesUnder = (files: readonly TreeFile[], dir: string): number => {
	const prefix = dir.endsWith("/") ? dir : `${dir}/`;
	return files.filter((file) => file.path.startsWith(prefix)).length;
};

/**
 * A folder project's files as a tree, its folders open: a click on a file opens it (`onOpen`), its ⋯ or a right-click
 * the app's menu for it (`onMenu`, at the button); a folder has no ⋯. Each file's row ends with its `meta`, a folder's
 * with how many files are in it, kept whole while a long name is cut short. Made once (while mounted) and updated in place.
 */
export function FilesTree({ files, selected, onOpen, onMenu }: { files: readonly TreeFile[]; selected?: string; onOpen: (path: string) => void; onMenu: (path: string, at: Rect) => void }) {
	const mount = useRef<HTMLDivElement>(null);
	const tree = useRef<FileTree | undefined>(undefined);
	/** The files the tree shows now, as `path meta` lines. */
	const shown = useRef("");
	const signature = useMemo(() => files.map((file) => `${file.path}\t${file.meta}`).join("\n"), [files]);
	const latest = useRef({ files, selected, signature, onOpen, onMenu });
	latest.current = { files, selected, signature, onOpen, onMenu };

	const fit = () => {
		const t = tree.current;
		if (t && mount.current) mount.current.style.height = `${t.getVisibleCount() * t.getItemHeight()}px`;
	};
	const sync = () => {
		const t = tree.current;
		if (!t) return;
		const { files: nextFiles, selected: current, signature: nextSig } = latest.current;
		if (nextSig !== shown.current) {
			shown.current = nextSig;
			// A reset draws every row again, so a file whose size or age changed (same path) gets its new line too.
			t.resetPaths(nextFiles.map((file) => file.path));
			fit();
		}
		for (const path of t.getSelectedPaths()) if (path !== current) t.getItem(path)?.deselect();
		if (current && !t.getItem(current)?.isSelected()) t.getItem(current)?.select();
	};

	useEffect(() => {
		const el = mount.current;
		if (!el) return;
		let gone = false;
		const click = (event: MouseEvent) => {
			if (event.composedPath().some((node) => node instanceof HTMLElement && node.dataset.type === "context-menu-trigger")) return;
			const path = clickedFile(event);
			if (path !== undefined) latest.current.onOpen(path);
		};
		el.addEventListener("click", click);
		void loadTrees().then(({ FileTree }) => {
			if (gone) return;
			// No pointer that hovers (a phone): the ⋯ shows on every row, as there is no hover to bring it up.
			const hoverless = matchMedia("(hover: none)").matches;
			const t = new FileTree({
				paths: [],
				flattenEmptyDirectories: true,
				initialExpansion: "open",
				density: "default",
				// The file types' icons in the text's grey, as Files has them: colour on a page says a state, never a kind.
				icons: { colored: false },
				renderRowDecoration: ({ item }) => {
					const { files: now } = latest.current;
					if (item.kind === "directory") {
						const count = filesUnder(now, item.path);
						return count ? { text: count === 1 ? "1 file" : `${count} files` } : null;
					}
					const meta = now.find((file) => file.path === item.path)?.meta;
					return meta ? { text: meta } : null;
				},
				composition: {
					contextMenu: {
						triggerMode: "both",
						buttonVisibility: hoverless ? "always" : "when-needed",
						// The tree only says where: the app's own menu (common/Menu.tsx) opens there, as every ⋯ on the page does.
						onOpen: (item, context) => {
							context.close({ restoreFocus: false });
							if (item.kind === "file") latest.current.onMenu(item.path, context.anchorRect);
						},
					},
				},
				// The tree's own layout, not TREE_CSS's sideways scroll: a long name is cut short, so each row's line and ⋯ stay in
				// view on a phone.
				unsafeCSS: `
[data-type="item"] { border-radius: var(--radius-md); padding-inline: var(--space-2); }
[data-item-section="content"] { flex: 1 1 auto; min-width: 0; font: var(--type-code); color: var(--color-text); }
[data-item-section="decoration"] { flex: none; color: var(--color-text-muted); font: var(--type-code-sm); font-variant-numeric: tabular-nums; padding-left: var(--space-3); }
[data-item-type="folder"] [data-item-section="action"] { visibility: hidden; }
:host:has([data-item-type="folder"][data-item-context-hover="true"]) [data-type="context-menu-trigger"] { visibility: hidden; }`,
			});
			t.render({ containerWrapper: el });
			t.subscribe(fit);
			tree.current = t;
			sync();
		});
		return () => {
			gone = true;
			el.removeEventListener("click", click);
			tree.current?.cleanUp();
			tree.current = undefined;
			shown.current = "";
		};
	}, []);
	useEffect(sync, [signature, selected]);

	return <div className="changed-tree project-files-tree" ref={mount}></div>;
}
