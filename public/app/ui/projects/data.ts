/*
 * The projects region's lists (TanStack Query) and what more than one of its files does with them: GET /git, the added
 * projects (GET /projects), a folder's files and trash, a GitHub project's sessions; the region's own small store for
 * what is typed or on its way and must outlive a page (instructions being edited, an upload, a New session, the trash
 * and the viewer); and the actions every card shares. A refresh is TanStack's: invalidating ["projects"] lists a
 * shown project's files, trash and sessions afresh with it (their keys are under it), as app.js loadProjects did.
 */
import { queryOptions } from "@tanstack/react-query";
import { createStore } from "zustand/vanilla";
import { useStore } from "zustand";
import { endSavedEdit, projectHash, type trashSession } from "../../state.js";
import { app } from "../../store/app.ts";
import { notify } from "../../store/conversation.ts";
import { api, authHeaders, getOrNothing, qk, queryClient } from "../../store/queries.ts";
import { applyRoute } from "../../store/route.ts";
import type { FileListing, Git, Project, Projects, Session, TrashListing } from "./types.ts";

/** When `available` last came back false, /projects is asked again after this long. */
const PROJECTS_RECHECK_MS = 5 * 60_000;

const NO_GIT: Git = { repos: [], github: [] };

/**
 * GET /git: the machines' repos and the agent's PRs. No answer (offline, or no machine answered) keeps the repos last
 * seen, so the bar and the diff's file list stay as they were.
 */
export const gitQuery = queryOptions({
	queryKey: qk.git,
	queryFn: async (): Promise<Git> => {
		const git = await getOrNothing<Partial<Git>>("/git");
		if (!git) return queryClient.getQueryData<Git>(qk.git) ?? NO_GIT;
		return { machine: git.machine, repos: git.repos ?? [], github: git.github ?? [] };
	},
	refetchOnWindowFocus: true,
});

/**
 * GET /projects. A server from before projects answers 404 here (api() reads a page that isn't JSON as {}: only a list
 * of projects says the server has them), and the bar then shows only the agent's repos, as it always has. Never throws.
 */
export const projectsQuery = queryOptions({
	queryKey: qk.projects,
	queryFn: async (): Promise<Projects> => {
		const last = queryClient.getQueryData<Projects>(qk.projects);
		if (last?.available === false && Date.now() - (last.checkedAt ?? 0) < PROJECTS_RECHECK_MS) return last;
		try {
			const body = await api<Partial<Omit<Projects, "list" | "available">> & { projects?: Project[] }>("/projects");
			if (!Array.isArray(body.projects)) throw new Error("no projects here");
			const { projects: list, ...rest } = body;
			return { github: false, folders: false, limits: {}, ...rest, available: true, list, open: body.open ?? null };
		} catch (error) {
			// Offline (fetch's TypeError): the projects last listed stay. Anything else: this server has none.
			if (last?.available && error instanceof TypeError) return last;
			return { github: false, folders: false, limits: {}, ...last, available: false, list: [], open: null, checkedAt: Date.now() };
		}
	},
	staleTime: PROJECTS_RECHECK_MS,
	refetchOnWindowFocus: true,
});

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/**
 * A folder's files ({ files, bytes }, or { error }), for its page. Forgotten when the page leaves it (gcTime 0), and
 * listed again when it next opens, as app.js kept only the shown folder's.
 */
export const filesQuery = (id: string) =>
	queryOptions({
		queryKey: qk.project(id, "files"),
		queryFn: (): Promise<FileListing> => api<FileListing>(`/projects/${id}/files`).catch((error: unknown) => ({ error: errorText(error) })),
		gcTime: 0,
	});

/** A folder's recently deleted files (or { error }): its count is on the page, its list in the trash dialog. */
export const trashQuery = (id: string) =>
	queryOptions({
		queryKey: qk.project(id, "trash"),
		queryFn: (): Promise<TrashListing> =>
			api<{ files?: TrashListing }>(`/projects/${id}/trash`).then(
				(body) => body.files ?? [],
				(error: unknown) => ({ error: errorText(error) }),
			),
		gcTime: 0,
	});

/** Each GitHub project's full list of sessions (GET /projects/:id/sessions): /projects carries only the latest 20. */
export const sessionsQuery = (id: string) =>
	queryOptions({
		queryKey: qk.project(id, "sessions"),
		// A failure throws, and the list last fetched (else the capped list from /projects) stands in.
		queryFn: async (): Promise<Session[]> => (await api<{ sessions?: Session[] }>(`/projects/${id}/sessions`)).sessions ?? [],
	});

/** A project's sessions: the full list once fetched, else the latest that /projects carried. */
export function sessionsOf(project: Project, full: Session[] | undefined = queryClient.getQueryData(sessionsQuery(project.id).queryKey)): Session[] {
	return full ?? project.sessions ?? [];
}

/**
 * The bar's lists asked for again now (app.js refreshGit: /git, /projects and with them the shown project's files,
 * trash and sessions, then /helpers and /gallery), after an action here changed them. With the page hidden they are
 * only marked stale, to be listed when it is back.
 */
export async function refreshGit(): Promise<void> {
	const refetchType = document.visibilityState === "visible" ? "active" : "none";
	await Promise.all([qk.git, qk.projects, qk.helpers, qk.gallery].map((queryKey) => queryClient.invalidateQueries({ queryKey, refetchType })));
}

/** GET /projects again now, and wait for it. */
export function refetchProjects(): Promise<void> {
	return queryClient.refetchQueries({ queryKey: qk.projects, exact: true });
}

/** The projects as last listed (none yet: undefined). */
export const listedProjects = (): Projects | undefined => queryClient.getQueryData<Projects>(qk.projects);

/** The added project whose page is on screen, while one is. */
export function shownProject(): Project | undefined {
	const id = app.getState().ui.projectShown;
	return id === undefined ? undefined : listedProjects()?.list.find((p) => p.id === id);
}

/** Show a project's page through the URL (pushed, so Back returns): the route shows it. */
export function goToProject(id: string): void {
	if (location.hash === projectHash(id)) applyRoute();
	else location.hash = projectHash(id);
}

/** A failure said as a notice. */
export function failed(error: unknown): void {
	notify("error", errorText(error));
}

/**
 * A project's action: a failure becomes a notice, then the bar is listed afresh. `run` answering false: nothing
 * changed (a download, a view), so no refresh.
 */
export async function projectAction(run: () => Promise<unknown>): Promise<void> {
	try {
		if ((await run()) === false) return;
	} catch (error) {
		failed(error);
	}
	await refreshGit();
}

/* ---------- The region's own state: what is typed or on its way, kept across pages and refreshes ---------- */

type TrashSession = ReturnType<typeof trashSession>;
export type Shown = { url: string; name: string; type: string; seq: number; revoke: boolean };

type Local = {
	/** id → instructions being typed (kept across refreshes, and a visit to another project). */
	drafts: Record<string, string>;
	/** id → the editing of its instructions (a session, new each time Edit is tapped). */
	editing: Record<string, number>;
	/** id → "Uploading 2 of 5…", while its files go up. */
	uploads: Record<string, string>;
	/** What is typed in each project's New session box. */
	sessionDrafts: Record<string, string>;
	/** Projects whose New session is on its way. */
	starting: Record<string, true>;
	/**
	 * Recently deleted's opening while it is open (state.js trashSession): a Restore's failure is said in it (its notice
	 * would be behind it). Changed in place by settleRestore; `trashSeq` is bumped when it is.
	 */
	trash?: TrashSession;
	trashSeq: number;
	/** The file the viewer shows, while it is open. */
	viewer?: Shown;
};

export const local = createStore<Local>(() => ({ drafts: {}, editing: {}, uploads: {}, sessionDrafts: {}, starting: {}, trashSeq: 0 }));

export function useLocal<T>(select: (state: Local) => T): T {
	return useStore(local, select);
}

/** `record` with `key` set to `value`, or without it (undefined). */
export function withKey<T>(record: Record<string, T>, key: string, value: T | undefined): Record<string, T> {
	const next = { ...record };
	if (value === undefined) delete next[key];
	else next[key] = value;
	return next;
}

let editSessions = 0;

/** Edit tapped: a new editing of `id`'s instructions. */
export function startEdit(id: string): void {
	local.setState((s) => ({ editing: { ...s.editing, [id]: ++editSessions } }));
}

/** Cancel or Escape: the editing ends and what was typed goes. */
export function endEdit(id: string): void {
	local.setState((s) => ({ editing: withKey(s.editing, id, undefined), drafts: withKey(s.drafts, id, undefined) }));
}

/** state.js endSavedEdit over the store's records: whether the editing a Save came from ended. */
export function endSaved(id: string, session: number, sent: string, saved: string): boolean {
	const { editing, drafts } = local.getState();
	const editingMap = new Map(Object.entries(editing));
	const draftsMap = new Map(Object.entries(drafts));
	if (!endSavedEdit(editingMap, draftsMap, id, session, sent, saved)) return false;
	local.setState({ editing: Object.fromEntries(editingMap), drafts: Object.fromEntries(draftsMap) });
	return true;
}

/** Recently deleted closes (its opening speaks there no more). */
export function closeTrash(): void {
	if (local.getState().trash) local.setState({ trash: undefined });
}

/** The trash opening changed in place (a Restore started or settled): drawn again. */
export function trashChanged(): void {
	local.setState((s) => ({ trashSeq: s.trashSeq + 1 }));
}

/* ---------- A folder's files: viewed and downloaded as blobs (a plain link would carry no token before Access) ---------- */

export const projectFileUrl = (id: string, path: string): string => `/projects/${id}/file?path=${encodeURIComponent(path)}`;

export async function projectFileBlob(id: string, path: string): Promise<Blob> {
	const response = await fetch(projectFileUrl(id, path), { headers: authHeaders() });
	if (!response.ok) throw new Error(((await response.json().catch(() => ({}))) as { error?: string }).error ?? `${path}: ${response.status}`);
	return response.blob();
}

export async function downloadProjectFile(id: string, path: string): Promise<void> {
	const url = URL.createObjectURL(await projectFileBlob(id, path));
	const link = Object.assign(document.createElement("a"), { href: url, download: path.split("/").at(-1) ?? path });
	document.body.append(link);
	link.click();
	link.remove();
	setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function plural(n: number, word: string): string {
	return `${n} ${word}${n === 1 ? "" : "s"}`;
}
