/*
 * Everything fetched over HTTP: TanStack Query's cache, keyed here so every region names a list the same way, and
 * refetched when a socket frame says it changed (invalidateFor). Mutations use the same `api()` and invalidate the keys
 * they touched.
 */
import { QueryClient, queryOptions } from "@tanstack/react-query";
import { learnPluginLabels } from "../state.js";
import { app } from "./app.ts";
import { token } from "./token.ts";
import type { Frame } from "./types.ts";

export const queryClient = new QueryClient({
	defaultOptions: {
		// Lists that want a refetch on focus (the sidebar's) ask for it themselves
		queries: { retry: false, refetchOnWindowFocus: false, staleTime: 0 },
		mutations: { retry: false },
	},
});

export function authHeaders(extra: Record<string, string> = {}): Record<string, string> {
	const bearer = token();
	return { ...extra, ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) };
}

export type ApiError = Error & { status?: number };

export async function api<T = unknown>(path: string, init: RequestInit = {}): Promise<T> {
	const response = await fetch(path, { ...init, headers: authHeaders(init.body ? { "content-type": "application/json" } : {}) });
	const body = await response.json().catch(() => ({}));
	if (!response.ok) throw Object.assign(new Error(body.error ?? `${path}: ${response.status}`), { status: response.status }) as ApiError;
	return body as T;
}

export async function postJSON<T = unknown>(path: string, body: unknown): Promise<T> {
	const response = await fetch(path, { method: "POST", headers: authHeaders({ "content-type": "application/json" }), body: JSON.stringify(body) });
	if (!response.ok) throw new Error(`${path}: ${response.status}`);
	return response.json() as Promise<T>;
}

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
	project: (id: string, part: "files" | "trash" | "sessions" | "chats" | "prs" | "folders") => ["projects", id, part] as const,
	/** GET /projects/github-repos, asked once per sheet opening. */
	githubRepos: ["github-repos"] as const,
	/** GET /helpers: the background runs. */
	helpers: ["helpers"] as const,
	/** GET /gallery: the artifacts. */
	gallery: ["gallery"] as const,
	/** GET /published?conversation: what a chat put online (its strip above the composer). */
	published: (conversationId: number) => ["published", conversationId] as const,
	/** GET /agents: records, the tools offered, integrations, connectors and skills (agentsQuery). */
	agents: ["agents"] as const,
	/** GET /skills, and one skill's full detail. */
	skills: ["skills"] as const,
	skill: (slug: string) => ["skills", slug] as const,
	/** GET /agents/<id>/grants: an agent's standing grants (its settings sheet), under agents so a change to them covers it. */
	agentGrants: (id: string) => ["agents", id, "grants"] as const,
	/** GET /reminders, /jobs, /capture: the Today page. */
	today: ["today"] as const,
	/** GET /activity: Today's Recent and Needs attention. */
	activity: ["activity"] as const,
	usage: (days: number) => ["usage", days] as const,
	memory: ["memory"] as const,
	branchRules: ["branch-rules"] as const,
	/** GET /git-policy (Settings' Git). */
	gitPolicy: ["git-policy"] as const,
	/** GET /advisor-model (Settings' General → Advisor). */
	advisorModel: ["advisor-model"] as const,
	/** GET /github-ci (Settings' Git). */
	githubCi: ["github-ci"] as const,
	/** GET /cloud-usage: the cloud machine's awake time and estimated cost this month (Settings' Sandbox). */
	cloudUsage: ["cloud-usage"] as const,
	/** GET /sandbox/storage: ~/cloud saved copy, save failures, disk usage and cleanable space (Settings' Sandbox). */
	cloudStorage: ["cloud-storage"] as const,
	/** GET /sandbox: where the cloud machine runs, and the providers it can (Settings' Sandbox). */
	sandbox: ["sandbox"] as const,
	/** GET /deploys: pi-term's live build and its last few Workers Builds (Settings' Deployment). */
	deploys: ["deploys"] as const,
	approvalGrants: ["approval-grants"] as const,
	/** GET /instructions (Settings' Standing instructions). */
	instructions: ["instructions"] as const,
	/** GET /time-zone (Settings' Time zone). */
	timeZone: ["time-zone"] as const,
	/** GET /provider-keys (Settings' API keys). */
	providerKeys: ["provider-keys"] as const,
	/** GET /devices (Settings' Devices). */
	devices: ["devices"] as const,
	/** GET /cli-logins (Settings' Devices). */
	cliLogins: ["cli-logins"] as const,
	connectors: ["connectors"] as const,
	/** GET /events: the event sources and the events of the last two weeks (Settings' Events). */
	events: ["events"] as const,
	plugins: ["plugins"] as const,
	chatSearch: (query: string) => ["conversations", "search", query] as const,
	/** GET /browse: the Files tree's roots ("") and each folder by path. */
	browse: (path = "") => ["browse", path] as const,
};

/** An agent's record from GET /agents (what a summary row doesn't carry); its fields are the agents region's. */
export type AgentRecord = { id: string; name: string; conversationId?: number; [field: string]: unknown };
export type AgentsAnswer = { agents: AgentRecord[]; offered: unknown[]; plugins: unknown[]; connectors: unknown[]; skills?: unknown[]; imageModels?: string[]; defaultImageModels?: string[] };

/**
 * GET /agents, which several regions read (the sheet, the bar's agent, a new agent's chat before it is listed). Loaded
 * once at start and again after each change the agents region makes (invalidate qk.agents).
 */
export const agentsQuery = queryOptions({
	queryKey: qk.agents,
	queryFn: async (): Promise<AgentsAnswer> => {
		const { agents = [], offered = [], plugins = [], connectors = [], skills = [], imageModels = [], defaultImageModels = [] } = await api<Partial<AgentsAnswer>>("/agents");
		// Integrations' names for their chips (src/plugins/): the form may open before any chat's snapshot named them.
		learnPluginLabels(plugins);
		return { agents, offered, plugins, connectors, skills, imageModels, defaultImageModels };
	},
	staleTime: Number.POSITIVE_INFINITY,
});

export function agentRecords(): AgentRecord[] {
	return queryClient.getQueryData(agentsQuery.queryKey)?.agents ?? [];
}

export const GIT_TOOLS = new Set(["bash", "write", "edit", "github_pr"]);
export const PROJECT_TOOLS = new Set(["project_notes", "project_files", "coding_session"]);

/** Whether refreshSideListsNow has listed them once, with the socket open. */
let listed = false;

/**
 * Only with the socket open and once refreshSideListsNow has first asked: before the token is entered each would be a
 * 401, and /projects would remember "none here" for 5 minutes; and a list drawn in between would ask twice.
 */
export const sideListsReady = (): boolean => listed && app.getState().session.connected;

/**
 * Changes close together are listed once. With the page hidden they are only marked stale, and listed when it is back
 * (installConnection's visibilitychange).
 */
let sideTimer: ReturnType<typeof setTimeout> | undefined;
export function refreshSideLists(): void {
	clearTimeout(sideTimer);
	sideTimer = setTimeout(() => void refreshSideListsNow(), 800);
}

export function refreshSessionLists(): void {
	void queryClient.invalidateQueries({ predicate: (query) => query.queryKey[0] === "projects" && (query.queryKey.length === 1 || query.queryKey[2] === "sessions" || query.queryKey[2] === "chats") });
}

export async function refreshSideListsNow(): Promise<void> {
	if (app.getState().session.connected) listed = true;
	const refetchType = document.visibilityState === "visible" ? "active" : "none";
	await Promise.all([qk.git, qk.projects, qk.helpers, qk.gallery, qk.activity].map((queryKey) => queryClient.invalidateQueries({ queryKey, refetchType })));
}

/** The online runners when the lists were last asked for them. */
let machines = "";

/** Tools that put something online or take it down (src/apps/, src/files/). */
const PUBLISH_TOOLS = new Set(["app", "share_file", "shared_files"]);

export function refreshPublished(): void {
	void queryClient.invalidateQueries({ queryKey: ["published"] });
	void queryClient.invalidateQueries({ queryKey: qk.gallery });
}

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
	if (message.type === "activity") {
		refreshSideLists();
		void queryClient.invalidateQueries({ queryKey: qk.today });
	}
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
