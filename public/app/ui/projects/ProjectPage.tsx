/*
 * ---------- An added project's page (#p/<id>), in the chat's place ----------
 * One column. The name is the bar's title (a narrower screen's page heading), Open in chat (a GitHub project's New
 * session) and a ⋯ menu (Upload, Remove) its actions; the page starts with its facts (the repo, open PRs and context files, or a folder's files) and
 * its copy on the cloud machine. A GitHub project then has its coding sessions (a new one's task first), its
 * instructions, the agent's notes and its repository; a folder its instructions, files and notes. On a phone Files or
 * Repository and the notes are rows that unfold in place, and Recently deleted a row of its own. Each refresh of the
 * bar draws it again in place: the scroll stays, and so does an edit in progress.
 */
import { useQuery } from "@tanstack/react-query";
import { type ReactNode, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { instructionsMarkdown, notesMarkdown } from "../../lib/markdown.ts";
import { MEDIA, mediaQuery, useMediaQuery } from "../../lib/media.ts";
import { useNow } from "../../lib/time.ts";
import { toast } from "../../lib/toast.ts";
import { ago, MAIN_CONVERSATION, mainLabel, mainModel, projectHash, sessionHash, sessionModel, sessionModelOptions, sizeLabel } from "../../state.js";
import { goToChat } from "../../store/chat.ts";
import { current } from "../../store/conversation.ts";
import { useApp, useConv, useTab } from "../../store/hooks.ts";
import { api, qk, queryClient } from "../../store/queries.ts";
import { leaveProject, showTab } from "../../store/route.ts";
import { GITHUB_ICON, Icon, StatusIcon } from "../common/Icon.tsx";
import { MarkdownEditor } from "../common/MarkdownEditor.tsx";
import { CLOSE_ICON, MORE_ICON, PENCIL_ICON, PLUS_ICON, REFRESH_ICON, SEND_ICON, VIEW_ICON } from "../common/icons.ts";
import { buildStanding, buildTone, detail, named } from "../settings/Deploys.tsx";
import { deploysQuery } from "../settings/types.ts";
import { CHECK } from "../transcript/text.ts";
import { fitModel, useFitModel } from "../composer/ModelPicker.tsx";
import { closeMenu, MenuRow, MenuSeparator, openMenu, type Rect } from "../common/Menu.tsx";
import { addSessionFiles, clearSessionError, downloadProjectFile, dropSessionFile, endEdit, endSaved, failed, filesQuery, local, plural, projectFileBlob, projectFileUrl, projectPrsQuery, refetchProjects, saveProjectFile, sessionsQuery, startEdit, startSession, trashQuery, type SessionFile, useLocal, withKey } from "./data.ts";
import { type FileListing, type Git, type GithubRepo, gitQuery, listedProjects, type Project, type Projects, projectsQuery, type Repo, type Session, type TrashListing } from "../../store/projects.ts";
import { askDeleteFile, openProjectMenu } from "./menu.tsx";
import { CardHead, DOWNLOAD_ICON, FILE_ICON, FoldToggle, NEXT_ICON, openCount, ProjectButton, prCheckTone, PullRequestList, prStatus, RepoDetails, repoState, rowsOf, SessionPr, TextButton, TRASH_ICON } from "./parts.tsx";
import { ProjectIconPicker } from "./ProjectIconPicker.tsx";
import { PageHead } from "../pages/PageHead.tsx";
import { useMainName } from "../agents/main.ts";
import { pickProjectFiles } from "./ProjectFilesInput.tsx";
import { projectMachines } from "../machines/machines.ts";
import { machineLabel, ownMachines } from "../../state.js";
import { openProjectTrash } from "./ProjectTrashDialog.tsx";
import { openViewer, projectFileType, viewerKind } from "./viewing.ts";
import { InlineFileViewer } from "./InlineFileViewer.tsx";
import { FilesTree } from "./trees.tsx";

/** On a phone: the page's cards unfolded. */
type Fold = "instructions" | "files" | "notes";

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
	const narrow = useMediaQuery(MEDIA.narrow);
	const more = (
		<button type="button" id="project-more" className="icon-button project-head-more" aria-label="More for this project" aria-haspopup="menu" title="Icon, upload, remove" onClick={(event) => openProjectMenu(event.currentTarget)}>
			<Icon path={MORE_ICON} size={20} />
		</button>
	);
	return (
		<section id="project" className="page-view project-page" aria-label={project?.name ?? "Project"} hidden={tab !== "project"} data-kind={project?.kind} ref={panel}>
			{wide ? (
				<>
					<PageHead shown={tab === "project" && !loading} lead={project && <ProjectIconPicker project={project} size={18} />}>
						<OpenButton project={project} />
						{more}
					</PageHead>
					{!loading && <Facts project={project} />}
				</>
			) : (
			<header className="project-head" hidden={loading}>
				<span id="project-icon" className="project-icon">
					{project && <ProjectIconPicker project={project} size={22} />}
				</span>
				<div className="project-title">
					<h1 id="project-name">{project?.name}</h1>
					<Facts project={project} />
				</div>
				<OpenButton project={project} />
				{more}
			</header>
			)}
			{/* Waiting for the list: the page's shape in grey, its words for a screen reader. */}
			<div id="project-status" className="project-loading" hidden={!loading} aria-busy={loading || undefined}>
				<span className="visually-hidden">{loading ? "Loading the project…" : ""}</span>
				<span className="project-skeleton" style={{ width: "46%" }}></span>
				<span className="project-skeleton project-skeleton-field"></span>
				<span className="project-skeleton" style={{ width: "82%" }}></span>
				<span className="project-skeleton" style={{ width: "64%" }}></span>
				<span className="project-skeleton" style={{ width: "74%" }}></span>
			</div>
			{/* Keyed by the project: another one's page starts with its cards folded and its notes cut, as app.js showProject. */}
			<ProjectGrid key={projectShown ?? ""} project={project} hidden={loading} />
			{/* A narrow screen's New session: at the page's foot, where a phone's composer is, the sessions above it. */}
			{narrow && project?.kind === "github" && !loading && (
				<SessionDock>
					<NewSession key={project.id} project={project} docked />
				</SessionDock>
			)}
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

/**
 * What the project is, at the page's top, wrapping rather than cut: a GitHub project's repo, the agent's open PRs (only
 * once a machine has said) and the context files its sessions read; a folder's files and their size. Active machine
 * pills (Mac / Cloud), upload progress or cloud sync status show only while active or in progress; a failed sync shows
 * in red on a line of its own.
 */
function Facts({ project }: { project: Project | undefined }) {
	const uploading = useLocal((s) => (project ? s.uploads[project.id] : undefined));
	const connected = useApp((s) => s.session.connected);
	const runners = useConv((c) => c.runners);
	const { data: git } = useQuery(gitQuery);
	const { data: livePrs } = useQuery({ ...projectPrsQuery(project?.id ?? ""), enabled: project?.kind === "github" });
	const deploys = useDeploysFor(project?.repo);
	if (!project) return <div id="project-facts" className="project-facts"></div>;
	const github = project.kind === "github";
	const { repo, ghProject } = github ? lastGitFor(project, git) : {};
	const known = repo !== undefined || ghProject !== undefined || livePrs !== undefined;
	const prsText =
		livePrs !== undefined
			? livePrs.openCount > 0
				? `${livePrs.openCount}${livePrs.more ? "+" : ""} open PR${livePrs.openCount === 1 && !livePrs.more ? "" : "s"}`
				: "no open PRs"
			: openCount(repo?.prs ?? ghProject?.prs) || (known ? "no open PRs" : "");
	const prs =
		prsText && project.repo ? (
			<a className="project-fact-link" href={`https://github.com/${project.repo}/pulls`} target="_blank" rel="noopener noreferrer">
				{prsText}
			</a>
		) : (
			prsText
		);
	const context = project.context?.files?.length ? `Context: ${project.context.files.join(", ")}` : "";
	// How main's newest Workers Build went, where the server reads this repo's deploys.
	const newest = deploys?.builds?.[0];
	const newestTone = newest ? buildTone(newest.state) : undefined;
	const deploy = newest && newestTone ? (
		<span className={`tag tag-wide tag-surface project-badge${newest.state === "success" ? " project-badge-live" : newest.state === "failed" ? " project-badge-fail" : ""}`}>
			<StatusIcon tone={newestTone} />
			{newest.state === "success" ? "main deployed" : newest.state === "failed" ? "main's deploy failed" : "main deploying"}
		</span>
	) : null;
	// [fact, whether a phone shows it]: a phone leaves the PRs, the context and a folder's files to their rows below.
	const facts: [ReactNode, boolean][] = github
		? [
				[
					<span className="project-repo">
						{/* GitHub's mark, as the sidebar's row for a GitHub project has it. */}
						<Icon path={GITHUB_ICON} />
						{project.repo ? <span className="mono">{project.repo}</span> : "GitHub"}
					</span>,
					true,
				],
				[prs, false],
				[context, false],
			]
		: [
				["Folder", false],
				[`${plural(project.files ?? 0, "file")} · ${sizeLabel(project.bytes ?? 0)}`, false],
			];
	const machine = project.machine;
	// The machine GET /git read, and with several machines the others awake with a clone of this repo too.
	const { local: localRunner, elsewhere } = projectMachines(project.repo, git, runners, connected);
	const onLocal = Boolean(repo && git?.machine && git.machine !== "cloud" && localRunner);
	// The machine GET /git read, by the name the user gave it (with several machines), else as before.
	const localName = git?.name ?? (localRunner?.runnerId === "mac" ? "Mac" : (localRunner?.hostname ?? "local computer"));
	const onCloud = machine?.state === "ready";
	const syncing = !uploading && machine?.state === "syncing";
	const failed = !uploading && machine?.state === "failed";
	const hasBadges = Boolean(deploy || onLocal || elsewhere.length || onCloud || syncing || uploading);
	return (
		<div id="project-facts" className="project-facts">
			<div className="project-facts-line">
				{facts
					.filter(([fact]) => Boolean(fact))
					.map(([fact, phone], at) => (
						<span key={at} className="project-fact" data-phone={phone ? undefined : "hidden"}>
							{fact}
						</span>
					))}
				{hasBadges && (
					<span className="project-badges" aria-live={uploading ? "off" : "polite"}>
						{deploy}
						{onLocal && (
							<span className="tag tag-wide tag-surface project-badge project-badge-live" title={`${repo!.path} on ${git?.machine ?? localName}`}>
								<span className="project-badge-dot" aria-hidden="true" />
								Active on {localName}
							</span>
						)}
						{elsewhere.map(({ runnerId, name }) => (
							<span key={runnerId} className="tag tag-wide tag-surface project-badge project-badge-live" title={`A clone of ${project.repo} on ${name}`}>
								<span className="project-badge-dot" aria-hidden="true" />
								Active on {name}
							</span>
						))}
						{onCloud && (
							<span className="tag tag-wide tag-surface project-badge project-badge-live" title={`On the cloud machine at ${project.path}`}>
								<span className="project-badge-dot" aria-hidden="true" />
								Active on Cloud
							</span>
						)}
						{syncing && <span className="tag tag-wide tag-surface project-badge">Syncing to cloud…</span>}
						{uploading && <span className="tag tag-wide tag-surface project-badge">{uploading}</span>}
					</span>
				)}
			</div>
			{failed && (
				<p className="project-facts-line project-machine failed" aria-live="polite">
					{`Sync to the cloud machine failed: ${machine?.error ?? "unknown error"}`}
				</p>
			)}
		</div>
	);
}

/**
 * Open in chat: closed, one outlined button opens it; open, the state as a check and words in ink ("Open in Main's chat":
 * a state of the chat, so no status dot, and plainly not a button) and a Close button of its own beside it. A folder's
 * only (src/projects: it opens in the main chat); a GitHub project has New session in its place.
 */
function OpenButton({ project }: { project: Project | undefined }) {
	// A GitHub project's work goes into coding sessions, not Main's chat: its button starts one instead.
	if (project?.kind === "github") return <NewSessionButton project={project} />;
	const open = project?.open ?? false;
	const run = () => (project ? api(`/projects/${project.id}/${project.open ? "close" : "open"}`, { method: "POST" }) : Promise.resolve(false));
	// Open goes to Main's chat, where the project now is: the button's word is where it takes you.
	const openThere = async () => {
		const done = await run();
		if (current().focusId !== MAIN_CONVERSATION) goToChat(MAIN_CONVERSATION);
		else showTab("agent");
		return done;
	};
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
		<ProjectButton id="project-open" className="primary project-open-button" hidden={hidden} title={project ? `Work in ${project.name} in the chat` : undefined} aria-label={project ? `Open ${project.name} in chat` : undefined} run={openThere}>
			Open in chat
		</ProjectButton>
	);
}

/**
 * A GitHub project's header action (a computer's bar only: on a phone the Coding sessions card's box is right under the
 * head). It starts a new session with the box's task, or none, as the box's arrow does, and opens its chat. It never
 * resumes one: a session is one branch, and the list's rows resume theirs. A failure is a notice, since the box (where
 * the arrow's failure is said) may be scrolled away.
 */
function NewSessionButton({ project }: { project: Project }) {
	const wide = useMediaQuery(MEDIA.wide);
	const starting = useLocal((s) => Boolean(s.starting[project.id]));
	// The task's files still going up: it waits for them, as the box's arrow does.
	const attaching = useLocal((s) => Boolean(s.sessionAttaching[project.id]));
	const start = async () => {
		const why = await startSession(project, local.getState().sessionDrafts[project.id] ?? "");
		// Off the page, startSession said it already.
		if (why && location.hash === projectHash(project.id)) toast("error", `The session didn't start: ${why}`);
	};
	return (
		<button type="button" id="project-open" className="primary project-open-button" hidden={!wide} title={`Start a coding session in ${project.name}`} aria-label={starting ? "Starting the session…" : `New coding session in ${project.name}`} disabled={starting || attaching} aria-busy={starting || undefined} onClick={() => void start()}>
			{starting ? "Starting…" : "New session"}
		</button>
	);
}

function ProjectGrid({ project, hidden }: { project: Project | undefined; hidden: boolean }) {
	const [folds, setFolds] = useState<ReadonlySet<Fold>>(() => new Set());
	/** Its notes show in full (on this visit to the page). */
	const [notesAll, setNotesAll] = useState(false);
	/** The notes are being edited: their card stays open on a phone, as the instructions' does. */
	const [editingNotes, setEditingNotes] = useState(false);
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
	const sessionsList = useQuery({ ...sessionsQuery(id), enabled: github });
	const trashCount = Array.isArray(trashed) ? String(trashed.length) : "";
	const editingInstructions = useLocal((s) => s.editing[id] !== undefined);
	const files = (
		<section id="project-files" className="project-card project-fold" aria-label={folder ? "Files" : "Repository"} data-open={project ? String(folds.has("files")) : undefined}>
			{project &&
				(folder ? (
					<FolderCard project={project} listed={listed} trashed={trashed} open={folds.has("files")} onFold={() => fold("files")} />
				) : (
					<RepoCard project={project} open={folds.has("files")} onFold={() => fold("files")} />
				))}
		</section>
	);
	return (
		<div id="project-grid" className="project-grid" hidden={hidden}>
			<div className="project-col">
				{/* A GitHub project's coding sessions and New session (docs/coding-sessions.md §6); hidden for a folder. */}
				<section id="project-sessions" className="project-card" aria-label="Coding sessions" hidden={!github}>
					{project && github && <Sessions project={project} full={sessionsList.data} failed={sessionsList.isError} retry={() => void sessionsList.refetch()} />}
				</section>
				<section id="project-instructions" className="project-card project-fold" aria-label="Instructions" data-open={project ? String(folds.has("instructions") || editingInstructions) : undefined}>
					{project && <Instructions project={project} unfolded={folds.has("instructions")} onFold={() => fold("instructions")} />}
				</section>
				{project && github && (
					<section id="project-local-folder" className="project-card" aria-label="Local folder">
						<LocalFolder project={project} />
					</section>
				)}
				{/* A folder's files are its work: in the main column. */}
				{!github && files}
				{/* The agent's notes with the work they are about, at the reading measure (a rail's 300px made them long). */}
				<section id="project-notes" className="project-card project-fold" aria-label="Agent's notes" data-open={project ? String(folds.has("notes") || editingNotes) : undefined}>
					{project && <Notes project={project} all={notesAll} unfolded={folds.has("notes")} onFold={() => fold("notes")} onAll={() => setNotesAll((was) => !was)} onEditing={setEditingNotes} />}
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
			{/* Beside the work where the page is wide (CSS: one column narrower, in the order the page sets): a GitHub
			    project's repository. A folder has no rail. */}
			{github && <div className="project-col project-side">{files}</div>}
		</div>
	);
}

/* ---------- Coding sessions ---------- */

/**
 * The model a project's new sessions start on: a quiet pill in the task box before Start, as the chat's picker sits
 * before Send. Unlike that picker it only holds the pick (the project's, in `local`, which data.ts startSession reads): a
 * `configure` from here would change whichever chat was last shown. Untouched it shows Main's model, the one the server
 * starts a session on when none is sent; a stored pick no longer offered shows (and is sent) as that too. Hidden while
 * there is nothing else to pick (the models not listed yet).
 */
function SessionModel({ project }: { project: Project }) {
	const { id } = project;
	const choices = useConv((c) => c.choices);
	const main = useConv((c) => mainModel(c.summaries));
	const name = useMainName();
	const stored = useLocal((s) => s.sessionModels[id]);
	const ref = useRef<HTMLSelectElement>(null);
	const options = useMemo(() => sessionModelOptions(choices, main, name), [choices, main, name]);
	const value = sessionModel(stored, choices, main);
	// Sized to the option shown (a select is as wide as its longest): the task keeps the room.
	useLayoutEffect(() => fitModel(ref.current), [value, options]);
	useFitModel(ref);
	return (
		<label className="model session-model" hidden={options.length < 2} title={options.find((option) => option.value === value)?.title ?? ""}>
			<select
				aria-label={`Model for a new coding session in ${project.name}`}
				ref={ref}
				value={value}
				onChange={(event) => {
					const picked = event.currentTarget.value;
					local.setState((s) => ({ sessionModels: withKey(s.sessionModels, id, picked || undefined) }));
				}}
			>
				{options.map((option) => (
					<option key={option.value} value={option.value} title={option.title}>
						{option.label}
					</option>
				))}
			</select>
		</label>
	);
}

/**
 * A GitHub project's coding sessions (docs/coding-sessions.md §6): each a row to its chat, with its branch, PR and when it
 * was last active, then New session: a task box with the model and Start, which opens the new session's chat.
 */
/** Sessions shown before Show all (fewer on a phone): the ones still open first, then the rest, each newest first. */
const SESSIONS_SHOWN = 8;
const SESSIONS_SHOWN_PHONE = 5;

/** No files added to a task: one list, so the card isn't drawn again for a new empty one. */
const NO_FILES: readonly SessionFile[] = [];

/** Whether a session's work is done with: its PR merged or closed. */
const settled = (session: Session) => session.prState === "merged" || session.prState === "closed";

/** Sessions in the list's order: the ones still open first, then the rest, each newest first (as listed). */
const orderSessions = (sessions: readonly Session[]) => [...sessions.filter((each) => !settled(each)), ...sessions.filter(settled)];

/**
 * The foot of a narrow project page, holding New session. Its height is the page's `--session-dock`, which the page
 * keeps clear at its foot when it scrolls something into view (a control focused by Tab is not left under the dock).
 */
function SessionDock({ children }: { children: ReactNode }) {
	const ref = useRef<HTMLDivElement>(null);
	useLayoutEffect(() => {
		const dock = ref.current;
		const page = dock?.parentElement;
		if (!dock || !page) return;
		const measure = () => page.style.setProperty("--session-dock", `${Math.ceil(dock.getBoundingClientRect().height)}px`);
		measure();
		const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(measure);
		observer?.observe(dock);
		return () => {
			observer?.disconnect();
			page.style.removeProperty("--session-dock");
		};
	}, []);
	return (
		<div className="session-dock" ref={ref}>
			{children}
		</div>
	);
}

/**
 * A new session's task box: the task (one line that grows; Enter starts it on a computer, Shift+Enter is a new line, and
 * an empty task is allowed), + for its files (shown over it until it starts), the model and Start. In the Coding
 * sessions card on a wide screen; on a narrow one (`docked`) at the foot of the page, where a phone's composer is,
 * with the list above it. What is typed, picked and attached is the project's (data.ts `local`), so it is the same
 * box wherever it is drawn.
 */
function NewSession({ project, docked = false }: { project: Project; docked?: boolean }) {
	const phone = useMediaQuery(MEDIA.phone);
	const { id } = project;
	const draft = useLocal((s) => s.sessionDrafts[id] ?? "");
	const starting = useLocal((s) => Boolean(s.starting[id]));
	const files = useLocal((s) => s.sessionFiles[id]) ?? NO_FILES;
	const attaching = useLocal((s) => Boolean(s.sessionAttaching[id]));
	const picker = useRef<HTMLInputElement>(null);
	// Why the last start failed: the project's (data.ts), so it outlives this box being drawn in the other place.
	const error = useLocal((s) => s.sessionErrors[id]);
	// Docked, the task has the box's first line and + comes after it, as the stylesheet lays a narrow one out.
	const narrow = docked;
	const start = async () => {
		await startSession(project, draft);
	};
	const addButton = (
		<button type="button" className="round add session-add" aria-label={attaching ? "Adding the files…" : `Add files to the task`} title={attaching ? "Adding…" : "Add photos or files"} disabled={starting || attaching} aria-busy={attaching || undefined} onClick={() => picker.current?.click()}>
			<Icon path={PLUS_ICON} size={20} />
		</button>
	);
	return (
		<>
			<div className="session-new">
				{/* The files going with the task (the composer's tray): a picture as it looks, any other file by its name. */}
				<div className="tray session-tray" hidden={files.length === 0}>
					{files.map((item) => (
						<figure key={item.key} className={item.photo ? undefined : "file-chip"}>
							{item.photo ? <img src={item.photo.url} alt={item.name} title={item.name} /> : <span>{`${item.name} · ${sizeLabel(item.file?.size ?? 0)}`}</span>}
							<button type="button" title="Remove" aria-label={`Remove ${item.name}`} disabled={starting} onClick={() => dropSessionFile(id, item.key)}>
								<Icon path={CLOSE_ICON} size={12} />
							</button>
						</figure>
					))}
				</div>
				<input
					type="file"
					className="attach-input"
					multiple
					hidden
					ref={picker}
					onChange={(event) => {
						// Taken, and the input emptied so the same file can be picked again.
						const chosen = [...(event.currentTarget.files ?? [])];
						event.currentTarget.value = "";
						if (error) clearSessionError(id);
						void addSessionFiles(id, chosen);
					}}
				/>
				{/* In the order they are seen, so Tab goes that way too: before the task on a wide screen; on a narrow one, where the
				    task has the box's first line, after it, with the model and Start. */}
				{!narrow && addButton}
				<textarea
					className="session-task"
					rows={1}
					placeholder="Describe a task (optional)"
					data-id={id}
					aria-label={`New coding session in ${project.name}: its task, optional`}
					aria-describedby={error ? `session-error-${id}` : undefined}
					enterKeyHint={phone ? undefined : "go"}
					value={draft}
					onChange={(event) => {
						const value = event.currentTarget.value;
						local.setState((s) => ({ sessionDrafts: { ...s.sessionDrafts, [id]: value } }));
						if (error) clearSessionError(id);
					}}
					onKeyDown={(event) => {
						// As the chat's composer: on a computer Enter starts and Shift+Enter is a new line; on a phone (no Shift) Enter is
						// a new line and the arrow starts. Never while a word is composed (Safari's confirming Enter has keyCode 229 and
						// isComposing false), and never an empty task by Enter: a stray key would make a branch and a chat (files alone
					// are a task).
						if (event.key !== "Enter" || event.shiftKey || phone) return;
						if (event.nativeEvent.isComposing || event.keyCode === 229) return;
						event.preventDefault();
						if (!starting && !attaching && (draft.trim() !== "" || files.length > 0)) void start();
					}}
				/>
				{narrow && addButton}
				<SessionModel project={project} />
				{/* Inside the field, as the chat's Send is: a round button with its arrow. */}
				<button type="button" className="round primary session-start" aria-label={starting ? "Starting the session…" : "Start the session"} title={starting ? "Starting…" : attaching ? "Adding the files…" : "Start a session"} disabled={starting || attaching} aria-busy={starting || undefined} onClick={() => void start()}>
					<Icon path={SEND_ICON} size={20} />
				</button>
			</div>
			{error && (
				<p id={`session-error-${id}`} className="project-error" role="alert">
					The session didn't start: {error}
				</p>
			)}
		</>
	);
}
/**
 * A GitHub project's coding sessions: on a wide screen a new one's task first (NewSession; a narrow one has it at the
 * page's foot), then a row each to its chat. On a wide screen the row is one line: its title, its PR and how long ago;
 * on a narrow one two, the title over a line of its PR, what that waits on and how long ago. A session's branch is said with its title (the row's tooltip and name), and shown only for an
 * untitled one, where the title can't tell it apart: under its title on a computer, in its place on a phone (without
 * the pi/ every one has). The PR, a link of its own, names itself; the row's name leaves it out.
 */
function Sessions({ project, full, failed, retry }: { project: Project; full: Project["sessions"]; failed: boolean; retry: () => void }) {
	const phone = useMediaQuery(MEDIA.phone);
	const { id } = project;
	const now = useNow();
	const [all, setAll] = useState(false);
	const twoPanes = useMediaQuery(MEDIA.twoPanes);
	const limit = twoPanes ? SESSIONS_SHOWN : SESSIONS_SHOWN_PHONE;
	// Narrow (max-width: 719px, the stylesheet's own words): the task box is at the page's foot, not in this card.
	const narrow = useMediaQuery(MEDIA.narrow);
	// The agent's PRs as GET /git last listed them: an open one's checks and review, said on its session's row.
	const { data: git } = useQuery(gitQuery);
	const { repo: clone, ghProject } = lastGitFor(project, git);
	const prs = clone?.prs ?? ghProject?.prs ?? [];
	const sessions = full ?? project.sessions ?? [];
	const ordered = orderSessions(sessions);
	const shown = all ? ordered : ordered.slice(0, limit);
	return (
		<>
			<CardHead title="Coding sessions" count={sessions.length ? String(sessions.length) : undefined} />
			{!narrow && <NewSession project={project} />}
			{sessions.length ? (
				<ul className="session-list" aria-label={`Coding sessions in ${project.name}`}>
					{shown.map((session) => {
						const title = session.title || "Untitled session";
						// An untitled one's branch, where the title can't tell it apart: under its title (a phone's row: in its place).
						const branchUnder = !session.title;
						const when = ago(session.updatedAt, now);
						// What its open PR waits on ("checks passed", "changes requested"); nothing for a merged or closed one, whose
						// state the PR's link says, or an open one with nothing to report yet.
						const listed = session.pr ? prs.find((pr) => pr.number === session.pr) : undefined;
						const [tone, checks] = listed?.state === "open" ? prStatus(listed) : [];
						const status = checks && checks !== "open" ? checks : "";
						const check = tone ? prCheckTone(tone) : undefined;
						return (
							<li key={session.conversationId} className="session-item">
								{/* The row opens the session's chat; its PR is a link of its own over it, to GitHub (not inside it: a link
								    can't hold another). The row keeps the PR's place, so its title and age line up either way. */}
								<a
									className="session-row"
									href={sessionHash(session.conversationId)}
									title={`${title}: ${session.branch}${session.pr ? `, PR #${session.pr}${session.prState ? ` ${session.prState}` : ""}` : ""}`}
									aria-label={`${title}, branch ${session.branch}${session.pr ? (status ? `, ${status}` : "") : ", no PR yet"}, ${when}`}
								>
									<span className="session-text">
										{/* An untitled one: on a narrow screen, with no line for it under the title, its branch is its title. */}
										<span className="session-title">
											{session.title ? (
												title
											) : (
												<>
													<span className="session-untitled">{title}</span>
													{/* Every session's branch starts pi/: a phone's one line keeps its room for the rest. */}
													<span className="session-title-branch mono">{session.branch.replace(/^pi\//, "")}</span>
												</>
											)}
										</span>
										{branchUnder && <span className="session-branch mono">{session.branch}</span>}
									</span>
									{/* A wide list's own column (CSS hides it narrower): what the open PR waits on. */}
									<span className={`session-checks pr-${tone ?? "done"}`}>
										{status && (
											<>
												{check && <StatusIcon tone={check} />}
												<span className="pr-state">{status}</span>
											</>
										)}
									</span>
									<span className="session-when">{when}</span>
								</a>
								<SessionPr repo={project.repo} pr={session.pr} state={session.prState} />
							</li>
						);
					})}
				</ul>
			) : full !== undefined ? (
				<p className="project-hint">No sessions yet. Each piece of work gets one: its own chat and branch, then its pull request.</p>
			) : !failed ? (
				<p className="project-hint">Listing the sessions…</p>
			) : null}
			{ordered.length > limit && (
				<TextButton className="session-more" aria-expanded={all} onClick={() => setAll((was) => !was)}>
					{all ? "Show fewer" : "Show all"}
				</TextButton>
			)}
			{/* The full list failed: only /projects' latest ones stand in, or (a failed refresh) the list as last loaded. */}
			{failed && (
				<p className="project-hint session-list-error">
					{full !== undefined ? "Couldn't refresh the sessions: this is the list as last loaded. " : sessions.length ? `Couldn't list every session, so these are the latest ${sessions.length}. ` : "Couldn't list the sessions. "}
					<TextButton onClick={retry}>Retry</TextButton>
				</p>
			)}
		</>
	);
}

/* ---------- Instructions ---------- */

/**
 * The user's instructions, read, with Edit; editing, the field with Save and Cancel. On a phone a row that unfolds in
 * place, as Files and the notes are (`unfolded`), saying whether there are any; editing keeps it open.
 */
function Instructions({ project, unfolded, onFold }: { project: Project; unfolded: boolean; onFold: () => void }) {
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
	const toggle = <FoldToggle open={unfolded || session !== undefined} disabled={session !== undefined} title="Instructions" summary={saved ? "" : "none yet"} controls="project-instructions-body" onToggle={onFold} />;
	if (session === undefined) {
		return (
			<>
				{toggle}
				<CardHead title="Instructions">
					{saved ? (
						<TextButton
							className="action-pill"
							aria-label={`Edit the instructions for ${project.name}`}
							onClick={() => {
								focus.current = true;
								startEdit(id);
							}}
						>
							<Icon path={PENCIL_ICON} />
							Edit
						</TextButton>
					) : (
						<button
							type="button"
							className="action-pill project-card-add"
							aria-label={`Add instructions for ${project.name}`}
							title="Add instructions"
							onClick={() => {
								focus.current = true;
								startEdit(id);
							}}
						>
							<Icon path={PLUS_ICON} className="icon icon-plus" />
							Add
						</button>
					)}
				</CardHead>
				<div className="project-card-body" id="project-instructions-body">
					{saved ? <div className="body project-instructions-text" dangerouslySetInnerHTML={{ __html: instructionsMarkdown(saved) }}></div> : <p className="project-hint">None yet: how the agent should work in this project.</p>}
					{hint}
					{/* On a phone the row's head is the toggle: its Add or Edit is here, under what it changes. */}
					<TextButton
						className="action-pill project-phone-edit"
						onClick={() => {
							focus.current = true;
							startEdit(id);
						}}
					>
						<Icon path={saved ? PENCIL_ICON : PLUS_ICON} />
						{saved ? "Edit" : "Add instructions"}
					</TextButton>
				</div>
			</>
		);
	}
	const value = draft ?? saved;
	const dirty = value !== saved;
	const saveInstructions = async () => {
		const sent = field.current?.value ?? value;
		// Kept as the draft while it saves (none when the listed text changed under it), so what was sent is known.
		local.setState((s) => ({ drafts: { ...s.drafts, [id]: sent } }));
		await api(`/projects/${id}`, { method: "PUT", body: JSON.stringify({ instructions: sent }) });
		// Typed on while it saved, or Cancel then Edit: that editing is left as it is, its draft kept (Save follows it once listed).
		endSaved(id, session, sent, listedProjects()?.list.find((p) => p.id === id)?.instructions ?? "");
		// Shown as saved now, before the list comes back with it.
		queryClient.setQueryData<Projects>(qk.projects, (was) => was && { ...was, list: was.list.map((p) => (p.id === id ? { ...p, instructions: sent } : p)) });
	};
	return (
		<>
			{toggle}
			<CardHead title="Instructions">
				<span className="project-card-actions">
					{dirty && <span className="viewer-dirty">Unsaved</span>}
					<button type="button" className="action-pill" onClick={() => endEdit(id)}>
						Cancel
					</button>
					<ProjectButton className="primary project-save" disabled={!dirty} run={saveInstructions}>
						Save
					</ProjectButton>
				</span>
			</CardHead>
			<div className="project-card-body" id="project-instructions-body">
				<MarkdownEditor
					ref={field}
					className="project-instructions"
					render={instructionsMarkdown}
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
					onKeyDown={(event) => {
						if (event.key === "Escape") endEdit(id);
						if (dirty && (event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "s") {
							event.preventDefault();
							void saveInstructions().catch(failed);
						}
					}}
				/>
				<div className="project-edit-actions project-phone-edit">
					<ProjectButton className="primary project-save" disabled={!dirty} run={saveInstructions}>
						Save
					</ProjectButton>
					<button type="button" className="ghost" onClick={() => endEdit(id)}>
						Cancel
					</button>
				</div>
				{hint}
			</div>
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
	const type = projectFileType(path) ?? "";
	const kind = viewerKind(type);
	if (!kind) return downloadProjectFile(id, path);
	const blob = await projectFileBlob(id, path);
	openViewer(URL.createObjectURL(blob.slice(0, blob.size, type)), name, type, {
		revoke: true,
		onSave: kind === "text" ? (content) => saveProjectFile(id, path, content) : undefined,
	});
}

/** Whether a project file can be previewed/edited inline (or in #viewer); known binaries download directly. */
function isViewableProjectFile(path: string): boolean {
	const type = projectFileType(path);
	return Boolean(type && viewerKind(type));
}

/** A file's ⋯ in a folder's tree: view it inline, download it, delete it. */
function openFileMenu(project: Project, path: string, at: Rect, onOpen: (path: string) => void): void {
	const act = (run: () => Promise<void> | void) => () => {
		closeMenu();
		void Promise.resolve(run()).catch(failed);
	};
	openMenu(
		<>
			<MenuRow icon={VIEW_ICON} label="View" onClick={act(() => onOpen(path))} />
			<MenuRow icon={DOWNLOAD_ICON} label="Download" onClick={act(() => downloadProjectFile(project.id, path))} />
			<MenuSeparator />
			<MenuRow icon={TRASH_ICON} label="Delete…" className="danger" onClick={act(() => askDeleteFile(project, path))} />
		</>,
		at,
	);
}

/** A folder's files as a tree, opening files inline right inside the card; how much of the folder's room they take; its trash. */
function FolderCard({ project, listed, trashed, open, onFold }: { project: Project; listed: FileListing | undefined; trashed: TrashListing | undefined; open: boolean; onFold: () => void }) {
	const { id } = project;
	const now = useNow();
	const limits = useQuery({ ...projectsQuery, select: (projects) => projects.limits }).data;
	const bytes = listed?.bytes ?? project.bytes ?? 0;
	const count = listed?.files?.length ?? project.files ?? 0;
	const room = limits?.folderBytes ? ` of ${limitLabel(limits.folderBytes)}` : "";
	// Who wrote each file only where there is room for it beside the name (not on a phone).
	const roomy = useMediaQuery(MEDIA.twoPanes);
	const [openPath, setOpenPath] = useState<string | undefined>(undefined);
	const dirtyRef = useRef(false);

	// Close the inline pane if the open file was deleted.
	useEffect(() => {
		if (openPath && listed?.files && !listed.files.some((file) => file.path === openPath)) {
			setOpenPath(undefined);
		}
	}, [openPath, listed?.files]);

	const openInline = (path: string) => {
		if (!isViewableProjectFile(path)) {
			void downloadProjectFile(id, path).catch(failed);
			return;
		}
		if (openPath === path) return;
		if (openPath && dirtyRef.current && !window.confirm("Discard unsaved changes?")) return;
		setOpenPath(path);
	};

	return (
		<>
			<FoldToggle open={open} title="Files" summary={`${count} · ${sizeLabel(bytes)}`} controls="project-files-body" onToggle={onFold} />
			<CardHead title="Files">
				<button type="button" className="action-pill project-card-add" aria-label={`Upload files to ${project.name}`} title="Upload files" onClick={() => pickProjectFiles(id)}>
					<Icon path={PLUS_ICON} />
					Upload
				</button>
			</CardHead>
			<div className="project-card-body" id="project-files-body">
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
					<>
						<FilesTree
							files={listed.files.map((file) => ({ path: file.path, meta: [sizeLabel(file.size), roomy ? `by ${BY[file.by] ?? file.by}` : "", file.updatedAt ? ago(file.updatedAt, now) : ""].filter(Boolean).join(" · ") }))}
							selected={openPath}
							onOpen={openInline}
							onMenu={(path, at) => openFileMenu(project, path, at, openInline)}
						/>
						{openPath && (
							<InlineFileViewer
								projectId={id}
								path={openPath}
								onClose={() => setOpenPath(undefined)}
								onExpand={() => {
									const target = openPath;
									setOpenPath(undefined);
									void viewProjectFile(id, target).catch(failed);
								}}
								onDirtyChange={(dirty) => {
									dirtyRef.current = dirty;
								}}
							/>
						)}
					</>
				)}
				<div className="project-card-foot">
					<span>{`${plural(count, "file")} · ${sizeLabel(bytes)}${room}`}</span>
					{/* Only with something to restore (an error listing it too, to say so). */}
					{trashed && !(Array.isArray(trashed) && !trashed.length) && <TextButton onClick={openProjectTrash}>{Array.isArray(trashed) ? `Recently deleted (${trashed.length})` : "Recently deleted"}</TextButton>}
				</div>
			</div>
		</>
	);
}

/** A GitHub project's repo: where its context came from, then its clone's branch and changes and the repo's PRs. */
export function RepoCard({ project, open, onFold }: { project: Project; open: boolean; onFold: () => void }) {
	const now = useNow();
	const { data: git } = useQuery(gitQuery);
	const { data: livePrs } = useQuery({ ...projectPrsQuery(project.id), enabled: project.kind === "github" });
	const { repo, ghProject } = lastGitFor(project, git);
	const context = project.context;
	const prs = livePrs?.prs ?? repo?.prs ?? ghProject?.prs;
	const openTotal = livePrs !== undefined ? livePrs.openCount : undefined;
	const openSummary =
		openTotal !== undefined
			? openTotal > 0
				? `${openTotal}${livePrs?.more ? "+" : ""} open PR${openTotal === 1 && !livePrs?.more ? "" : "s"}`
				: "no open PRs"
			: openCount(prs) || "no open PRs";
	const summary = repo ? repoState(repo)[1] : openSummary;
	// The PRs the coding sessions' rows show before Show all (the rail lists the others, where those rows say their state):
	// the same list and order the Sessions card draws, at a computer's count (the rail is a computer's only).
	const listed = useQuery({ ...sessionsQuery(project.id), enabled: false }).data ?? project.sessions ?? [];
	const sessionPrs = new Set(orderSessions(listed).slice(0, SESSIONS_SHOWN).flatMap((session) => (session.pr ? [session.pr] : [])));
	// Cloned only on another machine: the card lists it there, and doesn't say no machine has it.
	const others = project.repo ? otherClonesOf(project.repo, git) : [];
	return (
		<>
			<FoldToggle open={open} title="Repository" summary={summary} controls="project-files-body" onToggle={onFold} />
			<CardHead title="Repository" />
			<div className="project-card-body" id="project-files-body">
				<p className="repo-meta-row">
					<Icon path={FILE_ICON} />
					<span>
						{!context
							? "Context is fetched when its first session starts."
							: context.error
								? `Context could not be read: ${context.error}`
								: `Context: ${context.files?.length ? context.files.join(", ") : "no CLAUDE.md, AGENTS.md or README"} · cached ${ago(context.cachedAt, now)}`}
					</span>
				</p>
				{repo ? (
					<RepoDetails repo={repo} machine={git?.machine} machineName={git?.name} prs={prs} sessionPrs={sessionPrs} openTotal={openTotal} openMore={livePrs?.more} inCard />
				) : prs && prs.length > 0 ? (
					<PullRequestList repo={project.repo ?? ghProject?.repo ?? ""} prs={prs} sessionPrs={sessionPrs} openTotal={openTotal} openMore={livePrs?.more} />
				) : others.length > 0 ? null : (
					<p className="project-note">No machine has a clone of it yet, and there are no open pull requests.</p>
				)}
				<OtherCheckouts repo={project.repo} others={others} />
				<ProjectDeploys repo={project.repo} />
			</div>
		</>
	);
}

/**
 * The clones of a repo on the user's other machines that are awake (GET /git's `others`, with several machines): a
 * coding session's checkout may be on any of them. Each with its machine, branch and how many files changed.
 */
function otherClonesOf(repo: string, git: Git | undefined): { name: string; runnerId: string; clone: Repo }[] {
	return (git?.others ?? []).flatMap((other) => other.repos.filter((clone) => clone.github === repo).map((clone) => ({ name: other.name, runnerId: other.runnerId, clone })));
}

function OtherCheckouts({ repo, others }: { repo: string | undefined; others: { name: string; runnerId: string; clone: Repo }[] }) {
	if (!others.length) return null;
	return (
		<div className="repo-elsewhere">
			<h3>On your other machines</h3>
			<ul aria-label={`Clones of ${repo} on other machines`}>
				{others.map(({ name, runnerId, clone }) => (
					<li key={`${runnerId}:${clone.path}`} className="repo-meta-row">
						<span className="repo-where-path mono" title={`${clone.path} on ${name}`}>
							{name} · {clone.path}
						</span>
						<span className="mono">{clone.branch ?? "detached"}</span>
						<span>{repoState(clone)[1]}</span>
					</li>
				))}
			</ul>
		</div>
	);
}

/** Builds a project's Deploys list shows: the newest, the live one, then the next ones. */
const DEPLOYS_SHOWN = 3;

/** GET /deploys, when its repo is this project's (pi-term's own: the one repo whose Workers Builds the server reads). */
function useDeploysFor(repo: string | undefined) {
	// Asked afresh each time the page shows (staleTime 30s), and every 15s while the deploys settle (deploysQuery).
	const { data } = useQuery({ ...deploysQuery(repo !== undefined), staleTime: 30_000 });
	return data?.configured === true && data.repo !== undefined && data.repo === repo && data.builds?.length ? data : undefined;
}

/**
 * The repo's deploys, when the server reads them (Settings' Deployment, the same answer): main's newest commits, each
 * with its Workers Build's state as a coloured mark and in words, the live one tagged; each a link to its build.
 */
function ProjectDeploys({ repo }: { repo: string | undefined }) {
	const status = useDeploysFor(repo);
	if (!status) return null;
	const builds = status.builds ?? [];
	const live = status.live?.sha;
	const shown = [...builds.slice(0, 1), ...builds.slice(1).filter((build) => build.sha === live), ...builds.slice(1).filter((build) => build.sha !== live)].slice(0, DEPLOYS_SHOWN);
	return (
		<div className="project-deploys">
			<h3>Deploys</h3>
			<ul aria-label={`Deploys of ${repo}`}>
				{shown.map((build) => {
					const { tone, words } = buildStanding(build, status);
					return (
						<li key={build.sha}>
							<a className="project-deploy" href={build.url} target="_blank" rel="noopener noreferrer" title={`${named(build)}: ${words}`}>
								{tone ? <StatusIcon tone={tone} /> : <span className="check-icon" aria-hidden="true"></span>}
								<span className="project-deploy-text">
									<span>
										{named(build)}
										{/* "live" where the Worker said which version it runs; else the newest that succeeded, said as that. */}
										{build.sha === live && <span className="project-deploy-live">{status.guessed ? "latest success" : "live"}</span>}
									</span>
									<small>
										{words} · {detail(build)}
									</small>
								</span>
							</a>
						</li>
					);
				})}
			</ul>
		</div>
	);
}

/** The repo and PRs an added GitHub project took in (projectRows), from the bar's last listing. */
function lastGitFor(project: Project, git: Git | undefined): { repo?: Repo; ghProject?: GithubRepo } {
	const listed = queryClient.getQueryData<Projects>(qk.projects)?.list ?? [];
	return rowsOf(listed, git).find((row) => row.project?.id === project.id) ?? {};
}

/* ---------- The agent's notes ---------- */

/** Each project's Ask Main to update not yet confirmed: its requestId, sent again by a retry. */
const notesRequests = new Map<string, string>();

/** The agent's notes (project_notes), as the chat renders a reply (sanitized markdown), cut with Show all when long. */
function Notes({ project, all, unfolded, onFold, onAll, onEditing }: { project: Project; all: boolean; unfolded: boolean; onFold: () => void; onAll: () => void; onEditing: (editing: boolean) => void }) {
	const { notes } = project;
	const now = useNow();
	const updated = project.notesUpdatedAt ? `updated ${ago(project.notesUpdatedAt, now)}` : "";
	// The user's correction of them: the text in a field, Save and Cancel (what the agent reads every turn from then on),
	// saved against the revision opened, so an edit over notes the agent rewrote meanwhile is refused, not lost.
	const [editing, setEditing] = useState<string | undefined>(undefined);
	const [revision, setRevision] = useState(0);
	const [conflict, setConflict] = useState(false);
	const startEditing = (text: string) => {
		setRevision(project.notesRevision ?? 0);
		setConflict(false);
		setEditing(text);
	};
	const field = useRef<HTMLTextAreaElement>(null);
	const actions = useRef<HTMLDivElement>(null);
	const limit = useQuery({ ...projectsQuery, select: (projects) => projects.limits.notes }).data;
	// As editing starts: the field takes the focus where it is, and the page glides down to its Save and Cancel (the
	// focus's own scroll would jump, and only as far as the field's top).
	useEffect(() => {
		onEditing(editing !== undefined);
		if (editing === undefined) return;
		field.current?.focus({ preventScroll: true });
		actions.current?.scrollIntoView({ behavior: mediaQuery(MEDIA.reducedMotion).matches ? "auto" : "smooth", block: "nearest" });
		// Only as editing starts or ends.
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [editing === undefined]);
	// "Ask Main to update": Main rewrites them from the sessions' PRs and its memory; the page shows them once it has.
	const main = useMainName();
	const [asking, setAsking] = useState(false);
	// Until Main writes them, or for an hour (the server's NOTES_ASK_MS) on a page left open.
	const asked = Boolean(project.notesAskedAt) && now - (project.notesAskedAt ?? 0) < 60 * 60_000;
	// Main's run may be in a chat this page doesn't follow (a session's is focused): /projects is asked again while it works.
	useEffect(() => {
		if (!asked) return;
		const timer = setInterval(() => void refetchProjects().catch(() => {}), 10_000);
		return () => clearInterval(timer);
	}, [asked]);
	const ask = async () => {
		setAsking(true);
		try {
			// A retry after a failure (its answer lost, say) sends the same requestId, so Main is asked once.
			const requestId = notesRequests.get(project.id) ?? crypto.randomUUID();
			notesRequests.set(project.id, requestId);
			const { project: marked } = await api<{ project: Project }>(`/projects/${project.id}/notes`, { method: "POST", body: JSON.stringify({ requestId }) });
			notesRequests.delete(project.id);
			queryClient.setQueryData<Projects>(qk.projects, (was) => was && { ...was, list: was.list.map((p) => (p.id === project.id ? { ...p, ...marked } : p)) });
			toast("info", `Asked ${main}. The notes update here once it rewrites them.`);
		} catch (error) {
			toast("error", `Couldn't ask ${main}: ${error instanceof Error ? error.message : String(error)}`);
		} finally {
			setAsking(false);
		}
	};
	const askButton = () => (
		<TextButton className="action-pill" disabled={asking || asked} title={asked ? `${main} is updating them` : `${main} brings them up to date from ${project.kind === "github" ? "the sessions' pull requests and " : ""}its memory`} onClick={() => void ask()}>
			<Icon path={REFRESH_ICON} className="icon icon-spin" />
			{asked ? `Asked ${main}…` : `Ask ${main} to update`}
		</TextButton>
	);
	const text = useRef<HTMLDivElement>(null);
	const [cut, setCut] = useState(true);
	// Show all only where something is cut: measured once drawn, and again whenever the box's size changes (a folded
	// card unfolding, a phone's page widened into a computer's, the text wrapping anew).
	useLayoutEffect(() => {
		const el = text.current;
		if (!el || all) return;
		const measure = () => setCut(el.scrollHeight > el.clientHeight + 1);
		measure();
		const watch = new ResizeObserver(measure);
		watch.observe(el);
		return () => watch.disconnect();
	}, [notes, all, unfolded]);
	if (editing !== undefined) {
		const notesDirty = editing !== notes;
		const saveNotes = async () => {
			const sent = (field.current?.value ?? editing).trim();
			try {
				const { project: saved } = await api<{ project: Project }>(`/projects/${project.id}`, { method: "PUT", body: JSON.stringify({ notes: sent, notesRevision: revision }) });
				// Shown as saved now, before the list comes back with it.
				queryClient.setQueryData<Projects>(qk.projects, (was) => was && { ...was, list: was.list.map((p) => (p.id === project.id ? { ...p, ...saved } : p)) });
				setEditing(undefined);
			} catch (error) {
				// The agent rewrote them meanwhile: the field keeps what was typed, and says so.
				if ((error as { status?: number }).status === 409) {
					setConflict(true);
					// Its version, for when Cancel shows the notes again.
					void queryClient.invalidateQueries({ queryKey: qk.projects });
					return false;
				}
				throw error;
			}
		};
		return (
			<>
				<FoldToggle open title="Agent's notes" summary="" controls="project-notes-body" disabled onToggle={onFold} />
				<CardHead title="Agent's notes" note={updated}>
					<span className="project-card-actions">
						{notesDirty && <span className="viewer-dirty">Unsaved</span>}
						<button type="button" className="action-pill" onClick={() => setEditing(undefined)}>
							Cancel
						</button>
						<ProjectButton className="primary project-save" disabled={!notesDirty} run={saveNotes}>
							Save
						</ProjectButton>
					</span>
				</CardHead>
				<div className="project-card-body" id="project-notes-body">
					<MarkdownEditor
						ref={field}
						className="project-instructions project-notes-field"
						rows={14}
						maxLength={limit ?? 8000}
						aria-label={`The agent's notes on ${project.name}, Markdown`}
						value={editing}
						onChange={(event) => setEditing(event.currentTarget.value)}
						onKeyDown={(event) => {
							if (event.key === "Escape") setEditing(undefined);
							if (notesDirty && (event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "s") {
								event.preventDefault();
								void saveNotes().catch(failed);
							}
						}}
					/>
					{conflict ? (
						<p className="project-error" role="alert">
							The agent changed these notes since you opened them. Copy what you typed, Cancel to see its version, then Edit again.
						</p>
					) : (
						<p className="project-hint">Markdown. The agent reads these every turn{project.kind === "github" ? " of its coding sessions" : " while the project is open"}, keeping your corrections when it rewrites them.</p>
					)}
					<div ref={actions} className="project-edit-actions project-phone-edit">
						<ProjectButton className="primary project-save" disabled={!notesDirty} run={saveNotes}>
							Save
						</ProjectButton>
						<button type="button" className="ghost" onClick={() => setEditing(undefined)}>
							Cancel
						</button>
					</div>
				</div>
			</>
		);
	}
	return (
		<>
			<FoldToggle open={unfolded} title="Agent's notes" summary={updated ? updated.replace("updated ", "") : notes ? "" : "none yet"} controls="project-notes-body" onToggle={onFold} />
			<CardHead title="Agent's notes" note={updated}>
				<span className="project-card-actions">
					{askButton()}
					{notes ? (
						<TextButton className="action-pill" aria-label={`Edit the agent's notes on ${project.name}`} onClick={() => startEditing(notes)}>
							<Icon path={PENCIL_ICON} />
							Edit
						</TextButton>
					) : (
						<button type="button" className="action-pill project-card-add" aria-label={`Write notes for the agent on ${project.name}`} title="Write notes" onClick={() => startEditing("")}>
							<Icon path={PLUS_ICON} className="icon icon-plus" />
							Write notes
						</button>
					)}
				</span>
			</CardHead>
			<div className="project-card-body" id="project-notes-body">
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
				{/* On a phone the row's head is the toggle: its Edit and Ask are here, under what they change. */}
				<div className="project-phone-edit project-phone-actions">
					<TextButton className="action-pill" onClick={() => startEditing(notes ?? "")}>
						<Icon path={notes ? PENCIL_ICON : PLUS_ICON} />
						{notes ? "Edit" : "Write notes"}
					</TextButton>
					{askButton()}
				</div>
			</div>
		</>
	);
}

/* ---------- Per-project local folder (GitHub projects) ---------- */

function normGrant(path: string): string {
	return path.length > 1 ? path.replace(/\/+$/, "") : path;
}

function withinGrant(path: string, root: string): boolean {
	const p = normGrant(path);
	const r = normGrant(root);
	return p === r || (r === "/" ? p.startsWith("/") : p.startsWith(`${r}/`));
}

function hasReadWriteGrant(folders: readonly { path: string; access: "read" | "read-write" }[] | undefined, target: string): boolean {
	if (!folders || !target) return false;
	const matches = folders.filter((f) => withinGrant(target, f.path));
	if (matches.length === 0) return false;
	const maxLen = Math.max(...matches.map((f) => normGrant(f.path).length));
	return matches.filter((f) => normGrant(f.path).length === maxLen).some((f) => f.access === "read-write");
}

function LocalFolder({ project }: { project: Project }) {
	const runners = useConv((c) => c.runners);
	const personal = ownMachines([...runners]).filter((r) => !r.restricted);
	const [drafts, setDrafts] = useState<Record<string, string>>({});
	const [busy, setBusy] = useState<string | null>(null);
	const [error, setError] = useState<string>();

	useEffect(() => {
		setDrafts({});
		setError(undefined);
	}, [project.id]);

	if (personal.length === 0) return null;

	const save = async (runnerId: string, online: boolean, folders: readonly { path: string; access: "read" | "read-write" }[] | undefined) => {
		const raw = (drafts[runnerId] ?? project.localPaths?.[runnerId] ?? "").trim();
		setBusy(runnerId);
		setError(undefined);
		try {
			await api(`/projects/${project.id}`, {
				method: "PUT",
				body: JSON.stringify({ localPath: { runnerId, path: raw === "" ? null : raw } }),
			});
			if (raw !== "" && online && !hasReadWriteGrant(folders, raw)) {
				const granted = await api<{ warnings?: string[] }>(`/machines/${encodeURIComponent(runnerId)}/folders`, {
					method: "POST",
					body: JSON.stringify({ path: raw, access: "read-write", note: `Project: ${project.repo ?? project.name}` }),
				});
				const warn = granted.warnings?.[0];
				toast("info", warn ? `Saved & granted ${raw}. ${warn}` : `Saved & granted ${raw} (read-write).`);
			} else if (raw === "") {
				toast("info", "Cleared local folder.");
			} else if (!online) {
				toast("info", "Saved local folder. Connect the machine to grant read-write access.");
			} else {
				toast("info", `Saved local folder ${raw}.`);
			}
			setDrafts((prev) => {
				const next = { ...prev };
				delete next[runnerId];
				return next;
			});
			await refetchProjects();
		} catch (failed) {
			setError((failed as Error).message);
		} finally {
			setBusy(null);
		}
	};

	const clear = async (runnerId: string) => {
		setBusy(runnerId);
		setError(undefined);
		try {
			await api(`/projects/${project.id}`, {
				method: "PUT",
				body: JSON.stringify({ localPath: { runnerId, path: null } }),
			});
			setDrafts((prev) => {
				const next = { ...prev };
				delete next[runnerId];
				return next;
			});
			await refetchProjects();
			toast("info", "Cleared local folder.");
		} catch (failed) {
			setError((failed as Error).message);
		} finally {
			setBusy(null);
		}
	};

	return (
		<>
			<CardHead title="Local folder" />
			<div className="project-card-body">
				<p className="project-hint">Optional local repo path per machine. When set and granted read-write, coding sessions work directly in this folder instead of cloning into your working folder.</p>
				<div className="project-local-rows">
					{personal.map((runner) => {
						const saved = project.localPaths?.[runner.runnerId] ?? "";
						const value = drafts[runner.runnerId] ?? saved;
						const granted = saved !== "" && hasReadWriteGrant(runner.folders, saved);
						const working = busy === runner.runnerId;
						return (
							<form
								key={runner.runnerId}
								className="project-local-row"
								onSubmit={(event) => {
									event.preventDefault();
									void save(runner.runnerId, runner.online, runner.folders);
								}}
							>
								<span className="project-local-machine">
									{machineLabel([...runners], runner.runnerId)}
									{saved && (
										<small className="project-local-state">
											{granted ? " · read-write granted" : runner.online ? " · not granted yet" : " · offline"}
										</small>
									)}
								</span>
								<div className="project-local-controls">
									<input
										type="text"
										value={value}
										onChange={(e) => setDrafts((prev) => ({ ...prev, [runner.runnerId]: e.currentTarget.value }))}
										placeholder={`~/code/${project.name}`}
										aria-label={`Local folder for ${project.name} on ${machineLabel([...runners], runner.runnerId)}`}
										disabled={working}
										spellCheck={false}
									/>
									<button type="submit" className="action-pill" disabled={working}>
										{value.trim() && runner.online && !hasReadWriteGrant(runner.folders, value.trim()) ? "Save & grant" : "Save"}
									</button>
									{saved && (
										<button type="button" className="action-pill" disabled={working} onClick={() => void clear(runner.runnerId)}>
											Clear
										</button>
									)}
								</div>
							</form>
						);
					})}
				</div>
				{error && (
					<small className="machine-folder-error" role="alert">
						{error}
					</small>
				)}
			</div>
		</>
	);
}
