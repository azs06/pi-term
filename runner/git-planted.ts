/**
 * Repos that appear inside or around the user's own while a command runs. `git status` in a repo also asks the ones in
 * its index (submodules), and in a folder that is no repo the one around it, so a command could make one that runs
 * something in the user's editor. No sandbox can forbid it: a folder made elsewhere is moved in whole. So these are looked
 * at as commands run and end, and one whose settings or hooks run something is no repo any more: its `.git` is renamed.
 */
import { spawnSync } from "node:child_process";
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { canonical, within } from "./access.ts";
import { type GitGuards, smallFile } from "./git-guard.ts";

/** The paths of the repos an index names (git's index format, versions 2 to 4), or with `all` every path in it. */
export function gitlinks(index: Buffer, shared: (id: string) => Buffer | undefined = () => undefined, hash = 20, all = false): string[] {
	if (index.length < 12 || index.toString("latin1", 0, 4) !== "DIRC") return [];
	const version = index.readUInt32BE(4);
	const count = index.readUInt32BE(8);
	const links: string[] = [];
	let nameless = false;
	let at = 12;
	let name: Buffer = Buffer.alloc(0);
	for (let i = 0; i < count && at + 42 + hash <= index.length; i++) {
		const start = at;
		const mode = index.readUInt32BE(at + 24);
		const extended = version >= 3 && (index.readUInt16BE(at + 40 + hash) & 0x4000) !== 0;
		at += 42 + hash + (extended ? 2 : 0);
		if (version === 4) {
			let byte = index[at++]!;
			let strip = byte & 127;
			while (byte & 128) {
				byte = index[at++]!;
				strip = ((strip + 1) << 7) | (byte & 127);
			}
			const end = index.indexOf(0, at);
			if (end < 0) break;
			name = Buffer.concat([name.subarray(0, Math.max(0, name.length - strip)), index.subarray(at, end)]);
			at = end + 1;
		} else {
			const end = index.indexOf(0, at);
			if (end < 0) break;
			name = index.subarray(at, end);
			at = start + ((end - start + 8) & ~7);
		}
		if (all) links.push(name.toString());
		else if ((mode & 0o170000) === 0o160000) {
			if (name.length === 0) nameless = true;
			else links.push(name.toString());
		}
	}
	// A split index keeps the rest in another file, and names a changed entry only by its place there.
	const place = index.indexOf("link", at, "latin1");
	const base = place < 0 ? undefined : shared(index.toString("hex", place + 8, place + 8 + hash));
	if (base !== undefined) links.push(...gitlinks(base, undefined, hash, all || nameless));
	return links;
}

/** What git and `git clone` write themselves, none of which runs anything. */
const PLAIN = [
	/^core\.(repositoryformatversion|filemode|bare|logallrefupdates|ignorecase|precomposeunicode|symlinks|worktree|autocrlf|eol)$/,
	/^extensions\.(objectformat|refstorage|worktreeconfig|partialclone|relativeworktrees)$/,
	/^remote\..*\.(url|pushurl|fetch|tagopt|promisor|partialclonefilter)$/,
	/^branch\..*\.(remote|merge|rebase)$/,
	/^submodule\..*\.(url|active)$|^submodule\.active$/,
	/^user\.(name|email)$/,
];

/** Whether a git config holds only what runs nothing. A line it can't be sure of counts as one that does. */
export function plainConfig(text: string): boolean {
	let section = "";
	for (const raw of text.split("\n")) {
		const line = raw.trim();
		if (line === "" || /^[#;]/.test(line)) continue;
		const header = /^\[([a-z0-9.-]+)(?:\s+"([^"\\]*)")?\]$/i.exec(line);
		if (header) {
			section = `${header[1]!.toLowerCase()}${header[2] === undefined ? "" : `.${header[2]}`}`;
			continue;
		}
		const key = /^([a-z0-9-]+)\s*(?:=|$)/i.exec(line)?.[1]?.toLowerCase();
		if (key === undefined || line.endsWith("\\") || !PLAIN.some((each) => each.test(`${section}.${key}`))) return false;
		// `ext::` runs a program, where the user allows it.
		if (/url$/.test(key) && /=\s*"?\w+::/.test(line)) return false;
	}
	return true;
}

const gone = (error: unknown) => ["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "");
/** False too in a folder closed to the user, where git can't look either; it is looked at once it is open again. */
function there(path: string): boolean {
	try {
		lstatSync(path);
		return true;
	} catch {
		return false;
	}
}

/** The file's text, "" for none; throws for what is no plain file. */
function plainFile(path: string): string {
	try {
		const stat = lstatSync(path);
		if (!stat.isFile() || stat.size > 65_536) throw new Error("not a plain file");
	} catch (error) {
		if (gone(error)) return "";
		throw error;
	}
	return smallFile(path);
}

/** Whether git runs nothing for what is in the git folder `dir`. `outer`: the user's own git folders around it. */
function harmlessDir(dir: string, outer: readonly string[], opened: (path: string) => boolean, depth = 0): boolean {
	if (outer.includes(dir)) return true;
	// Elsewhere nothing would keep it as it is now.
	if (depth > 1 || !opened(dir)) return false;
	if (!plainConfig(plainFile(join(dir, "config"))) || !plainConfig(plainFile(join(dir, "config.worktree")))) return false;
	const hooks = lstatSync(join(dir, "hooks"), { throwIfNoEntry: false });
	if (hooks !== undefined && (!hooks.isDirectory() || readdirSync(join(dir, "hooks")).some((name) => !name.endsWith(".sample")))) return false;
	const common = plainFile(join(dir, "commondir")).trim();
	const to = common === "" ? dir : canonical(resolve(dir, common));
	return to === dir || harmlessDir(to, outer, opened, depth + 1);
}

/** The git folder an existing `.git` is or names; undefined for one that leads nowhere. Throws where it can't be told. */
function gitDirOf(entry: string): string | undefined {
	const stat = lstatSync(entry);
	if (stat.isDirectory()) return entry;
	if (stat.isSymbolicLink()) throw new Error("a symlink");
	const to = /^gitdir: (.+?)\r?\n?$/.exec(plainFile(entry))?.[1];
	return to === undefined ? undefined : canonical(resolve(dirname(entry), to));
}

/** Times commands ran, by which their repos are told from the user's. */
type Span = { readonly from: number; to: number };

export class Planted {
	private readonly indexes = new Map<string, { readonly stamp: string; readonly links: readonly string[] }>();
	/** Those that were there before the commands that run now. */
	private known: ReadonlySet<string> | undefined;
	private readonly spans: Span[] = [];
	/** Could not be turned off. */
	readonly left = new Set<string>();
	/** The repos inside the user's own that their indexes name, at any depth. */
	links: ReadonlySet<string> = new Set();

	/** While no command runs: what is there now is the user's to keep. */
	settle(guards: GitGuards): string[] {
		const off = this.known === undefined ? [] : this.check(guards);
		this.known = this.entries(guards);
		return off;
	}

	/** The first command starts. */
	started(): void {
		// File times come from a coarser clock, which is behind.
		this.spans.push({ from: Date.now() - 20, to: Number.POSITIVE_INFINITY });
		if (this.spans.length > 5_000) this.spans.splice(0, 2_500, { from: this.spans[0]!.from, to: this.spans[2_499]!.to });
	}

	/** The last one ended. */
	ended(): void {
		const last = this.spans.at(-1);
		if (last !== undefined) last.to = Date.now();
	}

	/** Turns off what commands made there that would run something. Returns their folders. */
	check(guards: GitGuards): string[] {
		const off: string[] = [];
		for (const entry of this.entries(guards)) {
			if (this.known?.has(entry) || this.harmless(entry, guards)) continue;
			const at = dirname(entry);
			// In the folder itself, so that one swapped meanwhile can't make it rename another's.
			const { status } = spawnSync("/bin/sh", ["-c", '[ "$(pwd -P)" = "$0" ] || exit 1; to=.git-disabled; while [ -e "$to" ] || [ -L "$to" ]; do to=$to-; done; mv .git "$to"', at], { cwd: at, env: { PATH: "/usr/bin:/bin" }, stdio: "ignore" });
			if (status === 0) {
				this.left.delete(at);
				off.push(at);
			} else this.left.add(at);
		}
		for (const at of this.left) if (!there(join(at, ".git"))) this.left.delete(at);
		return off;
	}

	private harmless(entry: string, guards: GitGuards): boolean {
		try {
			if (canonical(dirname(entry)) !== dirname(entry)) return true;
			const outer = guards.trees.filter(({ at }) => at !== dirname(entry) && within(entry, at)).map(({ dir }) => dir.replace(/\/worktrees\/[^/]+$/, ""));
			const dir = gitDirOf(entry);
			if (dir === undefined || harmlessDir(dir, outer, guards.opened)) return true;
			// The user's, made while no command ran.
			return ![entry, dir, join(dir, "config"), join(dir, "hooks")].some((path) => {
				const at = lstatSync(path, { throwIfNoEntry: false })?.ctimeMs;
				return at !== undefined && this.spans.some(({ from, to }) => at >= from && at <= to);
			});
		} catch (error) {
			return gone(error);
		}
	}

	/** Every `.git` git may meet from one of the user's repos, or from a folder that holds some. */
	private entries(guards: GitGuards): Set<string> {
		const entries = new Set<string>();
		const links = new Set<string>();
		const seen = new Set<string>();
		const walk = (at: string, dir: string) => {
			if (seen.has(at)) return;
			seen.add(at);
			for (const link of this.linksIn(dir)) {
				const entry = join(at, link, ".git");
				if (!within(entry, at) || !there(entry)) continue;
				entries.add(entry);
				links.add(dirname(entry));
				try {
					const inner = gitDirOf(entry);
					if (inner !== undefined) walk(dirname(entry), inner);
				} catch {
					// Told as it is looked at.
				}
			}
		};
		for (const { at, dir } of guards.trees) {
			walk(at, dir);
			for (let above = dirname(at); above !== dirname(above) && guards.opened(above); above = dirname(above)) {
				if (guards.found.get(above)?.git === undefined) continue;
				entries.add(join(at, ".git"));
				break;
			}
		}
		for (const top of guards.tops) if (there(join(top, ".git"))) entries.add(join(top, ".git"));
		this.links = links;
		return entries;
	}

	private linksIn(dir: string): readonly string[] {
		const path = join(dir, "index");
		try {
			const stat = lstatSync(path);
			if (!stat.isFile()) return [];
			const stamp = `${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
			const had = this.indexes.get(path);
			if (had?.stamp === stamp) return had.links;
			const text = readFileSync(path);
			const hash = /objectformat\s*=\s*"?sha256/i.test(smallFile(join(dir, "config"))) ? 32 : 20;
			const shared = (id: string) => {
				try {
					return readFileSync(join(dir, `sharedindex.${id}`));
				} catch {
					return undefined;
				}
			};
			const links = gitlinks(text, shared, hash);
			this.indexes.set(path, { stamp, links });
			return links;
		} catch {
			return [];
		}
	}
}
