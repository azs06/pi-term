/*
 * ---------- Projects: the git state of the agent's folders, and its pull requests, in the sidebar; and the projects the
 * user added (a GitHub repo or a folder of files), one of which the chat can work in ----------
 */
import { useQuery } from "@tanstack/react-query";
import { type MouseEvent, type ReactNode, useState } from "react";
import { ago, projectHash, sessionHash } from "../../state.js";
import { MEDIA, useMediaQuery } from "../../lib/media.ts";
import { patch } from "../../store/app.ts";
import { useApp, useShallow } from "../../store/hooks.ts";
import { closeDrawer, setProjectFolded, setProjectsOpen, setSidebar } from "../../store/persist.ts";
import { goTo } from "../../store/route.ts";
import { Icon } from "../common/Icon.tsx";
import { closeMenu, MenuRow, MenuSeparator, openMenu, type Rect } from "../common/Menu.tsx";
import { goToProject, plural } from "./data.ts";
import { type GithubRepo, gitQuery, type Project, projectsQuery, type PullRequest, type Repo } from "../../store/projects.ts";
import { EXTERNAL_ICON, GITHUB_ICON, openCount, projectIcon, PullRequestList, REPO_ICON, RepoDetails, repoState, rowsOf } from "./parts.tsx";

/** Sessions a GitHub project's row lists under it, the most recent first; its page lists them all. */
const SIDEBAR_SESSIONS = 3;

const SESSION_ICON = "M4.5 5.5A1.5 1.5 0 0 1 6 4h8a1.5 1.5 0 0 1 1.5 1.5v6A1.5 1.5 0 0 1 14 13H8.5L5 15.5V13a1.5 1.5 0 0 1-.5-1.1Z";

/** A click to open a link in another tab or window: the browser's. */
const elsewhere = (event: MouseEvent) => event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey;

/** Open a project's sessions and PRs in a flyout when clicking its icon from the 56px collapsed rail. */
function openProjectFlyout(project: Project, prs: readonly PullRequest[], at: Rect): void {
	const sessions = (project.sessions ?? []).slice(0, SIDEBAR_SESSIONS);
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
			{sessions.length > 0 && (
				<>
					<MenuSeparator />
					<div className="sidebar-flyout-subhead">Recent sessions</div>
					{sessions.map((each) => (
						<MenuRow
							key={each.conversationId}
							icon={SESSION_ICON}
							label={
								<span className="sidebar-flyout-row">
									<span className="sidebar-flyout-name">{each.title || "Untitled session"}</span>
									<span className="sidebar-flyout-meta">{each.pr ? `#${each.pr}${each.prState && each.prState !== "open" ? ` ${each.prState}` : ""}` : ago(each.updatedAt)}</span>
								</span>
							}
							onClick={() => {
								closeMenu();
								goTo(sessionHash(each.conversationId));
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

/** Expand the sidebar, ensure the Projects list is unfolded, and open the chosen repo's details row. */
export function revealRepoInSidebar(onExpand: () => void): void {
	setSidebar(true);
	setProjectsOpen(true);
	onExpand();
}

/** Open a standalone repo's branch, PRs, and expand action in a flyout from the 56px collapsed rail. */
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

/** #git and #git-empty: the sidebar's Projects. */
export function ProjectsSection() {
	const { data: git } = useQuery(gitQuery);
	const { data: projects } = useQuery(projectsQuery);
	const wide = useMediaQuery(MEDIA.wide);
	const { projectShown, focusKind, focusId, projectsOpen, sidebarOpen } = useApp(
		useShallow((s) => ({
			projectShown: s.ui.projectShown,
			focusKind: s.conv.focus.kind,
			focusId: s.conv.focusId,
			projectsOpen: s.prefs.projectsOpen,
			sidebarOpen: s.prefs.sidebarOpen,
		})),
	);
	const rail = wide && !sidebarOpen;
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

	const { machine, repos = [], github = [] } = git ?? {};
	const added = projects?.available === true;
	// Add project only where the sheet has something to offer: the GitHub App, or file storage for folders.
	const canAdd = added && (projects.github || projects.folders);
	const hidden = !repos.length && !github.length && !(added && projects.list.length) && !canAdd;
	const shownSession = focusKind === "session" ? focusId : undefined;
	return (
		<>
			<section id="git" className="sidebar-section git" aria-label="Projects" hidden={hidden}>
				{!hidden && (
					<>
						{/* The heading folds the list, as Agents' does (kept on this device), with Add project's + beside it. */}
						<div className="agents-head projects-head">
							<button type="button" id="projects-toggle" className="nav-row agents-toggle projects-toggle" aria-expanded={projectsOpen} aria-controls="project-list" onClick={() => setProjectsOpen(!projectsOpen)}>
								<span>Projects</span>
								<svg className="icon agents-chevron" viewBox="0 0 20 20" width="16" height="16" aria-hidden="true">
									<path d="M6 8l4 4 4-4" />
								</svg>
							</button>
							{/* Add project, a + beside the heading (stays visible in the collapsed rail too). */}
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
									<svg className="icon" viewBox="0 0 20 20" width="18" height="18" aria-hidden="true">
										<path d="M10 4.5v11M4.5 10h11" />
									</svg>
								</button>
							)}
						</div>
						{/* The added projects first, each with its clone and its PRs folded in; then the repos no project has. */}
						<div id="project-list" className="agent-list project-list" hidden={!projectsOpen && !rail}>
							{rowsOf(added ? projects.list : [], git).map((row) =>
								row.project ? (
									<AddedProject key={row.key} project={row.project} repo={row.repo} ghProject={row.ghProject} shown={row.project.id === projectShown} session={shownSession} rail={rail} />
								) : row.repo ? (
									<RepoRow key={row.key} repo={row.repo} machine={machine} open={open.has(row.key)} onToggle={toggled} rail={rail} />
								) : row.ghProject ? (
									<GithubRow key={row.key} project={row.ghProject} open={open.has(row.key)} onToggle={toggled} rail={rail} />
								) : null,
							)}
						</div>
					</>
				)}
			</section>
			<p id="git-empty" className="sidebar-empty" hidden={!hidden}>
				Projects the agent works in show up here: their branch, changes, and the agent's pull requests.
			</p>
		</>
	);
}

/** A repo's row: its name, which machine a clone is on (one on GitHub has GitHub's mark instead), a rule out to its state; it opens on its branch and the agent's PRs. */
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
				{/* Every row here is a repo: GitHub's mark for one on GitHub, as an added one has; the book for a clone on a machine. */}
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

/** A clone on a machine: its row, opening on its branch, its changed files and the agent's PRs. */
function RepoRow({ repo, machine, open, onToggle, rail }: { repo: Repo; machine?: string; open: boolean; onToggle: (key: string, open: boolean) => void; rail: boolean }) {
	// Its changed files' tree is made the first time the row opens, and kept while it stays listed.
	const [seen, setSeen] = useState(open);
	if (open && !seen) setSeen(true);
	return (
		<ProjectRow rowKey={repo.path} icon={REPO_ICON} name={repo.path.split("/").at(-1) ?? repo.path} where={machine === "cloud" ? "cloud" : "Mac"} state={repoState(repo)} title={`${repo.path} on ${machine}`} open={open} onToggle={onToggle} rail={rail} prs={repo.prs ?? []}>
			<RepoDetails repo={repo} tree={seen} />
		</ProjectRow>
	);
}

/** A repo with the agent's PRs that no machine here has a clone of. */
function GithubRow({ project, open, onToggle, rail }: { project: GithubRepo; open: boolean; onToggle: (key: string, open: boolean) => void; rail: boolean }) {
	const key = `github:${project.repo}`;
	return (
		<ProjectRow rowKey={key} icon={GITHUB_ICON} name={project.repo.split("/").at(-1) ?? project.repo} where="GitHub" state={["git-clean", openCount(project.prs) || "no open PRs"]} title={project.repo} open={open} onToggle={onToggle} rail={rail} prs={project.prs}>
			<PullRequestList repo={project.repo} prs={project.prs} />
		</ProjectRow>
	);
}

/**
 * An added project's row: a link to its page (#p/<id>), marked while that page is shown; its state at the far edge.
 * A GitHub project's latest coding sessions follow it, each to its chat, marked while it is on screen. In the 56px
 * collapsed rail, clicking a project with sessions or PRs opens a flyout so every session and PR stays reachable.
 */
function AddedProject({ project, repo, ghProject, shown, session, rail }: { project: Project; repo?: Repo; ghProject?: GithubRepo; shown: boolean; session?: number; rail: boolean }) {
	const { id } = project;
	const folded = useApp((s) => s.prefs.foldedProjects.includes(id));
	const sessions = (project.sessions ?? []).slice(0, SIDEBAR_SESSIONS);
	const prs = repo?.prs ?? ghProject?.prs ?? [];
	const hasFlyout = sessions.length > 0 || prs.some((pr) => pr.state === "open");
	const sessionShownHere = sessions.some((each) => each.conversationId === session);
	const list = `project-sessions-${id}`;
	const [stateClass, stateText] = project.open
		? ["project-open", "in chat"]
		: project.kind === "github"
			? repo
				? repoState(repo)
				: ["git-clean", openCount(ghProject?.prs) || "no open PRs"]
			: ["git-clean", plural(project.files ?? 0, "file")];
	const railDotTone = project.open ? "live" : stateClass === "git-dirty" ? "dirty" : hasFlyout ? "pr" : undefined;
	return (
		<div className="project-item">
			<a
				className="side-row project-link"
				href={projectHash(id)}
				data-id={id}
				title={`${project.name}: ${project.repo ? `${project.repo} at ${project.path}` : project.path}`}
				data-tip={project.name}
				data-tip-sub={stateText}
				aria-current={shown || (rail && sessionShownHere) ? "page" : undefined}
				aria-haspopup={rail && hasFlyout ? "menu" : undefined}
				onClick={(event) => {
					// Through the URL (pushed, so Back returns), as a chat's row; the drawer closes as it does for a view.
					if (elsewhere(event)) return;
					event.preventDefault();
					if (rail && hasFlyout) {
						openProjectFlyout(project, prs, event.currentTarget.getBoundingClientRect());
						return;
					}
					closeDrawer();
					goToProject(id);
				}}
			>
				<span className="git-icon">
					<Icon path={projectIcon(project)} />
					{railDotTone && <span className="project-rail-dot" data-tone={railDotTone} aria-hidden="true"></span>}
				</span>
				<span className="git-name">{project.name}</span>
				{/* The icon says which it is; a screen reader, which skips the icon, hears it. */}
				<span className="visually-hidden">{project.kind === "github" ? ", GitHub project" : ", folder"}</span>
				<span className="git-leader"></span>
				<span className={stateClass}>{stateText}</span>
			</a>
			{sessions.length > 0 && (
				<button
					type="button"
					className="project-row-fold"
					aria-expanded={!folded}
					aria-controls={list}
					aria-label={`${folded ? "Show" : "Hide"} ${project.name}'s sessions`}
					title={folded ? "Show sessions" : "Hide sessions"}
					onClick={() => setProjectFolded(id, !folded)}
				>
					<svg className="icon" viewBox="0 0 20 20" width="16" height="16" aria-hidden="true">
						<path d="M6 8l4 4 4-4" />
					</svg>
				</button>
			)}
			{sessions.length > 0 && (
				<div id={list} className="project-sessions" hidden={folded}>
					{sessions.map((each) => (
						<a
							key={each.conversationId}
							className="side-row session-link"
							href={sessionHash(each.conversationId)}
							title={`${each.title || "Untitled session"}: ${each.branch}${each.pr ? `, PR #${each.pr}${each.prState ? ` ${each.prState}` : ""}` : ""}`}
							aria-current={session === each.conversationId ? "page" : undefined}
							onClick={(event) => {
								if (!elsewhere(event)) closeDrawer();
							}}
						>
							<span className="git-name">{each.title || "Untitled session"}</span>
							<span className="git-leader"></span>
							<span className="git-clean">{each.pr ? `#${each.pr}${each.prState && each.prState !== "open" ? ` ${each.prState}` : ""}` : ago(each.updatedAt)}</span>
						</a>
					))}
				</div>
			)}
		</div>
	);
}
