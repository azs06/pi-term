import { PageSkeleton } from "../pages/PageSkeleton.tsx";
import { EmptyIllustration } from "../pages/EmptyIllustration.tsx";
import { useQuery } from "@tanstack/react-query";
import { Fragment, type KeyboardEvent as ReactKeyboardEvent, useEffect, useMemo, useRef, useState } from "react";
import { useStore } from "zustand";
import { readCodeWrap, writeCodeWrap } from "../../lib/code-blocks.ts";
import { MEDIA, mediaQuery, useMediaQuery } from "../../lib/media.ts";
import { toast } from "../../lib/toast.ts";
import { machineLabel, settingsHash, sizeLabel } from "../../state.js";
import { useApp, useShownAgain, useTab } from "../../store/hooks.ts";
import { gitQuery } from "../../store/projects.ts";
import { authHeaders, qk, queryClient } from "../../store/queries.ts";
import { goTo, replaceUrl, useRoute } from "../../store/route.ts";
import { FOLDER_ICON, Icon } from "../common/Icon.tsx";
import {
	BACK_ICON,
	CHEVRON_DOWN_ICON as CHEVRON_DOWN,
	CHEVRON_RIGHT_ICON as CHEVRON_RIGHT,
	CLOUD_ICON,
	DEVICE_ICON,
	EXTERNAL_ICON,
	FILE_ICON,
	IMAGE_ICON,
	REFRESH_ICON,
	SEARCH_ICON,
	WRAP_ICON,
} from "../common/icons.ts";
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
	type FileGitChange,
	type FileGitStatus,
	type GitChangeIndex,
	hasLoadedDescendantMatch,
	indexRepoChanges,
	matchesFileFilter,
	mediaKind,
	owningRoot,
	parentDirOf,
	relativeToRoot,
	reposForBrowseMachine,
	rootDisplayName,
	rootKey,
	splitBreadcrumbs,
	subtreeMatches,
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
	focusRepoChanges,
	loadTree,
	machineFileUrl,
	openFile,
	openFolder,
	type ReadmeState,
	setChangedOnly,
	setFileView,
	setFilter,
	toggleFolder,
	treeList,
} from "./folders.ts";
import { diffNote, drawPatch } from "./patch.ts";
import { fileFacts, textMode } from "./viewing.ts";

type DiffAnswer = { diff?: string; cut?: boolean };

async function fetchFileDiff(repo: string, path: string): Promise<DiffAnswer> {
	const response = await fetch(`/git?${new URLSearchParams({ repo, path })}`, { headers: authHeaders() });
	const result = (await response.json()) as DiffAnswer & { error?: string };
	if (!response.ok) throw new Error(result.error ?? String(response.status));
	return result;
}

const STATUS_LABELS: Record<FileGitStatus, string> = {
	modified: "Modified",
	added: "Added",
	renamed: "Renamed",
	deleted: "Deleted",
	untracked: "Untracked",
};

export function FilesPanel() {
	const tab = useTab();
	const route = useRoute();
	const state = useStore(files);
	const { status, error, refreshError, machine, runnerId, roots, listed, view, expanded, dirs, selection, path, facts, body, readme, filter, changedOnly, fileView } = state;
	const { data: git } = useQuery(gitQuery);
	const mac = useApp((s) => (!s.session.connected ? "unknown" : s.conv.runners.find((runner) => runner.runnerId === "mac")?.online ? "online" : "offline"));
	const shown = tab === "files";
	const twoPanes = useMediaQuery(MEDIA.twoPanes);
	const wideBar = useMediaQuery(MEDIA.wide);
	const filterRef = useRef<HTMLInputElement>(null);

	const gitRepos = useMemo(() => reposForBrowseMachine(git, machine, runnerId), [git, machine, runnerId]);
	const gitIndex = useMemo(() => indexRepoChanges(roots, gitRepos), [roots, gitRepos]);

	// Listed afresh each time Files opens: the agent may have written files since, and open folders reopen as they were.
	useEffect(() => {
		if (shown) void loadTree();
	}, [shown]);
	useShownAgain("files", () => void loadTree());

	// Navigating here from a repo's changes strip (`#files?repo=…`) expands its changed paths and opens the first diff.
	const repoParam = shown && route.name === "files" ? route.params.get("repo") : null;
	useEffect(() => {
		if (!repoParam || !listed || !roots.length || git === undefined) return;
		focusRepoChanges(repoParam, gitRepos);
		replaceUrl("#files");
	}, [repoParam, listed, roots, git, gitRepos]);

	// Clear changed-only filter if all changes were committed or cleaned away.
	useEffect(() => {
		if (changedOnly && gitIndex.total === 0) setChangedOnly(false);
	}, [changedOnly, gitIndex.total]);

	// Another machine (or none) serves the folders now: list again when Files is visible.
	const macWas = useRef(mac);
	useEffect(() => {
		if (mac === macWas.current) return;
		macWas.current = mac;
		if (shown) void loadTree();
	}, [mac, shown]);

	useEffect(() => {
		if (!shown || !listed) return;
		const onKey = (event: KeyboardEvent) => {
			if (event.key !== "/" || event.metaKey || event.ctrlKey || event.altKey) return;
			if (!twoPanes && view === "file") return;
			if (document.querySelector("dialog[open]")) return;
			const target = event.target as HTMLElement | null;
			if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable)) return;
			event.preventDefault();
			filterRef.current?.focus();
			filterRef.current?.select();
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [shown, listed, twoPanes, view]);

	const activeRoot = useMemo(() => {
		if (selection) return owningRoot(selection.path, roots) ?? roots[0];
		return roots[0];
	}, [selection, roots]);

	const visibleRoots = useMemo(() => {
		const q = filter.trim();
		return roots.filter((root) => {
			if (changedOnly && !gitIndex.dirs.has(rootKey(root))) return false;
			if (!q) return true;
			return subtreeMatches(rootKey(root), rootDisplayName(root, roots), root, dirs, q);
		});
	}, [roots, dirs, filter, changedOnly, gitIndex]);

	const badge =
		refreshError || status === "error" ? (
			<span id="tree-machine" className="files-machine-badge is-off">
				<span className="files-machine-dot" aria-hidden="true" />
				<span>{machine ? `${machine} · offline` : "Offline"}</span>
			</span>
		) : machine ? (
			<span id="tree-machine" className="files-machine-badge is-live">
				<span className="files-machine-dot" aria-hidden="true" />
				<span>{machine}</span>
			</span>
		) : undefined;

	const alone = !listed;

	const onTreeKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
		if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
		const listEl = treeList.current;
		if (!listEl) return;
		const items = Array.from(listEl.querySelectorAll<HTMLButtonElement>(".files-node-btn"));
		if (!items.length) return;
		const current = document.activeElement instanceof HTMLElement ? document.activeElement.closest(".files-node")?.querySelector<HTMLButtonElement>(".files-node-btn") : null;
		const idx = current ? items.indexOf(current) : -1;
		event.preventDefault();
		const nextIdx = event.key === "ArrowDown" ? (idx < items.length - 1 ? idx + 1 : 0) : idx > 0 ? idx - 1 : items.length - 1;
		items[nextIdx]?.focus();
	};

	return (
		<section id="files" className="files-panel" aria-label="Files" data-view={view} data-alone={alone ? "" : undefined} hidden={!shown}>
			<PageHead shown={shown} summary={badge} inline={false} />
			{alone ? (
				<AloneState status={status} machine={machine} error={error} />
			) : (
				<div className="files-shell-wrap">
					{refreshError && (
						<div className="files-refresh-notice" role="status">
							<span>Could not refresh folders: {refreshError}. Showing last loaded view.</span>
							<button type="button" className="action-pill" onClick={() => void loadTree()}>
								Retry
							</button>
						</div>
					)}
					<div className="files-shell">
						<aside className="files-rail" aria-label="File explorer">
							<div className="files-rail-top">
								{!wideBar && badge && <div className="files-mobile-machine">{badge}</div>}
								<div className={gitIndex.total > 0 ? "files-search has-changes" : "files-search"}>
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
									{gitIndex.total > 0 ? (
										<button
											type="button"
											className={changedOnly ? "files-changed-toggle is-on" : "files-changed-toggle"}
											aria-pressed={changedOnly}
											title={changedOnly ? "Showing changed files only — click to show all" : `Filter to ${gitIndex.total}${gitIndex.more ? "+" : ""} changed files`}
											onClick={() => setChangedOnly(!changedOnly)}
										>
											<span className="files-changed-dot" aria-hidden="true" />
											<span>
												{gitIndex.total}
												{gitIndex.more ? "+" : ""}
											</span>
										</button>
									) : (
										!filter && (
											<span className="files-kbd" aria-hidden="true">
												/
											</span>
										)
									)}
								</div>
							</div>

							<div
								id="tree"
								className="files-rail-scroll"
								onKeyDown={onTreeKeyDown}
								ref={(el) => {
									treeList.current = el;
								}}
							>
								<div className="files-rail-label">
									<span>{changedOnly ? "Changed files" : "Folders"}</span>
									<span>{changedOnly ? `${gitIndex.total}${gitIndex.more ? "+" : ""}` : roots.length}</span>
								</div>
								{visibleRoots.length === 0 && (filter.trim() || changedOnly) ? (
									<div className="files-filter-empty">
										<p>{filter.trim() ? `No loaded files match “${filter.trim()}”.` : "No changed files in these folders."}</p>
										<button
											type="button"
											className="text-button"
											onClick={() => {
												if (filter.trim()) setFilter("");
												else setChangedOnly(false);
											}}
										>
											{filter.trim() ? "Clear filter" : "Show all files"}
										</button>
									</div>
								) : (
									<ul className="files-tree-list">
										{visibleRoots.map((root) => (
											<RootNode
												key={rootKey(root)}
												root={root}
												roots={roots}
												expanded={expanded}
												dirs={dirs}
												selection={selection}
												filter={filter}
												changedOnly={changedOnly}
												preferDiff={fileView === "diff" || changedOnly}
												gitIndex={gitIndex}
												twoPanes={twoPanes}
											/>
										))}
									</ul>
								)}
							</div>

							{activeRoot && (
								<div className="files-rail-foot">
									<div className="files-rail-foot-top">
										<span className="files-rail-foot-path" title={activeRoot.path}>
											{activeRoot.path}
										</span>
										<span className="tag tag-fill tag-quiet files-access-pill">{accessLabel(activeRoot.access)}</span>
									</div>
									{activeRoot.note && <p className="files-rail-foot-note">{activeRoot.note}</p>}
								</div>
							)}
						</aside>

						<section className="files-content" aria-label={selection?.kind === "file" ? "File" : "Folder"}>
							{selection?.kind === "file" ? (
								<FileReaderView
									key={path}
									path={selection.path}
									roots={roots}
									facts={facts}
									body={body}
									fileChange={gitIndex.files.get(trimSlash(selection.path))}
									fileView={fileView}
								/>
							) : selection?.kind === "dir" ? (
								<DirectoryView path={selection.path} roots={roots} dir={dirs[trimSlash(selection.path)]} readme={readme} gitIndex={gitIndex} />
							) : null}
						</section>
					</div>
				</div>
			)}
		</section>
	);
}

const isOfflineError = (error?: string) => !error || /no machine|offline|asleep|not running|unreachable/i.test(error);

function AloneState({ status, machine, error }: { status: string; machine?: string; error?: string }) {
	const runners = useApp((s) => s.conv.runners);
	const openSettings = () => goTo(settingsHash("general"));

	if (status === "loading" || status === "idle") {
		return (
			<div className="files-alone-stage">
				<PageSkeleton layout="files" label="Loading folders" />
			</div>
		);
	}
	if (status === "empty") {
		return (
			<div className="files-alone-stage">
				<div className="files-alone-card">
					<EmptyIllustration kind="folder" />
					<h2 className="files-alone-title">No folders shared yet</h2>
					<p className="files-alone-copy">
						{machine ? `${machine} has no folders exposed yet. ` : ""}Add directories to your runner's folder access list to browse them here.
					</p>
					<code className="files-alone-code">~/.config/pi-term/access.jsonc → folders</code>
					<div className="files-alone-actions">
						<button type="button" className="primary" onClick={() => void loadTree()}>
							<Icon path={REFRESH_ICON} size={15} />
							Refresh
						</button>
						<button type="button" className="ghost" onClick={openSettings}>
							Manage machines
						</button>
					</div>
				</div>
			</div>
		);
	}
	const offline = isOfflineError(error);
	return (
		<div className="files-alone-stage">
			<div className="files-alone-card">
				<span className="files-alone-icon" aria-hidden="true">
					<Icon path={DEVICE_ICON} size={20} />
				</span>
				<h2 className="files-alone-title">{offline ? "No machine connected" : "Could not load folders"}</h2>
				<p className="files-alone-copy">
					{offline ? "Start your local runner or wake the cloud machine to browse files." : error}
				</p>
				<div className="files-alone-actions">
					<button type="button" className="primary" onClick={() => void loadTree()}>
						<Icon path={REFRESH_ICON} size={15} />
						Check again
					</button>
					<button type="button" className="ghost" onClick={openSettings}>
						Manage machines
					</button>
				</div>
				{offline && runners.length > 0 && (
					<div className="files-alone-machines" aria-label="Configured machines">
						{runners.map((runner) => {
							const isCloud = runner.runnerId === "cloud";
							const label = machineLabel([...runners], runner.runnerId);
							return (
								<span key={runner.runnerId} className="files-alone-machine">
									<Icon path={isCloud ? CLOUD_ICON : DEVICE_ICON} size={14} />
									<span>{label}</span>
									<span className="files-alone-state">{runner.online ? "Online" : isCloud ? "Asleep" : "Offline"}</span>
								</span>
							);
						})}
					</div>
				)}
			</div>
		</div>
	);
}

function RootNode({
	root,
	roots,
	expanded,
	dirs,
	selection,
	filter,
	changedOnly,
	preferDiff,
	gitIndex,
	twoPanes,
}: {
	root: BrowseRoot;
	roots: readonly BrowseRoot[];
	expanded: Record<string, true>;
	dirs: Record<string, DirState>;
	selection?: { kind: "dir" | "file"; path: string };
	filter: string;
	changedOnly: boolean;
	preferDiff: boolean;
	gitIndex: GitChangeIndex;
	twoPanes: boolean;
}) {
	const key = rootKey(root);
	const name = rootDisplayName(root, roots);
	const query = filter.trim();
	const autoOpenForMatch = query !== "" && hasLoadedDescendantMatch(key, root, dirs, query);
	const isOpen = Boolean(expanded[key]) || autoOpenForMatch;
	const isSelected = selection?.kind === "dir" && trimSlash(selection.path) === key;
	const dirChange = gitIndex.dirs.get(key);
	const allUntracked = dirChange !== undefined && dirChange.untracked === dirChange.total;
	const nodeClass = [
		"files-node",
		"is-dir",
		isSelected && "is-active",
		allUntracked && "is-git-untracked",
	]
		.filter(Boolean)
		.join(" ");
	return (
		<li>
			<div className={nodeClass}>
				<button
					type="button"
					className="files-node-chev"
					aria-expanded={isOpen}
					aria-label={isOpen ? `Collapse ${name}` : `Expand ${name}`}
					onClick={(event) => {
						event.stopPropagation();
						toggleFolder(key);
					}}
				>
					<Icon path={isOpen ? CHEVRON_DOWN : CHEVRON_RIGHT} />
				</button>
				<button
					type="button"
					className="files-node-btn"
					aria-current={isSelected ? "true" : undefined}
					onClick={() => openFolder(key, { switchPhoneView: !twoPanes, focusHeader: !twoPanes })}
				>
					<Icon path={FOLDER_ICON} className="icon files-node-icon" />
					<span className="files-node-name">{name}</span>
					{dirChange && <span className={`files-git-dot is-${dirChange.primary}`} title={`${dirChange.total} changed`} aria-hidden="true" />}
				</button>
			</div>
			{isOpen && (
				<DirChildren
					dirPath={key}
					root={root}
					depth={1}
					expanded={expanded}
					dirs={dirs}
					selection={selection}
					filter={filter}
					changedOnly={changedOnly}
					preferDiff={preferDiff}
					gitIndex={gitIndex}
					twoPanes={twoPanes}
				/>
			)}
		</li>
	);
}

function DirChildren({
	dirPath,
	root,
	depth,
	expanded,
	dirs,
	selection,
	filter,
	changedOnly,
	preferDiff,
	gitIndex,
	twoPanes,
}: {
	dirPath: string;
	root: BrowseRoot;
	depth: number;
	expanded: Record<string, true>;
	dirs: Record<string, DirState>;
	selection?: { kind: "dir" | "file"; path: string };
	filter: string;
	changedOnly: boolean;
	preferDiff: boolean;
	gitIndex: GitChangeIndex;
	twoPanes: boolean;
}) {
	const dir = dirs[trimSlash(dirPath)];
	if (!dir) return null;
	if (dir.status === "loading" && dir.entries.length === 0) {
		return (
			<p className="files-tree-note" style={{ paddingLeft: `${depth * 14 + 22}px` }}>
				Loading…
			</p>
		);
	}
	if (dir.status === "error" && dir.entries.length === 0) {
		return (
			<p className="files-tree-note" style={{ paddingLeft: `${depth * 14 + 22}px` }}>
				Can't open: {dir.error}
			</p>
		);
	}
	const query = filter.trim();
	const visible = dir.entries.filter((entry) => {
		const entryPath = trimSlash(entry.path);
		if (changedOnly) {
			const hasChange = entry.kind === "directory" ? gitIndex.dirs.has(entryPath) : gitIndex.files.has(entryPath);
			if (!hasChange) return false;
		}
		if (!query) return true;
		return entry.kind === "directory"
			? subtreeMatches(entry.path, entry.name, root, dirs, query)
			: matchesFileFilter(entry.name, relativeToRoot(entry.path, root), query);
	});

	if (visible.length === 0) {
		if (query || changedOnly) return null;
		return (
			<p className="files-tree-note" style={{ paddingLeft: `${depth * 14 + 22}px` }}>
				Empty folder
			</p>
		);
	}

	return (
		<ul className="files-tree-list files-tree-children">
			{visible.map((entry) => {
				const entryPath = trimSlash(entry.path);
				if (entry.kind === "directory") {
					const autoOpenForMatch = query !== "" && hasLoadedDescendantMatch(entryPath, root, dirs, query);
					const isOpen = Boolean(expanded[entryPath]) || autoOpenForMatch;
					const isSelected = selection?.kind === "dir" && trimSlash(selection.path) === entryPath;
					const dirChange = gitIndex.dirs.get(entryPath);
					const allUntracked = dirChange !== undefined && dirChange.untracked === dirChange.total;
					const showCollapsedUntrackedCount = !isOpen && allUntracked && dirChange.total > 1;
					const nodeClass = [
						"files-node",
						"is-dir",
						isSelected && "is-active",
						allUntracked && "is-git-untracked",
					]
						.filter(Boolean)
						.join(" ");
					return (
						<li key={entryPath}>
							<div className={nodeClass} style={{ paddingLeft: `${depth * 14 + 6}px` }}>
								<button
									type="button"
									className="files-node-chev"
									aria-expanded={isOpen}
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
									onClick={() => openFolder(entryPath, { switchPhoneView: !twoPanes, focusHeader: !twoPanes })}
								>
									<Icon path={FOLDER_ICON} className="icon files-node-icon" />
									<span className="files-node-name">{entry.name}</span>
									{showCollapsedUntrackedCount ? (
										<span className="files-git-tag is-untracked" aria-label={`${dirChange.total} untracked`}>
											{dirChange.total}U
										</span>
									) : dirChange ? (
										<span className={`files-git-dot is-${dirChange.primary}`} title={`${dirChange.total} changed`} aria-hidden="true" />
									) : null}
								</button>
							</div>
							{isOpen && (
								<DirChildren
									dirPath={entryPath}
									root={root}
									depth={depth + 1}
									expanded={expanded}
									dirs={dirs}
									selection={selection}
									filter={filter}
									changedOnly={changedOnly}
									preferDiff={preferDiff}
									gitIndex={gitIndex}
									twoPanes={twoPanes}
								/>
							)}
						</li>
					);
				}
				const isSelected = selection?.kind === "file" && trimSlash(selection.path) === entryPath;
				const isMedia = mediaKind(entry.name) !== undefined;
				const fileChange = gitIndex.files.get(entryPath);
				const nodeClass = [
					"files-node",
					"is-file",
					isSelected && "is-active",
					fileChange && `is-git-${fileChange.status}`,
				]
					.filter(Boolean)
					.join(" ");
				return (
					<li key={entryPath}>
						<div className={nodeClass} style={{ paddingLeft: `${depth * 14 + 24}px` }}>
							<button
								type="button"
								className="files-node-btn"
								aria-current={isSelected ? "true" : undefined}
								onClick={() =>
									void openFile(entryPath, { size: entry.size, modified: entry.mtimeMs }, { focusHeader: !twoPanes, preferDiff: Boolean(fileChange && preferDiff) })
								}
							>
								<Icon path={isMedia ? IMAGE_ICON : FILE_ICON} className="icon files-node-icon" />
								<span className="files-node-name">{entry.name}</span>
								{fileChange && (
									<span className={`files-git-tag is-${fileChange.status}`} title={STATUS_LABELS[fileChange.status]} aria-label={STATUS_LABELS[fileChange.status]}>
										{fileChange.letter}
									</span>
								)}
							</button>
						</div>
					</li>
				);
			})}
			{dir.more && !query && !changedOnly && (
				<li className="files-tree-note" style={{ paddingLeft: `${depth * 14 + 24}px` }}>
					… more not shown
				</li>
			)}
		</ul>
	);
}

function DirectoryView({
	path,
	roots,
	dir,
	readme,
	gitIndex,
}: {
	path: string;
	roots: readonly BrowseRoot[];
	dir?: DirState;
	readme?: ReadmeState;
	gitIndex: GitChangeIndex;
}) {
	const crumbs = useMemo(() => splitBreadcrumbs(path, roots), [path, roots]);
	const parent = useMemo(() => parentDirOf(path, roots), [path, roots]);
	const entries = dir?.entries ?? [];
	const folderCount = entries.filter((e) => e.kind === "directory").length;
	const fileCount = entries.length - folderCount;
	const countSummary =
		!dir || (dir.status === "loading" && entries.length === 0)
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
							<Icon path={BACK_ICON} size={14} />
							Folders
						</button>
						<nav
							id="files-path"
							className="files-crumbs"
							aria-label="Folder path"
							tabIndex={-1}
							ref={(el) => {
								filesPath.current = el;
							}}
						>
							{crumbs.segments.length === 1 && crumbs.parentDisplay && (
								<>
									<span className="files-crumb-dim">{crumbs.parentDisplay}</span>
									<span className="files-crumb-sep" aria-hidden="true">
										/
									</span>
								</>
							)}
							{crumbs.segments.map((seg, i) => {
								const last = i === crumbs.segments.length - 1;
								return (
									<Fragment key={seg.path}>
										{i > 0 && (
											<span className="files-crumb-sep" aria-hidden="true">
												/
											</span>
										)}
										{last ? (
											<span className="files-crumb-leaf">{seg.label}</span>
										) : (
											<button type="button" className="files-crumb-link" onClick={() => openFolder(seg.path, { focusHeader: true })}>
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
							<button type="button" className="action-pill" onClick={() => openFolder(parent, { focusHeader: true })}>
								<Icon path={BACK_ICON} size={14} /> Up
							</button>
						)}
						<CopyButton text={crumbs.root && trimSlash(path) === rootKey(crumbs.root) ? crumbs.root.path : path} label="Copy path" />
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
					<div className="empty-state files-empty-inner">
						<div className="empty-state-icon">
							<Icon path={FOLDER_ICON} />
						</div>
						<h2 className="empty-state-title">Could not open folder</h2>
						<p className="empty-state-body">{dir.error}</p>
						<div className="empty-state-actions">
							{parent && (
								<button type="button" className="action-pill" onClick={() => openFolder(parent, { focusHeader: true })}>
									Back to parent
								</button>
							)}
							<button type="button" className="action-pill" onClick={() => void loadTree()}>
								Refresh
							</button>
						</div>
					</div>
				) : dir?.status === "ready" && entries.length === 0 ? (
					<div className="empty-state files-empty-inner">
						<EmptyIllustration kind="folder" />
						<h2 className="empty-state-title">This folder is empty</h2>
						<p className="empty-state-body">
							No visible files in <code className="files-inline-code">{path}</code>. Hidden dotfiles are excluded from the browser.
						</p>
						<div className="empty-state-actions">
							{parent && (
								<button type="button" className="action-pill" onClick={() => openFolder(parent, { focusHeader: true })}>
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
									<DirRow key={entry.path} entry={entry} gitIndex={gitIndex} />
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
										onClick={() => void openFile(readme.filePath, undefined, { focusHeader: true })}
									>
										Open full file <Icon path={CHEVRON_RIGHT} size={14} />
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

function DirRow({ entry, gitIndex }: { entry: BrowseEntry; gitIndex: GitChangeIndex }) {
	const isDir = entry.kind === "directory";
	const isMedia = !isDir && mediaKind(entry.name) !== undefined;
	const entryPath = trimSlash(entry.path);
	const fileChange = !isDir ? gitIndex.files.get(entryPath) : undefined;
	const dirChange = isDir ? gitIndex.dirs.get(entryPath) : undefined;
	const modified = entry.mtimeMs !== undefined ? when(entry.mtimeMs) : "—";
	const size = !isDir && entry.size !== undefined ? sizeLabel(entry.size) : "—";
	const open = () => {
		if (isDir) openFolder(entry.path, { focusHeader: true });
		else void openFile(entry.path, { size: entry.size, modified: entry.mtimeMs }, { focusHeader: true });
	};
	return (
		<tr className="files-dir-row" onClick={open}>
			<td>
				<button
					type="button"
					className={[isDir ? "files-dir-btn is-dir" : "files-dir-btn", fileChange && `is-git-${fileChange.status}`].filter(Boolean).join(" ")}
					onClick={(event) => {
						event.stopPropagation();
						open();
					}}
				>
					<Icon path={isDir ? FOLDER_ICON : isMedia ? IMAGE_ICON : FILE_ICON} className="icon files-node-icon" />
					<span className="files-dir-label">{entry.name}</span>
					{fileChange ? (
						<span className={`files-git-tag is-${fileChange.status}`} title={STATUS_LABELS[fileChange.status]}>
							{fileChange.letter}
						</span>
					) : dirChange ? (
						<span className={`files-git-dot is-${dirChange.primary}`} title={`${dirChange.total} changed`} aria-hidden="true" />
					) : null}
				</button>
			</td>
			<td className="files-dir-meta">{modified}</td>
			<td className="num files-dir-size">{size}</td>
		</tr>
	);
}

function FileReaderView({
	path,
	roots,
	facts,
	body,
	fileChange,
	fileView,
}: {
	path: string;
	roots: readonly BrowseRoot[];
	facts: FileFacts | undefined;
	body: FileBody;
	fileChange?: FileGitChange;
	fileView: "file" | "diff";
}) {
	const crumbs = useMemo(() => splitBreadcrumbs(path, roots), [path, roots]);
	const mode = textMode(path);
	const lang = useMemo(() => codeLanguage(path), [path]);
	const [source, setSource] = useState(false);
	const [wrap, setWrap] = useState(() => readCodeWrap(() => localStorage));
	const showDiff = fileView === "diff" && fileChange !== undefined && body.kind !== "media";

	const toggleWrap = () => {
		const next = !wrap;
		setWrap(next);
		writeCodeWrap(() => localStorage, next);
	};

	const { modified, size } = fileFacts(facts);
	const textContent = body.kind === "text" ? body.text : undefined;
	const lineCount = useMemo(() => (textContent !== undefined ? countLines(textContent) : undefined), [textContent]);
	const tableInfo = useMemo(
		() => (textContent !== undefined && mode === "table" && !source ? csvSummary(path, textContent) : undefined),
		[textContent, mode, source, path],
	);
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
							<Icon path={BACK_ICON} size={14} />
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
										{i > 0 && (
											<span className="files-crumb-sep" aria-hidden="true">
												/
											</span>
										)}
										{last ? (
											<span className="files-crumb-leaf">{seg.label}</span>
										) : (
											<button type="button" className="files-crumb-link" onClick={() => openFolder(seg.path, { focusHeader: true })}>
												{seg.label}
											</button>
										)}
									</Fragment>
								);
							})}
						</nav>
					</div>
					<div className="files-view-actions">
						{fileChange && body.kind !== "media" && (
							<button type="button" className="action-pill" onClick={() => setFileView(showDiff ? "file" : "diff")}>
								{showDiff ? "View full file" : "View diff"}
							</button>
						)}
						{!showDiff && body.kind === "text" && (mode === "markdown" || mode === "table") && (
							<div className="segmented files-mode-seg" role="group" aria-label={`Show ${crumbs.name} as`}>
								<button type="button" aria-pressed={!source} onClick={() => setSource(false)}>
									{mode === "markdown" ? "Rendered" : "Table"}
								</button>
								<button type="button" aria-pressed={source} onClick={() => setSource(true)}>
									Source
								</button>
							</div>
						)}
						{!showDiff && isCodeLike && (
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
						{body.kind === "text" && <CopyButton text={body.text} label="Copy file" icon={COPY} />}
						{body.kind === "media" && (
							<a className="action-pill" href={machineFileUrl(body.path)} target="_blank" rel="noopener">
								<Icon path={EXTERNAL_ICON} />
								<span>Open raw</span>
							</a>
						)}
					</div>
				</div>
				<div className="files-facts-row">
					{fileChange && <span className={`files-git-pill is-${fileChange.status}`}>{STATUS_LABELS[fileChange.status]}</span>}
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

			<div id="files-body" className="files-body" data-kind={showDiff ? "diff" : body.kind}>
				{showDiff ? (
					<InlineDiffView repo={fileChange.repo} path={fileChange.relPath} />
				) : (
					<FileBodyView body={body} path={path} source={source} onSourceChange={setSource} wrap={wrap} />
				)}
			</div>
		</>
	);
}

function InlineDiffView({ repo, path }: { repo: string; path: string }) {
	const host = useRef<HTMLDivElement>(null);
	useEffect(() => {
		const el = host.current;
		if (!el) return;
		let clear = () => {};
		let gone = false;
		const message = (text: string) => {
			clear();
			clear = () => {};
			el.replaceChildren(diffNote(text));
		};
		message("Loading diff…");
		void (async () => {
			try {
				const result = await queryClient.fetchQuery({
					queryKey: qk.gitDiff(repo, path),
					queryFn: () => fetchFileDiff(repo, path),
					staleTime: 0,
					gcTime: 0,
				});
				if (gone) return;
				if (!result.diff) return message("No diff against HEAD.");
				const drawn = await drawPatch(el, result.diff, mediaQuery(MEDIA.wideDiff).matches, () => gone);
				if (gone) {
					drawn();
					return;
				}
				clear();
				clear = drawn;
				if (result.cut) el.append(diffNote("The diff is longer; this is its start."));
			} catch (error) {
				if (!gone) message(`Can't show this diff: ${error instanceof Error ? error.message : String(error)}`);
			}
		})();
		return () => {
			gone = true;
			clear();
			el.replaceChildren();
		};
	}, [repo, path]);
	return <div className="files-diff-view" ref={host} />;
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
	const url = machineFileUrl(path);
	const name = path.split("/").at(-1) || path;
	const [failed, setFailed] = useState(false);
	if (failed) {
		return (
			<div className="empty-state files-empty-inner">
				<p className="empty-state-body">Could not preview this file inline.</p>
				<div className="empty-state-actions">
					<a className="action-pill" href={url} target="_blank" rel="noreferrer">
						Open raw
					</a>
				</div>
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
		if (!ok) {
			toast("error", "Could not copy to clipboard.");
			return;
		}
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
