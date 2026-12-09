/*
 * Everything fetched over HTTP: TanStack Query's cache, keyed here so every region names a list the same way, and
 * refetched when a socket frame says it changed (invalidateFor) instead of app.js's refreshGitSoon timers. Mutations
 * use the same `api()` and invalidate the keys they touched.
 */
import { QueryClient, queryOptions } from "@tanstack/react-query";
import { learnPluginLabels } from "../state.js";
import { app } from "./app.ts";
import { token } from "./token.ts";
import type { Frame } from "./types.ts";

export const queryClient = new QueryClient({
	defaultOptions: {
		// As app.js: one try, no refetch on focus unless a list asks for it (the sidebar's do), and a list opened again
		// asks afresh (staleTime 0).
		queries: { retry: false, refetchOnWindowFocus: false, staleTime: 0 },
		mutations: { retry: false },
	},
});

/** Headers for an authorized request: `extra` plus the bearer token, when this browser has one. */
export function authHeaders(extra: Record<string, string> = {}): Record<string, string> {
	const bearer = token();
	return { ...extra, ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) };
}

/** An error from `api()`: the server's `error` (else "<path>: <status>"), with the status. */
export type ApiError = Error & { status?: number };

/**
 * A JSON request to pi-term (app.js `api`): JSON in when `init.body` is set, JSON out, and the server's `error` thrown
 * with its status. app.js's memoryApi is `api(path, { method: "POST", body: JSON.stringify(body) })`.
 */
export async function api<T = unknown>(path: string, init: RequestInit = {}): Promise<T> {
	const response = await fetch(path, { ...init, headers: authHeaders(init.body ? { "content-type": "application/json" } : {}) });
	const body = await response.json().catch(() => ({}));
	if (!response.ok) throw Object.assign(new Error(body.error ?? `${path}: ${response.status}`), { status: response.status }) as ApiError;
	return body as T;
}

/** A POST of JSON (app.js postJSON: push subscriptions): only the status is checked. */
export async function postJSON<T = unknown>(path: string, body: unknown): Promise<T> {
	const response = await fetch(path, { method: "POST", headers: authHeaders({ "content-type": "application/json" }), body: JSON.stringify(body) });
	if (!response.ok) throw new Error(`${path}: ${response.status}`);
	return response.json() as Promise<T>;
}

/** A GET whose failure is no answer rather than an error (app.js refreshGit and refreshSideLists): undefined. */
export async function getOrNothing<T>(path: string): Promise<T | undefined> {
	return fetch(path, { headers: authHeaders() })
		.then((response) => (response.ok ? (response.json() as Promise<T>) : undefined))
		.catch(() => undefined);
}

/** Every key, in one place. A prefix invalidates all below it (["projects"] takes in each project's files). */
export const qk = {
	/** GET /git: the machines' repos; ["git", repo, path] for one repo's diff (projects). */
	git: ["git"] as const,
	gitDiff: (repo: string, path: string) => ["git", repo, path] as const,
	/** GET /git?session: a coding session's changed files in a scope, and one file's diff (the Changes panel). */
	changes: (session: number) => ["changes", session] as const,
	/** GET /projects, and a project's files, trash, sessions and live pull requests. */
	projects: ["projects"] as const,
	project: (id: string, part: "files" | "trash" | "sessions" | "prs") => ["projects", id, part] as const,
	/** GET /projects/github-repos, asked once per sheet opening. */
	githubRepos: ["github-repos"] as const,
	/** GET /helpers: the background runs. */
	helpers: ["helpers"] as const,
	/** GET /gallery: the artifacts. */
	gallery: ["gallery"] as const,
	/** GET /published?conversation: what a chat put online (its strip above the composer). */
	published: (conversationId: number) => ["published", conversationId] as const,
	/** GET /agents: records, the tools offered, integrations and connectors (agentsQuery). */
	agents: ["agents"] as const,
	/** GET /agents/<id>/grants: an agent's standing grants (its settings sheet), under agents so a change to them covers it. */
	agentGrants: (id: string) => ["agents", id, "grants"] as const,
	/** GET /reminders, /jobs, /capture: the Today page. */
	today: ["today"] as const,
	/** GET /activity: what happened to the agent's PRs and jobs (Today's Recent), and what needs the user. */
	activity: ["activity"] as const,
	usage: (days: number) => ["usage", days] as const,
	memory: ["memory"] as const,
	branchRules: ["branch-rules"] as const,
	/** GET /git-policy: Git push security toggles (Settings' Git). */
	gitPolicy: ["git-policy"] as const,
	/** GET /github-ci: repositories approved for GitHub Actions CI & workflow inspection (Settings' Git). */
	githubCi: ["github-ci"] as const,
	/** GET /deploys: pi-term's live build and its last few Workers Builds (Settings' Deployment). */
	deploys: ["deploys"] as const,
	approvalGrants: ["approval-grants"] as const,
	/** GET /devices: the browsers, Home Screen apps and pt installs the user talks to the agent from (Settings' Devices). */
	devices: ["devices"] as const,
	connectors: ["connectors"] as const,
	plugins: ["plugins"] as const,
	chatSearch: (query: string) => ["conversations", "search", query] as const,
	/** GET /browse: the Files tree's roots ("") and each folder by path. */
	browse: (path = "") => ["browse", path] as const,
};

/** An agent's record from GET /agents (what a summary row doesn't carry); its fields are the agents region's. */
export type AgentRecord = { id: string; name: string; conversationId?: number; [field: string]: unknown };
export type AgentsAnswer = { agents: AgentRecord[]; offered: unknown[]; plugins: unknown[]; connectors: unknown[] };

/**
 * GET /agents, which several regions read (the sheet, the bar's agent, a new agent's chat before it is listed). Loaded
 * once at start and again after each change the agents region makes (invalidate qk.agents).
 */
export const agentsQuery = queryOptions({
	queryKey: qk.agents,
	queryFn: async (): Promise<AgentsAnswer> => {
		const { agents = [], offered = [], plugins = [], connectors = [] } = await api<Partial<AgentsAnswer>>("/agents");
		// Integrations' names for their chips (src/plugins/): the form may open before any chat's snapshot named them.
		learnPluginLabels(plugins);
		return { agents, offered, plugins, connectors };
	},
	staleTime: Number.POSITIVE_INFINITY,
});

/** The agents' records as last loaded, by id (none yet: empty). */
export function agentRecords(): AgentRecord[] {
	return queryClient.getQueryData(agentsQuery.queryKey)?.agents ?? [];
}

/* ---------- What a frame says changed ---------- */

/** Tools whose end may have changed a repo. */
export const GIT_TOOLS = new Set(["bash", "write", "edit", "github_pr"]);
/** Tools whose end may have changed a project's notes or files. */
export const PROJECT_TOOLS = new Set(["project_notes", "project_files", "coding_session"]);

/** Whether refreshSideListsNow has listed them once, with the socket open. */
let listed = false;

/**
 * Whether the sidebar's lists (/git, /projects, /helpers, /gallery) may be asked for (their queries' `enabled`): with
 * the socket open, and once the open's refreshSideLists has first asked, as app.js asked for them only from refreshGit
 * (the socket's open, a frame, the page shown again). Before the token is entered each would be a 401, and /projects
 * would remember "none here" for 5 minutes; and a list drawn in between (a page's chunk come in) would ask twice.
 */
export const sideListsReady = (): boolean => listed && app.getState().session.connected;

/**
 * The sidebar's lists (app.js refreshGit: /git, /projects, then /helpers and /gallery), asked again in a moment:
 * changes close together are listed once. With the page hidden they are only marked stale, and listed when it is back
 * (installConnection's visibilitychange).
 */
let sideTimer: ReturnType<typeof setTimeout> | undefined;
export function refreshSideLists(): void {
	clearTimeout(sideTimer);
	sideTimer = setTimeout(() => void refreshSideListsNow(), 800);
}

/**
 * The projects' list and each project's list of sessions asked again (a session renamed, here or elsewhere): what the
 * sidebar's session rows and a project page's sessions card draw from.
 */
export function refreshSessionLists(): void {
	void queryClient.invalidateQueries({ predicate: (query) => query.queryKey[0] === "projects" && (query.queryKey.length === 1 || query.queryKey[2] === "sessions") });
}

/** The sidebar's lists asked again now (app.js refreshGit), after an action that changed them; hidden, marked stale. */
export async function refreshSideListsNow(): Promise<void> {
	if (app.getState().session.connected) listed = true;
	const refetchType = document.visibilityState === "visible" ? "active" : "none";
	await Promise.all([qk.git, qk.projects, qk.helpers, qk.gallery, qk.activity].map((queryKey) => queryClient.invalidateQueries({ queryKey, refetchType })));
}

/** The online runners when the lists were last asked for them. */
let machines = "";

/** Tools that put something online or take it down (src/apps/, src/files/). */
const PUBLISH_TOOLS = new Set(["app", "share_file", "shared_files"]);

/**
 * What is online changed (a public link made or removed, an app or file deleted, here or by the agent): every chat's
 * strip of it (PublishedChip) and the Artifacts page are asked again.
 */
export function refreshPublished(): void {
	void queryClient.invalidateQueries({ queryKey: ["published"] });
	void queryClient.invalidateQueries({ queryKey: qk.gallery });
}

/** After a frame is reduced: the lists it may have changed are asked again. */
export function invalidateFor(message: Frame): void {
	// The agent may have changed its repos (after a run, a file write, a command), or one of its PRs moved on (a GitHub
	// card: CI, a review, a merge).
	const events = message.type === "events" ? (message.events ?? []) : [];
	if (events.some((e) => e.type === "run_end" || (e.type === "tool_execution_end" && (GIT_TOOLS.has(e.toolName ?? "") || PROJECT_TOOLS.has(e.toolName ?? ""))) || (e.type === "entry_appended" && e.entry?.kind === "pt.github-event")))
		refreshSideLists();
	// The agent published or shared something, or took it down. (A session's run end, which may have pushed a build,
	// asks for its branch preview from PublishedChip: other runs' ends change nothing online.)
	if (events.some((e) => e.type === "tool_execution_end" && PUBLISH_TOOLS.has(e.toolName ?? ""))) refreshPublished();
	// Something was recorded in the activity (a PR's news, a job's run): Today and its count, and a PR's state with it.
	if (message.type === "activity") refreshSideLists();
	// A machine came online or went away: its repos appear or go.
	if (message.type === "runners") {
		const online = (message.runners ?? [])
			.filter((r) => r.online)
			.map((r) => r.runnerId)
			.join(",");
		if (online !== machines) refreshSideLists();
		machines = online;
	}
}
