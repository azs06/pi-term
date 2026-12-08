/*
 * What the server sends the projects region, as the app reads it: GET /git (src/git-status.ts, src/github/prs.ts),
 * GET /projects (src/projects/projects.ts projectView, with each GitHub project's latest sessions), a folder's files and
 * trash, GET /browse (src/browse.ts). Written out here rather than imported: src/ is the Worker's program. The two lists
 * more than the projects region reads (the bar's view title, the sidebar) are here too: GET /git and GET /projects.
 */
import { queryOptions } from "@tanstack/react-query";
import { api, type ApiError, getOrNothing, qk, queryClient, sideListsReady } from "./queries.ts";

export type Change = { code: string; path: string };

export type PullRequest = {
	number: number;
	title: string;
	url: string;
	state: "open" | "merged" | "closed";
	failing: string[];
	passed?: boolean;
	review?: "none" | "approved" | "changes_requested";
	updatedAt: number;
};

/** A clone on a machine. */
export type Repo = { path: string; github?: string; branch?: string; ahead?: number; behind?: number; changes: Change[]; more?: boolean; prs?: PullRequest[] };
/** A repo with the agent's PRs. */
export type GithubRepo = { repo: string; prs: PullRequest[] };
/** Another of the user's machines that is awake, and its clones (GET /git's `others`, with several machines). */
export type OtherClones = { runnerId: string; name: string; repos: Repo[] };
/**
 * GET /git: `machine` is the hostname of the machine read ("cloud" for the cloud machine), `name` what the user calls
 * it (with several machines only), and `others` the clones on their other machines that are awake.
 */
export type Git = { machine?: string; runnerId?: string; name?: string; repos: Repo[]; github: GithubRepo[]; others?: OtherClones[] };

/** A coding session's row (src/sessions/sessions.ts SessionListing). */
export type Session = { conversationId: number; branch: string; title?: string; pr?: number; prState?: string; updatedAt: number };

export type Project = {
	id: string;
	kind: "github" | "folder";
	name: string;
	icon?: string;
	color?: string;
	repo?: string;
	path: string;
	open: boolean;
	instructions?: string;
	notes?: string;
	notesUpdatedAt?: number | null;
	notesUpdatedBy?: "user" | "agent" | null;
	/** What a Save of the notes is made against: a newer one (the agent wrote meanwhile) refuses it. */
	notesRevision?: number;
	/** Main was asked to update the notes (Ask Main to update) and hasn't yet: when. */
	notesAskedAt?: number | null;
	context?: { files?: string[]; cachedAt: number; error?: string | null } | null;
	localPaths?: Record<string, string>;
	machine?: { state: string; error?: string | null };
	files?: number;
	bytes?: number;
	sessions?: Session[];
};

export type Limits = { instructions?: number; notes?: number; fileBytes?: number; folderBytes?: number; folderFiles?: number };

/**
 * GET /projects as the region keeps it: `available` false when the server has none (an older deploy), with when that
 * was last asked (asked again after 5 minutes).
 */
export type Projects = { available: boolean; list: Project[]; open: string | null; github: boolean; folders: boolean; limits: Limits; checkedAt?: number };

export type ProjectFile = { path: string; size: number; updatedAt?: number; by: string };
/** A folder's files, or why they couldn't be listed. */
export type FileListing = { files?: ProjectFile[]; bytes?: number; error?: undefined } | { error: string; files?: undefined; bytes?: undefined };
export type TrashedFile = { key: string; path: string; size: number; deletedAt: number; reason: string };
/** A folder's trash, or why it couldn't be listed. */
export type TrashListing = TrashedFile[] | { error: string };

/** A repo the pi-term App can reach (GET /projects/github-repos). */
export type SheetRepo = { repo: string; private?: boolean; archived?: boolean; description?: string | null; pushedAt?: string | null; added?: boolean };
export type SheetRepos = { repos?: SheetRepo[]; truncated?: boolean; error?: undefined } | { error: string; repos?: undefined; truncated?: undefined };

/** GET /browse: the roots, a folder's entries, or a file's text. */
export type BrowseRoots = { machine: string; runnerId?: string; roots: { path: string; resolvedPath?: string; access: string; note?: string }[] };
export type BrowseFolder = { path: string; entries: { name: string; path: string; kind: string; size?: number; mtimeMs?: number }[]; more: boolean };
export type BrowseFile = { path: string; text: string };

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
		return { machine: git.machine, ...(git.runnerId && { runnerId: git.runnerId }), ...(git.name && { name: git.name }), repos: git.repos ?? [], github: git.github ?? [], ...(git.others?.length && { others: git.others }) };
	},
	enabled: sideListsReady,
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
			// A token refused says nothing about the server: asked again next time, not in 5 minutes.
			const refused = [401, 403].includes((error as ApiError).status ?? 0);
			return { github: false, folders: false, limits: {}, ...last, available: false, list: [], open: null, checkedAt: refused ? undefined : Date.now() };
		}
	},
	staleTime: PROJECTS_RECHECK_MS,
	enabled: sideListsReady,
});

/** The projects as last listed (none yet: undefined). */
export const listedProjects = (): Projects | undefined => queryClient.getQueryData<Projects>(qk.projects);
