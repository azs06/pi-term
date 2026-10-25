/* Changed files as a tree (@pierre/trees): in the repos of the sidebar and a project's page, and down the diff view's left. */
import type { FileTree } from "@pierre/trees";
import { useEffect, useMemo, useRef } from "react";
import type { Change } from "../../store/projects.ts";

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
[data-item-section="content"], [data-item-section="content"] * { overflow: visible !important; flex-shrink: 0 !important; min-width: max-content !important; }
[data-truncate-marker-cell], [data-truncate-content="overflow"] { display: none !important; }
[data-item-section="content"] [data-truncate-grid] { display: block !important; }
[data-item-section="git"] { position: sticky; right: 0; z-index: 1; padding-left: 6px; background: var(--surface); }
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
