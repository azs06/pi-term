/*
 * What the server sends the projects region, as the app reads it: GET /git (src/git-status.ts, src/github/prs.ts),
 * GET /projects (src/projects/projects.ts projectView, with each GitHub project's latest sessions), a folder's files and
 * trash, GET /browse (src/browse.ts). Written out here rather than imported: src/ is the Worker's program.
 */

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
export type Git = { machine?: string; repos: Repo[]; github: GithubRepo[] };

/** A coding session's row (src/sessions/sessions.ts SessionListing). */
export type Session = { conversationId: number; branch: string; title?: string; pr?: number; prState?: string; updatedAt: number };

export type Project = {
	id: string;
	kind: "github" | "folder";
	name: string;
	repo?: string;
	path: string;
	open: boolean;
	instructions?: string;
	notes?: string;
	notesUpdatedAt?: number | null;
	context?: { files?: string[]; cachedAt: number; error?: string | null } | null;
	machine?: { state: string; error?: string | null };
	files?: number;
	bytes?: number;
	sessions?: Session[];
};

export type Limits = { instructions?: number; fileBytes?: number; folderBytes?: number; folderFiles?: number };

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
export type BrowseRoots = { machine: string; roots: { path: string; access: string; note?: string }[] };
export type BrowseFolder = { path: string; entries: { name: string; path: string; kind: string }[]; more: boolean };
export type BrowseFile = { path: string; text: string };
