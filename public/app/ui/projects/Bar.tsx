/* The bar's project pieces: the project chip, a project page's ⋯ on a phone, and Files' Reload. */
import { useQueries, useQuery } from "@tanstack/react-query";
import { useEffect } from "react";
import { useApp, useShallow } from "../../store/hooks.ts";
import { queryClient } from "../../store/queries.ts";
import { goToProject, refetchProjects, sessionsQuery } from "./data.ts";
import { listedProjects, type Project, type Projects, projectsQuery, type Session } from "../../store/projects.ts";
import { loadTree, refreshButton } from "./folders.ts";
import { openProjectMenu } from "./menu.tsx";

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

/** #project-chip: the open project's name, or a coding session's project, branch and PR; a tap shows its page. */
export function ProjectChip() {
	const { data: projects } = useQuery(projectsQuery);
	const { inSession, focusId } = useApp(useShallow((s) => ({ inSession: s.conv.focus.kind === "session", focusId: s.conv.focusId })));
	const github = projects?.available === true ? projects.list.filter((project) => project.kind === "github") : [];
	// Each GitHub project's full list, as the cache has it: the one holding the session on screen is kept fresh (listed
	// again with the projects), the others are only read.
	const full = useQueries({
		queries: github.map((project) => ({
			...sessionsQuery(project.id),
			enabled: (query: { state: { data?: Session[] } }) => inSession && (query.state.data?.some((each) => each.conversationId === focusId) ?? false),
		})),
		combine: (results) => results.map((result) => result.data),
	});
	const fullOf = (project: Project) => full[github.indexOf(project)];
	const shown = inSession ? findShown(projects, focusId, fullOf) : undefined;
	// A coding session's chip names its project and branch; one started since the projects were listed lists them again.
	useEffect(() => {
		if (inSession && projects?.available === true && !findShown(listedProjects(), focusId, cachedSessions)) void findSession(focusId);
	}, [inSession, focusId, projects?.available]);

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
			<svg className="icon" viewBox="0 0 20 20" width="16" height="16" aria-hidden="true"><path d="M3 6a1.5 1.5 0 0 1 1.5-1.5h3.2l1.6 1.8h6.2A1.5 1.5 0 0 1 17 7.8v6.7a1.5 1.5 0 0 1-1.5 1.5h-11A1.5 1.5 0 0 1 3 14.5Z" /></svg><span id="project-chip-name">{name}</span>
		</button>
	);
}

/** #bar-project-more: on a project's page on a phone, its ⋯ menu in the bar. */
export function BarProjectMore() {
	return (
		<button type="button" id="bar-project-more" className="icon-button bar-project-more" aria-label="More for this project" aria-haspopup="menu" title="Upload, remove" onClick={(event) => openProjectMenu(event.currentTarget)}>
			<svg className="icon" viewBox="0 0 20 20" width="20" height="20" aria-hidden="true"><path d="M5 10h.01M10 10h.01M15 10h.01" /></svg>
		</button>
	);
}

/** #tree-refresh: Files' Reload the folders. */
export function TreeRefresh() {
	return (
		<button
			type="button"
			id="tree-refresh"
			className="icon-button tree-refresh"
			aria-label="Reload the folders"
			title="Reload the folders"
			ref={(el) => {
				refreshButton.current = el;
			}}
			onClick={() => void loadTree()}
		>
			<svg className="icon" viewBox="0 0 20 20" width="20" height="20" aria-hidden="true"><path d="M15.5 10a5.5 5.5 0 1 1-1.6-3.9M15.5 4v3h-3" /></svg>
		</button>
	);
}
