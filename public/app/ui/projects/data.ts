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
import { endSavedEdit, mainModel, projectHash, sessionHash, sessionModel, sessionRequest, sessionStartBody, sessionTaskKey, sessionTaskTooLong, sizeLabel, type trashSession } from "../../state.js";
import { MAX_ATTACHMENT_BYTES } from "../../lib/files.ts";
import { toast } from "../../lib/toast.ts";
import { app } from "../../store/app.ts";
import { current, notify } from "../../store/conversation.ts";
import { api, authHeaders, getOrNothing, qk, queryClient, refreshSideListsNow } from "../../store/queries.ts";
import { applyRoute } from "../../store/route.ts";
import { type FileListing, listedProjects, type Project, type PullRequest, type Session, type TrashListing } from "../../store/projects.ts";
import type { Attachment, Photo } from "../../store/types.ts";
import { MAX_PHOTO_CHARS, MAX_PHOTOS, shrink, submitText, uploadAttachment } from "../composer/compose.ts";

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

/** Live open pull requests + count for a GitHub project (GET /projects/:id/prs), merged with tracked CI/review state. */
export type ProjectPrs = { openCount: number; more: boolean; live: boolean; prs: PullRequest[] };

export const projectPrsQuery = (id: string) =>
	queryOptions({
		queryKey: qk.project(id, "prs"),
		queryFn: (): Promise<ProjectPrs> => api<ProjectPrs>(`/projects/${id}/prs`),
		staleTime: 60_000,
	});

/**
 * The bar's lists asked for again now (app.js refreshGit: /git, /projects and with them the shown project's files,
 * trash and sessions, then /helpers and /gallery), after an action here changed them. With the page hidden they are
 * only marked stale, to be listed when it is back.
 */
export const refreshGit = refreshSideListsNow;

/** GET /projects again now, and wait for it. */
export function refetchProjects(): Promise<void> {
	return queryClient.refetchQueries({ queryKey: qk.projects, exact: true });
}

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

/* ---------- The region's own state: what is typed or on its way, kept across pages and refreshes ---------- */

type TrashSession = ReturnType<typeof trashSession>;
export type Shown = { url: string; name: string; type: string; seq: number; revoke: boolean; onSave?: (content: string) => Promise<void> };

/**
 * A file added to a New session's task. `file`: it uploaded, so the task names it and the session can save it into its
 * checkout as it is. `photo`: a picture's shrunk copy, sent with the task for the model to look at. A picture has both
 * while the photos one message carries allow; neither is never kept.
 */
export type SessionFile = { key: number; name: string; file?: Attachment; photo?: Photo };

type Local = {
	/** id → instructions being typed (kept across refreshes, and a visit to another project). */
	drafts: Record<string, string>;
	/** id → the editing of its instructions (a session, new each time Edit is tapped). */
	editing: Record<string, number>;
	/** id → "Uploading 2 of 5…", while its files go up. */
	uploads: Record<string, string>;
	/** What is typed in each project's New session box. */
	sessionDrafts: Record<string, string>;
	/** The files added to each project's New session task, in the order they were added. */
	sessionFiles: Record<string, SessionFile[]>;
	/** id → how many picks of files for its task are still going up: its Start waits for them. */
	sessionAttaching: Record<string, number>;
	/**
	 * id → why its last New session didn't start, shown under its task box until the task changes or a start is tried
	 * again. Here, not in the box: the box is drawn anew when the screen crosses the narrow layout's width (in the card,
	 * or at the page's foot), and a start that fails after that must still be said.
	 */
	sessionErrors: Record<string, string>;
	/**
	 * id → the model picked for its next coding sessions (`provider/modelId`); none, Main's. Here, not in the card, so the
	 * bar's New session sends the same one as the card's arrow. Kept after a start, as the chat's picker keeps its pick:
	 * a few sessions in a row on one model shouldn't each need it picked again (the task, used up, is cleared).
	 */
	sessionModels: Record<string, string>;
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
	/** Project id whose icon picker popover is open (from its header button or ⋯ menu). */
	iconPicker?: string;
};

export const local = createStore<Local>(() => ({ drafts: {}, editing: {}, uploads: {}, sessionDrafts: {}, sessionFiles: {}, sessionAttaching: {}, sessionErrors: {}, sessionModels: {}, starting: {}, trashSeq: 0 }));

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

/* ---------- New session: the card's arrow and Enter, and the bar's button ---------- */

let fileKeys = 0;

/**
 * Files picked for project `id`'s New session task. Each uploads as it is, pictures too: a session's work is in a
 * repo, where a logo or a screenshot is as often a file to commit as something to look at (the chat's composer sends a
 * picture only to be seen). A picture also goes shrunk with the task, for the model to see, while one message's photos
 * allow (MAX_PHOTOS, MAX_PHOTO_CHARS); past that it is only the file. One that didn't upload is said, and a picture is
 * then still sent to be seen.
 */
export async function addSessionFiles(id: string, chosen: File[]): Promise<void> {
	if (chosen.length === 0) return;
	const count = (by: number) => local.setState((s) => ({ sessionAttaching: withKey(s.sessionAttaching, id, (s.sessionAttaching[id] ?? 0) + by || undefined) }));
	count(1);
	try {
		for (const each of chosen) {
			const picture = each.type.startsWith("image/");
			let file: Attachment | undefined;
			let failure: string | undefined;
			try {
				file = await uploadAttachment(each);
			} catch (error) {
				failure = errorText(error);
			}
			const shrunk = picture ? await shrink(each).catch(() => undefined) : undefined;
			// Whether one more photo fits is asked of the list as it is now, with nothing awaited before it is added: one
			// may have been removed, or another pick's landed, while this one went up and was shrunk.
			const photos = (local.getState().sessionFiles[id] ?? []).flatMap((item) => (item.photo ? [item.photo] : []));
			const photo = shrunk && photos.length < MAX_PHOTOS && photos.reduce((sum, p) => sum + p.data.length, shrunk.data.length) <= MAX_PHOTO_CHARS ? shrunk : undefined;
			if (failure !== undefined) notify("error", photo ? `Could not attach ${each.name} as a file (${failure}): the session will see the picture, but can't save it.` : `Could not attach ${each.name}: ${failure}`);
			if (file === undefined && photo === undefined) continue;
			const added: SessionFile = { key: ++fileKeys, name: each.name, ...(file && { file }), ...(photo && { photo }) };
			local.setState((s) => ({ sessionFiles: { ...s.sessionFiles, [id]: [...(s.sessionFiles[id] ?? []), added] } }));
		}
	} finally {
		count(-1);
	}
}

/** One of the task's files taken off again (its key: the list may have changed since it was drawn). */
export function dropSessionFile(id: string, key: number): void {
	local.setState((s) => {
		const left = (s.sessionFiles[id] ?? []).filter((item) => item.key !== key);
		return { sessionFiles: withKey(s.sessionFiles, id, left.length > 0 ? left : undefined) };
	});
}

/**
 * Each project's New session not yet confirmed: its task, the model it would run on and its requestId. A retry of the
 * same task on the same model after a failure (its answer lost, say) sends the same requestId, so the server gives back
 * the session it made rather than a second one; it ignores the model then, so a changed model is a new request. The
 * model is the one in effect, not the one sent: Main's by name when none is sent, so Main moving to another model
 * between the tries is a change, and a pick that Main has moved onto (no longer sent) is not.
 */
const sessionRequests = new Map<string, { task: string; model: string; requestId: string }>();

/**
 * The model a new session in project `id` is asked for (state.js sessionModel): its pick, checked against the models
 * offered now and Main's; "" for Main's. A pick the listed models no longer offer is dropped from the store too (not
 * while none are listed yet, nor one that is only Main's model now: that is still a pick, sent once Main moves off it).
 */
function pickedModel(id: string): string {
	const { choices, summaries } = current();
	const pick = local.getState().sessionModels[id];
	if (pick && choices.length > 0 && sessionModel(pick, choices, "") === "") local.setState((s) => ({ sessionModels: withKey(s.sessionModels, id, undefined) }));
	return sessionModel(pick, choices, mainModel(summaries));
}

/**
 * Start a session in `project` with the box's task (or none) and the files added to it, on the picked model, then show
 * its chat. The task names each file that uploaded (the composer's line, which the session's attachment tool reads) and
 * carries the pictures' shrunk copies. Why it didn't start, if it didn't.
 */
export async function startSession(project: Project, task: string): Promise<string | undefined> {
	const { id } = project;
	if (local.getState().starting[id]) return undefined;
	const failedFor = (why: string) => {
		local.setState((s) => ({ sessionErrors: withKey(s.sessionErrors, id, why) }));
		return why;
	};
	clearSessionError(id);
	if (local.getState().sessionAttaching[id]) return failedFor("its files are still uploading.");
	const files = local.getState().sessionFiles[id] ?? [];
	const photos = files.flatMap((item) => (item.photo ? [item.photo] : []));
	const text = submitText(
		task.trim(),
		files.flatMap((item) => (item.file ? [item.file] : [])),
	);
	const long = sessionTaskTooLong(text, files.filter((item) => item.file).length);
	if (long !== undefined) return failedFor(long);
	local.setState((s) => ({ starting: { ...s.starting, [id]: true } }));
	// The same task on the same model tried again keeps its requestId; a changed one is a new start.
	const model = pickedModel(id);
	const request = sessionRequest(sessionRequests.get(id), sessionTaskKey(text, photos), model || mainModel(current().summaries), () => crypto.randomUUID());
	sessionRequests.set(id, request);
	const hash = projectHash(id);
	try {
		const body = await api<{ session: { conversationId: number } }>(`/projects/${id}/sessions`, { method: "POST", body: JSON.stringify(sessionStartBody(text, request.requestId, model, photos)) });
		sessionRequests.delete(id);
		// The task and its files are used up; the model stays picked (Local.sessionModels).
		local.setState((s) => ({ sessionDrafts: withKey(s.sessionDrafts, id, undefined), sessionFiles: withKey(s.sessionFiles, id, undefined) }));
		await Promise.all([refetchProjects(), queryClient.fetchQuery({ ...sessionsQuery(id), staleTime: 0 }).catch(() => undefined)]);
		// Its chat, unless the user went elsewhere meanwhile: then it is only listed.
		if (location.hash === hash) location.hash = sessionHash(body.session.conversationId);
		return undefined;
	} catch (error) {
		const why = errorText(error);
		// The page says it under the box; a toast only when the user has gone elsewhere and wouldn't see it.
		if (location.hash !== hash) toast("error", `The session didn't start in ${project.name}: ${why}`);
		return failedFor(why);
	} finally {
		local.setState((s) => ({ starting: withKey(s.starting, id, undefined) }));
	}
}

/** What is said under a project's task box is no longer so (the task changed, files were added, a start is tried again). */
export function clearSessionError(id: string): void {
	if (local.getState().sessionErrors[id] !== undefined) local.setState((s) => ({ sessionErrors: withKey(s.sessionErrors, id, undefined) }));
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

/** Open or close a project's icon picker popover. */
export function setProjectIconPicker(id: string | undefined): void {
	local.setState({ iconPicker: id });
}

/* ---------- A folder's files: viewed and downloaded as blobs (a plain link would carry no token before Access) ---------- */

export const projectFileUrl = (id: string, path: string): string => `/projects/${id}/file?path=${encodeURIComponent(path)}`;

export async function projectFileBlob(id: string, path: string): Promise<Blob> {
	const response = await fetch(projectFileUrl(id, path), { headers: authHeaders() });
	if (!response.ok) throw new Error(((await response.json().catch(() => ({}))) as { error?: string }).error ?? `${path}: ${response.status}`);
	return response.blob();
}

export async function saveProjectFile(id: string, path: string, content: string): Promise<void> {
	const limit = listedProjects()?.limits.fileBytes ?? MAX_ATTACHMENT_BYTES;
	const blob = new Blob([content], { type: "text/plain; charset=utf-8" });
	if (blob.size > limit) throw new Error(`${path} is over ${sizeLabel(limit)}`);
	const response = await fetch(projectFileUrl(id, path), {
		method: "PUT",
		headers: authHeaders({ "content-type": "application/octet-stream" }),
		body: blob,
	});
	const result = (await response.json().catch(() => ({}))) as { error?: string };
	if (!response.ok) throw new Error(result.error ?? `${path}: save failed (${response.status})`);
	await queryClient.fetchQuery({ ...filesQuery(id), staleTime: 0 });
	await refreshGit();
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
