import { quote } from "../cloud/workspace.ts";
import type { RunnerHello } from "../runner/protocol.ts";

/**
 * Coding sessions (docs/coding-sessions.md): a conversation of `kind='session'` for one piece of coding work in a GitHub
 * project, on one branch, then the pull request opened from it. This is its record: which project, repo, branch, and PR.
 * The conversation itself (title, transcript, search) is in `pt_conversations`, like a thread's.
 */

export type SessionRecord = {
	readonly conversationId: number;
	readonly projectId: string;
	/** owner/name. */
	readonly repo: string;
	readonly branch: string;
	/** The branch it starts from: the repo's default branch, or "HEAD" (the remote's) when that isn't known. */
	readonly base: string;
	/** The pull request opened from its branch, once `github_pr` opened one in it. */
	readonly pr?: number;
	readonly createdAt: number;
};

/** A session's row with its conversation's, for lists: newest activity first. */
export type SessionListing = SessionRecord & { readonly title: string; readonly updatedAt: number };

const SCHEMA = `
CREATE TABLE IF NOT EXISTS pt_sessions (
	conversation_id INTEGER PRIMARY KEY,
	project_id TEXT NOT NULL,
	repo TEXT NOT NULL,
	branch TEXT NOT NULL,
	base TEXT NOT NULL,
	pr INTEGER,
	created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS pt_sessions_branch ON pt_sessions (repo, branch);
CREATE INDEX IF NOT EXISTS pt_sessions_project ON pt_sessions (project_id);
`;

type Row = { conversation_id: number; project_id: string; repo: string; branch: string; base: string; pr: number | null; created_at: number };

const fromRow = (row: Row): SessionRecord => ({
	conversationId: row.conversation_id,
	projectId: row.project_id,
	repo: row.repo,
	branch: row.branch,
	base: row.base,
	...(row.pr === null ? {} : { pr: row.pr }),
	createdAt: row.created_at,
});

/** Live sessions only: a deleted one's row waits for the purge, and its branch is free again. */
const LIVE = "JOIN pt_conversations c ON c.id = s.conversation_id AND c.kind = 'session' AND c.deleted_at IS NULL";

/** A git branch name pi-term accepts for a session: what `git check-ref-format --branch` would, near enough (and safe in a path). */
export function validBranch(branch: string): boolean {
	if (!/^[A-Za-z0-9._/-]{1,120}$/.test(branch)) return false;
	if (/^[-./]|\/$|\.$|\.lock$/.test(branch)) return false;
	return !branch.includes("..") && !branch.includes("//") && !branch.includes("/.");
}

/**
 * Words as a branch's name after `pi/`: lowercase letters and digits joined by hyphens, 40 characters at most. Empty
 * when the words have none of those (no words, or a script that isn't Latin), which the caller names another way.
 */
export function branchWords(words: string): string {
	return words
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 40)
		.replace(/-+$/, "");
}

export class Sessions {
	constructor(
		private readonly storage: DurableObjectStorage,
		private readonly now: () => number = Date.now,
	) {
		storage.sql.exec(SCHEMA);
	}

	private sql<T extends Record<string, SqlStorageValue>>(query: string, ...bindings: unknown[]) {
		return this.storage.sql.exec<T>(query, ...bindings);
	}

	add(record: Omit<SessionRecord, "createdAt">): SessionRecord {
		const createdAt = this.now();
		this.sql("INSERT INTO pt_sessions (conversation_id, project_id, repo, branch, base, pr, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)", record.conversationId, record.projectId, record.repo, record.branch, record.base, record.pr ?? null, createdAt);
		return { ...record, createdAt };
	}

	/** A session's record, deleted or not. */
	get(conversationId: number): SessionRecord | undefined {
		const row = this.sql<Row>("SELECT * FROM pt_sessions WHERE conversation_id = ?", conversationId).toArray()[0];
		return row === undefined ? undefined : fromRow(row);
	}

	/** The live session on this branch of this repo, if there is one. */
	byBranch(repo: string, branch: string): SessionRecord | undefined {
		const row = this.sql<Row>(`SELECT s.* FROM pt_sessions s ${LIVE} WHERE lower(s.repo) = lower(?) AND s.branch = ? ORDER BY s.created_at DESC LIMIT 1`, repo, branch).toArray()[0];
		return row === undefined ? undefined : fromRow(row);
	}

	/** The live session that opened this pull request, if there is one. */
	byPr(repo: string, pr: number): SessionRecord | undefined {
		const row = this.sql<Row>(`SELECT s.* FROM pt_sessions s ${LIVE} WHERE lower(s.repo) = lower(?) AND s.pr = ? ORDER BY s.created_at DESC LIMIT 1`, repo, pr).toArray()[0];
		return row === undefined ? undefined : fromRow(row);
	}

	/** A project's live sessions, the most recently active first. */
	forProject(projectId: string): SessionListing[] {
		return this.sql<Row & { title: string; updated_at: number }>(`SELECT s.*, c.title, c.updated_at FROM pt_sessions s ${LIVE} WHERE s.project_id = ? ORDER BY c.updated_at DESC, s.conversation_id DESC`, projectId)
			.toArray()
			.map((row) => ({ ...fromRow(row), title: row.title, updatedAt: row.updated_at }));
	}

	/** A live session with its conversation's title and last activity. */
	listing(conversationId: number): SessionListing | undefined {
		const row = this.sql<Row & { title: string; updated_at: number }>(`SELECT s.*, c.title, c.updated_at FROM pt_sessions s ${LIVE} WHERE s.conversation_id = ?`, conversationId).toArray()[0];
		return row === undefined ? undefined : { ...fromRow(row), title: row.title, updatedAt: row.updated_at };
	}

	/**
	 * A session's branch named anew: only for one started with nothing to name it from, at its first message, before any
	 * run of it (so before its checkout, its prompt and anything pushed carry the old name).
	 */
	setBranch(conversationId: number, branch: string): void {
		this.sql("UPDATE pt_sessions SET branch = ? WHERE conversation_id = ?", branch, conversationId);
	}

	/** The pull request `github_pr` opened from this session's branch. */
	setPr(conversationId: number, pr: number): void {
		this.sql("UPDATE pt_sessions SET pr = ? WHERE conversation_id = ?", pr, conversationId);
	}

	/**
	 * A branch for a new session in `repo`: `pi/<words of the title>`, with a number after it when a live session (or a
	 * branch the caller knows is taken) has it already.
	 */
	newBranch(repo: string, title: string, taken: (branch: string) => boolean = () => false): string {
		const stem = `pi/${branchWords(title) || "session"}`;
		for (let n = 1; ; n++) {
			const branch = n === 1 ? stem : `${stem}-${n}`;
			if (this.byBranch(repo, branch) === undefined && !taken(branch)) return branch;
		}
	}
}

/**
 * The folder name of a session's checkout: its id, then its branch made one path segment for the eye. The id keeps two
 * sessions apart whose branches read the same that way (`pi/a-b` and `pi/a/b`).
 */
const checkoutName = (record: Pick<SessionRecord, "conversationId" | "branch">) => `${record.conversationId}-${record.branch.replaceAll("/", "-")}`;

/**
 * Where a session's checkout is on a machine, and the folder its preparing script starts in (one the machine grants, so
 * the runner lets the script run there). The cloud machine: under ~/cloud, saved when it stops. The Mac: under a
 * read-write folder its runner grants, the one its tools start in when that is one, never the synced notes folder (a
 * clone there would be pushed through notes sync, `.git`, builds and all). None when no folder is left to put it in.
 */
export function checkoutPath(record: Pick<SessionRecord, "conversationId" | "repo" | "branch">, hello: RunnerHello | undefined, cloud: boolean): { readonly dir: string; readonly root: string } | undefined {
	if (hello === undefined) return undefined;
	const home = hello.home.replace(/\/+$/, "");
	const expand = (path: string) => (path === "~" ? home : path.startsWith("~/") ? `${home}/${path.slice(2)}` : path).replace(/\/+$/, "");
	let root: string;
	if (cloud) root = `${home}/cloud`;
	else {
		// A folder that holds the notes folder (home, say) is fine: the checkout goes beside it, not in it.
		const synced = expand(hello.workspace ?? "~/workspace");
		const usable = (hello.access?.folders ?? [])
			.filter((each) => each.access === "read-write")
			.map((each) => expand(each.path))
			.filter((path) => {
				const sessions = `${path}/pi-term-sessions`;
				return sessions !== synced && !sessions.startsWith(`${synced}/`) && !synced.startsWith(`${sessions}/`);
			});
		const start = hello.defaultCwd?.replace(/\/+$/, "");
		const found = usable.find((path) => start !== undefined && (start === path || start.startsWith(`${path}/`))) ?? usable[0];
		if (found === undefined) return undefined;
		root = found;
	}
	const base = cloud ? `${root}/sessions` : `${root}/pi-term-sessions`;
	return { dir: `${base}/${record.repo}/${checkoutName(record)}`, root };
}

/**
 * Prepare a session's checkout in `dir` (docs/coding-sessions.md §3), idempotent: a partial clone unless there is one,
 * a fetch, then the branch: a local one is kept as it is (it may hold commits not pushed yet), else the remote one,
 * tracked, else a new one from `origin/<base>`. Its last line is `ready <branch> <commit> <ahead> <behind> <changed>`;
 * it exits 3 when the clone failed and 4 when the branch could not be checked out. git reaches GitHub through pi-term's
 * proxy (the runner sets it up), so no token.
 */
export function prepareScript(record: Pick<SessionRecord, "repo" | "branch" | "base">, dir: string): string {
	const url = `https://github.com/${record.repo}.git`;
	const base = record.base === "HEAD" ? "origin/HEAD" : `origin/${record.base}`;
	return [
		`dir=${quote(dir)}; branch=${quote(record.branch)}`,
		// A folder there without a clone (one cut short before) is replaced whole: mv into it would nest the clone.
		`if [ ! -d "$dir/.git" ]; then mkdir -p "$(dirname "$dir")" && tmp="$dir.pi-term-clone" && rm -rf "$tmp" && git clone --quiet --filter=blob:none ${quote(url)} "$tmp" && rm -rf "$dir" && mv "$tmp" "$dir" || { echo "git clone failed"; exit 3; }; fi`,
		`cd "$dir" || exit 3`,
		`git fetch --quiet origin 2>&1 | tail -1`,
		`if git show-ref --verify --quiet "refs/heads/$branch"; then git checkout --quiet "$branch"`,
		`elif git show-ref --verify --quiet "refs/remotes/origin/$branch"; then git checkout --quiet -b "$branch" --track "origin/$branch"`,
		`else git checkout --quiet -b "$branch" ${quote(base)}; fi 2>&1 | tail -1`,
		`[ "$(git rev-parse --abbrev-ref HEAD)" = "$branch" ] || { echo "could not check out $branch"; exit 4; }`,
		`counts=$(git rev-list --left-right --count "origin/$branch...HEAD" 2>/dev/null || echo "- -")`,
		`set -- $counts; echo "ready $branch $(git rev-parse --short HEAD) \${2:--} \${1:--} $(git status --porcelain | wc -l | tr -d ' ')"`,
	].join("\n");
}

/** What a preparing script's `ready` line says, for the next tool result. */
export function readyText(out: string): string | undefined {
	const line = out.trim().split("\n").reverse().find((each) => each.startsWith("ready "));
	if (line === undefined) return undefined;
	const [, branch, commit, ahead, behind, changed] = line.split(" ");
	const pushed = ahead === "-" ? "not pushed yet" : `${ahead} commit${ahead === "1" ? "" : "s"} not pushed, ${behind} behind origin`;
	return `on ${branch} at ${commit} (${pushed}; ${changed === "0" ? "no changed files" : `${changed} changed file${changed === "1" ? "" : "s"}`})`;
}

/**
 * The opening lines of a session's section (the project's instructions, notes and context follow): what it is for,
 * where its checkout is on each machine, and the rule that keeps its work from being stranded on one.
 */
/**
 * `paths`: where its checkout goes on each machine. `mac` is the user's one machine ("the user's computer") when they
 * have one; with several, `machines` names each of theirs, the primary first, and `mac` is not used.
 */
export function sessionHeader(
	record: SessionRecord,
	project: { readonly name: string },
	pr: { readonly state: string; readonly url: string } | undefined,
	paths: { readonly mac?: string; readonly cloud?: string; readonly machines?: readonly { readonly name: string; readonly dir: string }[] },
): string {
	const where = [
		...(paths.machines !== undefined ? paths.machines.map(({ name, dir }) => `${dir} on the user's machine "${name}"`) : paths.mac === undefined ? [] : [`${paths.mac} on the user's computer`]),
		paths.cloud === undefined ? undefined : `${paths.cloud} on the cloud machine`,
	].filter((each) => each !== undefined);
	const lines = [
		`This chat is a coding session in the user's project "${project.name}", the GitHub repo ${record.repo}: one piece of work on the branch ${record.branch} (from ${record.base === "HEAD" ? "the default branch" : record.base}). Keep to it; other work belongs in a session of its own, which the user or Main starts.`,
		record.pr === undefined
			? `When the work is ready, push the branch and open a pull request from it with github_pr (head ${record.branch}): it is linked to this session.`
			: `Its pull request is #${record.pr}${pr === undefined ? "" : ` (${pr.state}, ${pr.url})`}: push to ${record.branch} to update it.`,
		where.length === 0
			? "Its checkout is made on the machine your first tool call runs on, and your tools start in it."
			: `Its checkout is ${where.join(", or ")}, whichever machine your first tool call runs on; PiTerm prepares it there (clone, fetch, the branch) and your tools start in it. Work in that folder, not in other clones.`,
		`${paths.machines !== undefined ? "A session stays on the machine its first run used. While that machine sleeps its tools fail, unless the user approves another of their machines or the cloud machine on a card; it then stays there after its own wakes, until it is moved back (use_machine)" : "A session stays on the machine its first run used. Started on the computer, its tools fail while the computer sleeps unless the user approves the cloud machine on a card; it then stays there after the computer wakes, until the user moves it back. Started on the cloud machine, it stays there until the user moves it"}; each machine has its own checkout: commit and push your branch before your turn ends, or the work stays on the machine it was done on. The first tool result on a machine says where its checkout stands.`,
	];
	return lines.join(" ");
}
