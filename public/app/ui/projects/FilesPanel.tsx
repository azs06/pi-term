import { useQuery } from "@tanstack/react-query";
import { type DragEvent, Fragment, type KeyboardEvent as ReactKeyboardEvent, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useStore } from "zustand";
import { readCodeWrap, writeCodeWrap } from "../../lib/code-blocks.ts";
import { markdown } from "../../lib/markdown.ts";
import { MEDIA, mediaQuery, useMediaQuery } from "../../lib/media.ts";
import { toast } from "../../lib/toast.ts";
import { machineLabel, settingsHash, sizeLabel } from "../../state.js";
import { useApp, useShownAgain, useTab } from "../../store/hooks.ts";
import { gitQuery } from "../../store/projects.ts";
import { authHeaders, qk, queryClient } from "../../store/queries.ts";
import { goTo, replaceUrl, useRoute } from "../../store/route.ts";
import { CodeEditor } from "../common/CodeEditor.tsx";
import { askToConfirm, useDiscardFile } from "../common/confirm.ts";
import { FOLDER_ICON, Icon } from "../common/Icon.tsx";
import {
	BACK_ICON,
	CHEVRON_DOWN_ICON as CHEVRON_DOWN,
	CHEVRON_RIGHT_ICON as CHEVRON_RIGHT,
	CLOCK_ICON,
	CLOUD_ICON,
	DEVICE_ICON,
	DOWNLOAD_ICON,
	EXTERNAL_ICON,
	FILE_ICON,
	FILE_PLUS_ICON,
	IMAGE_ICON,
	MORE_ICON,
	PENCIL_ICON,
	PLUS_ICON,
	REFRESH_ICON,
	SEARCH_ICON,
	TRASH_ICON,
	UPLOAD_ICON,
	WRAP_ICON,
} from "../common/icons.ts";
import { MarkdownEditor } from "../common/MarkdownEditor.tsx";
import { closeMenu, MenuRow, openMenu } from "../common/Menu.tsx";
import { EmptyIllustration } from "../pages/EmptyIllustration.tsx";
import { PageHead } from "../pages/PageHead.tsx";
import { PageSkeleton } from "../pages/PageSkeleton.tsx";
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
	CLOUD_ROOTS,
	createCloudFile,
	createCloudFolder,
	deleteCloudEntry,
	type DirState,
	type FileBody,
	type FileFacts,
	type FileScope,
	files,
	filesPath,
	focusRepoChanges,
	loadTree,
	machineFileUrl,
	openFile,
	openFolder,
	type ReadmeState,
	renameCloudEntry,
	restoreCloudBatch,
	saveCloudFile,
	setChangedOnly,
	setFileView,
	setFilter,
	setUnsaved,
	toggleFolder,
	treeList,
	uploadCloudFiles,
} from "./folders.ts";
import { diffNote, drawPatch } from "./patch.ts";
import { fileFacts, textMode } from "./viewing.ts";
import { CLOUD_ROOT, refusedFor, WorkspaceConflictError, workspaceRawUrl } from "./workspaceApi.ts";
import { DeletedDialog, HistoryDialog, NamePromptDialog } from "./WorkspaceUndo.tsx";

type DiffAnswer = { diff?: string; cut?: boolean };

async function fetchFileDiff(repo: string, path: string): Promise<DiffAnswer> {
	const response = await fetch(`/git?${new URLSearchParams({ repo, path })}`, { headers: authHeaders() });
	const result = (await response.json()) as DiffAnswer & { error?: string };
	if (!response.ok) throw new Error(result.error ?? String(response.status));
	return result;
}

const EMPTY_GIT: GitChangeIndex = { files: new Map(), dirs: new Map(), total: 0, more: false };

const STATUS_LABELS: Record<FileGitStatus, string> = {
	modified: "Modified",
	added: "Added",
	renamed: "Renamed",
	deleted: "Deleted",
	untracked: "Untracked",
};

type PromptState =
	| { kind: "new-file"; dir: string }
	| { kind: "new-folder"; dir: string }
	| { kind: "rename"; path: string; entryKind: "file" | "dir" };

export function FilesPanel() {
	const tab = useTab();
	const route = useRoute();
	const state = useStore(files);
	const {
		status,
		error,
		refreshError,
		machineLost,
		cloudVisible,
		cloudExpanded,
		cloudDirs,
		machine,
		runnerId,
		roots,
		listed,
		view,
		expanded,
		dirs,
		selection,
		path,
		facts,
		fileMeta,
		body,
		readme,
		filter,
		changedOnly,
		fileView,
	} = state;
	const { data: git } = useQuery(gitQuery);
	const mac = useApp((s) => (!s.session.connected ? "unknown" : s.conv.runners.find((runner) => runner.runnerId === "mac")?.online ? "online" : "offline"));
	const hasPaired = useApp((s) => (!s.session.connected ? undefined : s.conv.runners.some((r) => r.runnerId !== "cloud")));
	const shown = tab === "files";
	const twoPanes = useMediaQuery(MEDIA.twoPanes);
	const wideBar = useMediaQuery(MEDIA.wide);
	const filterRef = useRef<HTMLInputElement>(null);
	const uploadRef = useRef<HTMLInputElement>(null);
	const uploadDirRef = useRef<string>(CLOUD_ROOT);
	const [prompt, setPrompt] = useState<PromptState | undefined>();
	const [deletedDir, setDeletedDir] = useState<string | undefined>();
	const [historyPath, setHistoryPath] = useState<string | undefined>();

	const gitRepos = useMemo(() => reposForBrowseMachine(git, machine, runnerId), [git, machine, runnerId]);
	const gitIndex = useMemo(() => indexRepoChanges(roots, gitRepos), [roots, gitRepos]);

	useEffect(() => {
		if (shown) void loadTree();
	}, [shown]);
	useShownAgain("files", () => void loadTree());

	const repoParam = shown && route.name === "files" ? route.params.get("repo") : null;
	useEffect(() => {
		if (!repoParam || !listed || !roots.length || git === undefined) return;
		focusRepoChanges(repoParam, gitRepos);
		replaceUrl("#files");
	}, [repoParam, listed, roots, git, gitRepos]);

	useEffect(() => {
		if (changedOnly && gitIndex.total === 0) setChangedOnly(false);
	}, [changedOnly, gitIndex.total]);

	const macWas = useRef(mac);
	useEffect(() => {
		if (mac === macWas.current) return;
		macWas.current = mac;
		if (shown) void loadTree();
	}, [mac, shown]);

	const pairedWas = useRef(hasPaired);
	useEffect(() => {
		if (hasPaired === pairedWas.current) return;
		pairedWas.current = hasPaired;
		if (shown) void loadTree();
	}, [hasPaired, shown]);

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

	const activeMachineRoot = useMemo(() => {
		if (selection?.scope === "machine") return owningRoot(selection.path, roots) ?? roots[0];
		return undefined;
	}, [selection, roots]);

	const visibleRoots = useMemo(() => {
		const q = filter.trim();
		return roots.filter((root) => {
			if (changedOnly && !gitIndex.dirs.has(rootKey(root))) return false;
			if (!q) return true;
			return subtreeMatches(rootKey(root), rootDisplayName(root, roots), root, dirs, q);
		});
	}, [roots, dirs, filter, changedOnly, gitIndex]);

	const showCloudInTree = useMemo(() => {
		if (!cloudVisible || changedOnly) return false;
		const q = filter.trim();
		if (!q) return true;
		return subtreeMatches(CLOUD_ROOT, "workspace", CLOUD_ROOTS[0]!, cloudDirs, q);
	}, [cloudVisible, changedOnly, filter, cloudDirs]);

	// No badges for Cloud; keep the machine status badge only when browsing a machine.
	const badge =
		(refreshError && machineLost) || (!cloudVisible && status === "error") ? (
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

	const triggerUpload = (dirPath: string) => {
		uploadDirRef.current = dirPath;
		uploadRef.current?.click();
	};

	const handleUploadFiles = async (dirPath: string, fileList: FileList | File[]) => {
		const picked = [...fileList];
		if (!picked.length) return;
		const uploaded = (done: readonly File[]) => {
			if (done.length > 0) toast("success", done.length === 1 ? `Uploaded ${done[0]!.name}` : `Uploaded ${done.length} files`);
		};
		try {
			const taken = await uploadCloudFiles(dirPath, picked);
			uploaded(picked.filter((file) => !taken.includes(file)));
			if (taken.length === 0) return;
			askToConfirm({
				title: taken.length === 1 ? `Replace ${taken[0]!.name}?` : `Replace ${taken.length} files?`,
				body: taken.length === 1 ? "" : taken.map((file) => file.name).join(", "),
				action: "Replace",
				run: async () => {
					await uploadCloudFiles(dirPath, taken, true);
					uploaded(taken);
				},
			});
		} catch (err) {
			toast("error", err instanceof Error ? err.message : String(err));
		}
	};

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

	const noMatch = !showCloudInTree && visibleRoots.length === 0 && (filter.trim() !== "" || changedOnly);

	return (
		<section id="files" className="files-panel" aria-label="Files" data-view={view} data-alone={alone ? "" : undefined} hidden={!shown}>
			<PageHead shown={shown} summary={badge} inline={false} />
			<input
				ref={uploadRef}
				type="file"
				multiple
				hidden
				onChange={(event) => {
					const picked = event.currentTarget.files;
					if (picked && picked.length > 0) void handleUploadFiles(uploadDirRef.current, picked);
					event.currentTarget.value = "";
				}}
			/>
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
								<div className="files-rail-controls">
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
									{gitIndex.total > 0 && (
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
								{noMatch ? (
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
									<>
										{showCloudInTree && (
											<div className="files-rail-section">
												<div className="files-rail-label">
													<span>Cloud</span>
												</div>
												<ul className="files-tree-list">
													<RootNode
														scope="cloud"
														root={CLOUD_ROOTS[0]!}
														roots={CLOUD_ROOTS}
														expanded={cloudExpanded}
														dirs={cloudDirs}
														selection={selection}
														filter={filter}
														changedOnly={false}
														preferDiff={false}
														gitIndex={EMPTY_GIT}
														twoPanes={twoPanes}
													/>
												</ul>
											</div>
										)}
										{visibleRoots.length > 0 && (
											<div className="files-rail-section">
												<div className="files-rail-label">
													<span>{changedOnly ? "Changed files" : cloudVisible && machine ? machine : "Folders"}</span>
													<span>{changedOnly ? `${gitIndex.total}${gitIndex.more ? "+" : ""}` : roots.length}</span>
												</div>
												<ul className="files-tree-list">
													{visibleRoots.map((root) => (
														<RootNode
															key={rootKey(root)}
															scope="machine"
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
											</div>
										)}
									</>
								)}
							</div>

							{activeMachineRoot && (
								<div className="files-rail-foot">
									<span className="files-rail-foot-path" title={activeMachineRoot.path}>
										{activeMachineRoot.path}
									</span>
									<span className="tag tag-surface tag-quiet files-access-pill">{accessLabel(activeMachineRoot.access)}</span>
								</div>
							)}
						</aside>

						<section className="files-content" aria-label={selection?.kind === "file" ? "File" : "Folder"}>
							{selection?.kind === "file" ? (
								<FileReaderView
									key={`${selection.scope}:${path}`}
									scope={selection.scope}
									path={selection.path}
									roots={selection.scope === "cloud" ? CLOUD_ROOTS : roots}
									facts={facts}
									fileMeta={selection.scope === "cloud" ? fileMeta : undefined}
									body={body}
									fileChange={selection.scope === "machine" ? gitIndex.files.get(trimSlash(selection.path)) : undefined}
									fileView={fileView}
									onHistory={selection.scope === "cloud" ? () => setHistoryPath(selection.path) : undefined}
									onRename={selection.scope === "cloud" ? () => setPrompt({ kind: "rename", path: selection.path, entryKind: "file" }) : undefined}
								/>
							) : selection?.kind === "dir" ? (
								<DirectoryView
									scope={selection.scope}
									path={selection.path}
									roots={selection.scope === "cloud" ? CLOUD_ROOTS : roots}
									dir={(selection.scope === "cloud" ? cloudDirs : dirs)[trimSlash(selection.path)]}
									readme={readme?.scope === selection.scope ? readme : undefined}
									gitIndex={selection.scope === "machine" ? gitIndex : EMPTY_GIT}
									onNewFile={selection.scope === "cloud" ? () => setPrompt({ kind: "new-file", dir: selection.path }) : undefined}
									onNewFolder={selection.scope === "cloud" ? () => setPrompt({ kind: "new-folder", dir: selection.path }) : undefined}
									onUpload={selection.scope === "cloud" ? () => triggerUpload(selection.path) : undefined}
									onDropFiles={selection.scope === "cloud" ? (dropped) => void handleUploadFiles(selection.path, dropped) : undefined}
									onDeleted={selection.scope === "cloud" ? () => setDeletedDir(selection.path) : undefined}
									onRenameDir={
										selection.scope === "cloud" && trimSlash(selection.path) !== CLOUD_ROOT
											? () => setPrompt({ kind: "rename", path: selection.path, entryKind: "dir" })
											: undefined
									}
								/>
							) : null}
						</section>
					</div>
				</div>
			)}

			<HistoryDialog path={historyPath ?? ""} open={historyPath !== undefined} onClose={() => setHistoryPath(undefined)} />
			<DeletedDialog path={deletedDir ?? CLOUD_ROOT} open={deletedDir !== undefined} onClose={() => setDeletedDir(undefined)} />
			<NamePromptDialog
				open={prompt !== undefined}
				title={prompt?.kind === "new-file" ? "New file" : prompt?.kind === "new-folder" ? "New folder" : "Rename"}
				initial={prompt?.kind === "rename" ? (prompt.path.split("/").at(-1) ?? "") : ""}
				action={prompt?.kind === "rename" ? "Rename" : "Create"}
				onClose={() => setPrompt(undefined)}
				onSubmit={async (value) => {
					if (!prompt) return;
					if (prompt.kind === "new-file") await createCloudFile(prompt.dir, value);
					else if (prompt.kind === "new-folder") await createCloudFolder(prompt.dir, value);
					else await renameCloudEntry(prompt.path, value, prompt.entryKind);
				}}
			/>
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
				<p className="files-alone-copy">{offline ? "Start your local runner or wake the cloud machine to browse files." : error}</p>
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
									<span className="files-alone-state">{runner.online ? "Online" : isCloud ? "Asleep" : runner.needsUpdate ? "Needs update" : "Offline"}</span>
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
	scope,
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
	scope: FileScope;
	root: BrowseRoot;
	roots: readonly BrowseRoot[];
	expanded: Record<string, true>;
	dirs: Record<string, DirState>;
	selection?: { kind: "dir" | "file"; scope: FileScope; path: string };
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
	const isSelected = selection?.kind === "dir" && selection.scope === scope && trimSlash(selection.path) === key;
	const dirChange = gitIndex.dirs.get(key);
	const allUntracked = dirChange !== undefined && dirChange.untracked === dirChange.total;
	const nodeClass = ["files-node", "is-dir", isSelected && "is-active", allUntracked && "is-git-untracked"].filter(Boolean).join(" ");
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
						toggleFolder(key, scope);
					}}
				>
					<Icon path={isOpen ? CHEVRON_DOWN : CHEVRON_RIGHT} />
				</button>
				<button
					type="button"
					className="files-node-btn"
					aria-current={isSelected ? "true" : undefined}
					onClick={() => openFolder(key, { switchPhoneView: !twoPanes, focusHeader: !twoPanes, scope })}
				>
					<Icon path={FOLDER_ICON} className="icon files-node-icon" />
					<span className="files-node-name">{name}</span>
					{dirChange && <span className={`files-git-dot is-${dirChange.primary}`} title={`${dirChange.total} changed`} aria-hidden="true" />}
				</button>
			</div>
			{isOpen && (
				<DirChildren
					scope={scope}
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
	scope,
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
	scope: FileScope;
	dirPath: string;
	root: BrowseRoot;
	depth: number;
	expanded: Record<string, true>;
	dirs: Record<string, DirState>;
	selection?: { kind: "dir" | "file"; scope: FileScope; path: string };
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
				Empty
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
					const isSelected = selection?.kind === "dir" && selection.scope === scope && trimSlash(selection.path) === entryPath;
					const dirChange = gitIndex.dirs.get(entryPath);
					const allUntracked = dirChange !== undefined && dirChange.untracked === dirChange.total;
					const showCollapsedUntrackedCount = !isOpen && allUntracked && dirChange.total > 1;
					const nodeClass = ["files-node", "is-dir", isSelected && "is-active", allUntracked && "is-git-untracked"].filter(Boolean).join(" ");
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
										toggleFolder(entryPath, scope);
									}}
								>
									<Icon path={isOpen ? CHEVRON_DOWN : CHEVRON_RIGHT} />
								</button>
								<button
									type="button"
									className="files-node-btn"
									aria-current={isSelected ? "true" : undefined}
									onClick={() => openFolder(entryPath, { switchPhoneView: !twoPanes, focusHeader: !twoPanes, scope })}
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
									scope={scope}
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
				const isSelected = selection?.kind === "file" && selection.scope === scope && trimSlash(selection.path) === entryPath;
				const isMedia = mediaKind(entry.name) !== undefined;
				const fileChange = gitIndex.files.get(entryPath);
				const nodeClass = ["files-node", "is-file", isSelected && "is-active", fileChange && `is-git-${fileChange.status}`].filter(Boolean).join(" ");
				return (
					<li key={entryPath}>
						<div className={nodeClass} style={{ paddingLeft: `${depth * 14 + 24}px` }}>
							<button
								type="button"
								className="files-node-btn"
								aria-current={isSelected ? "true" : undefined}
								onClick={() =>
									void openFile(entryPath, { size: entry.size, modified: entry.mtimeMs }, { focusHeader: !twoPanes, preferDiff: Boolean(fileChange && preferDiff), scope })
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
	scope,
	path,
	roots,
	dir,
	readme,
	gitIndex,
	onNewFile,
	onNewFolder,
	onUpload,
	onDropFiles,
	onDeleted,
	onRenameDir,
}: {
	scope: FileScope;
	path: string;
	roots: readonly BrowseRoot[];
	dir?: DirState;
	readme?: ReadmeState;
	gitIndex: GitChangeIndex;
	onNewFile?: () => void;
	onNewFolder?: () => void;
	onUpload?: () => void;
	onDropFiles?: (files: FileList) => void;
	onDeleted?: () => void;
	onRenameDir?: () => void;
}) {
	const isCloud = scope === "cloud";
	const crumbs = useMemo(() => splitBreadcrumbs(path, roots), [path, roots]);
	const parent = useMemo(() => parentDirOf(path, roots), [path, roots]);
	const [dragging, setDragging] = useState(false);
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

	const openAddMenu = (button: HTMLElement) => {
		openMenu(
			<>
				{onNewFile && (
					<MenuRow
						icon={FILE_PLUS_ICON}
						label="New file"
						onClick={() => {
							closeMenu();
							onNewFile();
						}}
					/>
				)}
				{onNewFolder && (
					<MenuRow
						icon={FOLDER_ICON}
						label="New folder"
						onClick={() => {
							closeMenu();
							onNewFolder();
						}}
					/>
				)}
				{onUpload && (
					<MenuRow
						icon={UPLOAD_ICON}
						label="Upload"
						onClick={() => {
							closeMenu();
							onUpload();
						}}
					/>
				)}
			</>,
			button.getBoundingClientRect(),
		);
	};

	const deleteDirNow = async () => {
		const name = path.split("/").at(-1) || path;
		const run = async () => {
			const batch = await deleteCloudEntry(path, true);
			toast("info", `Deleted ${name}`, { label: "Undo", run: () => undoDelete(batch) });
		};
		// Known to be empty: nothing to ask about. The server refuses if it holds files not listed here (.env), and then it asks.
		if (dir?.status === "ready" && entries.length === 0) {
			try {
				await deleteCloudEntry(path, false);
				toast("info", `Deleted ${name}`);
				return;
			} catch (err) {
				if (!refusedFor(err, "ENOTEMPTY")) return toast("error", err instanceof Error ? err.message : String(err));
			}
		}
		askToConfirm({
			title: `Delete ${name}?`,
			body: "",
			action: "Delete",
			run,
		});
	};

	const openDirMenu = (button: HTMLElement) => {
		openMenu(
			<>
				{onRenameDir && (
					<MenuRow
						icon={PENCIL_ICON}
						label="Rename"
						onClick={() => {
							closeMenu();
							onRenameDir();
						}}
					/>
				)}
				<MenuRow
					icon={TRASH_ICON}
					label="Delete"
					className="danger"
					onClick={() => {
						closeMenu();
						void deleteDirNow();
					}}
				/>
			</>,
			button.getBoundingClientRect(),
		);
	};

	const onDragOver = (event: DragEvent) => {
		if (!isCloud || !onDropFiles) return;
		event.preventDefault();
		setDragging(true);
	};
	const onDragLeave = () => setDragging(false);
	const onDrop = (event: DragEvent) => {
		if (!isCloud || !onDropFiles) return;
		event.preventDefault();
		setDragging(false);
		if (event.dataTransfer.files.length > 0) onDropFiles(event.dataTransfer.files);
	};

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
							{!isCloud && crumbs.segments.length === 1 && crumbs.parentDisplay && (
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
											<button type="button" className="files-crumb-link" onClick={() => openFolder(seg.path, { focusHeader: true, scope })}>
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
							<button type="button" className="action-pill" onClick={() => openFolder(parent, { focusHeader: true, scope })}>
								<Icon path={BACK_ICON} size={14} /> Up
							</button>
						)}
						{isCloud ? (
							<>
								<button type="button" className="action-pill files-icon-pill" aria-label="Add" onClick={(e) => openAddMenu(e.currentTarget)}>
									<Icon path={PLUS_ICON} />
								</button>
								{onDeleted && (
									<button type="button" className="action-pill" onClick={onDeleted}>
										Deleted
									</button>
								)}
								{onRenameDir && (
									<button type="button" className="action-pill files-icon-pill" aria-label="More" onClick={(e) => openDirMenu(e.currentTarget)}>
										<Icon path={MORE_ICON} />
									</button>
								)}
							</>
						) : (
							<CopyButton text={crumbs.root && trimSlash(path) === rootKey(crumbs.root) ? crumbs.root.path : path} label="Copy path" />
						)}
					</div>
				</div>
				<p className="files-facts">
					{countSummary}
					{!isCloud && crumbs.root && (
						<>
							<span className="files-facts-sep"> · </span>
							{accessLabel(crumbs.root.access)}
						</>
					)}
				</p>
			</div>

			<div
				id="files-body"
				className={dragging ? "files-body files-dir-body is-dragging" : "files-body files-dir-body"}
				onDragOver={onDragOver}
				onDragLeave={onDragLeave}
				onDrop={onDrop}
			>
				{dir?.status === "error" ? (
					<div className="empty-state files-empty-inner">
						<div className="empty-state-icon">
							<Icon path={FOLDER_ICON} />
						</div>
						<h2 className="empty-state-title">Could not open folder</h2>
						<p className="empty-state-body">{dir.error}</p>
						<div className="empty-state-actions">
							{parent && (
								<button type="button" className="action-pill" onClick={() => openFolder(parent, { focusHeader: true, scope })}>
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
						{isCloud ? (
							<div className="empty-state-actions">
								<button type="button" className="action-pill files-icon-pill" aria-label="Add" onClick={(e) => openAddMenu(e.currentTarget)}>
									<Icon path={PLUS_ICON} />
								</button>
							</div>
						) : (
							<>
								<h2 className="empty-state-title">This folder is empty</h2>
								<p className="empty-state-body">
									No visible files in <code className="files-inline-code">{path}</code>. Hidden dotfiles are excluded from the browser.
								</p>
								<div className="empty-state-actions">
									{parent && (
										<button type="button" className="action-pill" onClick={() => openFolder(parent, { focusHeader: true, scope })}>
											Back to {crumbs.segments.at(-2)?.label ?? "parent"}
										</button>
									)}
									<button type="button" className="action-pill" onClick={() => void loadTree()}>
										Refresh
									</button>
								</div>
							</>
						)}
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
									<DirRow key={entry.path} scope={scope} entry={entry} gitIndex={gitIndex} />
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
										onClick={() => void openFile(readme.filePath, undefined, { focusHeader: true, scope })}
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

function DirRow({ scope, entry, gitIndex }: { scope: FileScope; entry: BrowseEntry; gitIndex: GitChangeIndex }) {
	const isDir = entry.kind === "directory";
	const isMedia = !isDir && mediaKind(entry.name) !== undefined;
	const entryPath = trimSlash(entry.path);
	const fileChange = !isDir ? gitIndex.files.get(entryPath) : undefined;
	const dirChange = isDir ? gitIndex.dirs.get(entryPath) : undefined;
	const modified = entry.mtimeMs !== undefined ? when(entry.mtimeMs) : "—";
	const size = !isDir && entry.size !== undefined ? sizeLabel(entry.size) : "—";
	const open = () => {
		if (isDir) openFolder(entry.path, { focusHeader: true, scope });
		else void openFile(entry.path, { size: entry.size, modified: entry.mtimeMs }, { focusHeader: true, scope });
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

/** The Undo on a delete's toast. */
function undoDelete(batch: string): void {
	restoreCloudBatch(batch).catch((error: unknown) => toast("error", error instanceof Error ? error.message : String(error)));
}

function FileReaderView({
	scope,
	path,
	roots,
	facts,
	fileMeta,
	body,
	fileChange,
	fileView,
	onHistory,
	onRename,
}: {
	scope: FileScope;
	path: string;
	roots: readonly BrowseRoot[];
	facts: FileFacts | undefined;
	fileMeta: { mtimeMs: number; size: number } | undefined;
	body: FileBody;
	fileChange?: FileGitChange;
	fileView: "file" | "diff";
	onHistory?: () => void;
	onRename?: () => void;
}) {
	const isCloud = scope === "cloud";
	const narrow = useMediaQuery(MEDIA.narrow);
	const crumbs = useMemo(() => splitBreadcrumbs(path, roots), [path, roots]);
	const mode = textMode(path);
	const lang = useMemo(() => codeLanguage(path), [path]);
	const [source, setSource] = useState(false);
	const [wrap, setWrap] = useState(() => readCodeWrap(() => localStorage));
	const [editing, setEditing] = useState(false);
	const [draft, setDraft] = useState("");
	// The text and version the edit started from: a refresh meanwhile shows a newer one, which Save must not overwrite.
	const [base, setBase] = useState<{ text: string; meta?: { mtimeMs: number; size: number } }>({ text: "" });
	const [saving, setSaving] = useState(false);
	const [conflict, setConflict] = useState(false);
	const [saveError, setSaveError] = useState<string | undefined>();
	const showDiff = !isCloud && fileView === "diff" && fileChange !== undefined && body.kind !== "media";
	const discard = useDiscardFile(path);

	const textContent = body.kind === "text" ? body.text : undefined;
	const dirty = editing && draft !== base.text;

	useLayoutEffect(() => {
		if (!dirty) return;
		setUnsaved({ path: trimSlash(path), name: crumbs.name });
		const leaving = (event: BeforeUnloadEvent) => event.preventDefault();
		window.addEventListener("beforeunload", leaving);
		return () => {
			setUnsaved(undefined);
			window.removeEventListener("beforeunload", leaving);
		};
	}, [dirty, path, crumbs.name]);

	const startEdit = () => {
		// Without its version (still loading) a save could not tell that the file changed.
		if (textContent === undefined || fileMeta === undefined) return;
		setBase({ text: textContent, meta: fileMeta });
		setDraft(textContent);
		setConflict(false);
		setSaveError(undefined);
		setEditing(true);
	};

	const cancelEdit = () => {
		discard(crumbs.name, dirty, () => {
			setEditing(false);
			setConflict(false);
			setSaveError(undefined);
		});
	};

	const saveEdit = async (overwrite = false) => {
		if (saving) return;
		setSaving(true);
		setSaveError(undefined);
		try {
			await saveCloudFile(path, draft, overwrite ? undefined : base.meta);
			setConflict(false);
			setEditing(false);
			toast("success", "Saved");
		} catch (err) {
			if (err instanceof WorkspaceConflictError) {
				setConflict(true);
			} else {
				setSaveError(err instanceof Error ? err.message : String(err));
			}
		} finally {
			setSaving(false);
		}
	};

	const reloadFile = async () => {
		setEditing(false);
		setConflict(false);
		setSaveError(undefined);
		await openFile(path, undefined, { scope: "cloud" });
	};

	const deleteFileNow = async () => {
		try {
			const batch = await deleteCloudEntry(path, false);
			toast("info", `Deleted ${crumbs.name}`, { label: "Undo", run: () => undoDelete(batch) });
		} catch (err) {
			toast("error", err instanceof Error ? err.message : String(err));
		}
	};

	const openFileMenu = (button: HTMLElement) => {
		openMenu(
			<>
				{narrow && onHistory && (
					<MenuRow
						icon={CLOCK_ICON}
						label="History"
						onClick={() => {
							closeMenu();
							onHistory();
						}}
					/>
				)}
				{onRename && (
					<MenuRow
						icon={PENCIL_ICON}
						label="Rename"
						onClick={() => {
							closeMenu();
							onRename();
						}}
					/>
				)}
				<MenuRow
					icon={TRASH_ICON}
					label="Delete"
					className="danger"
					onClick={() => {
						closeMenu();
						void deleteFileNow();
					}}
				/>
			</>,
			button.getBoundingClientRect(),
		);
	};

	const onEditorKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
		if (editing && (event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "s") {
			event.preventDefault();
			void saveEdit(false);
		}
	};

	const toggleWrap = () => {
		const next = !wrap;
		setWrap(next);
		writeCodeWrap(() => localStorage, next);
	};

	const { modified, size } = fileFacts(facts);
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
	const rawUrl = isCloud ? workspaceRawUrl(path) : machineFileUrl(path);
	const downloadUrl = isCloud ? workspaceRawUrl(path, true) : machineFileUrl(path);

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
											<button type="button" className="files-crumb-link" onClick={() => openFolder(seg.path, { focusHeader: true, scope })}>
												{seg.label}
											</button>
										)}
									</Fragment>
								);
							})}
						</nav>
					</div>
					<div className="files-view-actions">
						{editing ? (
							<>
								<button type="button" className="ghost" disabled={saving} onClick={cancelEdit}>
									Cancel
								</button>
								<button type="button" className="primary" disabled={saving || (!dirty && !conflict)} onClick={() => void saveEdit(false)}>
									{saving ? "…" : "Save"}
								</button>
							</>
						) : (
							<>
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
								{isCloud ? (
									<>
										{body.kind === "text" && (
											<button type="button" className="action-pill files-icon-pill" aria-label="Edit" onClick={startEdit}>
												<Icon path={PENCIL_ICON} />
											</button>
										)}
										{!narrow && onHistory && (
											<button type="button" className="action-pill" onClick={onHistory}>
												History
											</button>
										)}
										<a className="action-pill files-icon-pill" href={downloadUrl} download={crumbs.name} aria-label="Download">
											<Icon path={DOWNLOAD_ICON} />
										</a>
										<button type="button" className="action-pill files-icon-pill" aria-label="More" onClick={(e) => openFileMenu(e.currentTarget)}>
											<Icon path={MORE_ICON} />
										</button>
									</>
								) : (
									<>
										<CopyButton text={path} label="Copy path" />
										{body.kind === "text" && <CopyButton text={body.text} label="Copy file" icon={COPY} />}
										{body.kind === "media" && (
											<a className="action-pill" href={rawUrl} target="_blank" rel="noreferrer">
												<Icon path={EXTERNAL_ICON} />
												<span>Open raw</span>
											</a>
										)}
									</>
								)}
							</>
						)}
					</div>
				</div>
				<div className="files-facts-row">
					{fileChange && <span className={`files-git-pill is-${fileChange.status}`}>{STATUS_LABELS[fileChange.status]}</span>}
					{!isCloud && typeLabel && <span className="files-lang-tag">{typeLabel}</span>}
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

			<div id="files-body" className="files-body" data-kind={editing ? "edit" : showDiff ? "diff" : body.kind} onKeyDown={onEditorKeyDown}>
				{conflict && (
					<div className="files-conflict-bar" role="alert">
						<span>Changed since opened</span>
						<div className="files-conflict-actions">
							<button type="button" className="action-pill" disabled={saving} onClick={() => void reloadFile()}>
								Reload
							</button>
							<button type="button" className="primary" disabled={saving} onClick={() => void saveEdit(true)}>
								Overwrite
							</button>
						</div>
					</div>
				)}
				{saveError && (
					<p className="workspace-undo-error files-save-error" role="alert">
						{saveError}
					</p>
				)}
				{editing ? (
					<div className="files-editor-wrap">
						{mode === "markdown" ? (
							<MarkdownEditor
								initialMode="write"
								render={markdown}
								value={draft}
								disabled={saving}
								aria-label={crumbs.name}
								placeholder=""
								emptyPreview=""
								onChange={(event) => {
									setDraft(event.currentTarget.value);
									setSaveError(undefined);
								}}
							/>
						) : (
							<CodeEditor
								name={crumbs.name}
								initialMode="write"
								value={draft}
								disabled={saving}
								aria-label={crumbs.name}
								onChange={(next) => {
									setDraft(next);
									setSaveError(undefined);
								}}
							/>
						)}
					</div>
				) : showDiff ? (
					<InlineDiffView repo={fileChange.repo} path={fileChange.relPath} />
				) : (
					<FileBodyView body={body} path={path} rawUrl={rawUrl} source={source} onSourceChange={setSource} wrap={wrap} />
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
	rawUrl,
	source,
	onSourceChange,
	wrap,
}: {
	body: FileBody;
	path: string;
	rawUrl: string;
	source: boolean;
	onSourceChange: (next: boolean) => void;
	wrap: boolean;
}) {
	switch (body.kind) {
		case "note":
			return <p className="files-note">{body.text}</p>;
		case "media":
			return <MediaStage url={rawUrl} path={body.path} media={body.media} />;
		case "text":
			return <FileText name={path} text={body.text} source={source} onSourceChange={onSourceChange} hideBar wrap={wrap} />;
		case "pick":
			return null;
	}
}

function MediaStage({ url, path, media }: { url: string; path: string; media: "image" | "video" | "audio" }) {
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
