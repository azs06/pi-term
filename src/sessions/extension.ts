import { type ConversationId, defineExtension, defineTool, ROOT_CONVERSATION_ID, section } from "@earendil-works/pi-durable";
import { Type } from "typebox";
import { repoKey } from "../github/branches.ts";
import { namesProject } from "../projects/chats.ts";
import type { Project } from "../projects/projects.ts";
import { type SessionListing, type SessionRecord, validBranch } from "./sessions.ts";

/**
 * The `coding_session` tool (docs/coding-sessions.md §5), Main's and a project's chat's (src/projects/chats.ts, §8: for its
 * own project only, each start and message approved by the user first): coding work in one of the user's GitHub projects
 * goes into a session of its own, not into that chat. `start` makes one (or finds the one already on that branch or
 * pull request) with the task as its first message; `continue` sends a message into one; `list` shows them.
 *
 * Each call is keyed by its tool call id: whichever way a rerun after a restart finds the session, the task goes in under
 * one key (`session-task:coding_session:<callId>`, as startSession sends it), so nothing is sent twice. A result's first
 * line is `Session <id> "<title as JSON>" (…)`: the app reads the id from it for the card's link (public/app/state.js).
 *
 * A repo the user sees under Projects in the sidebar (a clone on the machine, or a repo with the agent's PRs) counts as a
 * project: `start` adds its GitHub project first, as the app's Add does. Any other repo is asked about first (§5.1): the
 * result tells Main to ask the user, `add_project` adds it once they say yes, and `decline` remembers a no.
 */

type Found = { readonly session: SessionListing; readonly prState?: string };

export type CodingSessionDeps = {
	readonly projects: () => readonly Project[];
	/** Start (or resume, for a branch a live session has) a session: the route's body (src/agent-do.ts startSession). */
	readonly start: (project: Project, body: Record<string, unknown>, from: ConversationId) => Promise<{ session: SessionRecord; resumed: boolean; title: string }>;
	/** A project's live sessions, the most recently active first, with their PR's state when it is tracked. */
	readonly sessions: (project: Project) => readonly (SessionListing & { readonly prState?: string })[];
	readonly session: (id: number) => Found | undefined;
	readonly find: (repo: string, by: { readonly branch?: string; readonly pr?: number }) => Found | undefined;
	/** A pull request's head branch, the repo it is in (a fork's, for a PR from one), and state, from GitHub; none when it can't be read. */
	readonly pullRequest: (repo: string, number: number) => Promise<{ readonly head: string; readonly headRepo: string; readonly state: "open" | "merged" | "closed" } | undefined>;
	readonly linkPr: (session: SessionRecord, pr: number) => void;
	/** Send a chat's message into a session (keyed by `requestId`), and follow its run. */
	readonly send: (session: SessionRecord, text: string, requestId: string, from: ConversationId) => Promise<void>;
	/** The project a project's chat is about, "gone" once it was removed; none for any other conversation. */
	readonly chatProject: (conversationId: ConversationId) => Project | "gone" | undefined;
	/** The repos (owner/name) the sidebar lists under Projects: clones on the machine as last listed, and repos with the agent's PRs. */
	readonly sidebarRepos: () => readonly string[];
	/** Add a GitHub project for a repo the pi-term App can reach (src/projects/routes.ts addGitHubProject), or why not. */
	readonly addProject: (repo: string) => Promise<Project | string>;
	/** The repos the user said not to add as projects, lower case. */
	readonly declined: () => readonly string[];
	readonly decline: (repo: string) => void;
};

const Parameters = Type.Object({
	action: Type.Union([Type.Literal("start"), Type.Literal("continue"), Type.Literal("list"), Type.Literal("decline")], {
		description:
			"start: a session for a piece of coding work (or the one already on that branch or PR); continue: send a message into a session; list: the sessions; decline: the user said not to add this repo as a project",
	}),
	project: Type.Optional(Type.String({ description: "start, list, decline: the project, by its name or repo (owner/name)" })),
	add_project: Type.Optional(Type.Boolean({ description: "start: add the repo as a project first. Only once the user said yes to it" })),
	task: Type.Optional(Type.String({ maxLength: 60_000, description: "start: the work, in full: the session sees only this, not this chat" })),
	title: Type.Optional(Type.String({ maxLength: 120, description: "start: a short title (default: the task's first line)" })),
	branch: Type.Optional(Type.String({ maxLength: 120, description: "start: work on this existing branch" })),
	pr: Type.Optional(Type.Integer({ minimum: 1, description: "start: work on (or review) this open pull request" })),
	session: Type.Optional(Type.Integer({ minimum: 1, description: "continue: the session's id (from start or list)" })),
	message: Type.Optional(Type.String({ maxLength: 60_000, description: "continue: what to tell it, in full" })),
});

const out = (text: string, isError = false) => ({ output: [{ type: "text" as const, text }], ...(isError ? { isError } : {}) });

const MAIN_PREFIX = "(Passed on by Main from the user's chat.)";
const CHAT_PREFIX = "(Passed on from the user's chat about this project: they asked for it there, or approved it.)";

/** The most repos Main's line on projects names, of each kind. */
const LISTED_REPOS = 20;

/** The line a session is named by in results: `Session <id> "<title>" (<repo> · <branch>[, PR #n state])`. */
function named(session: SessionListing | SessionRecord, title: string, prState?: string): string {
	const pr = session.pr === undefined ? "" : `, PR #${session.pr}${prState === undefined ? "" : ` ${prState}`}`;
	return `Session ${session.conversationId} ${JSON.stringify(title || "untitled")} (${session.repo} · ${session.branch}${pr})`;
}

/** A merged or closed PR's session is history: new work on it goes into a new session (docs/coding-sessions.md §0). */
const finished = (state: string | undefined) => state === "merged" || state === "closed";

/** What Main is told about a repo that isn't a project yet, so it asks rather than codes in its own chat. */
const askFirst = (repo: string) =>
	`${repo} isn't one of the user's projects. Ask the user in one line whether to add it as a project, so this work gets a coding session of its own. Yes: call start again with add_project: true. No: call decline with project "${repo}", then do the work in this chat.`;

export function codingSessionExtension(deps: CodingSessionDeps) {
	/** A sidebar repo the name means (owner/name, or a unique name part), if any. */
	const sidebarRepo = (name: string): string | undefined => {
		const stored = new Set(deps.projects().flatMap((project) => (project.repo === undefined ? [] : [project.repo.toLowerCase()])));
		const repos = deps.sidebarRepos().filter((repo) => !stored.has(repo.toLowerCase()));
		// Still matched when declined, so start can say the user chose not to add it.
		const wanted = name.trim().toLowerCase();
		const exact = repos.find((repo) => repo.toLowerCase() === wanted);
		if (exact !== undefined) return exact;
		const named = repos.filter((repo) => repo.toLowerCase().split("/")[1] === wanted);
		return named.length === 1 ? named[0] : undefined;
	};

	/**
	 * The project a start works in: a stored one, a sidebar repo's (added now), a repo the user agreed to add, or a line
	 * for Main: ask first, the user said no, or there is no such project.
	 */
	const startProject = async (name: string | undefined, add: boolean): Promise<Project | { readonly text: string; readonly isError: boolean }> => {
		const project = projectOf(name);
		if (typeof project !== "string") return project;
		const refused = { text: project, isError: true };
		if (name === undefined || name.trim() === "") return refused;
		const wanted = name.trim().toLowerCase();
		if (deps.projects().some((each) => each.kind === "folder" && each.name.toLowerCase() === wanted)) return refused;
		const sidebar = sidebarRepo(name);
		const repo = sidebar ?? (repoKey(name.trim()) === undefined ? undefined : name.trim());
		if (repo === undefined) return refused;
		// Not a question for Main to answer itself: the user says yes or no. A no holds even once the repo shows in the
		// sidebar (Main may have cloned it to do the work); only the user's later yes (add_project) overrides it.
		const no = deps.declined().includes(repo.toLowerCase());
		if (!add && (no || sidebar === undefined)) return { text: no ? `The user chose not to add ${repo} as a project: do this work in this chat.` : askFirst(repo), isError: false };
		const added = await deps.addProject(repo);
		return typeof added === "string" ? { text: added, isError: true } : added;
	};

	const projectOf = (name: string | undefined): Project | string => {
		const github = deps.projects().filter((project) => project.kind === "github");
		if (name === undefined || name.trim() === "") {
			const sidebar = deps.sidebarRepos().filter((repo) => !github.some((project) => project.repo?.toLowerCase() === repo.toLowerCase()));
			if (github.length === 1 && sidebar.length === 0) return github[0];
			return `Name the project: ${[...github.map((project) => `${project.name} (${project.repo})`), ...sidebar].join(", ") || "none yet; any GitHub repo as owner/name"}.`;
		}
		const wanted = name.trim().toLowerCase();
		const found = github.find((project) => project.repo?.toLowerCase() === wanted || project.name.toLowerCase() === wanted || project.id === name.trim());
		if (found !== undefined) return found;
		const folder = deps.projects().find((project) => project.name.toLowerCase() === wanted);
		if (folder !== undefined) return `"${folder.name}" is a folder project: coding sessions are for GitHub projects. Work on it here, with the project open.`;
		const sidebar = deps.sidebarRepos().filter((repo) => !github.some((project) => project.repo?.toLowerCase() === repo.toLowerCase()));
		const known = [...github.map((project) => `${project.name} (${project.repo})`), ...sidebar];
		return `No GitHub project "${name}". The user's are: ${known.join(", ") || "none yet"}. For another repo, name it as owner/name.`;
	};

	const codingSession = defineTool({
		name: "coding_session",
		description:
			"Coding work in a GitHub repo (fixing a bug, building a feature, reviewing or continuing a pull request) goes into a coding session, not this chat: a chat of its own on one branch, then its pull request, where the work and its history stay. start: make one with the task (or find the one already on that branch or PR: the task is sent there); continue: send a message into a session the user wants to go on with; list: a project's sessions, with branch and PR. The session works on its own and the user follows it in the app: after start or continue, tell the user in a line, with no need to repeat the task, and don't do the coding or the review here, even when another model (Codex, Claude) is asked to review a PR: the session runs it. Write the task in full: the session doesn't see this chat. For a repo that isn't one of the user's projects, start says to ask the user whether to add it: add_project once they say yes, decline once they say no. A review of a pull request goes into a session even though it changes nothing; a question about a repo's code stays here and is answered by reading it on GitHub (github_api), with no session, clone or machine; folder projects and pull requests from a fork stay here too (start says so).",
		parameters: Parameters,
		replay: "safe",
		async execute(args, api) {
			const about = api.conversationId === ROOT_CONVERSATION_ID ? undefined : deps.chatProject(api.conversationId);
			if (about === undefined && api.conversationId !== ROOT_CONVERSATION_ID) return out("Only the main chat, or a project's chat, starts coding sessions.", true);
			if (about === "gone") return out("This chat's project was removed: the user adds it again to work on it.", true);
			// A project's chat works on that project alone: another's sessions, and which repos are projects, are Main's.
			if (about !== undefined && (args.action === "decline" || !namesProject(about, args.project?.trim() ?? ""))) return out(`This chat is about ${about.name} (${about.repo}) only: leave project out. Other projects are for the main chat.`, true);
			const prefix = about === undefined ? MAIN_PREFIX : CHAT_PREFIX;
			const requestId = `coding_session:${api.callId}`;
			// The key startSession sends a task under for this requestId: the same on every path, so a rerun sends nothing twice.
			const sendKey = `session-task:${requestId}`;
			if (args.action === "decline") {
				const repo = args.project?.trim() ?? "";
				if (repoKey(repo) === undefined) return out("decline needs project as owner/name.", true);
				deps.decline(repo);
				return out(`Noted: ${repo} stays out of the user's projects, and you won't be asked to add it again. Do the work in this chat.`);
			}
			if (args.action === "list") {
				const project = about ?? projectOf(args.project);
				// A sidebar repo with no stored project yet has no sessions (a stored project of that name comes first).
				if (typeof project === "string" && args.project !== undefined && sidebarRepo(args.project) !== undefined) return out("No coding sessions yet.");
				const projects = typeof project === "string" ? deps.projects().filter((each) => each.kind === "github") : [project];
				if (typeof project === "string" && args.project !== undefined && args.project.trim() !== "") return out(project, true);
				const lines = projects.flatMap((each) => deps.sessions(each).map((session) => `${named(session, session.title, session.prState)}, last active ${new Date(session.updatedAt).toISOString()}`));
				return out(lines.length === 0 ? "No coding sessions yet." : lines.join("\n"));
			}
			if (args.action === "continue") {
				if (args.session === undefined || args.message === undefined || args.message.trim() === "") return out("continue needs session and message.", true);
				const found = deps.session(args.session);
				if (found === undefined || (about !== undefined && found.session.projectId !== about.id)) return out(`No live coding session ${args.session}: list shows them.`, true);
				await deps.send(found.session, `${prefix}\n\n${args.message.trim()}`, sendKey, api.conversationId);
				return out(`${named(found.session, found.session.title, found.prState)}: your message went in, and it is working on it.`);
			}
			if (args.task === undefined || args.task.trim() === "") return out("start needs the task, in full.", true);
			const before = new Set(deps.projects().map((each) => each.id));
			const project = about ?? await startProject(args.project, args.add_project === true);
			if (!("id" in project)) return out(project.text, project.isError);
			const added = before.has(project.id) ? "" : ` (${project.repo} is now one of the user's projects.)`;
			const task = `${prefix}\n\n${args.task.trim()}`;
			let branch = args.branch?.trim() || undefined;
			if (branch !== undefined && !validBranch(branch)) return out(`"${branch}" is not a branch name PiTerm can use.`, true);
			if (args.pr !== undefined) {
				const found = deps.find(project.repo!, { pr: args.pr });
				if (found !== undefined && !finished(found.prState)) {
					await deps.send(found.session, task, sendKey, api.conversationId);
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
			const started = await deps.start(project, { task, title, branch, requestId }, api.conversationId);
			// Started for a pull request: linked to it now, not only once it opens one itself.
			if (args.pr !== undefined && started.session.pr === undefined) deps.linkPr(started.session, args.pr);
			const found = deps.session(started.session.conversationId);
			const line = named(started.session, found?.session.title ?? started.title, found?.prState);
			return out(started.resumed ? `${line} was already on that work: the task went in there.${note}${added}` : `${line} started: it works on its own from the task, in the app.${note}${added}`);
		},
	});

	return defineExtension({
		name: "coding-sessions",
		tools: [codingSession],
		// Main's line on which repos are projects, so it knows without a call: stored projects and the sidebar's repos (from
		// what is already kept, never the machine), then the ones the user said no to.
		sections: [
			section("coding-sessions", ({ conversationId }) => {
				if (conversationId !== ROOT_CONVERSATION_ID) return undefined;
				const stored = deps.projects().flatMap((project) => (project.kind === "github" && project.repo !== undefined ? [project.repo] : []));
				const keys = new Set(stored.map((repo) => repo.toLowerCase()));
				const declined = deps.declined().slice(0, LISTED_REPOS);
				// A declined repo isn't named as a project even when the sidebar lists it.
				const sidebar = deps.sidebarRepos().filter((repo) => !keys.has(repo.toLowerCase()) && !deps.declined().includes(repo.toLowerCase()));
				const repos = [...stored, ...sidebar].slice(0, LISTED_REPOS);
				return [
					`Coding sessions: the user's GitHub projects are ${repos.join(", ") || "none yet"}. Coding work in one goes to coding_session. A question about a repo isn't coding work: answer it here by reading the repo with github_api, without a session, a machine or a clone. For coding in another GitHub repo (one the user names, one you'd clone, a checkout's remote), call coding_session start with project as owner/name first: it says whether to ask the user.`,
					...(declined.length === 0 ? [] : [`Not projects, by the user's choice (work on them here): ${declined.join(", ")}.`]),
				].join("\n");
			}),
		],
	});
}
