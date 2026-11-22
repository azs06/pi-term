/*
 * #files: unified split-pane read-only file browser for the connected machine's accessible folders.
 * - Landing auto-expands and selects the first root so the right pane opens directly to a Directory Table + inline
 *   README preview (zero empty "Pick a file" void).
 * - Clicking a file switches to the syntax-highlighted code / rendered Markdown / CSV table / inline media viewer.
 * - Offline, empty-roots, and loading states render in a compact centered card instead of a sprawling blank panel.
 */
import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import { useStore } from "zustand";
import { readCodeWrap, writeCodeWrap } from "../../lib/code-blocks.ts";
import { sizeLabel } from "../../state.js";
import { useApp, useShownAgain, useTab } from "../../store/hooks.ts";
import { FOLDER_ICON, Icon } from "../common/Icon.tsx";
import { PageHead } from "../pages/PageHead.tsx";
import { when } from "../pages/when.ts";
import { COPIED_MS, copyToClipboard } from "../transcript/codeBlocks.ts";
import { CHECK, COPY } from "../transcript/text.ts";
import {
	accessLabel,
	type BrowseEntry,
	type BrowseRoot,
	codeLanguage,
	countLines,
	matchesFileFilter,
	owningRoot,
	parentDirOf,
	rootDisplayName,
	splitBreadcrumbs,
	trimSlash,
} from "./files.ts";
import { csvSummary, FileText, RenderedMarkdown } from "./FileText.tsx";
import {
	backToFolders,
	type DirState,
	type FileBody,
	type FileFacts,
	files,
	filesPath,
	loadTree,
	openFile,
	openFolder,
	type ReadmeState,
	setFilter,
	toggleFolder,
	treeList,
} from "./folders.ts";
import { fileFacts, textMode } from "./viewing.ts";

const CHEVRON_RIGHT = "M8 5l5 5-5 5";
const CHEVRON_DOWN = "M5 8l5 5 5-5";
const FILE_ICON = "M5.5 3h6l3.5 3.5v9A1.5 1.5 0 0 1 13.5 17h-8A1.5 1.5 0 0 1 4 15.5v-11A1.5 1.5 0 0 1 5.5 3ZM11 3v4h4";
const IMAGE_ICON = "M3.5 5.5A1.5 1.5 0 0 1 5 4h10a1.5 1.5 0 0 1 1.5 1.5v9A1.5 1.5 0 0 1 15 16H5a1.5 1.5 0 0 1-1.5-1.5ZM7.5 8.5a1 1 0 1 0 0-2 1 1 0 0 0 0 2ZM4.5 14l3.5-3.5 2.5 2.5 2-2 3 3";
const SEARCH_ICON = "M13.5 13.5L17 17M9 3.5a5.5 5.5 0 1 0 0 11 5.5 5.5 0 0 0 0-11Z";
const WRAP_ICON = "M3.5 5.5h13M3.5 10h10a2.75 2.75 0 0 1 0 5.5h-3M12 13.5l-2 2 2 2M3.5 15.5h3";
const DEVICE_ICON = "M3 5.5A1.5 1.5 0 0 1 4.5 4h11A1.5 1.5 0 0 1 17 5.5v7a1.5 1.5 0 0 1-1.5 1.5h-11A1.5 1.5 0 0 1 3 12.5ZM2 16h16";
const EXTERNAL_ICON = "M11 4.5h4.5V9M15.5 4.5l-6 6M14 11.5v3a1.5 1.5 0 0 1-1.5 1.5h-7A1.5 1.5 0 0 1 4 14.5v-7A1.5 1.5 0 0 1 5.5 6h3";
const MEDIA_RE = /\.(png|jpe?g|gif|webp|avif|svg|mp4|m4v|webm|mov|mp3|m4a|aac|wav|ogg|flac)$/i;

/** #files: the agent's folders and a file/directory viewer. */
export function FilesPanel() {
	const tab = useTab();
	const state = useStore(files);
	const { status, error, machine, roots, listed, view, expanded, dirs, selection, path, facts, body, readme, filter } = state;
	const mac = useApp((s) => (!s.session.connected ? "unknown" : s.conv.runners.find((runner) => runner.runnerId === "mac")?.online ? "online" : "offline"));
	const shown = tab === "files";
	const filterRef = useRef<HTMLInputElement>(null);

	// Listed afresh each time Files opens: the agent may have written files since, and open folders reopen as they were.
	useEffect(() => {
		if (shown) void loadTree();
	}, [shown]);
	useShownAgain("files", () => void loadTree());

	// Another machine (or none) serves the folders now: list again when Files is visible.
	const macWas = useRef(mac);
	useEffect(() => {
		if (mac === macWas.current) return;
		macWas.current = mac;
		if (shown) void loadTree();
	}, [mac, shown]);

	// "/" focuses the tree filter when Files is visible and focus is not in an input.
	useEffect(() => {
		if (!shown || !listed) return;
		const onKey = (event: KeyboardEvent) => {
			if (event.key !== "/" || event.metaKey || event.ctrlKey || event.altKey) return;
			const target = event.target as HTMLElement | null;
			if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable)) return;
			event.preventDefault();
			filterRef.current?.focus();
			filterRef.current?.select();
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [shown, listed]);

	const activeRoot = useMemo(() => {
		if (selection) return owningRoot(selection.path, roots) ?? roots[0];
		return roots[0];
	}, [selection, roots]);

	const badge = machine ? (
		<span id="tree-machine" className="files-machine-badge is-live">
			<span className="files-machine-dot" aria-hidden="true" />
			<span>{machine}</span>
		</span>
	) : status === "error" ? (
		<span id="tree-machine" className="files-machine-badge is-off">
			<span className="files-machine-dot" aria-hidden="true" />
			<span>Offline</span>
		</span>
	) : undefined;

	const alone = !listed;

	return (
		<section id="files" className="files-panel" aria-label="Files" data-view={view} data-alone={alone ? "" : undefined} hidden={!shown}>
			<PageHead shown={shown} summary={badge} inline={false} />
			{alone ? (
				<AloneState status={status} machine={machine} error={error} />
			) : (
				<div className="files-shell-wrap">
					<div className="files-shell">
						<aside className="files-rail" aria-label="Folders">
							<div className="files-rail-top">
								<div className="files-search">
									<Icon path={SEARCH_ICON} className="icon files-search-icon" />
									<label className="visually-hidden" htmlFor="files-filter">
										Filter files
									</label>
									<input
										id="files-filter"
										ref={filterRef}
										type="search"
										placeholder="Filter files…"
										value={filter}
										onChange={(event) => setFilter(event.target.value)}
										onKeyDown={(event) => {
											if (event.key === "Escape" && filter) {
												event.preventDefault();
												setFilter("");
											}
										}}
									/>
									{!filter && (
										<span className="files-kbd" aria-hidden="true">
											/
										</span>
									)}
								</div>
							</div>

							<div
								id="tree"
								className="files-rail-scroll"
								role="region"
								aria-label="Folders"
								ref={(el) => {
									treeList.current = el;
								}}
							>
								<div className="files-rail-label">
									<span>Folders</span>
									<span>{roots.length}</span>
								</div>
								<ul className="files-tree-list" role="tree" aria-label="Accessible folders">
									{roots.map((root) => (
										<RootNode key={root.path} root={root} roots={roots} expanded={expanded} dirs={dirs} selection={selection} filter={filter} />
									))}
								</ul>
							</div>

							{activeRoot && (
								<div className="files-rail-foot">
									<div className="files-rail-foot-top">
										<span className="files-rail-foot-path" title={activeRoot.path}>
											{activeRoot.path}
										</span>
										<span className="files-access-pill">{accessLabel(activeRoot.access)}</span>
									</div>
									{activeRoot.note && <p className="files-rail-foot-note">{activeRoot.note}</p>}
								</div>
							)}
						</aside>

						<section className="files-content" aria-label={selection?.kind === "file" ? "File" : "Folder"}>
							{selection?.kind === "file" ? (
								<FileReaderView key={path} path={selection.path} roots={roots} facts={facts} body={body} />
							) : selection?.kind === "dir" ? (
								<DirectoryView path={selection.path} roots={roots} dir={dirs[trimSlash(selection.path)]} readme={readme} />
							) : null}
						</section>
					</div>
				</div>
			)}
		</section>
	);
}

/* ---------- Centered compact card for loading / offline / no-folders states ---------- */

function AloneState({ status, machine, error }: { status: string; machine?: string; error?: string }) {
	if (status === "loading" || status === "idle") {
		return (
			<div className="files-alone-stage">
				<div className="files-alone-card">
					<div className="files-alone-icon">
						<Icon path={FOLDER_ICON} />
					</div>
					<h2 className="files-alone-title">Listing folders…</h2>
					<p className="files-alone-copy">Connecting to your machine to read its accessible folders.</p>
				</div>
			</div>
		);
	}
	if (status === "empty") {
		return (
			<div className="files-alone-stage">
				<div className="files-alone-card">
					<div className="files-alone-top">
						<div className="files-alone-icon">
							<Icon path={FOLDER_ICON} />
						</div>
						{machine && (
							<span className="files-machine-badge is-live">
								<span className="files-machine-dot" aria-hidden="true" />
								<span>{machine}</span>
							</span>
						)}
					</div>
					<h2 className="files-alone-title">No folders shared yet</h2>
					<p className="files-alone-copy">Add one or more directories to your runner's folder access list to browse them here.</p>
					<code className="files-alone-code">~/.piterm/runner.json → access.folders</code>
					<div className="files-alone-actions">
						<button type="button" className="action-pill" onClick={() => void loadTree()}>
							Refresh
						</button>
					</div>
				</div>
			</div>
		);
	}
	return (
		<div className="files-alone-stage">
			<div className="files-alone-card">
				<div className="files-alone-top">
					<div className="files-alone-icon">
						<Icon path={DEVICE_ICON} />
					</div>
					<span className="files-machine-badge is-off">
						<span className="files-machine-dot" aria-hidden="true" />
						<span>Offline</span>
					</span>
				</div>
				<h2 className="files-alone-title">No machine connected</h2>
				<p className="files-alone-copy">
					{error ? `Could not list folders: ${error}.` : "Files streams directly from your Mac runner (or cloud box) and refreshes automatically as soon as it reconnects."}
				</p>
				<div className="files-alone-actions">
					<button type="button" className="primary" onClick={() => void loadTree()}>
						Check again
					</button>
				</div>
			</div>
		</div>
	);
}

/* ---------- Left Tree Rail ---------- */

/** Whether a directory or any of its loaded descendants matches `filter`. */
function subtreeMatches(path: string, name: string, dirs: Record<string, DirState>, filter: string): boolean {
	if (!filter.trim()) return true;
	if (matchesFileFilter(name, path, filter)) return true;
	const dir = dirs[trimSlash(path)];
	if (!dir) return false;
	return dir.entries.some((entry) => (entry.kind === "directory" ? subtreeMatches(entry.path, entry.name, dirs, filter) : matchesFileFilter(entry.name, entry.path, filter)));
}

function RootNode({
	root,
	roots,
	expanded,
	dirs,
	selection,
	filter,
}: {
	root: BrowseRoot;
	roots: readonly BrowseRoot[];
	expanded: Record<string, true>;
	dirs: Record<string, DirState>;
	selection?: { kind: "dir" | "file"; path: string };
	filter: string;
}) {
	const name = rootDisplayName(root, roots);
	const isOpen = Boolean(expanded[root.path]) || Boolean(filter.trim());
	const isSelected = selection?.kind === "dir" && trimSlash(selection.path) === root.path;
	if (filter.trim() && !subtreeMatches(root.path, name, dirs, filter)) return null;
	return (
		<li role="treeitem" aria-expanded={isOpen} aria-selected={isSelected}>
			<div className={isSelected ? "files-node is-dir is-active" : "files-node is-dir"} data-depth="0">
				<button
					type="button"
					className="files-node-chev"
					aria-label={isOpen ? `Collapse ${name}` : `Expand ${name}`}
					onClick={(event) => {
						event.stopPropagation();
						toggleFolder(root.path);
					}}
				>
					<Icon path={isOpen ? CHEVRON_DOWN : CHEVRON_RIGHT} />
				</button>
				<button
					type="button"
					className="files-node-btn"
					aria-current={isSelected ? "true" : undefined}
					onClick={() => openFolder(root.path)}
				>
					<Icon path={FOLDER_ICON} className="icon files-node-icon" />
					<span className="files-node-name">{name}</span>
				</button>
			</div>
			{isOpen && <DirChildren dirPath={root.path} depth={1} expanded={expanded} dirs={dirs} selection={selection} filter={filter} />}
		</li>
	);
}

function DirChildren({
	dirPath,
	depth,
	expanded,
	dirs,
	selection,
	filter,
}: {
	dirPath: string;
	depth: number;
	expanded: Record<string, true>;
	dirs: Record<string, DirState>;
	selection?: { kind: "dir" | "file"; path: string };
	filter: string;
}) {
	const dir = dirs[trimSlash(dirPath)];
	if (!dir || (dir.status === "loading" && dir.entries.length === 0)) {
		return <p className="files-tree-note" style={{ paddingLeft: `${depth * 14 + 22}px` }}>Loading…</p>;
	}
	if (dir.status === "error" && dir.entries.length === 0) {
		return <p className="files-tree-note" style={{ paddingLeft: `${depth * 14 + 22}px` }}>Can't open: {dir.error}</p>;
	}
	const query = filter.trim();
	const visible = query
		? dir.entries.filter((entry) => (entry.kind === "directory" ? subtreeMatches(entry.path, entry.name, dirs, query) : matchesFileFilter(entry.name, entry.path, query)))
		: dir.entries;

	if (visible.length === 0) {
		if (query) return null;
		return <p className="files-tree-note" style={{ paddingLeft: `${depth * 14 + 22}px` }}>Empty folder</p>;
	}

	return (
		<ul className="files-tree-list files-tree-children" role="group">
			{visible.map((entry) => {
				const entryPath = trimSlash(entry.path);
				if (entry.kind === "directory") {
					const isOpen = Boolean(expanded[entryPath]) || Boolean(query);
					const isSelected = selection?.kind === "dir" && trimSlash(selection.path) === entryPath;
					return (
						<li key={entryPath} role="treeitem" aria-expanded={isOpen} aria-selected={isSelected}>
							<div
								className={isSelected ? "files-node is-dir is-active" : "files-node is-dir"}
								style={{ paddingLeft: `${depth * 14 + 6}px` }}
							>
								<button
									type="button"
									className="files-node-chev"
									aria-label={isOpen ? `Collapse ${entry.name}` : `Expand ${entry.name}`}
									onClick={(event) => {
										event.stopPropagation();
										toggleFolder(entryPath);
									}}
								>
									<Icon path={isOpen ? CHEVRON_DOWN : CHEVRON_RIGHT} />
								</button>
								<button
									type="button"
									className="files-node-btn"
									aria-current={isSelected ? "true" : undefined}
									onClick={() => openFolder(entryPath)}
								>
									<Icon path={FOLDER_ICON} className="icon files-node-icon" />
									<span className="files-node-name">{entry.name}</span>
								</button>
							</div>
							{isOpen && <DirChildren dirPath={entryPath} depth={depth + 1} expanded={expanded} dirs={dirs} selection={selection} filter={filter} />}
						</li>
					);
				}
				const isSelected = selection?.kind === "file" && trimSlash(selection.path) === entryPath;
				const isMedia = MEDIA_RE.test(entry.name);
				return (
					<li key={entryPath} role="treeitem" aria-selected={isSelected}>
						<div
							className={isSelected ? "files-node is-file is-active" : "files-node is-file"}
							style={{ paddingLeft: `${depth * 14 + 24}px` }}
						>
							<button
								type="button"
								className="files-node-btn"
								aria-current={isSelected ? "true" : undefined}
								onClick={() => void openFile(entryPath, { size: entry.size, modified: entry.mtimeMs })}
							>
								<Icon path={isMedia ? IMAGE_ICON : FILE_ICON} className="icon files-node-icon" />
								<span className="files-node-name">{entry.name}</span>
							</button>
						</div>
					</li>
				);
			})}
			{dir.more && !query && <li className="files-tree-note" style={{ paddingLeft: `${depth * 14 + 24}px` }}>… more not shown</li>}
		</ul>
	);
}

/* ---------- Right Pane: Directory View + Inline README Preview ---------- */

function DirectoryView({
	path,
	roots,
	dir,
	readme,
}: {
	path: string;
	roots: readonly BrowseRoot[];
	dir?: DirState;
	readme?: ReadmeState;
}) {
	const crumbs = useMemo(() => splitBreadcrumbs(path, roots), [path, roots]);
	const parent = useMemo(() => parentDirOf(path, roots), [path, roots]);
	const entries = dir?.entries ?? [];
	const folderCount = entries.filter((e) => e.kind === "directory").length;
	const fileCount = entries.length - folderCount;
	const countSummary =
		dir?.status === "loading" && entries.length === 0
			? "Loading…"
			: entries.length === 0
				? "0 items"
				: [
						folderCount > 0 ? `${folderCount} ${folderCount === 1 ? "folder" : "folders"}` : "",
						fileCount > 0 ? `${fileCount} ${fileCount === 1 ? "file" : "files"}` : "",
					]
						.filter(Boolean)
						.join(" · ");

	return (
		<>
			<div className="files-view-head">
				<div className="files-view-head-top">
					<div className="files-view-lead">
						<button type="button" id="files-back" className="ghost files-back" onClick={backToFolders}>
							Folders
						</button>
						<nav className="files-crumbs" aria-label="Folder path">
							{crumbs.segments.length === 1 && crumbs.parentDisplay && (
								<>
									<span className="files-crumb-dim">{crumbs.parentDisplay}</span>
									<span className="files-crumb-sep" aria-hidden="true">/</span>
								</>
							)}
							{crumbs.segments.map((seg, i) => {
								const last = i === crumbs.segments.length - 1;
								return (
									<Fragment key={seg.path}>
										{i > 0 && <span className="files-crumb-sep" aria-hidden="true">/</span>}
										{last ? (
											<span className="files-crumb-leaf">{seg.label}</span>
										) : (
											<button type="button" className="files-crumb-link" onClick={() => openFolder(seg.path)}>
												{seg.label}
											</button>
										)}
									</Fragment>
								);
							})}
						</nav>
					</div>
					<div className="files-view-actions">
						{parent && (
							<button type="button" className="action-pill" onClick={() => openFolder(parent)}>
								‹ Up
							</button>
						)}
						<CopyButton text={path} label="Copy path" />
					</div>
				</div>
				<p className="files-facts">
					{countSummary}
					{crumbs.root && (
						<>
							<span className="files-facts-sep"> · </span>
							{accessLabel(crumbs.root.access)}
						</>
					)}
				</p>
			</div>

			<div id="files-body" className="files-body files-dir-body">
				{dir?.status === "error" ? (
					<div className="files-empty-inner">
						<div className="files-alone-icon">
							<Icon path={FOLDER_ICON} />
						</div>
						<h2 className="files-alone-title">Could not open folder</h2>
						<p className="files-alone-copy">{dir.error}</p>
						<div className="files-alone-actions">
							{parent && (
								<button type="button" className="action-pill" onClick={() => openFolder(parent)}>
									Back to parent
								</button>
							)}
							<button type="button" className="action-pill" onClick={() => void loadTree()}>
								Refresh
							</button>
						</div>
					</div>
				) : dir?.status === "ready" && entries.length === 0 ? (
					<div className="files-empty-inner">
						<div className="files-alone-icon">
							<Icon path={FOLDER_ICON} />
						</div>
						<h2 className="files-alone-title">This folder is empty</h2>
						<p className="files-alone-copy">
							No visible files in <code className="files-inline-code">{path}</code>. Hidden dotfiles are excluded from the browser.
						</p>
						<div className="files-alone-actions">
							{parent && (
								<button type="button" className="action-pill" onClick={() => openFolder(parent)}>
									Back to {crumbs.segments.at(-2)?.label ?? "parent"}
								</button>
							)}
							<button type="button" className="action-pill" onClick={() => void loadTree()}>
								Refresh
							</button>
						</div>
					</div>
				) : (
					<>
						<table className="files-dir-table">
							<thead>
								<tr>
									<th scope="col">Name</th>
									<th scope="col">Modified</th>
									<th scope="col" className="num">
										Size
									</th>
								</tr>
							</thead>
							<tbody>
								{entries.map((entry) => (
									<DirRow key={entry.path} entry={entry} />
								))}
							</tbody>
						</table>
						{dir?.more && <p className="files-dir-more">Showing the first {entries.length} entries in this folder.</p>}
						{readme && readme.dirPath === trimSlash(path) && readme.status === "ready" && readme.text !== undefined && (
							<section className="files-readme-card" aria-label={readme.name}>
								<div className="files-readme-bar">
									<span className="files-readme-name">
										<Icon path={FILE_ICON} className="icon files-node-icon" />
										{readme.name}
									</span>
									<button
										type="button"
										className="text-button files-readme-open"
										onClick={() => void openFile(readme.filePath)}
									>
										Open full file ›
									</button>
								</div>
								<div className="files-readme-body">
									<RenderedMarkdown text={readme.text} className="body files-readme-doc" />
								</div>
							</section>
						)}
					</>
				)}
			</div>
		</>
	);
}

function DirRow({ entry }: { entry: BrowseEntry }) {
	const isDir = entry.kind === "directory";
	const isMedia = !isDir && MEDIA_RE.test(entry.name);
	const modified = entry.mtimeMs !== undefined ? when(entry.mtimeMs) : "—";
	const size = !isDir && entry.size !== undefined ? sizeLabel(entry.size) : "—";
	const open = () => {
		if (isDir) openFolder(entry.path);
		else void openFile(entry.path, { size: entry.size, modified: entry.mtimeMs });
	};
	return (
		<tr
			className="files-dir-row"
			tabIndex={0}
			onClick={open}
			onKeyDown={(event) => {
				if (event.key === "Enter" || event.key === " ") {
					event.preventDefault();
					open();
				}
			}}
		>
			<td>
				<span className={isDir ? "files-dir-name is-dir" : "files-dir-name"}>
					<Icon path={isDir ? FOLDER_ICON : isMedia ? IMAGE_ICON : FILE_ICON} className="icon files-node-icon" />
					<span className="files-dir-label">{entry.name}</span>
				</span>
			</td>
			<td className="files-dir-meta">{modified}</td>
			<td className="num files-dir-size">{size}</td>
		</tr>
	);
}

/* ---------- Right Pane: Unified File Reader ---------- */

function FileReaderView({
	path,
	roots,
	facts,
	body,
}: {
	path: string;
	roots: readonly BrowseRoot[];
	facts: FileFacts | undefined;
	body: FileBody;
}) {
	const crumbs = useMemo(() => splitBreadcrumbs(path, roots), [path, roots]);
	const mode = textMode(path);
	const lang = useMemo(() => codeLanguage(path), [path]);
	const [source, setSource] = useState(false);
	const [wrap, setWrap] = useState(() => readCodeWrap(() => localStorage));

	const toggleWrap = () => {
		const next = !wrap;
		setWrap(next);
		writeCodeWrap(() => localStorage, next);
	};

	const { modified, size } = fileFacts(facts);
	const lineCount = body.kind === "text" ? countLines(body.text) : undefined;
	const tableInfo = body.kind === "text" && mode === "table" && !source ? csvSummary(path, body.text) : undefined;
	const typeLabel =
		body.kind === "media"
			? (path.split(".").at(-1)?.toUpperCase() ?? body.media.toUpperCase())
			: lang?.label ?? (mode === "markdown" ? "Markdown" : mode === "table" ? "Table" : undefined);

	const isCodeLike = body.kind === "text" && (mode === "text" || source);

	return (
		<>
			<div className="files-view-head">
				<div className="files-view-head-top">
					<div className="files-view-lead">
						<button type="button" id="files-back" className="ghost files-back" onClick={backToFolders}>
							Folders
						</button>
						<nav
							id="files-path"
							className="files-crumbs"
							aria-label="File path"
							tabIndex={-1}
							ref={(el) => {
								filesPath.current = el;
							}}
						>
							{crumbs.segments.map((seg, i) => {
								const last = i === crumbs.segments.length - 1;
								return (
									<Fragment key={seg.path}>
										{i > 0 && <span className="files-crumb-sep" aria-hidden="true">/</span>}
										{last ? (
											<span className="files-crumb-leaf">{seg.label}</span>
										) : (
											<button type="button" className="files-crumb-link" onClick={() => openFolder(seg.path)}>
												{seg.label}
											</button>
										)}
									</Fragment>
								);
							})}
						</nav>
					</div>
					<div className="files-view-actions">
						{body.kind === "text" && (mode === "markdown" || mode === "table") && (
							<div className="segmented files-mode-seg" role="group" aria-label={`Show ${crumbs.name} as`}>
								<button type="button" aria-pressed={!source} onClick={() => setSource(false)}>
									{mode === "markdown" ? "Rendered" : "Table"}
								</button>
								<button type="button" aria-pressed={source} onClick={() => setSource(true)}>
									Source
								</button>
							</div>
						)}
						{isCodeLike && (
							<button
								type="button"
								className="action-pill files-icon-pill"
								aria-label="Wrap long lines"
								title="Wrap long lines"
								aria-pressed={wrap}
								onClick={toggleWrap}
							>
								<Icon path={WRAP_ICON} />
							</button>
						)}
						<CopyButton text={path} label="Copy path" />
						{body.kind === "text" && <CopyButton text={body.text} label="Copy" icon={COPY} />}
						{body.kind === "media" && (
							<a className="action-pill" href={`/file?path=${encodeURIComponent(body.path)}`} target="_blank" rel="noopener">
								<Icon path={EXTERNAL_ICON} />
								<span>Open raw</span>
							</a>
						)}
					</div>
				</div>
				<div className="files-facts-row">
					{typeLabel && <span className="files-lang-tag">{typeLabel}</span>}
					<p className="files-facts">
						{[
							modified ? `Changed ${modified}` : "",
							size ?? "",
							tableInfo ?? (lineCount !== undefined ? `${lineCount} ${lineCount === 1 ? "line" : "lines"}` : ""),
						]
							.filter(Boolean)
							.join(" · ")}
					</p>
				</div>
			</div>

			<div id="files-body" className="files-body" data-kind={body.kind}>
				<FileBodyView body={body} path={path} source={source} onSourceChange={setSource} wrap={wrap} />
			</div>
		</>
	);
}

function FileBodyView({
	body,
	path,
	source,
	onSourceChange,
	wrap,
}: {
	body: FileBody;
	path: string;
	source: boolean;
	onSourceChange: (next: boolean) => void;
	wrap: boolean;
}) {
	switch (body.kind) {
		case "note":
			return <p className="files-note">{body.text}</p>;
		case "media":
			return <MediaStage path={body.path} media={body.media} />;
		case "text":
			return <FileText name={path} text={body.text} source={source} onSourceChange={onSourceChange} hideBar wrap={wrap} />;
		case "pick":
			return null;
	}
}

function MediaStage({ path, media }: { path: string; media: "image" | "video" | "audio" }) {
	const url = `/file?path=${encodeURIComponent(path)}`;
	const name = path.split("/").at(-1) || path;
	const [failed, setFailed] = useState(false);
	if (failed) {
		return (
			<div className="files-empty-inner">
				<p className="files-alone-copy">Could not preview this file inline.</p>
				<a className="action-pill" href={url} target="_blank" rel="noopener">
					Open raw
				</a>
			</div>
		);
	}
	return (
		<div className="files-media-stage">
			{media === "image" && <img className="files-media-img" src={url} alt={name} onError={() => setFailed(true)} />}
			{media === "video" && <video className="files-media-video" src={url} controls playsInline onError={() => setFailed(true)} />}
			{media === "audio" && <audio className="files-media-audio" src={url} controls onError={() => setFailed(true)} />}
		</div>
	);
}

function CopyButton({ text, label, icon }: { text: string; label: string; icon?: string }) {
	const [copied, setCopied] = useState(false);
	const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
	useEffect(() => () => clearTimeout(timer.current), []);
	const run = async () => {
		const ok = await copyToClipboard(text);
		if (!ok) return;
		setCopied(true);
		clearTimeout(timer.current);
		timer.current = setTimeout(() => setCopied(false), COPIED_MS);
	};
	return (
		<button type="button" className="action-pill" onClick={() => void run()}>
			{(copied || icon) && <Icon path={copied ? CHECK : icon!} />}
			<span>{copied ? "Copied" : label}</span>
		</button>
	);
}
