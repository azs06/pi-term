/*
 * A refresh is TanStack's: invalidating ["projects"] lists a shown project's files, trash and sessions afresh with it
 * (their keys are under it).
 */
import { queryOptions } from "@tanstack/react-query";
import { createStore } from "zustand/vanilla";
import { useStore } from "zustand";
import { askStartBody, chatHash, endSavedEdit, mainModel, projectHash, sessionHash, sessionModel, sessionRequest, sessionStartBody, sessionTaskKey, sessionTaskTooLong, sizeLabel, type trashSession } from "../../state.js";
import { saveBlob } from "../../lib/save.ts";
import { MAX_ATTACHMENT_BYTES } from "../../lib/files.ts";
import { toast } from "../../lib/toast.ts";
import { app } from "../../store/app.ts";
import { chatAsked } from "../../store/handed.ts";
import { current, notify } from "../../store/conversation.ts";
import { api, type ApiError, authHeaders, qk, queryClient, refreshSideListsNow } from "../../store/queries.ts";
import { applyRoute } from "../../store/route.ts";
import { type FileListing, listedProjects, type Project, type ProjectChat, type PullRequest, type Session, type TrashListing } from "../../store/projects.ts";
import type { Attachment, Photo, Runner } from "../../store/types.ts";
import { MAX_PHOTO_CHARS, MAX_PHOTOS, shrink, submitText, uploadAttachment } from "../composer/compose.ts";
import { AUTO, runnerPlace, SANDBOX } from "../machines/machines.ts";

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** Forgotten when the page leaves it (gcTime 0), and listed again when it next opens */
export const filesQuery = (id: string) =>
	queryOptions({
		queryKey: qk.project(id, "files"),
		queryFn: (): Promise<FileListing> => api<FileListing>(`/projects/${id}/files`).catch((error: unknown) => ({ error: errorText(error) })),
		gcTime: 0,
	});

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

/** Each project's full list of chats (GET /projects/:id/chats), as sessionsQuery. */
export const chatsQuery = (id: string) =>
	queryOptions({
		queryKey: qk.project(id, "chats"),
		queryFn: async (): Promise<ProjectChat[]> => (await api<{ chats?: ProjectChat[] }>(`/projects/${id}/chats`)).chats ?? [],
	});

/** Why git isn't protected in a clone, or on the whole runner. */
type GuardOff = "many" | "planted" | "unguarded";
/** Where a project's sessions work on one runner. `folder`: what one would use now, absent for a copy; `copy`: always a copy; a clone's `why`: it isn't used now. */
export type RunnerFolderUse = { runnerId: string; name: string; online: boolean; guardsGit?: boolean; why?: "outdated" | GuardOff; folder?: string; clones?: { path: string; branch?: string; dirty?: boolean; why?: "dirty" | "busy" | GuardOff }[]; copy: boolean };

/** GET /projects/:id/folders; null from a server without it, while any other failure throws. The awake runners are asked, so it can take a few seconds. */
export const projectFoldersQuery = (id: string) =>
	queryOptions({
		queryKey: qk.project(id, "folders"),
		queryFn: (): Promise<RunnerFolderUse[] | null> => api<{ runners?: RunnerFolderUse[] }>(`/projects/${id}/folders`).then(
				(body) => body.runners ?? null,
				(error: ApiError) => {
					if (error.status === 404 || error.status === 405) return null;
					throw error;
				},
			),
		staleTime: 30_000,
	});

export type ProjectPrs = { openCount: number; more: boolean; live: boolean; prs: PullRequest[] };

export const projectPrsQuery = (id: string) =>
	queryOptions({
		queryKey: qk.project(id, "prs"),
		queryFn: (): Promise<ProjectPrs> => api<ProjectPrs>(`/projects/${id}/prs`),
		staleTime: 60_000,
	});

/** With the page hidden the lists are only marked stale, to be listed when it is back */
export const refreshGit = refreshSideListsNow;

export function refetchProjects(): Promise<void> {
	return queryClient.refetchQueries({ queryKey: qk.projects, exact: true });
}

export function shownProject(): Project | undefined {
	const id = app.getState().ui.projectShown;
	return id === undefined ? undefined : listedProjects()?.list.find((p) => p.id === id);
}

export function goToProject(id: string): void {
	if (location.hash === projectHash(id)) applyRoute();
	else location.hash = projectHash(id);
}

export function failed(error: unknown): void {
	notify("error", errorText(error));
}

/** To the project's page, its task box focused (the sidebar's Ask). */
export function askAbout(id: string): void {
	local.setState({ askFocus: id });
	goToProject(id);
}

type TrashSession = ReturnType<typeof trashSession>;
export type Shown = { url: string; name: string; type: string; seq: number; revoke: boolean; onSave?: (content: string) => Promise<void> };

/**
 * A file added to a New session's task. `file`: it uploaded, so the task names it and the session can save it into its
 * checkout as it is. `photo`: a picture's shrunk copy, sent with the task for the model to look at. A picture has both
 * while the photos one message carries allow; neither is never kept.
 */
export type SessionFile = { key: number; name: string; file?: Attachment; photo?: Photo };

/** What a project's task box starts: a chat (which reads a repo through GitHub, or a folder's files), or a coding session. */
export type Start = "ask" | "session";

type Local = {
	/** id → instructions being typed (kept across refreshes, and a visit to another project). */
	drafts: Record<string, string>;
	/** id → the editing of its instructions (a session, new each time Edit is tapped). */
	editing: Record<string, number>;
	/** id → "Uploading 2 of 5…", while its files go up. */
	uploads: Record<string, string>;
	sessionDrafts: Record<string, string>;
	sessionFiles: Record<string, SessionFile[]>;
	/** id → how many picks of files for its task are still going up: its Start waits for them. */
	sessionAttaching: Record<string, number>;
	/**
	 * id → that its last start failed, and why, shown under its task box until the task changes or a start is tried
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
	/** id → where its next coding sessions run, as `where` says it (docs/where-it-runs.md); none, Auto. Kept as the model is. */
	sessionPlaces: Record<string, string>;
	/** id → what its task box is starting now. */
	starting: Record<string, Start>;
	/** The project whose task box takes the focus as its page shows (askAbout). */
	askFocus?: string;
	/**
	 * Recently deleted's opening while it is open (state.js trashSession): a Restore's failure is said in it (its notice
	 * would be behind it). Changed in place by settleRestore; `trashSeq` is bumped when it is.
	 */
	trash?: TrashSession;
	trashSeq: number;
	viewer?: Shown;
	iconPicker?: string;
};

export const local = createStore<Local>(() => ({ drafts: {}, editing: {}, uploads: {}, sessionDrafts: {}, sessionFiles: {}, sessionAttaching: {}, sessionErrors: {}, sessionModels: {}, sessionPlaces: {}, starting: {}, trashSeq: 0 }));

export function useLocal<T>(select: (state: Local) => T): T {
	return useStore(local, select);
}

export function withKey<T>(record: Record<string, T>, key: string, value: T | undefined): Record<string, T> {
	const next = { ...record };
	if (value === undefined) delete next[key];
	else next[key] = value;
	return next;
}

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
			if (failure !== undefined) notify("error", photo ? `Could not attach ${each.name} as a file (${failure}): the agent will see the picture, but can't save it.` : `Could not attach ${each.name}: ${failure}`);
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
 * Each project's New session not yet confirmed: its task, the model and place it would run on and its requestId. A retry of the
 * same task on the same model after a failure (its answer lost, say) sends the same requestId, so the server gives back
 * the session it made rather than a second one; it ignores the rest then, so a changed model or place is a new request. The
 * model is the one in effect, not the one sent: Main's by name when none is sent, so Main moving to another model
 * between the tries is a change, and a pick that Main has moved onto (no longer sent) is not.
 */
const sessionRequests: Record<Start, Map<string, { task: string; model: string; where?: string; requestId: string }>> = { ask: new Map(), session: new Map() };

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
 * Where a new session in project `id` is asked to run: its pick, "" for Auto. One whose runner was removed, or with no
 * sandbox any more, is dropped, as the box no longer shows it; a runner asleep is still asked for, and refused in words.
 */
export function placePicked(pick: string | undefined, runners: readonly Runner[], sandbox: boolean | undefined): string {
	if (!pick || pick === AUTO) return "";
	if (pick === SANDBOX) return sandbox === false ? "" : pick;
	return runners.length === 0 || runners.some((r) => runnerPlace(r.runnerId) === pick) ? pick : "";
}

/** The runners that can't hold a checkout of `project`: none granted, and no local folder set there for it. */
export function unfitRunners(project: Project, runners: readonly Runner[]): string[] {
	return runners.filter((r) => r.canHostSessions === false && !project.localPaths?.[r.runnerId]).map((r) => r.runnerId);
}

/**
 * Start a session in `project` with the box's task (or none) and the files added to it, on the picked model and place, then show
 * its chat. The task names each file that uploaded (the composer's line, which the session's attachment tool reads) and
 * carries the pictures' shrunk copies. Why it didn't start, if it didn't.
 */
export function startSession(project: Project, task: string): Promise<string | undefined> {
	return start(project, task, "session");
}

/** The same for what the box sends: a chat about the project (POST /projects/:id/chats), which starts no machine. */
export function askProject(project: Project, question: string): Promise<string | undefined> {
	return start(project, question, "ask");
}

async function start(project: Project, task: string, kind: Start): Promise<string | undefined> {
	const { id } = project;
	const ask = kind === "ask";
	if (local.getState().starting[id]) return undefined;
	const failedFor = (why: string) => {
		local.setState((s) => ({ sessionErrors: withKey(s.sessionErrors, id, `The ${ask ? "chat" : "session"} didn't start: ${why}`) }));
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
	local.setState((s) => ({ starting: { ...s.starting, [id]: kind } }));
	// The same task on the same model and place tried again keeps its requestId; a changed one is a new start.
	const model = pickedModel(id);
	const { runners, machine } = current();
	// A chat about the project runs nothing on a machine, so it takes no place.
	const where = project.kind !== "github" ? "" : placePicked(local.getState().sessionPlaces[id], runners, machine ? machine.cloud === true : undefined);
	const request = sessionRequest(sessionRequests[kind].get(id), sessionTaskKey(text, photos), model || mainModel(current().summaries), () => crypto.randomUUID(), where);
	sessionRequests[kind].set(id, request);
	const hash = projectHash(id);
	try {
		const post = <T>(part: string, body: unknown) => api<T>(`/projects/${id}/${part}`, { method: "POST", body: JSON.stringify(body) });
		const chatOf = async () => {
			const { id: made } = (await post<{ conversation: { id: number } }>("chats", askStartBody(text, request.requestId, model, photos, where))).conversation;
			chatAsked(made);
			return chatHash(made);
		};
		const chat = ask
			? await chatOf()
			: sessionHash((await post<{ session: { conversationId: number } }>("sessions", sessionStartBody(text, request.requestId, model, photos, where))).session.conversationId);
		sessionRequests[kind].delete(id);
		// The task and its files are used up; the model and place stay picked (Local.sessionModels, sessionPlaces).
		local.setState((s) => ({ sessionDrafts: withKey(s.sessionDrafts, id, undefined), sessionFiles: withKey(s.sessionFiles, id, undefined) }));
		const listed: Promise<unknown> = ask ? queryClient.fetchQuery({ ...chatsQuery(id), staleTime: 0 }) : queryClient.fetchQuery({ ...sessionsQuery(id), staleTime: 0 });
		await Promise.all([refetchProjects(), listed.catch(() => undefined)]);
		// Its chat, unless the user went elsewhere meanwhile: then it is only listed.
		if (location.hash === hash) location.hash = chat;
		return undefined;
	} catch (error) {
		const why = errorText(error);
		// The page says it under the box; a toast only when the user has gone elsewhere and wouldn't see it.
		if (location.hash !== hash) toast("error", `The ${ask ? "chat" : "session"} didn't start in ${project.name}: ${why}`);
		return failedFor(why);
	} finally {
		local.setState((s) => ({ starting: withKey(s.starting, id, undefined) }));
	}
}

export function clearSessionError(id: string): void {
	if (local.getState().sessionErrors[id] !== undefined) local.setState((s) => ({ sessionErrors: withKey(s.sessionErrors, id, undefined) }));
}

let editSessions = 0;

export function startEdit(id: string): void {
	local.setState((s) => ({ editing: { ...s.editing, [id]: ++editSessions } }));
}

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

export function closeTrash(): void {
	if (local.getState().trash) local.setState({ trash: undefined });
}

export function trashChanged(): void {
	local.setState((s) => ({ trashSeq: s.trashSeq + 1 }));
}

export function setProjectIconPicker(id: string | undefined): void {
	local.setState({ iconPicker: id });
}

/* A folder's files are viewed and downloaded as blobs: a plain link would carry no token before Access */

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
	saveBlob(await projectFileBlob(id, path), path.split("/").at(-1) ?? path);
}

export function plural(n: number, word: string): string {
	return `${n} ${word}${n === 1 ? "" : "s"}`;
}
