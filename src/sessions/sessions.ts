import { createHash } from "node:crypto";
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
	/** How its PR ended, kept here too: the tracked list (src/github/prs.ts) drops old PRs. */
	readonly ended?: "merged" | "closed";
	/** The project's chat its work came from (src/projects/chats.ts), if one proposed it. */
	readonly fromChat?: number;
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
	created_at INTEGER NOT NULL,
	pr_state TEXT,
	from_chat INTEGER
);
CREATE INDEX IF NOT EXISTS pt_sessions_branch ON pt_sessions (repo, branch);
CREATE INDEX IF NOT EXISTS pt_sessions_project ON pt_sessions (project_id);
CREATE TABLE IF NOT EXISTS pt_session_checkouts (conversation_id INTEGER PRIMARY KEY, digest TEXT NOT NULL);
`;

type Row = { conversation_id: number; project_id: string; repo: string; branch: string; base: string; pr: number | null; created_at: number; pr_state: "merged" | "closed" | null; from_chat: number | null };

const fromRow = (row: Row): SessionRecord => ({
	conversationId: row.conversation_id,
	projectId: row.project_id,
	repo: row.repo,
	branch: row.branch,
	base: row.base,
	...(row.pr === null ? {} : { pr: row.pr }),
	createdAt: row.created_at,
	...(row.pr_state === null ? {} : { ended: row.pr_state }),
	...(row.from_chat === null ? {} : { fromChat: row.from_chat }),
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
		const columns = storage.sql.exec<{ name: string }>("PRAGMA table_info(pt_sessions)").toArray();
		if (!columns.some((column) => column.name === "pr_state")) storage.sql.exec("ALTER TABLE pt_sessions ADD COLUMN pr_state TEXT");
		if (!columns.some((column) => column.name === "from_chat")) storage.sql.exec("ALTER TABLE pt_sessions ADD COLUMN from_chat INTEGER");
		// Sessions from before the table.
		for (const row of storage.sql.exec<Row>("SELECT * FROM pt_sessions WHERE conversation_id NOT IN (SELECT conversation_id FROM pt_session_checkouts)").toArray()) this.keepCheckout(fromRow(row));
	}

	/** Kept when the session is purged, to know its folder by; a digest, since the branch has words of its title. */
	private keepCheckout(record: Pick<SessionRecord, "conversationId" | "repo" | "branch">): void {
		this.sql("INSERT OR REPLACE INTO pt_session_checkouts (conversation_id, digest) VALUES (?, ?)", record.conversationId, checkoutDigest(cloudCheckout(record)));
	}

	private sql<T extends Record<string, SqlStorageValue>>(query: string, ...bindings: unknown[]) {
		return this.storage.sql.exec<T>(query, ...bindings);
	}

	add(record: Omit<SessionRecord, "createdAt">): SessionRecord {
		const createdAt = this.now();
		this.sql("INSERT INTO pt_sessions (conversation_id, project_id, repo, branch, base, pr, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)", record.conversationId, record.projectId, record.repo, record.branch, record.base, record.pr ?? null, createdAt);
		this.keepCheckout(record);
		return { ...record, createdAt };
	}

	/** A session's record, deleted or not. */
	get(conversationId: number): SessionRecord | undefined {
		const row = this.sql<Row>("SELECT * FROM pt_sessions WHERE conversation_id = ?", conversationId).toArray()[0];
		return row === undefined ? undefined : fromRow(row);
	}

	byBranch(repo: string, branch: string): SessionRecord | undefined {
		const row = this.sql<Row>(`SELECT s.* FROM pt_sessions s ${LIVE} WHERE lower(s.repo) = lower(?) AND s.branch = ? ORDER BY s.created_at DESC LIMIT 1`, repo, branch).toArray()[0];
		return row === undefined ? undefined : fromRow(row);
	}

	byPr(repo: string, pr: number): SessionRecord | undefined {
		const row = this.sql<Row>(`SELECT s.* FROM pt_sessions s ${LIVE} WHERE lower(s.repo) = lower(?) AND s.pr = ? ORDER BY s.created_at DESC LIMIT 1`, repo, pr).toArray()[0];
		return row === undefined ? undefined : fromRow(row);
	}

	forProject(projectId: string): SessionListing[] {
		return this.sql<Row & { title: string; updated_at: number }>(`SELECT s.*, c.title, c.updated_at FROM pt_sessions s ${LIVE} WHERE s.project_id = ? ORDER BY c.updated_at DESC, s.conversation_id DESC`, projectId)
			.toArray()
			.map((row) => ({ ...fromRow(row), title: row.title, updatedAt: row.updated_at }));
	}

	listing(conversationId: number): SessionListing | undefined {
		const row = this.sql<Row & { title: string; updated_at: number }>(`SELECT s.*, c.title, c.updated_at FROM pt_sessions s ${LIVE} WHERE s.conversation_id = ?`, conversationId).toArray()[0];
		return row === undefined ? undefined : { ...fromRow(row), title: row.title, updatedAt: row.updated_at };
	}

	/**
	 * Of these cloud checkouts (folders under ~/cloud/sessions), those of sessions deleted or with nothing said in them
	 * since `before`. A deleted session's records are purged within a day while its folder stays: `pt_session_checkouts`
	 * keeps that folder's digest. Any other folder is never among them.
	 */
	idleCheckouts(folders: readonly string[], before: number): string[] {
		return folders.filter((folder) => {
			const id = this.sql<{ conversation_id: number }>("SELECT conversation_id FROM pt_session_checkouts WHERE digest = ?", checkoutDigest(folder)).toArray()[0]?.conversation_id;
			if (id === undefined) return false;
			const conversation = this.sql<{ updated_at: number; deleted_at: number | null }>("SELECT updated_at, deleted_at FROM pt_conversations WHERE id = ?", id).toArray()[0];
			return conversation === undefined || conversation.deleted_at !== null || conversation.updated_at < before;
		});
	}

	/**
	 * Of these cloud checkouts, those of finished sessions, with whose each is: its pull request was merged or closed,
	 * or the session was deleted. Any other folder is never among them.
	 */
	finishedCheckouts(folders: readonly string[]): { readonly folder: string; readonly conversationId: number }[] {
		return folders.flatMap((folder) => {
			const id = this.sql<{ conversation_id: number }>("SELECT conversation_id FROM pt_session_checkouts WHERE digest = ?", checkoutDigest(folder)).toArray()[0]?.conversation_id;
			if (id === undefined) return [];
			const conversation = this.sql<{ deleted_at: number | null }>("SELECT deleted_at FROM pt_conversations WHERE id = ?", id).toArray()[0];
			const deleted = conversation === undefined || conversation.deleted_at !== null;
			return deleted || this.get(id)?.ended !== undefined ? [{ folder, conversationId: id }] : [];
		});
	}

	/**
	 * A session's branch named anew: only for one started with nothing to name it from, at its first message, before any
	 * run of it (so before its checkout, its prompt and anything pushed carry the old name).
	 */
	setBranch(conversationId: number, branch: string): void {
		this.sql("UPDATE pt_sessions SET branch = ? WHERE conversation_id = ?", branch, conversationId);
		const record = this.get(conversationId);
		if (record !== undefined) this.keepCheckout(record);
	}

	/** Which chat its work came from: the first one's to say so (a rerun of the start, or another chat's later task, changes nothing). */
	setFrom(conversationId: number, chat: number): void {
		this.sql("UPDATE pt_sessions SET from_chat = ? WHERE conversation_id = ? AND from_chat IS NULL", chat, conversationId);
	}

	/** A different PR than before starts over: the old one's end says nothing about it. */
	setPr(conversationId: number, pr: number): void {
		this.sql("UPDATE pt_sessions SET pr_state = CASE WHEN pr IS ? THEN pr_state END, pr = ? WHERE conversation_id = ?", pr, pr, conversationId);
	}

	/** A PR was merged or closed (or, with none, is open again): its sessions keep that. */
	setPrState(repo: string, pr: number, state: "merged" | "closed" | undefined): void {
		this.sql("UPDATE pt_sessions SET pr_state = ? WHERE lower(repo) = lower(?) AND pr = ? AND pr_state IS NOT ?", state ?? null, repo, pr, state ?? null);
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

/** Its checkout on the cloud machine, under ~/cloud/sessions. */
const cloudCheckout = (record: Pick<SessionRecord, "conversationId" | "repo" | "branch">) => `${record.repo}/${checkoutName(record)}`;

const checkoutDigest = (folder: string) => createHash("sha256").update(folder).digest("hex");

const normalizePosix = (path: string) => (path.length > 1 ? path.replace(/\/+$/, "") : path);
const withinPosix = (path: string, root: string) => path === root || (root === "/" ? path.startsWith("/") : path.startsWith(`${root}/`));

export function expandHelloPath(path: string, home: string): string {
	const cleanHome = normalizePosix(home);
	if (path === "~") return cleanHome;
	if (path.startsWith("~/")) return normalizePosix(`${cleanHome}/${path.slice(2)}`);
	return normalizePosix(path);
}

/**
 * Effective access for `targetPath` on a runner according to its reported `hello.access.folders`, using
 * most-specific-grant-wins (matching `runner/access.ts`).
 */
export function effectiveFolderAccess(targetPath: string, hello: RunnerHello | undefined): "read" | "read-write" | undefined {
	if (hello === undefined) return undefined;
	const target = expandHelloPath(targetPath, hello.home);
	const matches = (hello.access?.folders ?? [])
		.map((each) => ({ path: expandHelloPath(each.path, hello.home), access: each.access }))
		.filter((each) => withinPosix(target, each.path));
	if (matches.length === 0) return undefined;
	const maxLen = Math.max(...matches.map((each) => each.path.length));
	const specific = matches.filter((each) => each.path.length === maxLen);
	return specific.some((each) => each.access === "read-write") ? "read-write" : "read";
}

/**
 * The deepest read-write grant root covering `targetPath` on `hello` when `targetPath` is effectively read-write and
 * outside `~/workspace`, or `undefined` otherwise. Used to keep an already-prepared session checkout sticky.
 */
export function matchingWritableRoot(targetPath: string, hello: RunnerHello | undefined): string | undefined {
	if (hello === undefined) return undefined;
	const home = normalizePosix(hello.home);
	const target = expandHelloPath(targetPath, home);
	const synced = expandHelloPath(hello.workspace ?? "~/workspace", home);
	if (withinPosix(target, synced) || withinPosix(synced, target)) return undefined;
	if (effectiveFolderAccess(target, hello) !== "read-write") return undefined;
	const matching = (hello.access?.folders ?? [])
		.filter((each) => each.access === "read-write")
		.map((each) => expandHelloPath(each.path, home))
		.filter((grant) => withinPosix(target, grant))
		.sort((a, b) => b.length - a.length);
	return matching[0];
}

/**
 * Where a session's checkout is on a machine, and the folder its preparing script starts in (one the machine grants, so
 * the runner lets the script run there). The cloud machine: under ~/cloud, saved when it stops. On a user's machine:
 * - if the project has a configured `localPath` on this machine and it has effective `read-write` access (outside
 *   `~/workspace`), use that folder directly (`direct: true`);
 * - otherwise in `~/pi-term-sessions` when that is open (by itself or with the home folder), else in another opened
 *   folder of that name, else in a `pi-term-sessions` made in the folder tools start in, else in the first usable one;
 *   never the synced notes folder.
 * Returns `undefined` when no usable folder is granted.
 */
export function checkoutPath(
	record: Pick<SessionRecord, "conversationId" | "repo" | "branch">,
	hello: RunnerHello | undefined,
	cloud: boolean,
	localPath?: string,
): { readonly dir: string; readonly root: string; readonly direct?: true } | undefined {
	if (hello === undefined) return undefined;
	const home = normalizePosix(hello.home);
	const expand = (path: string) => expandHelloPath(path, home);
	if (cloud) {
		const root = `${home}/cloud`;
		return { dir: `${root}/sessions/${cloudCheckout(record)}`, root };
	}
	const synced = expand(hello.workspace ?? "~/workspace");
	if (localPath !== undefined) {
		const dir = expand(localPath);
		if (!withinPosix(dir, synced) && !withinPosix(synced, dir) && effectiveFolderAccess(dir, hello) === "read-write") {
			// Start the preparing script in the matching grant root (which exists even if `dir` is a new subfolder).
			const matching = (hello.access?.folders ?? [])
				.filter((each) => each.access === "read-write")
				.map((each) => expand(each.path))
				.filter((grant) => withinPosix(dir, grant))
				.sort((a, b) => b.length - a.length);
			return { dir, root: matching[0] ?? dir, direct: true };
		}
	}
	// A folder that holds the notes folder (home, say) is fine: the checkout goes beside it, not in it.
	// Project-specific folders (granted with note "Project: ...") are used for their own project's `localPath`,
	// never as a generic `pi-term-sessions` host for other repos.
	const usable = (hello.access?.folders ?? [])
		.filter((each) => each.access === "read-write" && !each.note?.startsWith("Project: "))
		.map((each) => expand(each.path))
		.filter((path) => {
			const sessions = path.endsWith("/pi-term-sessions") ? path : `${path}/pi-term-sessions`;
			return !withinPosix(sessions, synced) && !withinPosix(synced, sessions) && effectiveFolderAccess(sessions, hello) === "read-write";
		});
	// Where the runner makes the folder for copies; open too when the home folder is.
	const own = `${home}/pi-term-sessions`;
	const dedicated = usable.find((path) => path === own) ?? usable.find((path) => path === home) ?? usable.find((path) => path.endsWith("/pi-term-sessions"));
	const start = hello.defaultCwd ? normalizePosix(hello.defaultCwd) : undefined;
	const found = dedicated ?? usable.find((path) => start !== undefined && withinPosix(start, path)) ?? usable[0];
	if (found === undefined) return undefined;
	const base = found.endsWith("/pi-term-sessions") ? found : `${found}/pi-term-sessions`;
	return { dir: `${base}/${record.repo}/${checkoutName(record)}`, root: found };
}

const PROBE_SESSION = { conversationId: 0, repo: "o/r", branch: "pi/probe" } as const;

export function hasCheckoutFolder(hello: RunnerHello | undefined, localPath?: string): boolean {
	return checkoutPath(PROBE_SESSION, hello, false, localPath) !== undefined;
}

/**
 * Clone `url` to $dir unless a repo is there, setting $fresh; exits 3 when it can't, or something else is there. Old
 * files' contents are fetched as git needs them, unless `full`.
 */
export function cloneLines(url: string, full = false): string[] {
	const clone = `git clone --quiet ${full ? "" : "--filter=blob:none "}${quote(url)}`;
	return [
		`if [ ! -e "$dir/.git" ]; then`,
		`  echo "${STAGE}clone"`,
		`  if git rev-parse --is-inside-work-tree >/dev/null 2>&1; then echo "refusing to clone inside an existing git repository ($(pwd)): grant a folder outside git repos (e.g. ~/pi-term-sessions)"; exit 3; fi`,
		`  if [ -e "$dir" ] && [ -n "$(ls -A "$dir" 2>/dev/null)" ]; then echo "checkout path already exists and is not a git repo: $dir"; exit 3; fi`,
		`  if [ -d "$dir" ]; then`,
		`    ${clone} "$dir" || { find "$dir" -mindepth 1 -maxdepth 1 -exec rm -rf {} + 2>/dev/null || true; echo "git clone failed"; exit 3; }`,
		`  else`,
		`    mkdir -p "$(dirname "$dir")" || { echo "git clone failed"; exit 3; }`,
		`    tmp=$(mktemp -d "$(dirname "$dir")/.pi-term-clone.XXXXXX") || { echo "git clone failed"; exit 3; }`,
		`    ${clone} "$tmp" || { rm -rf "$tmp"; echo "git clone failed"; exit 3; }`,
		// Made meanwhile by someone else: moving into it would leave a clone inside their folder.
		`    [ ! -e "$dir" ] || { rm -rf "$tmp"; echo "checkout path already exists: $dir"; exit 3; }`,
		`    mv "$tmp" "$dir" || { rm -rf "$tmp"; echo "git clone failed"; exit 3; }`,
		`  fi`,
		`  fresh=1`,
		`fi`,
	];
}

/**
 * Prepare a session's checkout in `dir` (docs/coding-sessions.md §3), idempotent: a partial clone unless there is one,
 * a fetch, then the branch: a local one is kept as it is (it may hold commits not pushed yet), else the remote one,
 * tracked, else a new one from `origin/<base>`. When `direct` is true (using a project's configured local folder),
 * accepts both HTTPS and SSH GitHub `origin` URLs and skips switching if already on `$branch`. Its last line is
 * `ready <branch> <commit> <ahead> <behind> <changed>`; it exits 3 when the clone/origin failed and 4 when the branch
 * could not be checked out. `from`: the user's folder this session worked in before, whose commits on the branch come
 * along, pushed or not; it is only read, and the script fails rather than leave them out.
 */
export function prepareScript(record: Pick<SessionRecord, "repo" | "branch" | "base">, dir: string, direct = false, from?: string): string {
	const url = `https://github.com/${record.repo}.git`;
	const expectedOrigin = `https://github.com/${record.repo.toLowerCase()}`;
	const base = record.base === "HEAD" ? "origin/HEAD" : `origin/${record.base}`;
	// Read the raw configured origin URL without applying `url.<proxy>.insteadOf` rewrites (which would turn
	// https://github.com/... into the runner's secret-bearing loopback git-proxy URL).
	const originNorm = direct
		? `origin=$(git config --local --get remote.origin.url 2>/dev/null | tr '[:upper:]' '[:lower:]' | sed -E 's#^ssh://git@github\\.com/#https://github.com/#; s#^git@github\\.com:#https://github.com/#; s#^https://[^/@]+@github\\.com/#https://github.com/#; s#/$##; s#\\.git$##' || true)`
		: `origin=$(git config --local --get remote.origin.url 2>/dev/null | tr '[:upper:]' '[:lower:]' | sed -E 's#^https://[^/@]+@github\\.com/#https://github.com/#; s#/$##; s#\\.git$##' || true)`;
	const dirtyGuard = direct
		? `if [ "$(git rev-parse --abbrev-ref HEAD)" != "$branch" ] && [ -n "$(git status --porcelain -uno 2>/dev/null)" ]; then echo "refusing to switch branches in $dir: working tree has uncommitted changes (on $(git rev-parse --abbrev-ref HEAD), session wants $branch)"; exit 4; fi`
		: undefined;
	// A folder of the user's holds files git ignores (.env, build output): never written over.
	const keep = direct ? " --no-overwrite-ignore" : "";
	return [
		`dir=${quote(dir)}; branch=${quote(record.branch)}`,
		`fresh=`,
		...cloneLines(url),
		`cd "$dir" || exit 3`,
		originNorm,
		`[ "$origin" = ${quote(expectedOrigin)} ] || { echo "existing checkout at $dir has a different or missing origin remote (expected ${url})"; exit 3; }`,
		// A clone made just now has every branch already.
		`[ -n "$fresh" ] || { echo "${STAGE}fetch"; git fetch --quiet origin 2>&1 | tail -1; }`,
		`echo "${STAGE}branch"`,
		...(dirtyGuard ? [dirtyGuard] : []),
		...(from === undefined
			? []
			: [
					`from=${quote(from)}; want=; [ ! -e "$from/.git" ] || want=$(git -C "$from" rev-parse -q --verify "refs/heads/$branch^{commit}" 2>/dev/null)`,
					`if [ -z "$want" ]; then echo "nothing brought"`,
					`elif [ "$(git rev-parse -q --verify "refs/heads/$branch")" != "$want" ]; then`,
					// Git won't fetch into the branch checked out (a session on the default branch, in a clone made just now).
					`  [ "$(git symbolic-ref -q HEAD)" != "refs/heads/$branch" ] || git checkout --quiet --detach`,
					`  git fetch --quiet --no-tags "$from" "refs/heads/$branch:refs/heads/$branch" 2>&1 | tail -1`,
					`  [ "$(git rev-parse -q --verify "refs/heads/$branch")" = "$want" ] || { echo "the commits of $branch in $from could not be brought here"; exit 4; }`,
					`fi`,
				]),
		`if [ "$(git rev-parse --abbrev-ref HEAD)" = "$branch" ]; then :`,
		`elif git show-ref --verify --quiet "refs/heads/$branch"; then git checkout --quiet${keep} "$branch"`,
		`elif git show-ref --verify --quiet "refs/remotes/origin/$branch"; then git checkout --quiet${keep} -b "$branch" --track "origin/$branch"`,
		`else git checkout --quiet${keep} -b "$branch" ${quote(base)}; fi 2>&1 | tail -1`,
		`[ "$(git rev-parse --abbrev-ref HEAD)" = "$branch" ] || { echo "could not check out $branch"; exit 4; }`,
		`counts=$(git rev-list --left-right --count "origin/$branch...HEAD" 2>/dev/null || echo "- -")`,
		`set -- $counts; echo "ready $branch $(git rev-parse --short HEAD) \${2:--} \${1:--} $(git status --porcelain | wc -l | tr -d ' ')"`,
	].join("\n");
}

/** Before each stage of the script's output, for its timing (src/cloud/timing.ts). */
export const STAGE = "pi-term-stage ";

/** Hears a checkout script's output as it comes, in whatever pieces: `on` is called with each stage as it begins. */
export function stageReader(on: (stage: "clone" | "fetch" | "branch") => void): (text: string) => void {
	let rest = "";
	return (text) => {
		const lines = (rest + text).split("\n");
		rest = lines.pop() ?? "";
		for (const line of lines) {
			const stage = line.startsWith(STAGE) ? line.slice(STAGE.length) : undefined;
			if (stage === "clone" || stage === "fetch" || stage === "branch") on(stage);
		}
	};
}

/** The script's output without its stage lines: what git and the script had to say. */
export const withoutStages = (out: string) => out.split("\n").filter((line) => !line.startsWith(STAGE)).join("\n");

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
	paths: {
		readonly mac?: string;
		readonly cloud?: string;
		readonly machines?: readonly { readonly name: string; readonly dir: string }[];
		readonly macUnfit?: boolean;
		readonly unfitMachines?: readonly string[];
		/** The user's own clone, when the session works in one (docs/folder-access.md). */
		readonly own?: string;
		/** Its origin has an SSH alias, which agents can't push by. */
		readonly aliased?: boolean;
	},
): string {
	const where = [
		...(paths.machines !== undefined ? paths.machines.map(({ name, dir }) => `${dir} on the user's machine "${name}"`) : paths.mac === undefined ? [] : [`${paths.mac} on the user's computer`]),
		paths.cloud === undefined ? undefined : `${paths.cloud} on the cloud machine`,
	].filter((each) => each !== undefined);
	const unfitNote =
		paths.unfitMachines !== undefined && paths.unfitMachines.length > 0
			? ` No writable checkout folder outside the synced workspace is granted on ${paths.unfitMachines.map((name) => `"${name}"`).join(", ")}.`
			: paths.macUnfit === true
				? " The user's computer grants no writable checkout folder outside the synced workspace."
				: "";
	const checkoutLine =
		where.length === 0
			? `Its checkout is made on the machine your first tool call runs on, and your tools start in it.${unfitNote}`
			: where.length === 1
				? `Its checkout is ${where[0]}; PiTerm prepares it there (clone, fetch, the branch) and your tools start in it. Work in that folder, not in other clones.${unfitNote}`
				: `Its checkout is ${where.join(", or ")}, whichever machine your first tool call runs on; PiTerm prepares it there (clone, fetch, the branch) and your tools start in it. Work in that folder, not in other clones.${unfitNote}`;
	const lines = [
		`This chat is a coding session in the user's project "${project.name}", the GitHub repo ${record.repo}: one piece of work on the branch ${record.branch} (from ${record.base === "HEAD" ? "the default branch" : record.base}). Keep to it; other work belongs in a session of its own, which the user or Main starts.`,
		record.pr === undefined
			? `When the work is ready, push the branch and open a pull request from it with github_pr (head ${record.branch}): it is linked to this session.`
			: `Its pull request is #${record.pr}${pr === undefined ? "" : ` (${pr.state}, ${pr.url})`}: push to ${record.branch} to update it.`,
		checkoutLine,
		`${paths.machines !== undefined ? "A session stays on the machine its first run used. While that machine sleeps its tools fail, unless the user approves another of their machines or the cloud machine on a card; it then stays there after its own wakes, until it is moved back (use_machine)" : "A session stays on the machine its first run used. Started on the computer, its tools fail while the computer sleeps unless the user approves the cloud machine on a card; it then stays there after the computer wakes, until the user moves it back. Started on the cloud machine, it stays there until the user moves it"}; each machine has its own checkout: commit and push your branch before your turn ends, or the work stays on the machine it was done on. The first tool result on a machine says where its checkout stands.`,
		...(paths.own === undefined
			? []
			: [
					`${paths.own} is the user's own clone, not a copy: stay on ${record.branch} there, leave changes and files you didn't make alone (the ones git ignores too), and don't tidy up. The user may edit there while you work: stage your files by name, never git add -A, git add . or git commit -a. PiTerm switches it back to the user's branch once this session is finished and pushed. Git can't save settings in it, so push with \`${paths.aliased ? `git push https://github.com/${record.repo}.git HEAD` : "git push origin HEAD"}\` (no -u${paths.aliased ? "; its origin is an SSH alias, which doesn't work for you" : ""}); git remote add, git submodule init and git lfs install fail. If the task needs one of them, ask the user to turn on "Always use a copy" on the project's page: this session then moves to a copy at its next message.`,
				]),
	];
	return lines.join(" ");
}
