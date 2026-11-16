/*
 * ---------- An added project's page (#p/<id>), in the chat's place ----------
 * Its name and where it lives, Open in chat and a ⋯ menu (Upload, Remove); then the user's instructions (read, with an
 * Edit link) and its files, or a GitHub project's repo and PRs, beside the agent's notes. On a phone it is one column:
 * Open in chat across it, the instructions, then Files, the notes and Recently deleted as rows that unfold. Each refresh
 * of the bar draws it again in place: the scroll stays, and so does an edit in progress.
 */
import { useQuery } from "@tanstack/react-query";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { notesMarkdown } from "../../lib/markdown.ts";
import { MEDIA, useMediaQuery } from "../../lib/media.ts";
import { useNow } from "../../lib/time.ts";
import { toast } from "../../lib/toast.ts";
import { ago, mainLabel, projectHash, projectWhere, sessionHash, sizeLabel } from "../../state.js";
import { useApp, useTab } from "../../store/hooks.ts";
import { api, qk, queryClient } from "../../store/queries.ts";
import { leaveProject } from "../../store/route.ts";
import { Icon } from "../common/Icon.tsx";
import { CHECK } from "../transcript/text.ts";
import { closeMenu, MenuRow, openMenu } from "../common/Menu.tsx";
import { downloadProjectFile, endEdit, endSaved, filesQuery, local, plural, projectFileBlob, projectFileUrl, refetchProjects, sessionsQuery, startEdit, trashQuery, useLocal, withKey } from "./data.ts";
import { type FileListing, type Git, type GithubRepo, gitQuery, listedProjects, type Project, type Projects, projectsQuery, type Repo, type TrashListing } from "../../store/projects.ts";
import { askDeleteFile, openProjectMenu } from "./menu.tsx";
import { CardHead, DOWNLOAD_ICON, FILE_ICON, FoldToggle, FOLDER_ICON, MORE_ICON, NEXT_ICON, openCount, ProjectButton, PullRequestList, REPO_ICON, RepoDetails, repoState, rowsOf, TextButton, TRASH_ICON } from "./parts.tsx";
import { PageHead } from "../pages/PageHead.tsx";
import { pickProjectFiles } from "./ProjectFilesInput.tsx";
import { openProjectTrash } from "./ProjectTrashDialog.tsx";
import { FILE_TYPES, openViewer, viewerKind } from "./viewing.ts";

const PLUS_ICON = "M10 4.5v11M4.5 10h11";

/** On a phone: the page's cards unfolded. */
type Fold = "files" | "notes";

/** #project: an added project's page (#p/<id>). */
export function ProjectPage() {
	const tab = useTab();
	const projectShown = useApp((s) => s.ui.projectShown);
	const { data: projects } = useQuery(projectsQuery);
	const panel = useRef<HTMLElement>(null);
	const project = projectShown === undefined ? undefined : projects?.list.find((p) => p.id === projectShown);
	useWaitForProject(projectShown, project, projects);
	// Another project's page (or this one's again after leaving it) starts at its top.
	useLayoutEffect(() => {
		if (panel.current) panel.current.scrollTop = 0;
	}, [projectShown]);
	const loading = projectShown !== undefined && !project;
	// On a computer the bar is the page's header: the name is its title, where it lives its summary, Open and ⋯ its actions.
	const wide = useMediaQuery(MEDIA.wide);
	const more = (
		<button type="button" id="project-more" className="icon-button project-head-more" aria-label="More for this project" aria-haspopup="menu" title="Upload, remove" onClick={(event) => openProjectMenu(event.currentTarget)}>
			<svg className="icon" viewBox="0 0 20 20" width="20" height="20" aria-hidden="true"><path d="M5 10h.01M10 10h.01M15 10h.01" /></svg>
		</button>
	);
	return (
		<section id="project" className="page-view project-page" aria-label={project?.name ?? "Project"} hidden={tab !== "project"} data-kind={project?.kind} ref={panel}>
			{wide ? (
				<PageHead shown={tab === "project" && !loading} summary={<Where project={project} />}>
					<OpenButton project={project} />
					{more}
				</PageHead>
			) : (
			<header className="project-head" hidden={loading}>
				<span id="project-icon" className="project-icon" aria-hidden="true">
					{project && <Icon path={project.kind === "folder" ? FOLDER_ICON : REPO_ICON} />}
				</span>
				<div className="project-title">
					<h1 id="project-name">{project?.name}</h1>
					<Where project={project} />
				</div>
				<OpenButton project={project} />
				{more}
			</header>
			)}
			<p id="project-status" className="sheet-note" hidden={!loading}>
				{loading ? "Loading…" : ""}
			</p>
			{/* Keyed by the project: another one's page starts with its cards folded and its notes cut, as app.js showProject. */}
			<ProjectGrid key={projectShown ?? ""} project={project} hidden={loading} />
		</section>
	);
}

/**
 * A page for a project not listed yet (the page was reloaded on it, or it was added elsewhere since the list came)
 * waits for the list, asked for afresh once. Gone, or no projects on this server: the main chat.
 */
function useWaitForProject(id: string | undefined, project: Project | undefined, projects: Projects | undefined): void {
	/** The project last asked for afresh because the list didn't have it: asked once, then the page is left. */
	const asked = useRef<{ id: string; pending: boolean } | undefined>(undefined);
	const [, settled] = useState(0);
	useEffect(() => {
		if (id === undefined) return;
		if (project) {
			asked.current = undefined;
			return;
		}
		const available = projects?.available;
		const ask = available === true && asked.current?.id !== id;
		if (available === undefined || ask || asked.current?.pending) {
			if (ask) {
				const asking: { id: string; pending: boolean } = { id, pending: true };
				asked.current = asking;
				void refetchProjects().finally(() => {
					asking.pending = false;
					settled((n) => n + 1);
				});
			}
			return;
		}
		leaveProject();
	});
}

/** The line under its name: its kind, where it lives, its copy on the cloud machine, or how an upload is going. */
function Where({ project }: { project: Project | undefined }) {
	const uploading = useLocal((s) => (project ? s.uploads[project.id] : undefined));
	const text = project ? projectWhere(project, uploading) : "";
	return (
		<p id="project-where" className="project-where-line" title={text || undefined}>
			{text}
		</p>
	);
}

/**
 * Open in chat: closed, one outlined button opens it; open, the state as a check and words in ink ("Open in Main's chat":
 * a state of the chat, so no status dot, and plainly not a button) and a Close button of its own beside it. A folder's
 * only (src/projects: it opens in the main chat).
 */
function OpenButton({ project }: { project: Project | undefined }) {
	// A GitHub project's work goes into coding sessions (the card below), not the chat: no Open for one.
	const open = project?.open ?? false;
	const run = () => (project ? api(`/projects/${project.id}/${project.open ? "close" : "open"}`, { method: "POST" }) : Promise.resolve(false));
	const hidden = !project || project.kind !== "folder";
	if (open && project)
		return (
			<span id="project-open" className="project-open-state" hidden={hidden}>
				<span className="project-open-words">
					<Icon path={CHECK} />
					Open in {mainLabel()}'s chat
				</span>
				<ProjectButton className="ghost project-close-button" title={`The chat stops working in ${project.name}`} aria-label={`Close ${project.name} in the chat`} run={run}>
					Close
				</ProjectButton>
			</span>
		);
	return (
		<ProjectButton id="project-open" className="ghost project-open-button" hidden={hidden} title={project ? `Work in ${project.name} in the chat` : undefined} aria-label={project ? `Open ${project.name} in chat` : undefined} run={run}>
			Open in chat
		</ProjectButton>
	);
}

function ProjectGrid({ project, hidden }: { project: Project | undefined; hidden: boolean }) {
	const [folds, setFolds] = useState<ReadonlySet<Fold>>(() => new Set());
	/** Its notes show in full (on this visit to the page). */
	const [notesAll, setNotesAll] = useState(false);
	const fold = (which: Fold) =>
		setFolds((was) => {
			const next = new Set(was);
			if (next.has(which)) next.delete(which);
			else next.add(which);
			return next;
		});
	const id = project?.id ?? "";
	const folder = project?.kind === "folder";
	const github = project?.kind === "github";
	const { data: listed } = useQuery({ ...filesQuery(id), enabled: folder });
	const { data: trashed } = useQuery({ ...trashQuery(id), enabled: folder });
	const { data: sessions } = useQuery({ ...sessionsQuery(id), enabled: github });
	const trashCount = Array.isArray(trashed) ? String(trashed.length) : "";
	return (
		<div id="project-grid" className="project-grid" hidden={hidden}>
			<div className="project-col">
				{/* A GitHub project's coding sessions and New session (docs/coding-sessions.md §6); hidden for a folder. */}
				<section id="project-sessions" className="project-card" aria-label="Coding sessions" hidden={!github}>
					{project && github && <Sessions project={project} full={sessions} />}
				</section>
				<section id="project-instructions" className="project-card" aria-label="Instructions">
					{project && <Instructions project={project} />}
				</section>
				<section id="project-files" className="project-card project-fold" aria-label="Files" data-open={project ? String(folds.has("files")) : undefined}>
					{project &&
						(folder ? (
							<FolderCard project={project} listed={listed} trashed={trashed} open={folds.has("files")} onFold={() => fold("files")} />
						) : (
							<RepoCard project={project} open={folds.has("files")} onFold={() => fold("files")} />
						))}
				</section>
			</div>
			<section id="project-notes" className="project-card project-fold" aria-label="Agent's notes" data-open={project ? String(folds.has("notes")) : undefined}>
				{project && <Notes project={project} all={notesAll} unfolded={folds.has("notes")} onFold={() => fold("notes")} onAll={() => setNotesAll((was) => !was)} />}
			</section>
			{/* A phone's row for the trash; a wide screen has the link at the Files card's foot. */}
			<button type="button" id="project-trash-row" className="project-fold-toggle project-trash-row" hidden={!folder || !trashed || (Array.isArray(trashed) && !trashed.length)} onClick={openProjectTrash}>
				{folder && (
					<>
						<span className="project-fold-name">Recently deleted</span>
						<span className="project-fold-summary">{trashCount}</span>
						<Icon path={NEXT_ICON} />
					</>
				)}
			</button>
		</div>
	);
}

/* ---------- Coding sessions ---------- */

/**
 * Each project's New session not yet confirmed: its task and requestId. A retry of the same task after a failure (its
 * answer lost, say) sends the same requestId, so the server gives back the session it made rather than a second one.
 */
const sessionRequests = new Map<string, { task: string; requestId: string }>();

/** Start a session with the box's task (or none), then show its chat. */
async function startSession(project: Project, task: string): Promise<void> {
	const { id } = project;
	if (local.getState().starting[id]) return;
	local.setState((s) => ({ starting: { ...s.starting, [id]: true } }));
	// The same task tried again keeps its requestId; a changed one is a new start.
	const pending = sessionRequests.get(id);
	const request = pending?.task === task ? pending : { task, requestId: crypto.randomUUID() };
	sessionRequests.set(id, request);
	const hash = projectHash(id);
	try {
		const body = await api<{ session: { conversationId: number } }>(`/projects/${id}/sessions`, { method: "POST", body: JSON.stringify({ task, requestId: request.requestId }) });
		sessionRequests.delete(id);
		local.setState((s) => ({ sessionDrafts: withKey(s.sessionDrafts, id, undefined) }));
		await Promise.all([refetchProjects(), queryClient.fetchQuery({ ...sessionsQuery(id), staleTime: 0 }).catch(() => undefined)]);
		// Its chat, unless the user went elsewhere meanwhile: then it is only listed.
		if (location.hash === hash) location.hash = sessionHash(body.session.conversationId);
	} catch (error) {
		toast("error", `The session didn't start: ${error instanceof Error ? error.message : String(error)}`);
	} finally {
		local.setState((s) => ({ starting: withKey(s.starting, id, undefined) }));
	}
}

/**
 * A GitHub project's coding sessions (docs/coding-sessions.md §6): each a row to its chat, with its branch, PR and when it
 * was last active, then New session: a task box and Start, which opens the new session's chat.
 */
function Sessions({ project, full }: { project: Project; full: Project["sessions"] }) {
	const { id } = project;
	const now = useNow();
	const draft = useLocal((s) => s.sessionDrafts[id] ?? "");
	const starting = useLocal((s) => Boolean(s.starting[id]));
	const sessions = full ?? project.sessions ?? [];
	return (
		<>
			<CardHead title="Coding sessions" />
			{sessions.length ? (
				<ul className="session-list">
					{sessions.map((session) => (
						<li key={session.conversationId}>
							<a className="session-row" href={sessionHash(session.conversationId)}>
								<span className="session-title">{session.title || "Untitled session"}</span>
								{/* The branch and the PR's number are the machine's values, in its mono; the rest in words. */}
								<span className="session-meta">
									<span className="mono">{session.branch}</span>
									{session.pr ? (
										<>
											{" · PR "}
											<span className="mono">#{session.pr}</span>
											{session.prState ? ` ${session.prState}` : ""}
										</>
									) : null}
									{` · ${ago(session.updatedAt, now)}`}
								</span>
							</a>
						</li>
					))}
				</ul>
			) : (
				<p className="project-note">No sessions yet. Each piece of work gets one: its own chat and branch, then its pull request.</p>
			)}
			<div className="session-new">
				<textarea
					className="session-task"
					rows={2}
					placeholder="What should this session do?"
					data-id={id}
					aria-label={`New coding session in ${project.name}`}
					value={draft}
					onChange={(event) => {
						const value = event.currentTarget.value;
						local.setState((s) => ({ sessionDrafts: { ...s.sessionDrafts, [id]: value } }));
					}}
				/>
				<button type="button" className="primary session-start" disabled={starting} onClick={() => void startSession(project, draft)}>
					{starting ? "Starting…" : "Start"}
				</button>
			</div>
		</>
	);
}

/* ---------- Instructions ---------- */

/** The user's instructions, read, with Edit; editing, the field with Save and Cancel. */
function Instructions({ project }: { project: Project }) {
	const { id } = project;
	const saved = project.instructions ?? "";
	const session = useLocal((s) => s.editing[id]);
	const draft = useLocal((s) => s.drafts[id]);
	const field = useRef<HTMLTextAreaElement>(null);
	const focus = useRef(false);
	const limit = useQuery({ ...projectsQuery, select: (projects) => projects.limits.instructions }).data;
	useEffect(() => {
		if (session !== undefined && focus.current) field.current?.focus();
		focus.current = false;
	}, [session]);
	const hint = <p className="project-hint">{project.kind === "github" ? "Sent with every turn of its coding sessions" : "Sent with every turn while the project is open"}</p>;
	if (session === undefined) {
		return (
			<>
				<CardHead title="Instructions">
					{/* Adding is a + (the app's add actions are), editing what is there the word Edit. */}
					{saved ? (
						<TextButton
							aria-label={`Edit the instructions for ${project.name}`}
							onClick={() => {
								focus.current = true;
								startEdit(id);
							}}
						>
							Edit
						</TextButton>
					) : (
						<button
							type="button"
							className="icon-button project-card-add"
							aria-label={`Add instructions for ${project.name}`}
							title="Add instructions"
							onClick={() => {
								focus.current = true;
								startEdit(id);
							}}
						>
							<Icon path={PLUS_ICON} />
						</button>
					)}
				</CardHead>
				{saved ? <p className="project-instructions-text">{saved}</p> : <p className="project-hint">None yet: how the agent should work in this project.</p>}
				{hint}
			</>
		);
	}
	const value = draft ?? saved;
	return (
		<>
			<CardHead title="Instructions" />
			<textarea
				ref={field}
				className="project-instructions"
				id={`project-instructions-${id}`}
				data-id={id}
				rows={5}
				maxLength={limit ?? 4000}
				placeholder="How the agent should work in this project"
				aria-label={`Instructions for ${project.name}`}
				value={value}
				onChange={(event) => {
					// The draft is what the editor holds while it is open, even typed back to the listed text: a Save that ends
					// then compares with it, never with a list refreshed meanwhile.
					const typed = event.currentTarget.value;
					local.setState((s) => ({ drafts: { ...s.drafts, [id]: typed } }));
				}}
				onKeyDown={(event) => event.key === "Escape" && endEdit(id)}
			/>
			<div className="project-edit-actions">
				<ProjectButton
					className="primary project-save"
					// Only Save follows the text saved elsewhere while this is typed.
					disabled={value === saved}
					run={async () => {
						const sent = field.current?.value ?? value;
						// Kept as the draft while it saves (none when the listed text changed under it), so what was sent is known.
						local.setState((s) => ({ drafts: { ...s.drafts, [id]: sent } }));
						await api(`/projects/${id}`, { method: "PUT", body: JSON.stringify({ instructions: sent }) });
						// Typed on while it saved, or Cancel then Edit: that editing is left as it is, its draft kept (Save follows it once listed).
						endSaved(id, session, sent, listedProjects()?.list.find((p) => p.id === id)?.instructions ?? "");
						// Shown as saved now, before the list comes back with it.
						queryClient.setQueryData<Projects>(qk.projects, (was) => was && { ...was, list: was.list.map((p) => (p.id === id ? { ...p, instructions: sent } : p)) });
					}}
				>
					Save
				</ProjectButton>
				<button type="button" onClick={() => endEdit(id)}>
					Cancel
				</button>
			</div>
			{hint}
		</>
	);
}

/* ---------- Files, or the repository ---------- */

const BY: Record<string, string> = { user: "you", agent: "agent", machine: "cloud machine" };

/** A size against a limit: "1 GB", not "1024.0 MB". */
function limitLabel(bytes: number): string {
	return bytes >= 1024 ** 3 ? `${Math.round((bytes / 1024 ** 3) * 10) / 10} GB` : sizeLabel(bytes);
}

/**
 * A file the viewer can show (a picture, video, audio, a PDF, text) opens there; any other downloads. An SVG downloads
 * too: the agent or the machine may have written it, and on a blob URL of the app's own origin, opened as a page
 * ("Open image in new tab"), its scripts would run beside the token.
 */
async function viewProjectFile(id: string, path: string): Promise<void> {
	const name = path.split("/").at(-1) ?? path;
	const type = FILE_TYPES[name.split(".").at(-1)?.toLowerCase() ?? ""] ?? "";
	if (!viewerKind(type) || type === "image/svg+xml") return downloadProjectFile(id, path);
	const blob = await projectFileBlob(id, path);
	openViewer(URL.createObjectURL(blob.slice(0, blob.size, type)), name, type, { revoke: true });
}

/** A folder's files, each to view, download or delete (its ⋯); how much of the folder's room they take; its trash. */
function FolderCard({ project, listed, trashed, open, onFold }: { project: Project; listed: FileListing | undefined; trashed: TrashListing | undefined; open: boolean; onFold: () => void }) {
	const { id } = project;
	const now = useNow();
	const limits = useQuery({ ...projectsQuery, select: (projects) => projects.limits }).data;
	const bytes = listed?.bytes ?? project.bytes ?? 0;
	const count = listed?.files?.length ?? project.files ?? 0;
	const room = limits?.folderBytes ? ` of ${limitLabel(limits.folderBytes)}` : "";
	return (
		<>
			<FoldToggle open={open} title="Files" summary={`${count} · ${sizeLabel(bytes)}`} onToggle={onFold} />
			<CardHead title="Files">
				{/* Adding files is a + (the app's add actions are). */}
				<button type="button" className="icon-button project-card-add" aria-label={`Upload files to ${project.name}`} title="Upload files" onClick={() => pickProjectFiles(id)}>
					<Icon path={PLUS_ICON} />
				</button>
			</CardHead>
			<div className="project-card-body">
				{!listed ? (
					<p className="project-hint">Loading files…</p>
				) : listed.error !== undefined ? (
					<p className="project-hint">Could not list the files: {listed.error}</p>
				) : !listed.files?.length ? (
					<div className="page-empty project-empty">
						<p>Files you upload, and files the agent makes while it works here, are kept in this project.</p>
						<button type="button" className="ghost" onClick={() => pickProjectFiles(id)}>
							Upload files
						</button>
					</div>
				) : (
					<ul className="project-files" aria-label={`Files in ${project.name}`}>
						{listed.files.map((file) => (
							<li key={file.path} className="project-file">
								<span className="project-file-icon">
									<Icon path={FILE_ICON} />
								</span>
								<span className="project-file-text">
									<ProjectButton className="project-file-name" title={`View ${file.path}`} run={() => viewProjectFile(id, file.path).then(() => false)}>
										{file.path}
									</ProjectButton>
									{/* Its size, who wrote it and when: one face for the line, its digits even-width (style.css). */}
									<small className="project-file-meta">{[sizeLabel(file.size), `by ${BY[file.by] ?? file.by}`, file.updatedAt ? ago(file.updatedAt, now) : ""].filter(Boolean).join(" · ")}</small>
								</span>
								<ProjectButton className="icon-button" aria-label={`Download ${file.path}`} title="Download" run={() => downloadProjectFile(id, file.path).then(() => false)}>
									<Icon path={DOWNLOAD_ICON} />
								</ProjectButton>
								<button
									type="button"
									className="icon-button project-file-more"
									aria-label={`More for ${file.path}`}
									aria-haspopup="menu"
									title="Delete"
									onClick={(event) =>
										openMenu(
											<MenuRow
												icon={TRASH_ICON}
												label="Delete…"
												className="danger"
												onClick={() => {
													closeMenu();
													askDeleteFile(project, file.path);
												}}
											/>,
											event.currentTarget.getBoundingClientRect(),
										)
									}
								>
									<Icon path={MORE_ICON} />
								</button>
							</li>
						))}
					</ul>
				)}
				<div className="project-card-foot">
					<span className="">{`${plural(count, "file")} · ${sizeLabel(bytes)}${room}`}</span>
					{/* Only with something to restore (an error listing it too, to say so). */}
					{trashed && !(Array.isArray(trashed) && !trashed.length) && <TextButton onClick={openProjectTrash}>{Array.isArray(trashed) ? `Recently deleted (${trashed.length})` : "Recently deleted"}</TextButton>}
				</div>
			</div>
		</>
	);
}

/** A GitHub project's repo: where its context came from, then its clone's branch and changes and the agent's PRs. */
function RepoCard({ project, open, onFold }: { project: Project; open: boolean; onFold: () => void }) {
	const now = useNow();
	const { data: git } = useQuery(gitQuery);
	const { repo, ghProject } = lastGitFor(project, git);
	const context = project.context;
	const summary = repo ? repoState(repo)[1] : openCount(ghProject?.prs) || "no open PRs";
	return (
		<>
			<FoldToggle open={open} title="Repository" summary={summary} onToggle={onFold} />
			<CardHead title="Repository" />
			<div className="project-card-body">
				<p className="project-note">
					{!context
						? "Context is fetched when its first session starts."
						: context.error
							? `Context could not be read: ${context.error}`
							: `Context: ${context.files?.length ? context.files.join(", ") : "no CLAUDE.md, AGENTS.md or README"} (cached ${ago(context.cachedAt, now)})`}
				</p>
				{repo ? (
					<RepoDetails repo={repo} />
				) : ghProject ? (
					<PullRequestList repo={project.repo ?? ghProject.repo} prs={ghProject.prs} />
				) : (
					<p className="project-note">No machine has a clone of it yet, and the agent has no pull requests in it.</p>
				)}
			</div>
		</>
	);
}

/** The repo and PRs an added GitHub project took in (projectRows), from the bar's last listing. */
function lastGitFor(project: Project, git: Git | undefined): { repo?: Repo; ghProject?: GithubRepo } {
	const listed = queryClient.getQueryData<Projects>(qk.projects)?.list ?? [];
	return rowsOf(listed, git).find((row) => row.project?.id === project.id) ?? {};
}

/* ---------- The agent's notes ---------- */

/** The agent's notes (project_notes), as the chat renders a reply (sanitized markdown), cut with Show all when long. */
function Notes({ project, all, unfolded, onFold, onAll }: { project: Project; all: boolean; unfolded: boolean; onFold: () => void; onAll: () => void }) {
	const { notes } = project;
	const now = useNow();
	const updated = project.notesUpdatedAt ? `updated ${ago(project.notesUpdatedAt, now)}` : "";
	const text = useRef<HTMLDivElement>(null);
	const [cut, setCut] = useState(true);
	// Show all only where something is cut (measured once drawn; a folded card measures when it unfolds).
	useLayoutEffect(() => {
		const el = text.current;
		if (el && !all) setCut(el.scrollHeight > el.clientHeight + 1);
	}, [notes, all, unfolded]);
	return (
		<>
			<FoldToggle open={unfolded} title="Agent's notes" summary={updated ? updated.replace("updated ", "") : notes ? "" : "none yet"} onToggle={onFold} />
			<CardHead title="Agent's notes">
				<span className="project-hint">{updated}</span>
			</CardHead>
			<div className="project-card-body">
				{!notes ? (
					<p className="project-hint">The agent keeps notes here as it works.</p>
				) : (
					<>
						<div ref={text} className={`body project-notes${all ? "" : " clamped"}${!all && cut ? " cut" : ""}`} dangerouslySetInnerHTML={{ __html: notesMarkdown(notes) }}></div>
						<TextButton className="project-notes-more" hidden={!all && !cut} onClick={onAll}>
							{all ? "Show less" : "Show all"}
						</TextButton>
					</>
				)}
			</div>
		</>
	);
}
