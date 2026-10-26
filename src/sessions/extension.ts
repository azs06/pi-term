import { type ConversationId, defineExtension, defineTool, ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { Type } from "typebox";
import type { Project } from "../projects/projects.ts";
import { type SessionListing, type SessionRecord, validBranch } from "./sessions.ts";

/**
 * Main's `coding_session` tool (docs/coding-sessions.md §5), root only: coding work in one of the user's GitHub projects
 * goes into a session of its own, not into Main's chat. `start` makes one (or finds the one already on that branch or
 * pull request) with the task as its first message; `continue` sends a message into one; `list` shows them.
 *
 * Each call is keyed by its tool call id: whichever way a rerun after a restart finds the session, the task goes in under
 * one key (`session-task:coding_session:<callId>`, as startSession sends it), so nothing is sent twice. A result's first
 * line is `Session <id> "<title as JSON>" (…)`: the app reads the id from it for the card's link (public/app/state.js).
 */

/** A session found for a start, or why it can't be used. */
type Found = { readonly session: SessionListing; readonly prState?: string };

export type CodingSessionDeps = {
	/** The user's projects. */
	readonly projects: () => readonly Project[];
	/** Start (or resume, for a branch a live session has) a session: the route's body (src/agent-do.ts startSession). */
	readonly start: (project: Project, body: Record<string, unknown>) => Promise<{ session: SessionRecord; resumed: boolean; title: string }>;
	/** A project's live sessions, the most recently active first, with their PR's state when it is tracked. */
	readonly sessions: (project: Project) => readonly (SessionListing & { readonly prState?: string })[];
	/** A live session by id, with its title and PR state. */
	readonly session: (id: number) => Found | undefined;
	/** The live session on a branch, or the one that opened a PR. */
	readonly find: (repo: string, by: { readonly branch?: string; readonly pr?: number }) => Found | undefined;
	/** A pull request's head branch, the repo it is in (a fork's, for a PR from one), and state, from GitHub; none when it can't be read. */
	readonly pullRequest: (repo: string, number: number) => Promise<{ readonly head: string; readonly headRepo: string; readonly state: "open" | "merged" | "closed" } | undefined>;
	/** Link a session to the pull request it was started for. */
	readonly linkPr: (session: SessionRecord, pr: number) => void;
	/** Send Main's message into a session (keyed by `requestId`), and follow its run. */
	readonly send: (session: SessionRecord, text: string, requestId: string) => Promise<void>;
};

const Parameters = Type.Object({
	action: Type.Union([Type.Literal("start"), Type.Literal("continue"), Type.Literal("list")], {
		description: "start: a session for a piece of coding work (or the one already on that branch or PR); continue: send a message into a session; list: the sessions",
	}),
	project: Type.Optional(Type.String({ description: "start, list: the project, by its name or repo (owner/name)" })),
	task: Type.Optional(Type.String({ maxLength: 60_000, description: "start: the work, in full: the session sees only this, not this chat" })),
	title: Type.Optional(Type.String({ maxLength: 120, description: "start: a short title (default: the task's first line)" })),
	branch: Type.Optional(Type.String({ maxLength: 120, description: "start: work on this existing branch" })),
	pr: Type.Optional(Type.Integer({ minimum: 1, description: "start: work on (or review) this open pull request" })),
	session: Type.Optional(Type.Integer({ minimum: 1, description: "continue: the session's id (from start or list)" })),
	message: Type.Optional(Type.String({ maxLength: 60_000, description: "continue: what to tell it, in full" })),
});

const out = (text: string, isError = false) => ({ content: [{ type: "text" as const, text }], ...(isError ? { isError } : {}) });

const MAIN_PREFIX = "(Passed on by Main from the user's chat.)";

/** The line a session is named by in results: `Session <id> "<title>" (<repo> · <branch>[, PR #n state])`. */
function named(session: SessionListing | SessionRecord, title: string, prState?: string): string {
	const pr = session.pr === undefined ? "" : `, PR #${session.pr}${prState === undefined ? "" : ` ${prState}`}`;
	return `Session ${session.conversationId} ${JSON.stringify(title || "untitled")} (${session.repo} · ${session.branch}${pr})`;
}

/** A merged or closed PR's session is history: new work on it goes into a new session (docs/coding-sessions.md §0). */
const finished = (state: string | undefined) => state === "merged" || state === "closed";

export function codingSessionExtension(deps: CodingSessionDeps) {
	const projectOf = (name: string | undefined): Project | string => {
		const github = deps.projects().filter((project) => project.kind === "github");
		if (name === undefined || name.trim() === "") {
			return github.length === 1 ? github[0] : `Name the project: ${github.map((project) => `${project.name} (${project.repo})`).join(", ") || "none yet: the user adds one in the app"}.`;
		}
		const wanted = name.trim().toLowerCase();
		const found = github.find((project) => project.repo?.toLowerCase() === wanted || project.name.toLowerCase() === wanted || project.id === name.trim());
		if (found !== undefined) return found;
		const folder = deps.projects().find((project) => project.name.toLowerCase() === wanted);
		if (folder !== undefined) return `"${folder.name}" is a folder project: coding sessions are for GitHub projects. Work on it here, with the project open.`;
		return `No GitHub project "${name}". The user's are: ${github.map((project) => `${project.name} (${project.repo})`).join(", ") || "none yet: the user adds one in the app"}.`;
	};

	const codingSession = defineTool({
		name: "coding_session",
		description:
			"Coding work in one of the user's GitHub projects (fixing a bug, building a feature, reviewing or continuing a pull request) goes into a coding session, not this chat: a chat of its own on one branch, then its pull request, where the work and its history stay. start: make one with the task (or find the one already on that branch or PR: the task is sent there); continue: send a message into a session the user wants to go on with; list: a project's sessions, with branch and PR. The session works on its own and the user follows it in the app: after start or continue, tell the user in a line, with no need to repeat the task, and don't do the coding or the review here, even when another model (Codex, Claude) is asked to review a PR: the session runs it. Write the task in full: the session doesn't see this chat. Not for questions about code that need no changes, and not for folder projects.",
		parameters: Parameters,
		replay: "safe",
		async execute(args, api) {
			if (api.conversationId !== (ROOT_CONVERSATION_ID as ConversationId)) return out("Only the main chat starts coding sessions.", true);
			const requestId = `coding_session:${api.callId}`;
			// The key startSession sends a task under for this requestId: the same on every path, so a rerun sends nothing twice.
			const sendKey = `session-task:${requestId}`;
			if (args.action === "list") {
				const project = projectOf(args.project);
				const projects = typeof project === "string" ? deps.projects().filter((each) => each.kind === "github") : [project];
				if (typeof project === "string" && args.project !== undefined && args.project.trim() !== "") return out(project, true);
				const lines = projects.flatMap((each) => deps.sessions(each).map((session) => `${named(session, session.title, session.prState)}, last active ${new Date(session.updatedAt).toISOString()}`));
				return out(lines.length === 0 ? "No coding sessions yet." : lines.join("\n"));
			}
			if (args.action === "continue") {
				if (args.session === undefined || args.message === undefined || args.message.trim() === "") return out("continue needs session and message.", true);
				const found = deps.session(args.session);
				if (found === undefined) return out(`No live coding session ${args.session}: list shows them.`, true);
				await deps.send(found.session, `${MAIN_PREFIX}\n\n${args.message.trim()}`, sendKey);
				return out(`${named(found.session, found.session.title, found.prState)}: your message went in, and it is working on it.`);
			}
			// start
			const project = projectOf(args.project);
			if (typeof project === "string") return out(project, true);
			if (args.task === undefined || args.task.trim() === "") return out("start needs the task, in full.", true);
			const task = `${MAIN_PREFIX}\n\n${args.task.trim()}`;
			let branch = args.branch?.trim() || undefined;
			if (branch !== undefined && !validBranch(branch)) return out(`"${branch}" is not a branch name pi-term can use.`, true);
			if (args.pr !== undefined) {
				const found = deps.find(project.repo!, { pr: args.pr });
				if (found !== undefined && !finished(found.prState)) {
					await deps.send(found.session, task, sendKey);
					return out(`${named(found.session, found.session.title, found.prState)} already works on PR #${args.pr}: the task went in there.`);
				}
				const pr = await deps.pullRequest(project.repo!, args.pr);
				if (pr === undefined) return out(`Could not read PR #${args.pr} of ${project.repo}.`, true);
				if (finished(pr.state)) return out(`PR #${args.pr} is ${pr.state}: start a new session without pr for further work.`, true);
				// A fork's branch isn't in this repo: the session would check out (or make) another branch of that name.
				if (pr.headRepo.toLowerCase() !== project.repo!.toLowerCase()) return out(`PR #${args.pr} comes from a fork (${pr.headRepo}): coding sessions work on branches of ${project.repo} only. Review it with the GitHub tools here instead.`, true);
				branch = pr.head;
			}
			let note = "";
			if (branch !== undefined) {
				const found = deps.find(project.repo!, { branch });
				// A merged or closed PR's session is history: the work goes into a new session on a new branch.
				if (found !== undefined && finished(found.prState)) {
					note = ` The session on ${branch} is done (PR #${found.session.pr} ${found.prState}), so this one starts on a new branch.`;
					branch = undefined;
				}
			}
			// Its title is the task's own first line, not the line saying Main passed it on.
			const title = args.title?.trim() || args.task.trim().split("\n")[0].slice(0, 60).trim();
			const started = await deps.start(project, { task, title, branch, requestId });
			// Started for a pull request: linked to it now, not only once it opens one itself.
			if (args.pr !== undefined && started.session.pr === undefined) deps.linkPr(started.session, args.pr);
			const found = deps.session(started.session.conversationId);
			const line = named(started.session, found?.session.title ?? started.title, found?.prState);
			return out(started.resumed ? `${line} was already on that work: the task went in there.${note}` : `${line} started: it works on its own from the task, in the app.${note}`);
		},
	});

	return defineExtension({ name: "coding-sessions", tools: [codingSession] });
}
