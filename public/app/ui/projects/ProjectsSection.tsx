import { useQuery } from "@tanstack/react-query";
import { type MouseEvent, type ReactNode, useState } from "react";
import { ago, projectHash } from "../../state.js";
import { MEDIA, useMediaQuery } from "../../lib/media.ts";
import { patch } from "../../store/app.ts";
import { useApp, useShallow } from "../../store/hooks.ts";
import { closeDrawer, setProjectFolded, setProjectsOpen, setSidebar } from "../../store/persist.ts";
import { goTo } from "../../store/route.ts";
import { Icon, ProjectGlyph, StatusDot } from "../common/Icon.tsx";
import { ASK_ICON, BRANCH_ICON, CHEVRON_DOWN_ICON, PLUS_ICON } from "../common/icons.ts";
import { closeMenu, MenuRow, MenuSeparator, openMenu, type Rect } from "../common/Menu.tsx";
import { viewProjectFile } from "./viewing.ts";
import { askAbout, failed, filesQuery, goToProject, plural } from "./data.ts";
import { type GithubRepo, gitQuery, type Project, projectsQuery, type PullRequest, type Repo } from "../../store/projects.ts";
import { EXTERNAL_ICON, GITHUB_ICON, openCount, PrGlyph, projectIcon, PullRequestList, REPO_ICON, RepoDetails, repoState, rowsOf } from "./parts.tsx";
import { activeCountText, allActiveProjectSessions, highestRunState, type LiveSession, type LiveSessionCtx, liveProjectRows, rowHash, rowName, sessionRunTone, sessionRunWords, sidebarSessionsFor } from "./sessionState.ts";

/** Sessions and chats a project's row lists under it, the most recent first; its page lists them all. */
const SIDEBAR_SESSIONS = 3;

/** The question's own mark, for a row that isn't a coding session's. */
function AskMark() {
	return (
		<>
			<Icon path={ASK_ICON} size={14} className="icon session-ask-mark" />
			<span className="visually-hidden">Chat: </span>
		</>
	);
}

/** A click to open a link in another tab or window: the browser's. */
const elsewhere = (event: MouseEvent) => event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey;

function openProjectFlyout(project: Project, prs: readonly PullRequest[], sessions: readonly LiveSession[], at: Rect): void {
	const listed = sessions.slice(0, SIDEBAR_SESSIONS);
	const openPrs = prs.filter((pr) => pr.state === "open").slice(0, 4);
	openMenu(
		<div className="sidebar-flyout" role="presentation">
			<div className="sidebar-flyout-head">{project.name}</div>
			<MenuRow
				icon={projectIcon(project)}
				label={`Open ${project.name}`}
				onClick={() => {
					closeMenu();
					goToProject(project.id);
				}}
			/>
			<MenuRow
				icon={ASK_ICON}
				label={`Ask about ${project.name}`}
				onClick={() => {
					closeMenu();
					askAbout(project.id);
				}}
			/>
			{listed.length > 0 && (
				<>
					<MenuSeparator />
					<div className="sidebar-flyout-subhead">{project.kind === "folder" ? "Recent chats" : listed.some((each) => each.ask) ? "Recent chats and sessions" : "Recent sessions"}</div>
					{listed.map((each) => (
						<MenuRow
							key={each.conversationId}
							icon={each.ask ? ASK_ICON : BRANCH_ICON}
							label={
								<span className="sidebar-flyout-row">
									{each.run && <StatusDot tone={sessionRunTone(each.run)} className="status-dot session-live-dot" />}
									<span className="sidebar-flyout-name">{rowName(each)}</span>
									{each.run ? (
										<span className="sidebar-flyout-meta session-run-label" data-run={each.run}>
											{sessionRunWords(each.run, true)}
										</span>
									) : each.pr && each.prState === "merged" ? (
										<span className="sidebar-flyout-meta session-pr-meta pr-merged">
											<PrGlyph merged />
											<span>#{each.pr}</span>
										</span>
									) : (
										<span className="sidebar-flyout-meta">
											{each.pr ? `#${each.pr}${each.prState && each.prState !== "open" ? ` ${each.prState}` : ""}` : ago(each.updatedAt)}
										</span>
									)}
								</span>
							}
							onClick={() => {
								closeMenu();
								goTo(rowHash(each));
							}}
						/>
					))}
				</>
			)}
			{openPrs.length > 0 && (
				<>
					<MenuSeparator />
					<div className="sidebar-flyout-subhead">Open pull requests</div>
					{openPrs.map((pr) => (
						<MenuRow
							key={pr.url}
							icon={EXTERNAL_ICON}
							label={
								<span className="sidebar-flyout-row">
									<span className="sidebar-flyout-name">{pr.title}</span>
									<span className="sidebar-flyout-meta">#{pr.number}</span>
								</span>
							}
							onClick={() => {
								closeMenu();
								window.open(pr.url, "_blank", "noopener,noreferrer");
							}}
						/>
					))}
				</>
			)}
		</div>,
		at,
		{ closeOnMove: true },
	);
}

export function revealRepoInSidebar(onExpand: () => void): void {
	setSidebar(true);
	setProjectsOpen(true);
	onExpand();
}

function openRepoFlyout(name: string, icon: string, subtitle: string, prs: readonly PullRequest[], onExpand: () => void, at: Rect): void {
	const openPrs = prs.filter((pr) => pr.state === "open").slice(0, 5);
	openMenu(
		<div className="sidebar-flyout" role="presentation">
			<div className="sidebar-flyout-head">
				<span>{name}</span>
				<span className="sidebar-flyout-meta">{subtitle}</span>
			</div>
			{openPrs.map((pr) => (
				<MenuRow
					key={pr.url}
					icon={EXTERNAL_ICON}
					label={
						<span className="sidebar-flyout-row">
							<span className="sidebar-flyout-name">{pr.title}</span>
							<span className="sidebar-flyout-meta">#{pr.number}</span>
						</span>
					}
					onClick={() => {
						closeMenu();
						window.open(pr.url, "_blank", "noopener,noreferrer");
					}}
				/>
			))}
			{openPrs.length > 0 && <MenuSeparator />}
			<MenuRow
				icon={icon}
				label="Show details in sidebar"
				onClick={() => {
					closeMenu();
					revealRepoInSidebar(onExpand);
				}}
			/>
		</div>,
		at,
		{ closeOnMove: true },
	);
}

export function ProjectsSection() {
	const { data: git } = useQuery(gitQuery);
	const { data: projects } = useQuery(projectsQuery);
	const wide = useMediaQuery(MEDIA.wide);
	const { projectShown, focusKind, focusProject, focusId, loadedFocus, busy, summaries, approvals, projectsOpen, sidebarOpen } = useApp(
		useShallow((s) => ({
			projectShown: s.ui.projectShown,
			focusKind: s.conv.focus.kind,
			focusProject: s.conv.focus.project,
			focusId: s.conv.focusId,
			loadedFocus: s.session.loadedFocus,
			busy: s.conv.busy,
			summaries: s.conv.summaries,
			approvals: s.conv.approvals,
			projectsOpen: s.prefs.projectsOpen,
			sidebarOpen: s.prefs.sidebarOpen,
		})),
	);
	const rail = wide && !sidebarOpen;
	const liveCtx: LiveSessionCtx = { summaries, approvals, focusId, loadedFocus, busy };
	/** Which repos' rows are open, kept across refreshes. */
	const [open, setOpen] = useState<ReadonlySet<string>>(() => new Set());
	const toggled = (key: string, now: boolean) =>
		setOpen((was) => {
			if (was.has(key) === now) return was;
			const next = new Set(was);
			if (now) next.add(key);
			else next.delete(key);
			return next;
		});

	const { machine, name: machineName, repos = [], github = [] } = git ?? {};
	const added = projects?.available === true;
	const listed = added ? projects.list : [];
	// Add project only where the sheet has something to offer: the GitHub App, or file storage for folders.
	const canAdd = added && (projects.github || projects.folders);
	if (!repos.length && !github.length && !listed.length && !canAdd) return null;
	const shownSession = focusKind === "session" || focusProject !== undefined ? focusId : undefined;
	const activeSessions = allActiveProjectSessions(listed, liveCtx);
	const activeTone = highestRunState(activeSessions);
	return (
		<section id="git" className="sidebar-section git" aria-label="Projects">
			<div className="agents-head projects-head">
				<button type="button" id="projects-toggle" className="nav-row agents-toggle projects-toggle" aria-expanded={projectsOpen} aria-controls="project-list" onClick={() => setProjectsOpen(!projectsOpen)}>
					<span>Projects</span>
					{!projectsOpen && activeTone && (
						<span className="projects-live-badge" data-run={activeTone} aria-label={activeCountText(activeSessions)}>
							<StatusDot tone={sessionRunTone(activeTone)} className="status-dot session-live-dot" />
							<span>{activeSessions.length}</span>
						</span>
					)}
					<Icon path={CHEVRON_DOWN_ICON} size={16} className="icon agents-chevron" />
				</button>
				{canAdd && (
					<button
						type="button"
						className="icon-button project-add"
						aria-label="Add project"
						title="Add project"
						data-tip="Add project"
						onClick={() => {
							// On a phone the sheet comes up over the chat, as the ChatGPT and Claude apps' New project does.
							closeDrawer();
							patch("ui", { projectSheet: true });
						}}
					>
						<Icon path={PLUS_ICON} />
					</button>
				)}
			</div>
			{!projectsOpen && !rail && activeSessions.length > 0 && (
				<div className="projects-live-peek" aria-label="Active chats and coding sessions">
					{activeSessions.map((each) => (
						<a
							key={each.conversationId}
							className="project-peek-link"
							data-run={each.run}
							href={rowHash(each)}
							aria-current={shownSession === each.conversationId ? "page" : undefined}
							title={`${rowName(each)} · ${each.projectName} · ${sessionRunWords(each.run)}`}
							onClick={(event) => {
								if (!elsewhere(event)) closeDrawer();
							}}
						>
							<StatusDot tone={sessionRunTone(each.run)} className="status-dot session-live-dot" />
							<span className="project-peek-body">
								<span className="project-peek-title">{rowName(each)}</span>
								<span className="project-peek-sub">
									<span className="project-peek-project">{each.projectName}</span>
									<span aria-hidden="true">·</span>
									<span className="project-peek-state" data-run={each.run}>
										{sessionRunWords(each.run)}
									</span>
								</span>
							</span>
						</a>
					))}
				</div>
			)}
			<div id="project-list" className="agent-list project-list" hidden={!projectsOpen && !rail}>
				{rowsOf(listed, git).map((row) =>
					row.project ? (
						<AddedProject key={row.key} project={row.project} repo={row.repo} ghProject={row.ghProject} shown={row.project.id === projectShown} session={shownSession} liveCtx={liveCtx} rail={rail} />
					) : row.repo ? (
						<RepoRow key={row.key} repo={row.repo} machine={machine} machineName={machineName} open={open.has(row.key)} onToggle={toggled} rail={rail} />
					) : row.ghProject ? (
						<GithubRow key={row.key} project={row.ghProject} open={open.has(row.key)} onToggle={toggled} rail={rail} />
					) : null,
				)}
			</div>
		</section>
	);
}

function ProjectRow({
	rowKey,
	icon,
	name,
	where,
	state: [stateClass, stateText],
	title,
	open,
	onToggle,
	rail,
	prs,
	children,
}: {
	rowKey: string;
	icon: string;
	name: string;
	where: string;
	state: [string, string];
	title: string;
	open: boolean;
	onToggle: (key: string, open: boolean) => void;
	rail: boolean;
	prs: readonly PullRequest[];
	children: ReactNode;
}) {
	const hasIndicator = stateClass === "git-dirty" || prs.some((pr) => pr.state === "open");
	return (
		<details className="git-repo" data-key={rowKey} open={rail ? false : open} onToggle={(event) => !rail && onToggle(rowKey, event.currentTarget.open)}>
			<summary
				title={title}
				data-tip={name}
				data-tip-sub={stateText}
				onClick={(event) => {
					if (!rail) return;
					event.preventDefault();
					openRepoFlyout(name, icon, stateText, prs, () => onToggle(rowKey, true), event.currentTarget.getBoundingClientRect());
				}}
			>
				<span className="git-icon">
					<Icon path={icon} />
					{hasIndicator && <span className="project-rail-dot" data-tone={stateClass === "git-dirty" ? "dirty" : "pr"} aria-hidden="true"></span>}
				</span>
				<span className="git-name">{name}</span>
				{where === "GitHub" ? <span className="visually-hidden">, on GitHub</span> : <span className="project-where">{where}</span>}
				<span className="git-leader"></span>
				<span className={stateClass}>{stateText}</span>
			</summary>
			{children}
		</details>
	);
}

function RepoRow({ repo, machine, machineName, open, onToggle, rail }: { repo: Repo; machine?: string; machineName?: string; open: boolean; onToggle: (key: string, open: boolean) => void; rail: boolean }) {
	// Its changed files' tree is made the first time the row opens, and kept while it stays listed.
	const [seen, setSeen] = useState(open);
	if (open && !seen) setSeen(true);
	return (
		<ProjectRow rowKey={repo.path} icon={REPO_ICON} name={repo.path.split("/").at(-1) ?? repo.path} where={machine === "cloud" ? "sandbox" : (machineName ?? "Mac")} state={repoState(repo)} title={`${repo.path} on ${machine}`} open={open} onToggle={onToggle} rail={rail} prs={repo.prs ?? []}>
			<RepoDetails repo={repo} tree={seen} />
		</ProjectRow>
	);
}

function GithubRow({ project, open, onToggle, rail }: { project: GithubRepo; open: boolean; onToggle: (key: string, open: boolean) => void; rail: boolean }) {
	const key = `github:${project.repo}`;
	return (
		<ProjectRow rowKey={key} icon={GITHUB_ICON} name={project.repo.split("/").at(-1) ?? project.repo} where="GitHub" state={["git-clean", openCount(project.prs) || "no open PRs"]} title={project.repo} open={open} onToggle={onToggle} rail={rail} prs={project.prs}>
			<PullRequestList repo={project.repo} prs={project.prs} />
		</ProjectRow>
	);
}

/** In the 56px collapsed rail, clicking a project opens a flyout, so Ask, its latest chats and sessions, and its PRs stay reachable */
function AddedProject({ project, repo, ghProject, shown, session, liveCtx, rail }: { project: Project; repo?: Repo; ghProject?: GithubRepo; shown: boolean; session?: number; liveCtx: LiveSessionCtx; rail: boolean }) {
	const { id } = project;
	const folded = useApp((s) => s.prefs.foldedProjects.includes(id));
	const allSessions = liveProjectRows(project, liveCtx);
	const visibleSessions = sidebarSessionsFor(project, liveCtx, folded, SIDEBAR_SESSIONS);
	const projectRun = highestRunState(allSessions);
	const prs = repo?.prs ?? ghProject?.prs ?? [];
	const openPrs = prs.some((pr) => pr.state === "open");
	const sessionShownHere = allSessions.some((each) => each.conversationId === session);
	const [filesOpen, setFilesOpen] = useState(false);
	const folder = project.kind === "folder" && !!project.files;
	// A folder's files are many: with no chats yet the row's fold is theirs, and once there are some they have a row of
	// their own under the chats, folded until asked for.
	const chatsFirst = allSessions.length > 0;
	const expanded = chatsFirst ? !folded : filesOpen;
	const contents = !folder ? (project.kind === "folder" ? "chats" : "chats and sessions") : chatsFirst ? "chats and files" : "files";
	const list = `project-${chatsFirst ? "sessions" : "files"}-${id}`;
	const [stateClass, stateText] = project.open
		? ["project-open", "in chat"]
		: project.kind === "github"
			? repo
				? repoState(repo)
				: ["git-clean", openCount(ghProject?.prs) || "no open PRs"]
			: ["git-clean", plural(project.files ?? 0, "file")];
	const railDotTone = projectRun ?? (project.open ? "live" : stateClass === "git-dirty" ? "dirty" : openPrs || allSessions.length > 0 ? "pr" : undefined);
	return (
		<div className="project-item" data-folded={!expanded ? "" : undefined}>
			<a
				className="side-row project-link"
				href={projectHash(id)}
				data-id={id}
				title={`${project.name}: ${project.repo ? `${project.repo} at ${project.path}` : project.path}${projectRun ? ` · ${sessionRunWords(projectRun)}` : ""}`}
				data-tip={project.name}
				data-tip-sub={projectRun ? sessionRunWords(projectRun) : stateText}
				aria-current={shown || (rail && sessionShownHere) ? "page" : undefined}
				aria-haspopup={rail ? "menu" : undefined}
				onClick={(event) => {
					// Through the URL (pushed, so Back returns), as a chat's row; the drawer closes as it does for a view.
					if (elsewhere(event)) return;
					event.preventDefault();
					if (rail) {
						openProjectFlyout(project, prs, allSessions, event.currentTarget.getBoundingClientRect());
						return;
					}
					closeDrawer();
					goToProject(id);
				}}
			>
				<span className="git-icon">
					<ProjectGlyph project={project} />
					{railDotTone && <span className="project-rail-dot" data-tone={railDotTone} aria-hidden="true"></span>}
				</span>
				<span className="git-name">{project.name}</span>
				{/* The icon says which it is; a screen reader, which skips the icon, hears it. */}
				<span className="visually-hidden">
					{project.kind === "github" ? ", GitHub project" : ", folder"}
					{projectRun ? `, ${sessionRunWords(projectRun)}` : ""}
				</span>
				<span className="git-leader"></span>
				<span className={stateClass}>{stateText}</span>
			</a>
			{(folder || chatsFirst) && (
				<button
					type="button"
					className="project-row-fold"
					aria-expanded={expanded}
					aria-controls={list}
					aria-label={`${expanded ? "Hide" : "Show"} ${project.name}'s ${contents}`}
					title={`${expanded ? "Hide" : "Show"} ${contents}`}
					onClick={() => (chatsFirst ? setProjectFolded(id, !folded) : setFilesOpen(!filesOpen))}
				>
					<Icon path={CHEVRON_DOWN_ICON} size={16} />
				</button>
			)}
			{folder && !chatsFirst && (
				<div id={list} className="project-sessions" hidden={!expanded}>
					{expanded && !rail && <FolderFiles id={id} />}
				</div>
			)}
			{chatsFirst && (
				<div id={list} className="project-sessions" hidden={!expanded || visibleSessions.length === 0}>
					{visibleSessions.map((each) => (
						<a
							key={each.conversationId}
							className="side-row session-link"
							data-run={each.run}
							data-pr={!each.run && each.prState && each.prState !== "open" ? each.prState : undefined}
							href={rowHash(each)}
							title={`${rowName(each)}${each.ask ? "" : `: ${each.branch}`}${each.run ? ` · ${sessionRunWords(each.run)}` : ""}${each.pr ? `, PR #${each.pr}${each.prState ? ` ${each.prState}` : ""}` : ""}`}
							aria-current={session === each.conversationId ? "page" : undefined}
							onClick={(event) => {
								if (!elsewhere(event)) closeDrawer();
							}}
						>
							{each.run && <StatusDot tone={sessionRunTone(each.run)} className="status-dot session-live-dot" />}
							{each.ask && <AskMark />}
							<span className="git-name">{rowName(each)}</span>
							<span className="git-leader"></span>
							{each.run ? (
								<span className="session-run-label" data-run={each.run}>
									{sessionRunWords(each.run, true)}
								</span>
							) : each.pr && each.prState === "merged" ? (
								<span className="session-pr-meta pr-merged" aria-label={`PR #${each.pr} merged`}>
									<PrGlyph merged />
									<span>#{each.pr}</span>
								</span>
							) : each.pr && each.prState === "closed" ? (
								<span className="session-pr-meta pr-done" aria-label={`PR #${each.pr} closed`}>
									#{each.pr} closed
								</span>
							) : (
								<span className="git-clean">{each.pr ? `#${each.pr}` : ago(each.updatedAt)}</span>
							)}
						</a>
					))}
					{folder && (
						<button type="button" className="nav-row project-file-link project-files-fold" aria-expanded={filesOpen} onClick={() => setFilesOpen(!filesOpen)}>
							<Icon path={CHEVRON_DOWN_ICON} size={14} />
							<span className="git-name">Files</span>
						</button>
					)}
					{folder && filesOpen && expanded && !rail && <FolderFiles id={id} />}
				</div>
			)}
		</div>
	);
}

function FolderFiles({ id }: { id: string }) {
	const { data } = useQuery(filesQuery(id));
	if (!data?.files?.length) return <span className="chat-empty" role="status">{!data ? "Loading…" : data.error || "No files"}</span>;
	return data.files.map(({ path }) => (
		<button
			key={path}
			type="button"
			className="nav-row project-file-link"
			title={path}
			onClick={() => {
				closeDrawer();
				void viewProjectFile(id, path).catch(failed);
			}}
		>
			<span className="git-name">{path}</span>
		</button>
	));
}
