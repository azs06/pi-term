import { randomId } from "../files/shares.ts";
import { listFiles } from "./files.ts";

/**
 * Projects the user adds to the sidebar (README "Projects"). Opening one puts the main chat in it: every root turn
 * carries a `project` section (extension.ts), and the chat stays on the cloud machine. A GitHub project is a repo the
 * App reaches, cloned at ~/cloud/<owner>/<repo>; a folder project is the user's files, kept in R2
 * (`projects/<id>/files/<path>`, files.ts) and put on the cloud machine when the agent works on them (sync.ts).
 * Everything else about a project (its instructions, the agent's notes, the repo's cached context) is in the AgentDO.
 */

export type ProjectKind = "github" | "folder";

/** Curated preset icons a project may wear instead of its default folder / GitHub mark. */
export const PROJECT_ICONS = [
	"folder",
	"book",
	"code",
	"terminal",
	"globe",
	"sparkles",
	"rocket",
	"briefcase",
	"chart",
	"palette",
	"camera",
	"wrench",
	"home",
	"flask",
	"shield",
	"star",
] as const;
export type ProjectIconName = (typeof PROJECT_ICONS)[number];

/** Project icon colour names (mapped to theme-aware semantic tokens in the app); "" is the neutral default. */
export const PROJECT_COLORS = ["", "blue", "green", "amber", "red", "purple"] as const;
export type ProjectColor = (typeof PROJECT_COLORS)[number];

/** One project the user added. KV `project:<id>`. */
export type Project = {
	readonly id: string;
	readonly kind: ProjectKind;
	/** github: the repo's name part; folder: the user's name for it. */
	readonly name: string;
	/** Optional preset icon name (PROJECT_ICONS) or a single emoji; omitted for the default folder / GitHub mark. */
	readonly icon?: string;
	/** Optional colour name (PROJECT_COLORS, non-empty); omitted for the neutral default ink. */
	readonly color?: string;
	/** github only: "owner/name" as GitHub spells it. */
	readonly repo?: string;
	/** folder only: its folder under ~/cloud/projects, fixed when it is created (a rename keeps it). */
	readonly slug?: string;
	/** The user's, at most MAX_PROJECT_INSTRUCTIONS. */
	readonly instructions: string;
	/** The agent's (project_notes), at most MAX_PROJECT_NOTES; the user may correct them (the project page's Edit). */
	readonly notes: string;
	readonly notesUpdatedAt?: number;
	/** Who wrote the notes last: the user's correction is carried forward until the agent rewrites them (its prompt says so). */
	readonly notesUpdatedBy?: "user" | "agent";
	/** Bumped on each change of the notes: a write against an older one is refused, so neither side drops the other's. */
	readonly notesRevision?: number;
	/**
	 * The user asked Main to bring the notes up to date (the project page's Ask Main), when and at which revision: until
	 * the agent next writes them, Main's project_notes may write them by the project's id, open or not (extension.ts).
	 */
	readonly notesAsked?: { readonly at: number; readonly revision: number };
	/** github only. */
	readonly context?: RepoContext;
	/** github only: optional per-machine local repo path (by runnerId), used directly by coding sessions when granted read-write. */
	readonly localPaths?: Readonly<Record<string, string>>;
	readonly createdAt: number;
	readonly openedAt?: number;
};

/** What was cached from the repo when it was opened (GitHub App API, no machine). */
export type RepoContext = {
	readonly files: readonly { readonly name: "CLAUDE.md" | "AGENTS.md" | "README"; readonly text: string; readonly cut: boolean }[];
	readonly defaultBranch?: string;
	readonly cachedAt: number;
	/** e.g. the App can't reach the repo: the section says its context could not be read. */
	readonly error?: string;
};

/** A folder project's file, as the app and the agent see it. */
export type ProjectFile = { readonly path: string; readonly size: number; readonly md5: string; readonly updatedAt: number; readonly by: "user" | "agent" | "machine" };

/**
 * What the cloud machine was last given (or wrote back), per path: the base the next sync compares against. KV
 * `project-sync:<id>`. `stamp` is the cloud runner's credential stamp then: every start mints a new one, so a base
 * whose stamp no longer matches belongs to a machine that is gone.
 */
export type SyncBase = { readonly stamp: number; readonly files: Readonly<Record<string, string>> };

/** The project's state on the cloud machine, for the app (and to skip a second clone); same stamp rule. KV `project-machine:<id>`. */
export type MachineState = { readonly stamp: number; readonly state: "syncing" | "ready" | "failed"; readonly at: number; readonly error?: string };

export const MAX_PROJECTS = 50;
export const MAX_PROJECT_NAME = 60;
/** The user's instructions and the agent's notes go into every turn while the project is open. */
export const MAX_PROJECT_INSTRUCTIONS = 4_000;
export const MAX_PROJECT_NOTES = 8_000;
/** The page says Main was asked to update the notes this long at most, if it hasn't written them by then. */
export const NOTES_ASK_MS = 60 * 60_000;

/** Main's ask to update the notes, while it stands: made under NOTES_ASK_MS ago and not answered yet. */
export function pendingNotesAsk(project: Project, now = Date.now()): Project["notesAsked"] {
	return project.notesAsked !== undefined && now - project.notesAsked.at < NOTES_ASK_MS ? project.notesAsked : undefined;
}
/** Cached per context file (CLAUDE.md, AGENTS.md, README), and rendered in all, in that order. */
export const CONTEXT_FILE_CHARS = 4_000;
export const CONTEXT_CHARS = 4_000;
/** A folder's files named in the section: at most this many, in at most this many characters. */
export const LISTED_FILES = 40;
export const LISTED_CHARS = 1_500;
/** The section's hard cap: half the 32 KB OptChat view (src/memory/memory.ts), which every turn sends besides. */
export const SECTION_BYTES = 16_384;
/** One file is one Worker request; the same as MAX_ATTACHMENT_BYTES (src/attachments.ts). */
export const MAX_PROJECT_FILE_BYTES = 95 * 1024 * 1024;
/** The cloud disk is 8 GB, and ~/cloud's save may take 3 GB of it. */
export const MAX_FOLDER_BYTES = 1024 ** 3;
export const MAX_FOLDER_FILES = 1_000;
/** A replaced or deleted file, and a removed project's files, are kept this long. */
export const TRASH_KEPT_MS = 30 * 24 * 60 * 60_000;
/**
 * A one-time URL for the cloud machine's copy of a folder (`/runner/project/<token>`) stops working after this long.
 * Each batch of a sync has a token of its own, so this outlasts the longest batch (sync.ts UPLOAD_TIMEOUT_S, 10 minutes).
 */
export const PROJECT_TOKEN_TTL_MS = 15 * 60_000;

/** The folder limits as enforced; tests lower them. */
export const projectLimits = { fileBytes: MAX_PROJECT_FILE_BYTES, folderBytes: MAX_FOLDER_BYTES, folderFiles: MAX_FOLDER_FILES };

export const PROJECT_ID = /^[A-Za-z0-9_-]{16}$/;
export const PROJECT_PREFIX = "project:";
export const OPEN_KEY = "project-open";
export const SYNC_PREFIX = "project-sync:";
export const MACHINE_PREFIX = "project-machine:";
export const TOKEN_PREFIX = "project-token:";
export const REMOVED_PREFIX = "project-removed:";
/** Files a sync left out (too big, bad names, over the limits) as last told, so the agent hears again only when it changes. */
export const SKIPPED_PREFIX = "project-skipped:";
/** The GitHub repos the sidebar last listed under Projects (its GET /git), per machine, lower case: Main knows them without the machine. */
export const SEEN_REPOS_KEY = "project-seen-repos";
/** The repos the user said not to add as projects, lower case: Main doesn't ask again (docs/coding-sessions.md §5). */
export const DECLINED_KEY = "project-declined";
/** The most repos either list keeps. */
export const MAX_REMEMBERED_REPOS = 100;

/**
 * A one-time grant for the cloud machine: read the folder's files, or write the named paths. KV `project-token:<token>`.
 * `expect` (write only): the MD5 R2 must still hold at each path, null for no file there. A write over anything else
 * (the user changed the file while the sync ran) is refused, and the next sync takes it for a conflict.
 */
export type ProjectToken = {
	readonly projectId: string;
	readonly mode: "read" | "write";
	readonly paths?: readonly string[];
	readonly expect?: Readonly<Record<string, string | null>>;
	readonly expires: number;
};

/**
 * A removed project: its folder's files are deleted TRASH_KEPT_MS after `removedAt` (files.ts `sweepProjects`). Its
 * `slug` stays taken until then: a running machine may still have ~/cloud/projects/<slug>, which a new folder must not
 * inherit.
 */
export type Removed = { readonly removedAt: number; readonly name: string; readonly slug?: string };

const SEGMENT = /^(?!\.)[^\u0000-\u001f\u007f\\/]{1,200}$/;
/** Names the machine's scan leaves out (sync.ts scanScript): R2 holding one would have the next sync delete it. */
const UNSYNCED = /^(?:node_modules|__pycache__|.*\.pi-term-part)$/;
const encoder = new TextEncoder();

/**
 * A file's path in a folder project, as the app, the agent, and the machine name it (the R2 key's suffix and the
 * machine path): up to 8 segments, none empty, `.`/`..`, or a dotfile (those stay on the machine), no control
 * characters or backslashes, and none the machine's copy leaves out (node_modules, __pycache__, a half-downloaded
 * `.pi-term-part`). Undefined when it isn't one.
 */
export function projectPath(raw: unknown): string | undefined {
	if (typeof raw !== "string") return undefined;
	const size = encoder.encode(raw).byteLength;
	if (size < 1 || size > 512) return undefined;
	const segments = raw.split("/");
	if (segments.length > 8 || !segments.every((segment) => SEGMENT.test(segment) && !UNSYNCED.test(segment))) return undefined;
	return raw;
}

/** A folder project's folder name under ~/cloud/projects, from the user's name for it; never one in `taken`. */
export function folderSlug(name: string, taken: ReadonlySet<string>): string {
	const base =
		name
			.normalize("NFKD")
			.toLowerCase()
			.replace(/[^a-z0-9]+/g, "-")
			.replace(/^-+|-+$/g, "")
			.slice(0, 40)
			.replace(/-+$/, "") || "folder";
	let slug = base;
	for (let n = 2; taken.has(slug); n++) slug = `${base}-${n}`;
	return slug;
}

/** A folder project's name as the user typed it, trimmed, or why it can't be one. */
export function projectName(raw: unknown): string | { error: string } {
	const name = typeof raw === "string" ? raw.trim() : "";
	if (name === "") return { error: "A folder needs a name." };
	if (name.length > MAX_PROJECT_NAME) return { error: `A name is at most ${MAX_PROJECT_NAME} characters.` };
	if (/[\u0000-\u001f\u007f]/.test(name)) return { error: "A name can't contain control characters." };
	return name;
}

/** A project's icon: "" (clears to default), a preset name from PROJECT_ICONS, or a single emoji; or why it is invalid. */
export function validProjectIcon(raw: unknown): string | { error: string } {
	if (raw === null || raw === "") return "";
	if (typeof raw !== "string") return { error: "icon must be a supported icon name or a single emoji." };
	const value = raw.trim();
	if (value === "") return "";
	if ((PROJECT_ICONS as readonly string[]).includes(value)) return value;
	if (value.length <= 16) {
		const graphemes = [...new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(value)];
		if (graphemes.length === 1 && /\p{Extended_Pictographic}|\p{Regional_Indicator}/u.test(value)) return value;
	}
	return { error: "icon must be a supported icon name or a single emoji." };
}

/** A project's icon colour: "" (clears to default) or a name from PROJECT_COLORS; or why it is invalid. */
export function validProjectColor(raw: unknown): string | { error: string } {
	if (raw === null || raw === "") return "";
	if (typeof raw !== "string") return { error: "color must be a supported project color." };
	const value = raw.trim();
	if ((PROJECT_COLORS as readonly string[]).includes(value)) return value;
	return { error: "color must be a supported project color." };
}

/** A project's local folder path on a machine, normalized, or why it is invalid. */
export function validLocalPath(raw: unknown): string | { error: string } {
	if (typeof raw !== "string") return { error: "path must be text." };
	const trimmed = raw.trim();
	if (trimmed === "") return { error: "path must not be empty." };
	if (trimmed.length > 500) return { error: "path is at most 500 characters." };
	if (/[\u0000-\u001f\u007f]/.test(trimmed)) return { error: "path can't contain control characters." };
	if (!(trimmed === "~" || trimmed.startsWith("~/") || trimmed.startsWith("/"))) return { error: "path must be absolute or start with ~/." };
	if (trimmed.split("/").includes("..")) return { error: 'path can\'t contain "..".' };
	return trimmed.length > 1 ? trimmed.replace(/\/+$/, "") : trimmed;
}

/** Where the project is on the cloud machine, as the app and the agent see it. */
export function projectFolder(project: Project): string {
	return project.kind === "github" ? `~/cloud/${project.repo}` : `~/cloud/projects/${project.slug}`;
}

type Kv = Pick<SyncKvStorage, "get" | "put" | "delete" | "list">;

/** A folder's files and their total size, from R2. */
export type Listing = { readonly files: readonly ProjectFile[]; readonly bytes: number };

export class Projects {
	/** Each folder's files, kept until something writes there (the section reads it every turn). */
	private readonly listings = new Map<string, Promise<Listing>>();

	constructor(
		private readonly kv: Kv,
		readonly bucket?: R2Bucket,
		private readonly now: () => number = Date.now,
	) {}

	/** Every project, the last opened (or added) first. */
	list(): Project[] {
		return [...this.kv.list<Project>({ prefix: PROJECT_PREFIX })].map(([, project]) => project).sort((a, b) => (b.openedAt ?? b.createdAt) - (a.openedAt ?? a.createdAt));
	}

	get(id: string): Project | undefined {
		return PROJECT_ID.test(id) ? this.kv.get<Project>(PROJECT_PREFIX + id) : undefined;
	}

	/** Add a project (already checked: the repo, or the folder's name). */
	create(fields: ({ kind: "github"; repo: string; name: string } | { kind: "folder"; name: string }) & { icon?: string; color?: string }): Project {
		const removed = [...this.kv.list<Removed>({ prefix: REMOVED_PREFIX })].map(([, tombstone]) => tombstone);
		const taken = new Set([...this.list(), ...removed].flatMap((p) => (p.slug === undefined ? [] : [p.slug])));
		// A removed folder's files wait out their 30 days under its id, never under a new project's.
		let id = randomId(12);
		while (this.kv.get(PROJECT_PREFIX + id) !== undefined || this.kv.get(REMOVED_PREFIX + id) !== undefined) id = randomId(12);
		const appearance = {
			...(fields.icon ? { icon: fields.icon } : {}),
			...(fields.color ? { color: fields.color } : {}),
		};
		const project: Project =
			fields.kind === "github"
				? { id, kind: "github", name: fields.name, repo: fields.repo, ...appearance, instructions: "", notes: "", createdAt: this.now() }
				: { id, kind: "folder", name: fields.name, slug: folderSlug(fields.name, taken), ...appearance, instructions: "", notes: "", createdAt: this.now() };
		this.kv.put(PROJECT_PREFIX + id, project);
		// The user's later yes: a declined repo stops being one.
		if (fields.kind === "github") {
			const declined = this.declined();
			const rest = declined.filter((each) => each !== fields.repo.toLowerCase());
			if (rest.length !== declined.length) this.kv.put(DECLINED_KEY, rest);
		}
		return project;
	}

	update(id: string, change: { name?: string; icon?: string; color?: string; instructions?: string; localPaths?: Readonly<Record<string, string>> }): Project | undefined {
		const project = this.get(id);
		if (project === undefined) return undefined;
		const { localPaths: prevLocalPaths, icon: prevIcon, color: prevColor, ...rest } = project;
		const nextLocalPaths = change.localPaths !== undefined ? (Object.keys(change.localPaths).length > 0 ? change.localPaths : undefined) : prevLocalPaths;
		const nextIcon = change.icon !== undefined ? (change.icon !== "" ? change.icon : undefined) : prevIcon;
		const nextColor = change.color !== undefined ? (change.color !== "" ? change.color : undefined) : prevColor;
		const next: Project = {
			...rest,
			...(change.name !== undefined && { name: change.name }),
			...(nextIcon !== undefined && { icon: nextIcon }),
			...(nextColor !== undefined && { color: nextColor }),
			...(change.instructions !== undefined && { instructions: change.instructions }),
			...(nextLocalPaths !== undefined && { localPaths: nextLocalPaths }),
		};
		this.kv.put(PROJECT_PREFIX + id, next);
		return next;
	}

	/**
	 * Replace the notes, by `by`. With `revision`, only if the notes are still that revision (what the writer read):
	 * otherwise "conflict", and nothing changes. The same text again changes nothing. `answers`: the write answers Main's
	 * being asked to update them (Main's own; a coding session's or the user's leaves the ask standing).
	 */
	setNotes(id: string, notes: string, by: "user" | "agent" = "agent", revision?: number, answers = false): Project | "conflict" | undefined {
		const project = this.get(id);
		if (project === undefined) return undefined;
		const current = project.notesRevision ?? 0;
		const text = notes.slice(0, MAX_PROJECT_NOTES);
		// The same text again (a replayed call, a Save of what is there) is no change, whatever revision it was made against;
		// from Main, it still answers its being asked to update them (they were up to date).
		if (text === project.notes) {
			if (!answers || project.notesAsked === undefined) return project;
			const { notesAsked: _answered, ...kept } = project;
			this.kv.put(PROJECT_PREFIX + id, kept);
			return kept;
		}
		if (revision !== undefined && revision !== current) return "conflict";
		const { notesAsked, ...rest } = project;
		const next: Project = { ...rest, ...(!answers && notesAsked !== undefined && { notesAsked }), notes: text, notesUpdatedAt: this.now(), notesUpdatedBy: by, notesRevision: current + 1 };
		this.kv.put(PROJECT_PREFIX + id, next);
		return next;
	}

	/** Mark Main as asked to update the notes (`asked`: the mark before, to put back when the ask fails; none clears it). */
	markNotesAsked(id: string, asked: Project["notesAsked"]): Project | undefined {
		const project = this.get(id);
		if (project === undefined) return undefined;
		const { notesAsked: _was, ...rest } = project;
		const next: Project = { ...rest, ...(asked !== undefined && { notesAsked: asked }) };
		this.kv.put(PROJECT_PREFIX + id, next);
		return next;
	}

	setContext(id: string, context: RepoContext): void {
		const project = this.get(id);
		if (project !== undefined) this.kv.put(PROJECT_PREFIX + id, { ...project, context } satisfies Project);
	}

	/** Remove a project: its records go now; a folder's files stay for TRASH_KEPT_MS (the sweep deletes them). */
	remove(id: string): boolean {
		const project = this.get(id);
		if (project === undefined) return false;
		if (this.openId() === id) this.kv.delete(OPEN_KEY);
		if (project.kind === "folder") this.kv.put(REMOVED_PREFIX + id, { removedAt: this.now(), name: project.name, slug: project.slug } satisfies Removed);
		for (const prefix of [PROJECT_PREFIX, SYNC_PREFIX, MACHINE_PREFIX, SKIPPED_PREFIX]) this.kv.delete(prefix + id);
		this.listings.delete(id);
		return true;
	}

	/**
	 * The open project's id, if one is open. Only a folder project opens in the chat: a GitHub project's work goes into
	 * coding sessions (docs/coding-sessions.md §6), so one left open from before them counts as closed.
	 */
	openId(): string | undefined {
		const id = this.kv.get<string>(OPEN_KEY);
		return id !== undefined && this.get(id)?.kind === "folder" ? id : undefined;
	}

	opened(): Project | undefined {
		const id = this.openId();
		return id === undefined ? undefined : this.get(id);
	}

	open(id: string): Project | undefined {
		const project = this.get(id);
		if (project?.kind !== "folder") return undefined;
		const next: Project = { ...project, openedAt: this.now() };
		this.kv.put(PROJECT_PREFIX + id, next);
		this.kv.put(OPEN_KEY, id);
		return next;
	}

	/**
	 * Note the GitHub repos (owner/name) the sidebar lists for a machine; kept per machine, so the Mac's stay known while
	 * the sidebar shows the cloud machine's. Written only when they change, as the sidebar asks often.
	 */
	sawRepos(machine: string, repos: readonly string[]): void {
		const seen = this.kv.get<Record<string, string[]>>(SEEN_REPOS_KEY) ?? {};
		const next = [...new Set(repos.map((repo) => repo.toLowerCase()))].slice(0, MAX_REMEMBERED_REPOS);
		if (JSON.stringify(next) === JSON.stringify(seen[machine] ?? [])) return;
		this.kv.put(SEEN_REPOS_KEY, { ...seen, [machine]: next });
	}

	/** The GitHub repos the sidebar last listed on any machine, lower case. */
	seenRepos(): string[] {
		const seen = this.kv.get<Record<string, string[]>>(SEEN_REPOS_KEY) ?? {};
		return [...new Set(Object.values(seen).flat())].slice(0, MAX_REMEMBERED_REPOS);
	}

	/** The user said not to add this repo as a project: Main works on it in its own chat and doesn't ask again. */
	decline(repo: string): void {
		const key = repo.toLowerCase();
		const declined = this.declined().filter((each) => each !== key);
		this.kv.put(DECLINED_KEY, [key, ...declined].slice(0, MAX_REMEMBERED_REPOS));
	}

	/** The repos the user said not to add, the latest first, lower case. */
	declined(): string[] {
		return this.kv.get<string[]>(DECLINED_KEY) ?? [];
	}

	close(): void {
		this.kv.delete(OPEN_KEY);
	}

	syncBase(id: string): SyncBase | undefined {
		return this.kv.get<SyncBase>(SYNC_PREFIX + id);
	}

	setSyncBase(id: string, base: SyncBase): void {
		if (this.get(id) !== undefined) this.kv.put(SYNC_PREFIX + id, base);
	}

	machine(id: string): MachineState | undefined {
		return this.kv.get<MachineState>(MACHINE_PREFIX + id);
	}

	setMachine(id: string, state: Omit<MachineState, "at">): void {
		if (this.get(id) !== undefined) this.kv.put(MACHINE_PREFIX + id, { ...state, at: this.now() } satisfies MachineState);
	}

	/** A folder's files (cached until a write there: `changed`). */
	files(id: string): Promise<Listing> {
		if (this.bucket === undefined) return Promise.resolve({ files: [], bytes: 0 });
		let listing = this.listings.get(id);
		if (listing === undefined) {
			listing = listFiles(this.bucket, id);
			this.listings.set(id, listing);
			// A failed listing is not kept.
			listing.catch(() => this.listings.delete(id));
		}
		return listing;
	}

	/** Something wrote to the folder's files: the next `files` lists them again. */
	changed(id: string): void {
		this.listings.delete(id);
	}

	/** A one-time grant for the cloud machine; deleted when its batch ends (else by the sweep). */
	mintToken(projectId: string, mode: "read" | "write", paths?: readonly string[], expect?: Readonly<Record<string, string | null>>): string {
		const token = randomId(32);
		this.kv.put(
			TOKEN_PREFIX + token,
			{ projectId, mode, ...(paths !== undefined && { paths }), ...(expect !== undefined && { expect }), expires: this.now() + PROJECT_TOKEN_TTL_MS } satisfies ProjectToken,
		);
		return token;
	}

	token(token: string): ProjectToken | undefined {
		if (!/^[A-Za-z0-9_-]{43}$/.test(token)) return undefined;
		const grant = this.kv.get<ProjectToken>(TOKEN_PREFIX + token);
		return grant !== undefined && grant.expires >= this.now() && this.get(grant.projectId) !== undefined ? grant : undefined;
	}

	dropToken(token: string): void {
		this.kv.delete(TOKEN_PREFIX + token);
	}
}

/** One project as the app sees it (README "Projects", `GET /projects`). */
export function projectView(project: Project, state: { open: boolean; machine: MachineState | undefined; stamp: number | undefined; listing?: Listing }) {
	const machine = state.stamp === undefined || state.machine === undefined || state.machine.stamp !== state.stamp ? undefined : state.machine;
	return {
		id: project.id,
		kind: project.kind,
		name: project.name,
		...(project.icon !== undefined && { icon: project.icon }),
		...(project.color !== undefined && { color: project.color }),
		...(project.repo !== undefined && { repo: project.repo }),
		path: projectFolder(project),
		open: state.open,
		instructions: project.instructions,
		notes: project.notes,
		notesUpdatedAt: project.notesUpdatedAt ?? null,
		notesUpdatedBy: project.notesUpdatedBy ?? null,
		notesRevision: project.notesRevision ?? 0,
		// Main is updating them: asked, under NOTES_ASK_MS ago, and not answered since.
		notesAskedAt: pendingNotesAsk(project)?.at ?? null,
		...(project.kind === "github" && {
			context: project.context === undefined ? null : { files: project.context.files.map((file) => file.name), cachedAt: project.context.cachedAt, error: project.context.error ?? null },
			...(project.localPaths !== undefined && { localPaths: project.localPaths }),
		}),
		machine: { state: machine?.state ?? "absent", error: machine?.error ?? null },
		...(project.kind === "folder" && { files: state.listing?.files.length ?? 0, bytes: state.listing?.bytes ?? 0 }),
		createdAt: project.createdAt,
		openedAt: project.openedAt ?? null,
	};
}
