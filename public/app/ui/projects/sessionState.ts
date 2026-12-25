import { chatHash, holdsChat, sessionHash } from "../../state.js";
import type { Project, ProjectChat, Session } from "../../store/projects.ts";
import type { Approval, Summary } from "../../store/types.ts";

/** Live state of a coding session: waiting for user approval outranks working. */
export type SessionRunState = "waiting" | "working";

export type LiveSessionCtx = {
	readonly summaries: readonly Summary[];
	readonly approvals: readonly Approval[];
	readonly focusId: number;
	readonly loadedFocus: number | undefined;
	readonly busy: boolean;
};

/** `ask`: not a session but a chat about the project (its page's Ask), which has no branch. */
export type LiveSession = Session & { readonly run?: SessionRunState; readonly ask?: true };

/** Where a row's link goes, and what it is called while it has no title. */
export const rowHash = (row: LiveSession): string => (row.ask ? chatHash(row.conversationId) : sessionHash(row.conversationId));
export const rowName = (row: LiveSession): string => row.title || (row.ask ? "Untitled chat" : "Untitled session");

export type ActiveProjectSession = LiveSession & {
	readonly run: SessionRunState;
	readonly projectId: string;
	readonly projectName: string;
};

export function sessionRun(conversationId: number, ctx: LiveSessionCtx): SessionRunState | undefined {
	if (ctx.approvals.some((approval) => holdsChat(approval, { id: conversationId }))) return "waiting";
	if (ctx.focusId === conversationId && ctx.loadedFocus === conversationId) return ctx.busy ? "working" : undefined;
	return ctx.summaries.find((row) => row.id === conversationId)?.busy === true ? "working" : undefined;
}

export function sessionRunTone(run: SessionRunState): "turn" | "working" {
	return run === "waiting" ? "turn" : "working";
}

export function sessionRunWords(run: SessionRunState, compact = false): string {
	if (run === "waiting") return compact ? "Waiting" : "Needs approval";
	return "Working";
}

/**
 * Merges a project's listed sessions with any live `kind: "session"` rows from `summaries` for that project so
 * newly-started or renamed sessions reflect live state before `/projects` refetches.
 */
export function mergeProjectSessions(projectId: string, listed: readonly Session[] | undefined, summaries: readonly Summary[]): Session[] {
	const byId = new Map<number, Session>();
	const order: number[] = [];
	for (const session of listed ?? []) {
		byId.set(session.conversationId, session);
		order.push(session.conversationId);
	}
	for (const row of summaries) {
		if (row.kind !== "session" || row.session?.projectId !== projectId) continue;
		const existing = byId.get(row.id);
		if (existing) {
			const title = row.title || existing.title;
			const updatedAt = Math.max(existing.updatedAt, row.updatedAt);
			const pr = existing.pr ?? row.session.pr;
			byId.set(row.id, { ...existing, ...(title ? { title } : {}), updatedAt, ...(pr !== undefined ? { pr } : {}) });
		} else {
			byId.set(row.id, {
				conversationId: row.id,
				branch: row.session.branch,
				...(row.title ? { title: row.title } : {}),
				...(row.session.pr !== undefined ? { pr: row.session.pr } : {}),
				updatedAt: row.updatedAt,
			});
			order.unshift(row.id);
		}
	}
	return order.map((id) => byId.get(id)!);
}

const rank = (run: SessionRunState | undefined): number => (run === "waiting" ? 0 : run === "working" ? 1 : 2);

/** Attaches live run state to each session and floats waiting/working sessions to the top while preserving order within each group. */
export function liveProjectSessions(projectId: string, listed: readonly Session[] | undefined, ctx: LiveSessionCtx): LiveSession[] {
	const merged: LiveSession[] = mergeProjectSessions(projectId, listed, ctx.summaries).map((session) => {
		const run = sessionRun(session.conversationId, ctx);
		return run ? { ...session, run } : session;
	});
	return merged.sort((a, b) => rank(a.run) - rank(b.run));
}

/** A project's chats as rows, live as its sessions are: `listed`, with the title and time `summaries` has now, and any started since. */
export function liveProjectChats(projectId: string, listed: readonly ProjectChat[] | undefined, ctx: LiveSessionCtx): LiveSession[] {
	const rows = new Map<number, LiveSession>((listed ?? []).map((chat) => [chat.conversationId, { ...chat, branch: "", ask: true }]));
	for (const row of ctx.summaries) {
		if (row.kind !== "thread" || row.project !== projectId) continue;
		// Its one message became a session's work: that session is listed instead, unless this waits on the user.
		if (row.handed !== undefined && sessionRun(row.id, ctx) !== "waiting") {
			rows.delete(row.id);
			continue;
		}
		const known = rows.get(row.id);
		rows.set(row.id, { conversationId: row.id, branch: "", ask: true, title: row.title || known?.title, updatedAt: Math.max(row.updatedAt, known?.updatedAt ?? 0) });
	}
	return [...rows.values()]
		.map((row) => {
			const run = sessionRun(row.conversationId, ctx);
			return run ? { ...row, run } : row;
		})
		.sort((a, b) => rank(a.run) - rank(b.run) || b.updatedAt - a.updatedAt);
}

/** What a chat's row says it led to: the newest session started from it, and how many more. */
export function startedFrom(chat: number, sessions: readonly Session[]): string | undefined {
	const started = sessions.filter((session) => session.fromChat === chat).sort((a, b) => b.updatedAt - a.updatedAt);
	if (started.length === 0) return undefined;
	return `Started: ${started[0].title || "Untitled session"}${started.length > 1 ? ` and ${started.length - 1} more` : ""}`;
}

/** A project's sessions and chats in one list, as the sidebar has them: the active first, then the most recent. */
export function liveProjectRows(project: Project, ctx: LiveSessionCtx): LiveSession[] {
	const sessions = liveProjectSessions(project.id, project.sessions, ctx);
	const chats = liveProjectChats(project.id, project.chats, ctx);
	return chats.length === 0 ? sessions : [...sessions, ...chats].sort((a, b) => rank(a.run) - rank(b.run) || b.updatedAt - a.updatedAt);
}

/** Highest-priority active state across a list of sessions: waiting outranks working. */
export function highestRunState(sessions: readonly { readonly run?: SessionRunState }[]): SessionRunState | undefined {
	let working = false;
	for (const session of sessions) {
		if (session.run === "waiting") return "waiting";
		if (session.run === "working") working = true;
	}
	return working ? "working" : undefined;
}

/**
 * Sessions and chats shown under a project row in the sidebar:
 * - When folded: hidden (collapsing a project always collapses it).
 * - When unfolded: all active sessions first, then idle sessions up to `limit`.
 */
export function sidebarSessionsFor(project: Project, ctx: LiveSessionCtx, folded: boolean, limit = 3): LiveSession[] {
	if (folded) return [];
	const all = liveProjectRows(project, ctx);
	const active = all.filter((session) => session.run !== undefined);
	if (active.length >= limit) return active;
	return [...active, ...all.filter((session) => session.run === undefined).slice(0, limit - active.length)];
}

/** All active coding sessions and chats across every GitHub project, ordered waiting first, then working, then newest. */
export function allActiveProjectSessions(projects: readonly Project[], ctx: LiveSessionCtx): ActiveProjectSession[] {
	const active: ActiveProjectSession[] = [];
	for (const project of projects) {
		if (project.kind !== "github") continue;
		for (const session of liveProjectRows(project, ctx)) {
			if (session.run === undefined) continue;
			active.push({ ...session, run: session.run, projectId: project.id, projectName: project.name });
		}
	}
	return active.sort((a, b) => rank(a.run) - rank(b.run) || b.updatedAt - a.updatedAt);
}

/** Human-readable active count badge text, e.g. "1 working", "1 waiting", "1 waiting · 1 working". */
export function activeCountText(sessions: readonly { readonly run?: SessionRunState }[]): string | undefined {
	let waiting = 0;
	let working = 0;
	for (const session of sessions) {
		if (session.run === "waiting") waiting++;
		else if (session.run === "working") working++;
	}
	if (waiting > 0 && working > 0) return `${waiting} waiting · ${working} working`;
	if (waiting > 0) return `${waiting} waiting`;
	if (working > 0) return `${working} working`;
	return undefined;
}
