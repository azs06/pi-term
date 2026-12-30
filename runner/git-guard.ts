/**
 * What git, or an editor asking git, would run from inside the `.git` of the user's own repos: hooks, and commands named
 * in the config. Commands and the file methods may read it, never change it, in the folders the user opened
 * (docs/folder-access.md, "Git's own files"). `~/workspace` and the task copies are PiTerm's, and left out.
 *
 * It is no wall: a program the user runs from the repo is code the agent may have changed. It keeps a `git status` in
 * the user's editor from running something outside the sandbox.
 */
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { type AccessPolicy, canonical, expandHome, follow, within } from "./access.ts";
import { onWindowsDrive } from "./platform.ts";
import { WORKSPACE_FOLDER } from "../src/runner/protocol.ts";

/**
 * In each git folder. `commondir` is a linked worktree's, but git follows one in any git folder, to a config and hooks
 * somewhere else: a command could make one.
 */
export const GIT_OWN = ["hooks", "config", "config.worktree", "commondir"] as const;
/** In the folder a linked worktree has in its repo's `worktrees`. `gitdir` says where its `.git` file is, for the next look. */
const WORKTREE_OWN = ["commondir", "config.worktree", "gitdir"] as const;

/** The folder for task copies, by name: in the home folder, or, from before that, in an opened folder. */
export const COPIES = "pi-term-sessions";

/** How deep under an opened folder repos are looked for. */
const DEPTH = 3;
/**
 * What the sandbox can take of paths kept as they are, as each makes every command start later. macOS: 1000 repos (3
 * each). Linux: 120 repos (5 mounts each), reckoned from how bubblewrap reads the mount table again for each mount, not
 * measured.
 */
const MOST = { linux: 600, other: 3_000 };
/** Longer paths don't fit a Seatbelt rule (1023 bytes), which would refuse the whole profile. */
const LONGEST = 900;

/** Why a repo isn't guarded: there are too many, or it is on a Windows drive, where a file has several names. */
export type Unguarded = "many" | "windows";

export type GitGuards = {
	/** The git folders whose `own` stay as they are, there or not. */
	readonly dirs: readonly string[];
	/** `GIT_OWN`; on Linux, where each is a mount, without `config.worktree`, which is in `files` where the config turns it on. */
	readonly own: readonly string[];
	/** Other files and folders that stay as they are, with all that is in them. */
	readonly files: readonly string[];
	/** The folders above those, inside the opened ones: they can't be moved, or the rules would name nothing. */
	readonly pins: readonly string[];
	/** The folders with a repo that are guarded. */
	readonly repos: ReadonlySet<string>;
	/** Every repo found, for the next look (`GuardOptions.found`). */
	readonly found: ReadonlyMap<string, Found>;
	/** The folders of the repos that are not. */
	readonly unguarded: ReadonlyMap<string, Unguarded>;
	/** Every folder with a repo's files, linked worktrees too, and its git folder. */
	readonly trees: readonly { readonly at: string; readonly dir: string }[];
	/** The folders above repos that are in none: a repo made there would be around them. */
	readonly tops: readonly string[];
	/** PiTerm's own folders inside a repo, where commands make repos. */
	readonly apart: readonly string[];
	/** Some wait for a command that began before they were found (`GuardOptions.held`). */
	readonly waiting: boolean;
	/** How many projects each opened folder holds, by its real path. */
	readonly projects: ReadonlyMap<string, number>;
	/** Whether commands may write at a path because the user opened a folder. */
	readonly opened: (path: string) => boolean;
};

export type GuardOptions = {
	/** The folder synced as the workspace, when it isn't the usual one. */
	readonly notes?: string;
	/** Guarded before: first in line when there are too many, so that a command can't crowd them out. */
	readonly known?: ReadonlySet<string>;
	/**
	 * What an earlier look found: repos aren't looked through again for others inside them, which is most of the work.
	 * One it hasn't is, so a `git init` in a folder of projects hides none of them.
	 */
	readonly found?: ReadonlyMap<string, Found>;
	/** Repos inside others, however deep (`Planted.links`). */
	readonly links?: ReadonlySet<string>;
	readonly platform?: NodeJS.Platform;
	readonly most?: number;
	/** Whether a command that runs now could still put something else in place of one of these. */
	readonly held?: (paths: readonly string[]) => boolean;
};

/** What an opened folder is for, when it is PiTerm's own. */
export function folderUse(path: string, notes = `~/${WORKSPACE_FOLDER}`): "notes" | "copies" | undefined {
	const real = canonical(expandHome(path));
	return real === canonical(expandHome(notes)) ? "notes" : basename(real) === COPIES ? "copies" : undefined;
}

/** The folders the user opened to change, PiTerm's own left out, and what is in them. */
function openedFolders(policy: AccessPolicy, notes?: string) {
	const own = [canonical(expandHome(notes ?? `~/${WORKSPACE_FOLDER}`)), canonical(expandHome(`~/${COPIES}`)), ...policy.grants.map(({ path }) => (basename(path) === COPIES ? path : join(path, COPIES)))];
	const closed = [...policy.deny, ...policy.readOnly, ...own];
	const opened = (path: string) => {
		const around = policy.grants.filter((grant) => within(path, grant.path));
		const deepest = Math.max(...around.map((grant) => grant.path.length));
		return around.some((grant) => grant.write && grant.path.length === deepest) && !closed.some((root) => within(path, root));
	};
	return { opened, closed, own, roots: [...new Set(policy.grants.map(({ path }) => path))].filter(opened) };
}

const missing = (error: unknown) => ["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "");

/** A small file's text: never through a symlink, nor waiting for a pipe a command put there. */
export function smallFile(path: string): string {
	const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		if (!fstatSync(fd).isFile()) return "";
		const text = Buffer.alloc(65_536);
		return text.toString("utf8", 0, readSync(fd, text, 0, text.length, 0));
	} finally {
		closeSync(fd);
	}
}

/** One repo's part of the guards. */
type Unit = { readonly at: string; readonly depth: number; readonly project: boolean; readonly dirs: Set<string>; readonly files: Set<string>; readonly trees?: ReadonlyMap<string, string> };

/** Follows what belongs to one `.git`. Whatever can't be looked into stays as it is, whole: a command may have closed it to hide it. */
class Look {
	readonly dirs = new Set<string>();
	readonly files = new Set<string>();
	readonly trees = new Map<string, string>();
	private readonly opened: (path: string) => boolean;
	private readonly linux: boolean;

	constructor(opened: (path: string) => boolean, linux: boolean) {
		this.opened = opened;
		this.linux = linux;
	}

	file(path: string): void {
		if (this.opened(path)) this.files.add(path);
	}

	private tried<T>(path: string, look: () => T): T | undefined {
		try {
			return look();
		} catch (error) {
			if (!missing(error)) this.file(path);
			return undefined;
		}
	}

	/**
	 * What a symlink leads to stays too, and every link on the way. bubblewrap can't hold a link in place, so on Linux
	 * the folder it is in stays as it is.
	 */
	private link(path: string): string {
		const { real, links } = follow(path);
		for (const each of links) this.file(this.linux ? dirname(each) : each);
		return real;
	}

	/** The `.git` in `repo`. Returns whether it is a project of its own, not a worktree or a submodule of another. */
	entry(path: string): boolean {
		const stat = this.tried(path, () => lstatSync(path));
		if (stat === undefined) return false;
		if (stat.isDirectory() || stat.isSymbolicLink()) {
			const dir = stat.isDirectory() ? path : this.link(path);
			this.trees.set(dirname(path), dir);
			this.gitDir(dir);
			return true;
		}
		this.file(path);
		const to = this.tried(path, () => /^gitdir: (.+?)\r?\n?$/.exec(smallFile(path))?.[1]);
		if (to === undefined) return false;
		const dir = canonical(resolve(dirname(path), to));
		this.trees.set(dirname(path), dir);
		this.gitDir(dir);
		return !/\/(worktrees|modules)\//.test(to);
	}

	/** One name in a git folder that stays as it is, and what it leads to. */
	private own(path: string): void {
		if (this.tried(path, () => lstatSync(path).isSymbolicLink())) this.file(this.link(path));
	}

	gitDir(dir: string): void {
		if (this.dirs.has(dir) || !this.opened(dir)) return;
		if (!this.tried(dir, () => lstatSync(dir).isDirectory())) return;
		if (basename(dirname(dir)) === "worktrees") return this.worktree(dir);
		this.dirs.add(dir);
		for (const name of GIT_OWN) this.own(join(dir, name));
		// Git reads it only where the config says so, which stays as it is.
		const each = !this.linux || (this.tried(join(dir, "config"), () => /worktreeconfig|include/i.test(smallFile(join(dir, "config")))) ?? false);
		if (this.linux && each) this.file(join(dir, "config.worktree"));
		this.common(dir);
		for (const name of this.folders(join(dir, "worktrees"))) this.worktree(join(dir, "worktrees", name), each);
		this.modules(join(dir, "modules"), 5);
		// A submodule's own `.git` file, which may lie deeper than repos are looked for.
		const tree = this.tried(join(dir, "config"), () => /^\s*worktree\s*=\s*(.+?)\s*$/m.exec(smallFile(join(dir, "config")))?.[1]);
		if (tree !== undefined) this.pointer(join(canonical(resolve(dir, tree)), ".git"));
	}

	private common(dir: string): void {
		const to = this.tried(join(dir, "commondir"), () => smallFile(join(dir, "commondir")).trim());
		if (to) this.gitDir(canonical(resolve(dir, to)));
	}

	private worktree(dir: string, each = true): void {
		if (this.files.has(join(dir, "commondir")) || !this.opened(dir)) return;
		for (const name of WORKTREE_OWN) {
			if (name === "config.worktree" && !each) continue;
			this.file(join(dir, name));
			this.own(join(dir, name));
		}
		this.common(dir);
		const at = this.tried(join(dir, "gitdir"), () => smallFile(join(dir, "gitdir")).trim());
		if (!at) return;
		const pointer = canonical(resolve(dir, at));
		this.pointer(pointer);
		if (this.files.has(pointer)) this.trees.set(dirname(pointer), dir);
	}

	/** A `.git` file found from its git folder. */
	private pointer(path: string): void {
		if (basename(path) === ".git" && this.tried(path, () => lstatSync(path).isFile())) this.file(path);
	}

	private folders(dir: string): string[] {
		return this.tried(dir, () => readdirSync(dir, { withFileTypes: true }).filter((each) => each.isDirectory()).map(({ name }) => name)) ?? [];
	}

	/** Submodules' git folders: a submodule's name may have slashes, and it may have submodules. */
	private modules(dir: string, depth: number): void {
		for (const name of this.folders(dir)) {
			const at = join(dir, name);
			const inside = this.folders(at);
			if (inside.includes("objects") && inside.includes("refs")) this.gitDir(at);
			else if (depth > 0) this.modules(at, depth - 1);
		}
	}
}

type Visit = { readonly path: string; readonly depth: number; readonly hidden: boolean };
/** A folder with a repo in it, and the name its `.git` has; or without one, a folder that couldn't be read. */
type Found = { readonly git?: string; readonly depth: number; readonly hidden: boolean; readonly stamp?: string; readonly unit?: Unit };

/** Whether one of the folders above `path` is `one`. */
function above(path: string, one: (dir: string) => boolean): boolean {
	for (let dir = dirname(path); dir !== dirname(dir); dir = dirname(dir)) if (one(dir)) return true;
	return false;
}

/** Changes with whatever is made, replaced or edited in a git folder that `Look` goes by; undefined for a `.git` that is none. */
function stampOf(dir: string): string | undefined {
	const parts: string[] = [];
	for (const name of ["", "config", "worktrees", "modules"]) {
		const stat = lstatSync(name === "" ? dir : `${dir}/${name}`, { throwIfNoEntry: false });
		if (stat?.isSymbolicLink() || (name === "" && !stat?.isDirectory())) return undefined;
		parts.push(stat === undefined ? "" : `${stat.ino}:${stat.mtimeMs}:${stat.ctimeMs}`);
	}
	return parts.join("|");
}

/** Looks for the repos in the opened folders: `DEPTH` deep, following no symlink. Undefined where there is no sandbox to hold them. */
export function findGuards(policy: AccessPolicy, options: GuardOptions = {}): GitGuards | undefined {
	if (policy.shell !== "sandbox") return undefined;
	const { platform = process.platform, known, held } = options;
	const linux = platform === "linux";
	const most = options.most ?? (linux ? MOST.linux : MOST.other);
	const { opened, closed, own, roots } = openedFolders(policy, options.notes);
	// An opened folder in another one is looked through by itself, from its own depth.
	const apart = new Set([...closed, ...policy.grants.map(({ path }) => path)]);
	const units: Unit[] = [];
	const found = new Map<string, Found>();
	/** Looks into one folder, and returns those in it to look into next. */
	const visit = (path: string, depth: number, hidden: boolean): Visit[] => {
		const next: Visit[] = [];
		const before = options.found?.get(path)?.git;
		let git: string | undefined;
		try {
			if (before !== undefined && lstatSync(join(path, before), { throwIfNoEntry: false }) !== undefined) git = before;
			else if (depth < DEPTH || lstatSync(join(path, ".git"), { throwIfNoEntry: false }) !== undefined) {
				for (const entry of readdirSync(path, { withFileTypes: true })) {
					const { name } = entry;
					// Git finds it by any spelling on a disk that ignores case.
					if (name === ".git" || (!linux && name.toLowerCase() === ".git")) git = name;
					else if (depth < DEPTH && entry.isDirectory() && name !== "node_modules" && !apart.has(join(path, name))) next.push({ path: join(path, name), depth: depth + 1, hidden: hidden || name.startsWith(".") });
				}
			}
		} catch (error) {
			// One that can't be read may hide a repo: it stays as it is, first in line.
			if (!missing(error)) {
				units.push({ at: path, depth: -1, project: false, dirs: new Set(), files: new Set([path]) });
				found.set(path, { depth, hidden });
			}
			return [];
		}
		if (git === undefined) return next;
		const had = options.found?.get(path);
		let stamp: string | undefined;
		try {
			stamp = stampOf(join(path, git));
		} catch {
			// Looked at below.
		}
		let unit = stamp !== undefined && had?.stamp === stamp ? had.unit : undefined;
		if (unit === undefined) {
			const look = new Look(opened, linux);
			const project = look.entry(join(path, git));
			unit = { at: path, depth, project: project && !hidden, dirs: look.dirs, files: look.files, trees: look.trees };
		}
		units.push(unit);
		found.set(path, { git, depth, hidden, ...(stamp !== undefined && { stamp, unit }) });
		return next;
	};
	for (const root of roots) {
		let level: Visit[] = [{ path: root, depth: 0, hidden: false }];
		while (level.length > 0) level = level.flatMap(({ path, depth, hidden }) => visit(path, depth, hidden));
	}
	// Those inside a repo that was known.
	for (const [path, { depth, hidden }] of options.found ?? []) if (!found.has(path) && opened(path) && canonical(path) === path) visit(path, depth, hidden);
	for (const path of options.links ?? []) if (!found.has(path) && opened(path) && canonical(path) === path) visit(path, DEPTH, true);

	units.sort((a, b) => Number(b.depth < 0) - Number(a.depth < 0) || Number(known?.has(b.at) ?? false) - Number(known?.has(a.at) ?? false) || a.depth - b.depth || (a.at < b.at ? -1 : 1));
	const names = linux ? GIT_OWN.filter((name) => name !== "config.worktree") : GIT_OWN;
	const [dirs, files, pins, repos] = [new Set<string>(), new Set<string>(), new Set<string>(), new Set<string>()];
	const unguarded = new Map<string, Unguarded>();
	let waiting = false;
	let used = 0;
	for (const { at, ...all } of units) {
		// Copies: a unit is kept for the next look.
		const unit = { at, dirs: new Set(all.dirs), files: new Set(all.files) };
		if (policy.wsl !== undefined && onWindowsDrive(unit.at, policy.wsl)) {
			unguarded.set(unit.at, "windows");
			continue;
		}
		const above = new Set<string>();
		for (const from of [unit.dirs, unit.files]) {
			for (const path of [...from]) {
				const holders: string[] = [];
				for (let dir = from === unit.dirs ? path : dirname(path); !roots.includes(dir) && roots.some((root) => within(dir, root)); dir = dirname(dir)) holders.push(dir);
				// Only that one waits, and not its repo: a new worktree would else open the repo to the next command.
				if (held?.([...holders, path])) {
					from.delete(path);
					waiting = true;
				} else for (const dir of holders) above.add(dir);
			}
		}
		if (unit.dirs.size + unit.files.size === 0) continue;
		const fresh = (from: ReadonlySet<string>, had: ReadonlySet<string>) => [...from].filter((path) => !had.has(path));
		const rules = (dir: string) => (!linux && basename(dir) === ".git" ? 1 : names.length);
		const cost = fresh(unit.dirs, dirs).reduce((sum, dir) => sum + rules(dir), 0) + fresh(unit.files, files).length + fresh(above, pins).length;
		if (used + cost > most || (!linux && [...unit.dirs, ...unit.files].some((path) => Buffer.byteLength(path) > LONGEST))) {
			unguarded.set(unit.at, "many");
			continue;
		}
		used += cost;
		repos.add(unit.at);
		for (const [from, to] of [[unit.dirs, dirs], [unit.files, files], [above, pins]] as const) for (const path of from) to.add(path);
	}
	// A folder that stays as it is whole covers what is in it.
	const whole = [...files];
	const covered = (path: string) => above(path, (each) => files.has(each));
	const projects = new Set(units.filter(({ project }) => project).map(({ at }) => at));
	const count = (root: string) => [...projects].filter((at) => within(at, root) && !above(at, (each) => each !== root && projects.has(each) && within(each, root))).length;
	const trees = new Map(units.flatMap((unit) => [...(unit.trees ?? [])]));
	const tops = new Set<string>();
	for (const at of trees.keys()) {
		const above: string[] = [];
		let dir = at;
		while (!roots.includes(dir) && opened(dirname(dir))) above.push((dir = dirname(dir)));
		if (!above.some((each) => trees.has(each))) for (const each of above) tops.add(each);
	}
	return {
		own: names,
		trees: [...trees].map(([at, dir]) => ({ at, dir })),
		tops: [...tops],
		apart: [...new Set(own)].filter((path) => [...repos].some((repo) => within(path, repo))),
		dirs: [...dirs].filter((path) => !covered(path) && !files.has(path)),
		files: whole.filter((path) => !covered(path)),
		pins: [...pins].filter((path) => !covered(path) && !files.has(path)),
		repos,
		found,
		unguarded,
		waiting,
		projects: new Map(roots.map((root) => [root, count(root)])),
		opened,
	};
}

/** Every path that stays as it is. */
export const guardedPaths = ({ dirs, files, own }: Pick<GitGuards, "dirs" | "files" | "own">): string[] => [...dirs.flatMap((dir) => own.map((name) => join(dir, name))), ...files];

/** A name as a disk that ignores case takes it: macOS's also takes `ſ` for `s`, the Kelvin sign for `k`, and `ﬁ` for `fi`. */
const folded = (name: string) => name.normalize("NFKC").toLowerCase();

/**
 * Whether the real path `path` is one of git's own files in an opened folder. By its name, so that it needs no look at
 * the disk and finds a repo at any depth; and by what was found, for a git folder of another name.
 */
export function gitOwned(guards: GitGuards, path: string): boolean {
	if (!guards.opened(path)) return false;
	const parts = path.split("/").map(folded);
	const at = parts.indexOf(".git");
	const own = (part: string) => (GIT_OWN as readonly string[]).includes(part);
	if (at >= 0) {
		const [first, ...rest] = parts.slice(at + 1);
		if (first === undefined || own(first)) return true;
		if ((first === "modules" || first === "worktrees") && rest.some((part) => own(part) || part === "gitdir")) return true;
	}
	const name = folded(path);
	return guardedPaths(guards).some((root) => within(name, folded(root)));
}

/** A regex string for Seatbelt, which compares it with a name as it is given: here in every spelling macOS takes for it. */
const anyCase = (name: string) =>
	name
		.replaceAll(".", "\\.")
		.replaceAll(/fi|[a-z]/g, (part) => (part === "fi" ? "([fF][iI]|ﬁ)" : part === "k" ? "([kK]|\u212a)" : part === "s" ? "([sS]|ſ)" : `[${part}${part.toUpperCase()}]`));

const quoted = (name: string) => name.replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Names of folders and files, as a tree. */
type Names = Map<string, Names>;

/** As few regexes as will hold for exactly these paths, whose names share what they begin with. */
function regexes(paths: readonly string[], after: string, room = LONGEST + 100): string[] {
	const text = (names: Names): string => {
		const parts = [...names].map(([name, inside]) => {
			if (!inside.has("")) return `/${quoted(name)}${text(inside)}`;
			const more = new Map([...inside].filter(([each]) => each !== ""));
			return `/${quoted(name)}${more.size === 0 ? "" : `(${text(more)})?`}`;
		});
		return parts.length === 1 ? parts[0]! : `(${parts.join("|")})`;
	};
	const list: string[] = [];
	let names: Names = new Map();
	let size = 0;
	for (const path of [...paths].sort()) {
		// More than it adds at most: its brackets, and the names not there yet.
		const cost = (tree: Names, parts: string[]): number => (parts.length === 0 ? 4 : tree.has(parts[0]!) ? cost(tree.get(parts[0]!)!, parts.slice(1)) : parts.reduce((sum, part) => sum + Buffer.byteLength(quoted(part)) + 1, 4));
		const parts = path.split("/").slice(1);
		let more = cost(names, parts);
		if (size > 0 && size + more + Buffer.byteLength(after) > room) {
			list.push(`^${text(names)}${after}`);
			names = new Map();
			size = 0;
			more = cost(names, parts);
		}
		size += more;
		let tree = names;
		for (const part of [...parts, ""]) {
			if (!tree.has(part)) tree.set(part, new Map());
			tree = tree.get(part)!;
		}
	}
	if (names.size > 0) list.push(`^${text(names)}${after}`);
	return list;
}

/**
 * The guards as Seatbelt rules, to follow those that allow. `sandbox-exec` takes time by the square of the filters, so
 * the paths share regexes. In a repo, git's own files can't be written in a `.git` at any depth, there or not: one made
 * there would be asked by the repo's `git status`. Nor can a `.git` be made in the folders above. Those above git's own
 * files can still be touched and have their mode set, as `tar` and `rsync` do.
 */
export function guardRules({ dirs, files, pins, own, tops, apart }: GitGuards): string[] {
	// What a regex would take for something else, or can't hold.
	const odd = (path: string, after: string) => !/^[ !#-[\]-~]+$/.test(path) || Buffer.byteLength(quoted(path) + after) > LONGEST;
	const filters = (kind: string, paths: readonly string[], after: string, name = "") => [
		...regexes(paths.filter((path) => !odd(path, after)), after).map((each) => `(regex #"${each}")`),
		...paths.filter((path) => odd(path, after)).map((path) => `(${kind} ${JSON.stringify(path + name)})`),
	];
	const usual = new Set(dirs.filter((dir) => basename(dir) === ".git").map(dirname));
	const repos = [...usual].filter((path) => !above(path, (each) => usual.has(each)));
	const inRepo = (path: string) => above(path, (each) => usual.has(each)) && !apart.some((each) => within(path, each));
	const covered = (dir: string) => inRepo(dir) && (basename(dir) === ".git" || /\/\.git\/modules\/./.test(dir));
	const rest = guardedPaths({ dirs: dirs.filter((dir) => !covered(dir)), files, own });
	const names = `(${GIT_OWN.map(anyCase).join("|")})(/|$)`;
	const git = anyCase(".git");
	const nested = `/(.*/)?${git}/(${anyCase("modules")}/.+/)?${names}`;
	const inside = regexes(repos.filter((path) => !odd(path, nested)), nested).map((each) => `(regex #"${each}")`);
	const others = repos.filter((path) => odd(path, nested)).map((path) => `(subpath ${JSON.stringify(path)})`);
	if (others.length > 0) inside.push(`(require-all (regex #"${nested}") (require-any ${others.join(" ")}))`);
	const but = apart.map((path) => `(require-not (subpath ${JSON.stringify(path)}))`).join(" ");
	return [
		...(pins.length > 0 ? [`(deny file-write-unlink ${filters("literal", pins, "$").join(" ")})`] : []),
		...(inside.length > 0 ? [but === "" ? `(deny file-write* ${inside.join(" ")})` : `(deny file-write* (require-all (require-any ${inside.join(" ")}) ${but}))`] : []),
		...(rest.length > 0 ? [`(deny file-write* ${filters("subpath", rest, "(/|$)").join(" ")})`] : []),
		...(tops.length > 0 ? [`(deny file-write* ${filters("literal", tops, `/${git}$`, "/.git").join(" ")})`] : []),
	];
}
