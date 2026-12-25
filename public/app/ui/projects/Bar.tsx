import { useQueries, useQuery } from "@tanstack/react-query";
import { useEffect } from "react";
import { chatHash, projectHash, threadHeader } from "../../state.js";
import { useApp, useShallow, useTab } from "../../store/hooks.ts";
import { queryClient } from "../../store/queries.ts";
import { goToProject, refetchProjects, sessionsQuery } from "./data.ts";
import { listedProjects, type Project, type Projects, projectsQuery, type Session } from "../../store/projects.ts";
import { Icon, ProjectGlyph } from "../common/Icon.tsx";
import { ASK_ICON, MORE_ICON, REFRESH_ICON } from "../common/icons.ts";
import { loadTree, refreshButton } from "./folders.ts";
import { openProjectMenu } from "./menu.tsx";
import { EXTERNAL_ICON, PrGlyph } from "./parts.tsx";

/**
 * The coding session on screen, with its project, from the projects' last listing: a project's full list of sessions
 * when it has it (`full`), else the latest that /projects carried.
 */
function findShown(projects: Projects | undefined, id: number, full: (project: Project) => Session[] | undefined): { project: Project; session: Session } | undefined {
	if (projects?.available !== true) return undefined;
	for (const project of projects.list) {
		const holds = (list: Session[] | undefined) => list?.find((each) => each.conversationId === id);
		const session = holds(full(project)) ?? holds(project.sessions);
		if (session) return { project, session };
	}
	return undefined;
}

const cachedSessions = (project: Project) => queryClient.getQueryData(sessionsQuery(project.id).queryKey);

/**
 * A session the lists don't have (older than the latest 20, or started since): each GitHub project's full list is
 * fetched, once per session asked for, and the chip drawn again (its lists are in the cache it reads).
 */
const sessionsAsked = new Set<number>();
async function findSession(id: number): Promise<void> {
	if (sessionsAsked.has(id) || listedProjects()?.available !== true) return;
	sessionsAsked.add(id);
	await refetchProjects();
	if (findShown(listedProjects(), id, cachedSessions)) return;
	const github = listedProjects()?.list.filter((project) => project.kind === "github") ?? [];
	await Promise.all(github.map((project) => queryClient.fetchQuery({ ...sessionsQuery(project.id), staleTime: 0 }).catch(() => undefined)));
}

/**
 * A coding session named by its id (its card in Main's chat), with its project, and kept current with the projects. The
 * latest that /projects carried come first; only an older one has each project's full list asked for.
 */
export function useSessionById(id: number | undefined): { project: Project; session: Session } | undefined {
	const { data: projects } = useQuery(projectsQuery);
	const github = projects?.available === true ? projects.list.filter((project) => project.kind === "github") : [];
	const latest = id === undefined ? undefined : findShown(projects, id, () => undefined);
	const older = id !== undefined && latest === undefined;
	// The project whose full list has it, once one does: only that list is kept fresh. Until then each is asked for once,
	// so a deleted session's card doesn't have every refresh list every project again.
	const holder = older ? findShown(projects, id, cachedSessions)?.project.id : undefined;
	const full = useQueries({
		queries: github.map((project) => ({
			...sessionsQuery(project.id),
			enabled: older && (holder === undefined ? (query: { state: { data?: Session[] } }) => query.state.data === undefined : holder === project.id),
			staleTime: 60_000,
		})),
		combine: (results) => results.map((result) => result.data),
	});
	return latest ?? (older ? findShown(projects, id, (project) => full[github.indexOf(project)]) : undefined);
}

/**
 * The coding session on screen, with its project, as the projects' lists have it (undefined off a session, or before
 * they are listed). Each GitHub project's full list is read from the cache: the one holding the session on screen is
 * kept fresh (listed again with the projects), the others are only read. One started since the projects were listed
 * lists them again.
 */
export function useShownSession(): { project: Project; session: Session } | undefined {
	const { data: projects } = useQuery(projectsQuery);
	const { inSession, focusId } = useApp(useShallow((s) => ({ inSession: s.conv.focus.kind === "session", focusId: s.conv.focusId })));
	const github = projects?.available === true ? projects.list.filter((project) => project.kind === "github") : [];
	const full = useQueries({
		queries: github.map((project) => ({
			...sessionsQuery(project.id),
			enabled: (query: { state: { data?: Session[] } }) => inSession && (query.state.data?.some((each) => each.conversationId === focusId) ?? false),
		})),
		combine: (results) => results.map((result) => result.data),
	});
	const fullOf = (project: Project) => full[github.indexOf(project)];
	useEffect(() => {
		if (inSession && projects?.available === true && !findShown(listedProjects(), focusId, cachedSessions)) void findSession(focusId);
	}, [inSession, focusId, projects?.available]);
	return inSession ? findShown(projects, focusId, fullOf) : undefined;
}

/** The project the chat on screen is about (its page's Ask), if it is one of those. */
export function useShownChatProject(): Project | undefined {
	const about = useApp((s) => s.conv.focus.project);
	const { data: projects } = useQuery(projectsQuery);
	return about === undefined ? undefined : projects?.list.find((project) => project.id === about);
}

export function ProjectChip() {
	const { data: projects } = useQuery(projectsQuery);
	const shown = useShownSession();
	const open = shown ? undefined : projects?.available === true ? projects.list.find((p) => p.id === projects.open) : undefined;
	const target = shown?.project ?? open;
	const name = shown ? `${shown.project.name} · ${shown.session.branch}${shown.session.pr ? ` · #${shown.session.pr}` : ""}` : (open?.name ?? "");
	const title = shown
		? `A coding session in ${shown.project.repo}, on ${shown.session.branch}${shown.session.pr ? `, PR #${shown.session.pr}${shown.session.prState ? ` (${shown.session.prState})` : ""}` : ""}`
		: open
			? `This chat works in ${open.name} (${open.path})`
			: "This chat works in a project";
	return (
		<button type="button" id="project-chip" className="chip project-chip" hidden={!target} aria-label="Open project" title={title} data-project={target?.id} onClick={() => target && goToProject(target.id)}>
			{target && <ProjectGlyph project={target} size={16} />}<span id="project-chip-name">{name}</span>
		</button>
	);
}

export function BarProjectMore() {
	return (
		<button type="button" id="bar-project-more" className="icon-button bar-project-more" aria-label="More for this project" aria-haspopup="menu" title="Upload, remove" onClick={(event) => openProjectMenu(event.currentTarget)}>
			<Icon path={MORE_ICON} size={20} />
		</button>
	);
}

export function TreeRefresh() {
	return (
		<button
			type="button"
			id="tree-refresh"
			className="icon-button tree-refresh"
			aria-label="Refresh folders"
			title="Refresh folders"
			ref={(el) => {
				refreshButton.current = el;
			}}
			onClick={() => void loadTree()}
		>
			<Icon path={REFRESH_ICON} size={20} />
			<span className="tree-refresh-label">Refresh</span>
		</button>
	);
}

/**
 * What a settled coding session's bar says in the model picker's place, "PR #182 merged" or "PR #182 closed" (state.js
 * threadHeader), with its PR's page; "" while its PR is open, it has none, or the chat isn't on screen.
 */
export function useSettledSession(): { status: string; url?: string } {
	const tab = useTab();
	const shown = useShownSession();
	const status = tab === "agent" ? threadHeader({ kind: "session" }, false, shown?.session).status : "";
	return { status, url: status && shown?.project.repo ? `https://github.com/${shown.project.repo}/pull/${shown.session.pr}` : undefined };
}

/** Shared PR metadata for the coding session on screen (header branch link and composer PR pill). */
function useShownPr() {
	const tab = useTab();
	const shown = useShownSession();
	const { status } = useSettledSession();
	if (tab !== "agent" || !shown) return undefined;
	const { branch, pr, prState } = shown.session;
	const repo = shown.project.repo;
	const prUrl = pr && repo ? `https://github.com/${repo}/pull/${pr}` : undefined;
	const merged = prState === "merged";
	const closed = prState === "closed";
	const settled = status !== "" ? (merged ? "merged" : closed ? "closed" : "done") : undefined;
	const tone = merged ? "merged" : closed ? "done" : "open";
	const label = status || (pr ? `PR #${pr}` : "");
	return { shown, branch, repo, pr, prUrl, merged, settled, tone, label };
}

export function ChatStatus() {
	const tab = useTab();
	const info = useShownPr();
	const about = useShownChatProject();
	// A project's chat: which project, and the way to its page.
	if (tab === "agent" && about)
		return (
			<span id="chat-status" className="chat-status">
				<a className="chat-status-branch chat-status-branch-link" href={projectHash(about.id)} title={`A chat about ${about.repo ?? about.name}${about.repo ? ", read on GitHub" : "'s files"}`} aria-label={`Open the project ${about.name}`}>
					<span className="chat-status-branch-name">{about.repo ?? about.name}</span>
				</a>
			</span>
		);
	if (!info) return null;
	const { shown, branch, repo, prUrl, settled, label } = info;
	return (
		<span id="chat-status" className="chat-status" data-settled={settled} title={`${repo ?? shown.project.name}, on ${branch}`}>
			{prUrl ? (
				<a
					className="chat-status-branch chat-status-branch-link"
					href={prUrl}
					target="_blank"
					rel="noopener noreferrer"
					title={`${repo ?? shown.project.name}, on ${branch} · ${label} (opens on GitHub)`}
					aria-label={`${branch}, ${label} on GitHub (opens in a new tab)`}
				>
					<span className="chat-status-branch-name">{branch}</span>
					<Icon path={EXTERNAL_ICON} className="icon chat-status-branch-out" />
				</a>
			) : (
				<span className="chat-status-branch">{branch}</span>
			)}
		</span>
	);
}

/** The project's chat a coding session was started from, while that chat is there. */
export function FromChatChip() {
	const tab = useTab();
	const from = useShownSession()?.session.fromChat;
	const chat = useApp((s) => (from === undefined ? undefined : s.conv.summaries.find((row) => row.id === from)));
	if (tab !== "agent" || !chat) return null;
	const title = chat.title || "Untitled chat";
	return (
		<a className="changes-chip from-chat-chip" href={chatHash(chat.id)} title={`Started from the chat: ${title}`} aria-label={`Started from the chat: ${title}`}>
			<Icon path={ASK_ICON} size={16} />
			<span className="from-chat-name">{title}</span>
		</a>
	);
}

/** The coding session's PR pill, shown above the composer alongside ChangesChip. */
export function PrChip() {
	const info = useShownPr();
	if (!info?.pr) return null;
	const { prUrl, merged, tone, label } = info;
	const inner = (
		<>
			<PrGlyph merged={merged} />
			<span>{label}</span>
		</>
	);
	if (!prUrl) return <span className={`changes-chip pr-chip pr-${tone}`}>{inner}</span>;
	return (
		<a
			className={`changes-chip pr-chip pr-${tone}`}
			href={prUrl}
			target="_blank"
			rel="noopener noreferrer"
			title={`${label}: opens on GitHub`}
			aria-label={`${label} on GitHub (opens in a new tab)`}
		>
			{inner}
			<Icon path={EXTERNAL_ICON} className="icon pr-chip-out" />
		</a>
	);
}
