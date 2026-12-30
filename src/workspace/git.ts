import { createTwoFilesPatch } from "diff";
import git, { type HttpClient, STAGE, TREE, type WalkerEntry, WORKDIR } from "isomorphic-git";
import { ARTIFACTS_GIT_BASE } from "../artifacts/names.ts";
import { absolute } from "./paths.ts";

/**
 * `git` in the cloud workspace's shell: the everyday commands, by isomorphic-git, over the workspace's files. It reaches
 * the agent's Artifacts repos only, through the workspace's object, which adds the credential (do.ts `gitRequest`): the
 * isolate holds none. What it doesn't do it refuses by name, never half: a machine has the real one.
 */

export type GitFs = { readonly promises: Record<"readFile" | "writeFile" | "unlink" | "readdir" | "mkdir" | "rmdir" | "stat" | "lstat" | "readlink" | "symlink" | "chmod", (...args: any[]) => Promise<any>> };
export type GitWorld = {
	readonly fs: GitFs;
	readonly http: HttpClient;
	readonly cwd: string;
	readonly env: ReadonlyMap<string, string>;
	/** Removes a folder and all in it: a clone that failed. */
	readonly remove: (path: string) => Promise<void>;
	readonly rename: (from: string, to: string) => Promise<void>;
	readonly exists: (path: string) => Promise<boolean>;
};
/** `stdoutKind` "bytes": a character for each byte, as just-bash has it. */
export type GitResult = { stdout: string; stderr: string; exitCode: number; stdoutKind?: "bytes" };

class GitError extends Error {
	constructor(
		message: string,
		readonly exitCode = 128,
	) {
		super(message);
	}
}

const HELP = "clone, init, status, add, rm, mv, commit, push, pull, fetch, log, show, diff, branch, checkout, switch, restore, reset (unstage), remote, config, rev-parse, ls-files";
const ELSEWHERE = "run it on a machine (borrow_machine)";
const MOST_DIFF = 512 * 1024;

/** `flags`: options with no value; `values`: options with one. Anything else is refused. */
function parse(command: string, args: readonly string[], flags: readonly string[], values: readonly string[] = []) {
	const on = new Set<string>();
	const given = new Map<string, string[]>();
	const rest: string[] = [];
	let paths: string[] | undefined;
	const put = (name: string, value: string | undefined) => {
		if (value === undefined) throw new GitError(`option '${name}' needs a value`, 129);
		given.set(name, [...(given.get(name) ?? []), value]);
	};
	const refuse = (arg: string) => new GitError(`git ${command} ${arg} isn't available in the cloud workspace's git; ${ELSEWHERE}`, 129);
	for (let i = 0; i < args.length; i++) {
		const arg = args[i]!;
		if (arg === "--") {
			paths = args.slice(i + 1);
			break;
		}
		if (!arg.startsWith("-") || arg === "-") rest.push(arg);
		else if (arg.startsWith("--")) {
			const at = arg.indexOf("=");
			const name = at === -1 ? arg : arg.slice(0, at);
			if (values.includes(name)) put(name, at === -1 ? args[++i] : arg.slice(at + 1));
			else if (flags.includes(name) && at === -1) on.add(name);
			else throw refuse(arg);
		} else if (/^-\d+$/.test(arg) && values.includes("-n")) put("-n", arg.slice(1));
		else
			for (let k = 1; k < arg.length; k++) {
				const name = `-${arg[k]}`;
				if (values.includes(name)) {
					put(name, k + 1 < arg.length ? arg.slice(k + 1) : args[++i]);
					break;
				}
				if (!flags.includes(name)) throw refuse(name);
				on.add(name);
			}
	}
	// Only these tell files from the rest by the `--`.
	if (paths !== undefined && !["status", "add", "rm", "commit", "log", "show", "diff", "checkout", "restore", "reset", "ls-files"].includes(command)) {
		rest.push(...paths);
		paths = undefined;
	}
	return { has: (...names: string[]) => names.some((name) => on.has(name)), all: (...names: string[]) => names.flatMap((name) => given.get(name) ?? []), rest, paths };
}

type Row = readonly [path: string, head: 0 | 1, work: 0 | 1 | 2, stage: 0 | 1 | 2 | 3];
/** One file on two sides of a comparison; a side without it is undefined. */
type Change = { readonly path: string; readonly before: Uint8Array | undefined; readonly after: Uint8Array | undefined };

export async function runGit(argv: readonly string[], world: GitWorld): Promise<GitResult> {
	let stdout = "";
	let stderr = "";
	const out = (line: string) => void (stdout += `${line}\n`);
	const note = (line: string) => void (stderr += `${line}\n`);
	try {
		let bytes: Uint8Array | undefined;
		const exitCode = await run([...argv], world, out, note, (file) => void (bytes = file));
		return bytes === undefined ? { stdout, stderr, exitCode } : { stdout: Buffer.from(bytes).toString("latin1"), stderr, exitCode, stdoutKind: "bytes" };
	} catch (error) {
		const code = (error as { code?: unknown }).code;
		const message = error instanceof Error ? error.message : String(error);
		const said =
			error instanceof GitError
				? message
				: code === "PushRejectedError"
					? "the push was rejected: the remote has commits this branch doesn't. Pull first, then push again"
					: code === "HttpError"
						? `the remote answered ${(error as { data?: { statusCode?: number; response?: string } }).data?.statusCode}: ${((error as { data?: { response?: string } }).data?.response ?? "").trim()}`
						: message;
		return { stdout, stderr: `${stderr}fatal: ${said}\n`, exitCode: error instanceof GitError ? error.exitCode : 128 };
	}
}

async function run(argv: string[], world: GitWorld, out: (line: string) => void, note: (line: string) => void, raw: (file: Uint8Array) => void): Promise<number> {
	const { fs, http, env } = world;
	let cwd = world.cwd;
	const set = new Map<string, string>();
	while (argv[0]?.startsWith("-")) {
		const arg = argv.shift()!;
		if (arg === "-C") cwd = absolute(argv.shift() ?? ".", cwd);
		else if (arg === "-c") {
			const [name, ...value] = (argv.shift() ?? "").split("=");
			set.set(name!.toLowerCase(), value.join("="));
		} else if (arg === "--version") argv.unshift("version");
		else if (arg === "--help" || arg === "-h") argv.unshift("help");
		else if (arg !== "--no-pager" && arg !== "-P") throw new GitError(`git ${arg} isn't available in the cloud workspace's git; ${ELSEWHERE}`, 129);
	}
	const command = argv.shift() ?? "help";
	const at = (path: string) => absolute(path, cwd);

	if (command === "version") return out("git version 2.47.0 (the cloud workspace's own)"), 0;
	if (command === "help") return out(`The cloud workspace's git, for the agent's Artifacts repos. It has: ${HELP}. For anything else, ${ELSEWHERE}.`), 0;

	const remoteUrl = (url: string): string => {
		if (!url.startsWith(ARTIFACTS_GIT_BASE)) throw new GitError(`the cloud workspace's git reaches Artifacts repos only (${ARTIFACTS_GIT_BASE}<name>.git); for ${url.slice(0, 200)}, ${ELSEWHERE}`);
		return url;
	};

	if (command === "init") {
		const o = parse(command, argv, ["-q", "--quiet"], ["-b", "--initial-branch"]);
		const dir = at(o.rest[0] ?? ".");
		await fs.promises.mkdir(dir, { recursive: true });
		await git.init({ fs, dir, defaultBranch: o.all("-b", "--initial-branch")[0] ?? "main" });
		if (!o.has("-q", "--quiet")) out(`Initialized empty Git repository in ${dir}/.git/`);
		return 0;
	}
	if (command === "clone") {
		const o = parse(command, argv, ["-q", "--quiet", "--single-branch"], ["--depth", "-b", "--branch"]);
		const [from, to] = o.rest;
		if (from === undefined || o.rest.length > 2) throw new GitError("say which repository to clone, and at most the folder", 129);
		const url = remoteUrl(from);
		const dir = at(to ?? url.replace(/\/+$/, "").replace(/\.git$/, "").split("/").at(-1)!);
		const there = await world.exists(dir);
		if (there && ((await fs.promises.readdir(dir).catch(() => ["a file"])) as string[]).length > 0) throw new GitError(`destination path '${to ?? dir}' already exists and is not an empty directory`);
		if (!o.has("-q", "--quiet")) note(`Cloning into '${to ?? dir.split("/").at(-1)}'...`);
		const depth = o.all("--depth")[0];
		const ref = o.all("-b", "--branch")[0];
		// Made beside its place: another command may put files in a folder of that name meanwhile.
		const making = `${dir}.clone-${crypto.randomUUID().slice(0, 8)}`;
		try {
			await fs.promises.mkdir(making, { recursive: true });
			await git.clone({ fs, http, dir: making, url, ...(ref !== undefined && { ref }), ...(depth !== undefined && { depth: count(depth) }), singleBranch: o.has("--single-branch") || depth !== undefined, noTags: false });
			if (!(await world.exists(dir))) await world.rename(making, dir);
			else {
				// Into the folder that is there, which is never removed: something may be in it by now.
				if (((await fs.promises.readdir(dir)) as string[]).length > 0) throw new GitError(`destination path '${to ?? dir}' is not empty any more`);
				for (const name of (await fs.promises.readdir(making)) as string[]) await world.rename(`${making}/${name}`, `${dir}/${name}`);
				await fs.promises.rmdir(making);
			}
		} catch (error) {
			await world.remove(making);
			throw error;
		}
		// A tag's clone has no branch of its own, but a commit.
		if ((await git.resolveRef({ fs, dir, ref: "HEAD" }).catch(() => undefined)) === undefined) {
			await fs.promises.writeFile(`${dir}/.git/HEAD`, `ref: refs/heads/${ref ?? "main"}\n`);
			note("warning: You appear to have cloned an empty repository.");
		}
		return 0;
	}

	// The rest works on a repository.
	const dir = await git.findRoot({ fs, filepath: cwd }).catch(() => {
		throw new GitError("not a git repository (or any of the parent directories): .git");
	});
	/** A path as the repository names it ("" is all of it). */
	const inside = (path: string): string => {
		const full = at(path);
		if (full !== dir && !full.startsWith(`${dir}/`)) throw new GitError(`${path}: '${path}' is outside repository at '${dir}'`);
		return full.slice(dir.length + 1);
	};
	const under = (path: string, folder: string) => folder === "" || path === folder || path.startsWith(`${folder}/`);
	const matching = (folders: readonly string[]) => (path: string) => folders.length === 0 || folders.some((folder) => under(path, folder));
	const branch = async () => (await git.currentBranch({ fs, dir })) ?? undefined;
	const head = () => git.resolveRef({ fs, dir, ref: "HEAD" }).catch(() => undefined);
	const config = (path: string) => git.getConfig({ fs, dir, path }) as Promise<string | undefined>;
	const matrix = (folders: readonly string[] = []) => git.statusMatrix({ fs, dir, ...(folders.length > 0 && !folders.includes("") && { filepaths: [...folders] }) }) as Promise<Row[]>;
	const who = async () => ({
		name: set.get("user.name") ?? env.get("GIT_AUTHOR_NAME") ?? (await config("user.name")) ?? "PiTerm",
		email: set.get("user.email") ?? env.get("GIT_AUTHOR_EMAIL") ?? (await config("user.email")) ?? "pi-term@users.noreply.github.com",
	});
	/** A branch, tag, commit or `X~2`, as a commit's id. */
	const commitOf = async (ref: string): Promise<string> => {
		const [, base, up] = /^(.*?)((?:[~^]\d*)*)$/s.exec(ref)!;
		const unknown = () => new GitError(`ambiguous argument '${ref}': unknown revision or path not in the working tree.`);
		let oid = await git.resolveRef({ fs, dir, ref: base === "" || base === "@" ? "HEAD" : base! }).catch(async () => {
			if (!/^[0-9a-f]{4,40}$/.test(base!)) throw unknown();
			return git.expandOid({ fs, dir, oid: base! }).catch(() => {
				throw unknown();
			});
		});
		for (const step of up!.match(/[~^]\d*/g) ?? []) {
			const n = step.length === 1 ? 1 : Number(step.slice(1));
			for (let i = 0; i < (step[0] === "~" ? n : 1); i++) {
				const { commit } = await git.readCommit({ fs, dir, oid });
				const parent = commit.parent[step[0] === "~" ? 0 : n - 1];
				if (parent === undefined) throw unknown();
				oid = parent;
			}
		}
		return git.readCommit({ fs, dir, oid }).then(
			(found) => found.oid,
			() => {
				throw unknown();
			},
		);
	};
	/** The files that differ between two trees, the index or the folder; `untracked` files are left out. */
	const compare = async (a: ReturnType<typeof TREE>, b: ReturnType<typeof TREE>, matches: (path: string) => boolean, tracked?: ReadonlySet<string>): Promise<Change[]> => {
		const bytes = async (entry: WalkerEntry | null): Promise<Uint8Array | undefined> => {
			if (entry === null || (await entry.type()) !== "blob") return undefined;
			const content = await entry.content().catch(() => undefined);
			if (content !== undefined) return content;
			const oid = await entry.oid();
			return oid === undefined ? undefined : (await git.readBlob({ fs, dir, oid })).blob;
		};
		const found: Change[] = [];
		await git.walk({
			fs,
			dir,
			trees: [a, b],
			map: async (path, [before, after]) => {
				if (path === ".") return;
				const kinds = await Promise.all([before?.type(), after?.type()]);
				if (kinds.includes("tree") && !kinds.includes("blob")) return tracked !== undefined && ![...tracked].some((each) => under(each, path)) ? null : undefined;
				if (!matches(path) || (tracked !== undefined && !tracked.has(path))) return;
				if ((await before?.oid()) === (await after?.oid())) return;
				found.push({ path, before: await bytes(before ?? null), after: await bytes(after ?? null) });
			},
		});
		return found.sort((x, y) => (x.path < y.path ? -1 : 1));
	};
	const print = (changes: readonly Change[], how: { stat: boolean; names: boolean; status: boolean }) => {
		let [added, removed] = [0, 0];
		for (const { path, before, after } of changes) {
			if (how.names) out(path);
			else if (how.status) out(`${before === undefined ? "A" : after === undefined ? "D" : "M"}\t${path}`);
			else {
				const binary = [before, after].some((side) => side !== undefined && (side.length > MOST_DIFF || side.subarray(0, 8000).includes(0)));
				const text = (side: Uint8Array | undefined) => (side === undefined ? "" : new TextDecoder().decode(side));
				const patch = binary ? "" : createTwoFilesPatch(before === undefined ? "/dev/null" : `a/${path}`, after === undefined ? "/dev/null" : `b/${path}`, text(before), text(after), undefined, undefined, { context: 3 });
				const lines = patch.split("\n").slice(3);
				const [plus, minus] = [lines.filter((line) => line.startsWith("+")).length, lines.filter((line) => line.startsWith("-")).length];
				if (how.stat) {
					added += plus;
					removed += minus;
					out(` ${path} | ${binary ? "Bin" : `${plus + minus} ${"+".repeat(Math.min(plus, 30))}${"-".repeat(Math.min(minus, 30))}`}`);
				} else {
					out(`diff --git a/${path} b/${path}`);
					if (before === undefined) out("new file");
					if (after === undefined) out("deleted file");
					out(binary ? `Binary files differ` : patch.slice(patch.indexOf("--- ")).replace(/\n$/, ""));
				}
			}
		}
		if (how.stat && changes.length > 0) out(` ${changes.length} file${changes.length === 1 ? "" : "s"} changed, ${added} insertions(+), ${removed} deletions(-)`);
	};
	const DIFF = ["--stat", "--name-only", "--name-status", "--no-color"];
	const style = (o: ReturnType<typeof parse>) => ({ stat: o.has("--stat"), names: o.has("--name-only"), status: o.has("--name-status") });
	const upstream = async (o: { rest: readonly string[] }) => {
		const here = await branch();
		const remote = o.rest[0] ?? (here === undefined ? undefined : await config(`branch.${here}.remote`)) ?? "origin";
		const url = await config(`remote.${remote}.url`);
		if (url === undefined) throw new GitError(`'${remote}' does not appear to be a git repository`);
		return { here, remote, url: remoteUrl(url) };
	};
	/** Whether switching would lose work: files changed and not committed. */
	const dirty = async () => (await matrix()).filter(([, inHead, work, stage]) => (inHead === 1 || stage !== 0) && !(inHead === work && work === stage)).map(([path]) => path);
	const refuseDirty = async (doing: string) => {
		const files = await dirty();
		if (files.length > 0) throw new GitError(`these files have changes that are not committed, and ${doing} would overwrite them:\n\t${files.slice(0, 20).join("\n\t")}\nCommit them first.`, 1);
	};
	const statOf = (path: string): Promise<{ isDirectory(): boolean; isSymbolicLink(): boolean } | undefined> => fs.promises.lstat(`${dir}/${path}`).catch(() => undefined);
	/**
	 * Puts a commit's files in the folder and the index, over tracked files with no changes (refuseDirty comes first).
	 * Refused, before anything is written, where it would replace a file git doesn't track. HEAD and the branch are the
	 * caller's to move after: stopped before that, the difference shows as staged changes and nothing is lost.
	 */
	const land = async (oid: string, doing: string) => {
		const tracked = new Set(await git.listFiles({ fs, dir }));
		const seen = new Map<string, Awaited<ReturnType<typeof statOf>>>();
		const look = async (path: string) => {
			if (!seen.has(path)) seen.set(path, await statOf(path));
			return seen.get(path);
		};
		const inTheWay = new Set<string>();
		const untrackedIn = async (folder: string): Promise<void> => {
			for (const name of (await fs.promises.readdir(`${dir}/${folder}`)) as string[]) {
				const path = `${folder}/${name}`;
				if ((await look(path))?.isDirectory()) await untrackedIn(path);
				else if (!tracked.has(path)) inTheWay.add(path);
			}
		};
		for (const path of await git.listFiles({ fs, dir, ref: oid })) {
			if (tracked.has(path)) continue;
			const parts = path.split("/");
			for (let i = 1; i <= parts.length; i++) {
				const each = parts.slice(0, i).join("/");
				const found = await look(each);
				if (found === undefined) break;
				if (!found.isDirectory()) {
					if (!tracked.has(each)) inTheWay.add(each);
					break;
				}
				if (i === parts.length) await untrackedIn(each);
			}
		}
		if (inTheWay.size > 0) throw new GitError(`these files are not tracked by git, and ${doing} would overwrite them:\n\t${[...inTheWay].slice(0, 20).join("\n\t")}\nMove or remove them first.`, 1);
		await git.checkout({ fs, dir, ref: oid, force: true, noUpdateHead: true });
	};
	const stage = async (rows: readonly Row[], tracked: boolean) => {
		for (const [path, , work, staged] of rows) {
			if (work === 0 && staged !== 0) await git.remove({ fs, dir, filepath: path });
			else if (work === 2 && staged !== 2 && !(tracked && staged === 0)) await git.add({ fs, dir, filepath: path });
			// As HEAD has it, but the index doesn't.
			else if (work === 1 && staged !== 1 && !(tracked && staged === 0)) await git.add({ fs, dir, filepath: path });
		}
	};

	switch (command) {
		case "status": {
			const o = parse(command, argv, ["-s", "--short", "--porcelain", "-b", "--branch"]);
			const rows = (await matrix([...o.rest, ...(o.paths ?? [])].map(inside))).filter(([, h, w, s]) => !(h === 1 && w === 1 && s === 1) && !(h === 0 && w === 0 && s === 0));
			const lines: { code: string; path: string }[] = [];
			for (const [path, h, w, s] of rows) {
				if (s === 0 && h === 0) lines.push({ code: "??", path });
				else {
					const x = h === 0 ? "A" : s === 0 ? "D" : s === 1 ? " " : "M";
					const y = s === 0 ? " " : w === 0 ? "D" : s === 3 || (s === 1 && w === 2) || (s === 2 && w === 1) ? "M" : " ";
					if (x !== " " || y !== " ") lines.push({ code: x + y, path });
					if (s === 0 && w !== 0) lines.push({ code: "??", path });
				}
			}
			const here = (await branch()) ?? "HEAD (no branch)";
			if (o.has("-s", "--short", "--porcelain")) {
				if (o.has("-b", "--branch")) out(`## ${here}`);
				for (const { code, path } of lines) out(`${code} ${path}`);
				return 0;
			}
			out(`On branch ${here}`);
			if ((await head()) === undefined) out("\nNo commits yet");
			const part = (title: string, picked: readonly string[]) => {
				if (picked.length > 0) out(`\n${title}:\n${picked.map((line) => `\t${line}`).join("\n")}`);
			};
			const word: Record<string, string> = { A: "new file:   ", M: "modified:   ", D: "deleted:    " };
			part("Changes to be committed", lines.filter(({ code }) => /^[AMD]/.test(code)).map(({ code, path }) => word[code[0]!] + path));
			part("Changes not staged for commit", lines.filter(({ code }) => /^.[MD]/.test(code)).map(({ code, path }) => word[code[1]!] + path));
			part("Untracked files", lines.filter(({ code }) => code === "??").map(({ path }) => path));
			if (lines.length === 0) out("nothing to commit, working tree clean");
			return 0;
		}
		case "add": {
			const o = parse(command, argv, ["-A", "--all", "-u", "--update", "-v"]);
			const asked = [...o.rest, ...(o.paths ?? [])];
			if (asked.length === 0 && !o.has("-A", "--all", "-u", "--update")) throw new GitError("Nothing specified, nothing added.", 1);
			const folders = asked.map(inside);
			const rows = await matrix(folders);
			for (const [i, folder] of folders.entries())
				if (folder !== "" && !rows.some(([path]) => under(path, folder))) {
					if (!(await world.exists(at(asked[i]!)))) throw new GitError(`pathspec '${asked[i]}' did not match any files`);
					if (await git.isIgnored({ fs, dir, filepath: folder })) throw new GitError(`'${asked[i]}' is ignored by one of your .gitignore files`, 1);
				}
			await stage(rows, o.has("-u", "--update"));
			return 0;
		}
		case "rm": {
			const o = parse(command, argv, ["-r", "-f", "--force", "--cached", "-q", "--quiet"]);
			const asked = [...o.rest, ...(o.paths ?? [])];
			const rows = await matrix(asked.map(inside));
			const going = new Map<string, Row>();
			for (const each of asked) {
				const files = rows.filter(([path, , , s]) => s !== 0 && under(path, inside(each)));
				if (files.length === 0) throw new GitError(`pathspec '${each}' did not match any files`);
				if (!o.has("-r") && !files.some(([path]) => path === inside(each))) throw new GitError(`not removing '${each}' recursively without -r`);
				const changed = files.filter(([, h, w, s]) => !(h === 1 && s === 1 && w <= 1));
				// Staged as neither the commit nor the folder has it: the only copy.
				const only = files.find(([, , , s]) => s === 3);
				if (only !== undefined && !o.has("-f", "--force")) throw new GitError(`'${only[0]}' has staged content that is nowhere else (use -f to force removal)`, 1);
				if (changed.length > 0 && !o.has("-f", "--force", "--cached")) throw new GitError(`'${changed[0]![0]}' has changes that are not committed (use --cached to keep the file, or -f to force removal)`, 1);
				for (const row of files) going.set(row[0], row);
			}
			for (const [path, , w] of going.values()) {
				await git.remove({ fs, dir, filepath: path });
				if (!o.has("--cached") && w !== 0) await fs.promises.unlink(`${dir}/${path}`);
				if (!o.has("-q", "--quiet")) out(`rm '${path}'`);
			}
			return 0;
		}
		case "mv": {
			const o = parse(command, argv, []);
			const [from, to] = o.rest;
			if (o.rest.length !== 2) throw new GitError("usage: git mv <source> <destination>", 129);
			const [source, given] = [inside(from!), at(to!)];
			const folder = await fs.promises.stat(given).then((stat: { isDirectory(): boolean }) => stat.isDirectory(), () => false);
			const target = folder ? `${given}/${source.split("/").at(-1)}` : given;
			if (await world.exists(target)) throw new GitError(`destination exists, source=${from}, destination=${to}`);
			const files = (await matrix([source])).filter(([, , , s]) => s !== 0);
			if (files.length === 0) throw new GitError(`not under version control, source=${from}, destination=${to}`);
			const part = files.find(([, , w, s]) => s !== w);
			if (part !== undefined) throw new GitError(`'${part[0]}' has changes that are not staged: git add it first`, 1);
			const named = inside(target);
			await world.rename(at(from!), target);
			for (const [path] of files) {
				await git.remove({ fs, dir, filepath: path });
				await git.add({ fs, dir, filepath: named + path.slice(source.length) });
			}
			return 0;
		}
		case "commit": {
			const o = parse(command, argv, ["-a", "--all", "-q", "--quiet", "--allow-empty", "--amend", "--no-edit", "--no-verify"], ["-m", "--message"]);
			if (o.rest.length > 0 || o.paths !== undefined) throw new GitError("committing only some paths isn't available in the cloud workspace's git: git add them, then commit", 129);
			const amend = o.has("--amend");
			const before = await head();
			if (amend && before === undefined) throw new GitError("You have nothing to amend.");
			const said = o.all("-m", "--message");
			if (said.length === 0 && !(amend && o.has("--no-edit"))) throw new GitError("say the message with -m: there is no editor here", 1);
			if (o.has("-a", "--all")) await stage(await matrix(), true);
			const changed = (await matrix()).filter(([, h, , s]) => !(h === 1 && s === 1) && !(h === 0 && s === 0));
			// The index can hold what neither HEAD nor the folder has (3), and what HEAD has too (compared by content).
			const differs = before === undefined ? changed : (await compare(TREE({ ref: "HEAD" }), STAGE(), () => true)).map(({ path }) => [path] as const);
			if (differs.length === 0 && !amend && !o.has("--allow-empty")) {
				out("nothing to commit (git add the files to commit first)");
				return 1;
			}
			const author = await who();
			const message = said.length > 0 ? `${said.join("\n\n").trimEnd()}\n` : undefined;
			const oid = await git.commit({ fs, dir, ...(message !== undefined && { message }), author, committer: author, ...(amend && { amend: true }) });
			const subject = (await git.readCommit({ fs, dir, oid })).commit.message.split("\n")[0];
			if (!o.has("-q", "--quiet")) out(`[${(await branch()) ?? "detached HEAD"}${before === undefined ? " (root-commit)" : ""} ${oid.slice(0, 7)}] ${subject}\n ${differs.length} file${differs.length === 1 ? "" : "s"} changed`);
			return 0;
		}
		case "push": {
			const o = parse(command, argv, ["-u", "--set-upstream", "-q", "--quiet"]);
			const { here, remote, url } = await upstream(o);
			if (o.rest.length > 2) throw new GitError("push one branch at a time here", 129);
			const [from, to = from] = (o.rest[1] ?? here ?? "").split(":");
			if ((o.rest[1] ?? "").split(":").length > 2) throw new GitError(`invalid refspec '${o.rest[1]}'`);
			if (!from || from.startsWith("+")) throw new GitError(from ? "a forced push isn't available here" : "you are not on a branch: name the one to push");
			const ref = from === "HEAD" ? here : from.replace(/^refs\/heads\//, "");
			const remoteRef = to === "HEAD" ? here : to!.replace(/^refs\/heads\//, "");
			if (ref === undefined || remoteRef === undefined) throw new GitError("you are not on a branch: name the one to push");
			if ([ref, remoteRef].some((each) => each.startsWith("refs/"))) throw new GitError("only branches are pushed here, not tags or other refs", 129);
			if (!(await git.listBranches({ fs, dir })).includes(ref)) throw new GitError(`src refspec ${ref} does not match any`, 1);
			const sent = await commitOf(`refs/heads/${ref}`);
			const result = await git.push({ fs, http, dir, remote, url, ref, remoteRef: `refs/heads/${remoteRef}` });
			const refused = Object.entries(result.refs ?? {}).find(([, { ok }]) => !ok);
			if (!result.ok || refused !== undefined) throw new GitError(`the remote refused the push: ${result.error ?? refused?.[1].error ?? "no reason given"}`, 1);
			await git.writeRef({ fs, dir, ref: `refs/remotes/${remote}/${remoteRef}`, value: sent, force: true });
			if (o.has("-u", "--set-upstream")) {
				await git.setConfig({ fs, dir, path: `branch.${ref}.remote`, value: remote });
				await git.setConfig({ fs, dir, path: `branch.${ref}.merge`, value: `refs/heads/${remoteRef}` });
			}
			if (!o.has("-q", "--quiet")) note(`To ${url}\n   ${sent.slice(0, 7)}  ${ref} -> ${remoteRef}`);
			return 0;
		}
		case "fetch":
		case "pull": {
			const o = parse(command, argv, ["-q", "--quiet", "--ff-only", "--no-rebase", "--no-edit", "--prune", "-p", "--all"]);
			const { here, remote, url } = await upstream(o);
			if (o.rest.length > 2 || (o.has("--all") && (o.rest.length > 0 || (await git.listRemotes({ fs, dir })).length > 1))) throw new GitError(`name one remote, and one branch at most, for a ${command} here`, 129);
			await git.fetch({ fs, http, dir, remote, url, prune: o.has("--prune", "-p") || o.rest[1] !== undefined, tags: false });
			if (command === "fetch") {
				const asked = o.rest[1]?.replace(/^refs\/heads\//, "");
				if (asked !== undefined && !(await git.listBranches({ fs, dir, remote })).includes(asked)) throw new GitError(`couldn't find remote ref ${asked}`);
				return 0;
			}
			if (here === undefined) throw new GitError("You are not currently on a branch.");
			const theirs = o.rest[1] ?? (await config(`branch.${here}.merge`))?.replace(/^refs\/heads\//, "") ?? here;
			await refuseDirty("a pull");
			const incoming = await git.resolveRef({ fs, dir, ref: `refs/remotes/${remote}/${theirs}` }).catch(() => {
				throw new GitError(`couldn't find remote ref ${theirs}`, 1);
			});
			const mine = await head();
			let next = incoming;
			if (mine !== undefined) {
				const author = await who();
				const merged = await git
					.merge({ fs, dir, ours: here, theirs: `refs/remotes/${remote}/${theirs}`, fastForwardOnly: o.has("--ff-only"), noUpdateBranch: true, author, committer: author, message: `Merge branch '${theirs}' of ${url}` })
					.catch((error: { code?: string; data?: { filepaths?: string[] } }) => {
						if (error.code === "MergeConflictError") throw new GitError(`both sides changed the same lines, so nothing was merged:\n\t${(error.data?.filepaths ?? []).join("\n\t")}\nTo merge them, ${ELSEWHERE}.`, 1);
						if (error.code === "FastForwardError") throw new GitError("Not possible to fast-forward, aborting.");
						throw error;
					});
				if (merged.alreadyMerged) return out("Already up to date."), 0;
				next = merged.oid!;
			}
			await land(next, "a pull");
			await git.writeRef({ fs, dir, ref: `refs/heads/${here}`, value: next, force: true });
			if (!o.has("-q", "--quiet")) out(`${mine === undefined ? "Now at " : `Updating ${mine.slice(0, 7)}..`}${next.slice(0, 7)}`);
			return 0;
		}
		case "log": {
			const o = parse(command, argv, ["--oneline", "--no-color", "--stat", "--name-only"], ["-n", "--max-count"]);
			const depth = count(o.all("-n", "--max-count").at(-1) ?? "50");
			const [ref = "HEAD"] = o.rest;
			if (o.rest.length > 1 || ref.includes("..")) throw new GitError(`git log ${o.rest.join(" ")} isn't available in the cloud workspace's git; ${ELSEWHERE}`, 129);
			if ((await head()) === undefined && ref === "HEAD") throw new GitError(`your current branch '${await branch()}' does not have any commits yet`);
			if ((o.paths?.length ?? 0) > 1) throw new GitError("git log takes one path here", 129);
			const filepath = o.paths?.[0] === undefined ? undefined : inside(o.paths[0]);
			const log = await git.log({ fs, dir, ref: await commitOf(ref), ...(filepath ? { filepath, force: true, follow: false } : { depth }) });
			for (const [i, { oid, commit }] of log.slice(0, depth).entries()) {
				if (o.has("--oneline")) out(`${oid.slice(0, 7)} ${commit.message.split("\n")[0]}`);
				else out(`${i > 0 ? "\n" : ""}${described(oid, commit)}`);
				if (o.has("--stat", "--name-only")) print(await sinceParent(oid, commit.parent[0]), style(o));
			}
			return 0;
		}
		case "show": {
			const o = parse(command, argv, DIFF);
			const [ref = "HEAD"] = o.rest;
			if (o.rest.length > 1 || o.paths !== undefined) throw new GitError("git show takes one commit, or one <commit>:<file>, here", 129);
			const file = /^(.*?):(.+)$/s.exec(ref);
			if (file !== null) {
				const { blob } = await git.readBlob({ fs, dir, oid: await commitOf(file[1] || "HEAD"), filepath: file[2]!.replace(/^\.\//, "") }).catch(() => {
					throw new GitError(`path '${file[2]}' does not exist in '${file[1] || "HEAD"}'`);
				});
				raw(blob);
				return 0;
			}
			const oid = await commitOf(ref);
			const { commit } = await git.readCommit({ fs, dir, oid });
			out(`${described(oid, commit)}\n`);
			print(await sinceParent(oid, commit.parent[0]), style(o));
			return 0;
		}
		case "diff": {
			const o = parse(command, argv, [...DIFF, "--staged", "--cached", "--quiet", "--exit-code"]);
			const refs: string[] = [];
			const asked = [...(o.paths ?? [])];
			for (const each of o.rest.flatMap((arg) => (/^[^/]+\.\.[^/.]+$/.test(arg) ? arg.split("..") : [arg]))) {
				if (o.paths === undefined && (asked.length > 0 || (await world.exists(at(each))))) asked.push(each);
				else refs.push(await commitOf(each));
			}
			if (refs.length > 2) throw new GitError("git diff compares two commits at most", 129);
			const matches = matching(asked.map(inside));
			const staged = o.has("--staged", "--cached");
			const files = new Set(await git.listFiles({ fs, dir }));
			const born = await head();
			let changes: Change[];
			if (refs.length === 2) changes = await compare(TREE({ ref: refs[0]! }), TREE({ ref: refs[1]! }), matches);
			else if (staged && refs.length === 0 && born === undefined) {
				changes = [];
				await git.walk({
					fs,
					dir,
					trees: [STAGE()],
					map: async (path, [entry]) => {
						if (entry && (await entry.type()) === "blob" && matches(path)) changes.push({ path, before: undefined, after: (await git.readBlob({ fs, dir, oid: (await entry.oid())! })).blob });
					},
				});
				changes.sort((x, y) => (x.path < y.path ? -1 : 1));
			}
			else if (staged) changes = await compare(TREE({ ref: refs[0] ?? born! }), STAGE(), matches);
			else if (refs.length === 1) changes = await compare(TREE({ ref: refs[0]! }), WORKDIR(), matches, new Set([...files, ...(await git.listFiles({ fs, dir, ref: refs[0]! }))]));
			else changes = await compare(STAGE(), WORKDIR(), matches, files);
			if (!o.has("--quiet")) print(changes, style(o));
			return o.has("--quiet", "--exit-code") && changes.length > 0 ? 1 : 0;
		}
		case "branch": {
			const o = parse(command, argv, ["--show-current", "-a", "--all", "-r", "--remotes", "-v", "--list"], ["-d", "-D", "--delete", "-m", "-M"]);
			const here = await branch();
			if (o.rest.length > (o.has("--list") || o.all("-d", "-D", "--delete").length > 0 ? 0 : 2) || o.all("-d", "-D", "--delete").length > 1) throw new GitError("name one branch at a time, with no pattern, here", 129);
			if (o.has("--show-current")) return here !== undefined && out(here), 0;
			const gone = o.all("-d", "-D", "--delete")[0];
			if (gone !== undefined) {
				if (gone === here) throw new GitError(`cannot delete branch '${gone}' checked out at '${dir}'`, 1);
				const at = await git.resolveRef({ fs, dir, ref: `refs/heads/${gone}` }).catch(() => {
					throw new GitError(`branch '${gone}' not found.`, 1);
				});
				const now = await head();
				if (o.all("-D").length === 0 && now !== at && !(now !== undefined && (await git.isDescendent({ fs, dir, oid: now, ancestor: at, depth: -1 })))) throw new GitError(`the branch '${gone}' is not fully merged. If you are sure you want to delete it, run 'git branch -D ${gone}'`, 1);
				await git.deleteBranch({ fs, dir, ref: gone });
				out(`Deleted branch ${gone} (was ${at.slice(0, 7)}).`);
				return 0;
			}
			const named = o.all("-m", "-M")[0];
			if (named !== undefined) {
				const [from, to] = o.rest.length === 0 ? [here, named] : [named, o.rest[0]!];
				if (from === undefined) throw new GitError("you are not on a branch");
				await git.renameBranch({ fs, dir, oldref: from, ref: to, checkout: from === here });
				return 0;
			}
			if (o.rest[0] !== undefined && !o.has("--list")) {
				await git.branch({ fs, dir, ref: o.rest[0], object: await commitOf(o.rest[1] ?? "HEAD") });
				return 0;
			}
			if (!o.has("-r", "--remotes")) for (const each of await git.listBranches({ fs, dir })) out(`${each === here ? "*" : " "} ${each}`);
			if (o.has("-a", "--all", "-r", "--remotes")) for (const { remote } of await git.listRemotes({ fs, dir })) for (const each of await git.listBranches({ fs, dir, remote })) if (each !== "HEAD") out(`  ${o.has("-a", "--all") ? "remotes/" : ""}${remote}/${each}`);
			return 0;
		}
		case "switch":
		case "checkout": {
			const o = parse(command, argv, ["-q", "--quiet"], command === "switch" ? ["-c", "--create"] : ["-b"]);
			const created = o.all("-b", "-c", "--create")[0];
			const [ref] = o.rest;
			if (o.rest.length > 1 && (command === "switch" || created !== undefined || o.paths !== undefined)) throw new GitError(`git ${command} takes one branch or commit`, 129);
			if (created !== undefined) {
				const from = ref === undefined ? await head() : await commitOf(ref);
				if ((await git.listBranches({ fs, dir })).includes(created)) throw new GitError(`a branch named '${created}' already exists`);
				if (from !== undefined && from !== (await head())) {
					await refuseDirty("a switch");
					await land(from, "a switch");
				}
				if (from === undefined) await fs.promises.writeFile(`${dir}/.git/HEAD`, `ref: refs/heads/${created}\n`);
				else {
					await git.branch({ fs, dir, ref: created, object: from });
					// From here, the files stay as they are, changed ones too.
					await git.checkout({ fs, dir, ref: created, noCheckout: true });
				}
				note(`Switched to a new branch '${created}'`);
				return 0;
			}
			if (command === "checkout" && o.paths !== undefined) return restore(o.paths, ref, true);
			if (ref === undefined) throw new GitError("name a branch", 129);
			// `checkout <commit> <file>…`: those files as that commit has them. With no commit first, all are files.
			if (o.rest.length > 1) return (await commitOf(ref).catch(() => undefined)) === undefined ? restore(o.rest, undefined, true) : restore(o.rest.slice(1), ref, true);
			if (ref === "HEAD" || ref === "@") return await commitOf(ref), 0;
			const [local, remote] = [(await git.listBranches({ fs, dir })).includes(ref), await git.resolveRef({ fs, dir, ref: `refs/remotes/origin/${ref}` }).catch(() => undefined)];
			if (!local && remote === undefined && command === "checkout" && (await commitOf(ref).catch(() => undefined)) === undefined && (await world.exists(at(ref)))) return restore(o.rest, undefined, true);
			if (ref === (await branch())) return note(`Already on '${ref}'`), 0;
			const known = local || remote !== undefined;
			if (!known && command === "switch") throw new GitError(`invalid reference: ${ref}`);
			const to = known ? ref : await commitOf(ref);
			await refuseDirty("a switch");
			await land(local ? await commitOf(`refs/heads/${ref}`) : (remote ?? to), "a switch");
			// The files are there: HEAD moves, to a new branch that follows the remote's where there is none here.
			await git.checkout({ fs, dir, ref: to, noCheckout: true });
			note(known ? `Switched to branch '${ref}'` : `HEAD is now at ${to.slice(0, 7)}`);
			return 0;
		}
		case "restore": {
			const o = parse(command, argv, ["--staged", "-S", "--worktree", "-W", "-q"], ["-s", "--source"]);
			const asked = [...o.rest, ...(o.paths ?? [])];
			if (asked.length === 0) throw new GitError("you must specify path(s) to restore", 129);
			const source = o.all("-s", "--source")[0];
			if (o.has("--staged", "-S") && source !== undefined) throw new GitError("--source with --staged isn't available here: git checkout <commit> -- <file> does both", 129);
			if (o.has("--staged", "-S")) await unstage(asked);
			return o.has("--staged", "-S") && !o.has("--worktree", "-W") ? 0 : restore(asked, source, false);
		}
		case "reset": {
			const o = parse(command, argv, ["-q", "--quiet", "--mixed"]);
			const named = o.rest[0] === "HEAD" ? o.rest.slice(1) : o.rest;
			if (named[0] !== undefined && (await commitOf(named[0]).catch(() => undefined)) !== undefined) throw new GitError(`git reset ${named[0]} isn't available in the cloud workspace's git, which only unstages; ${ELSEWHERE}`, 129);
			const asked = [...named, ...(o.paths ?? [])];
			await unstage(asked.length === 0 ? [dir] : asked);
			return 0;
		}
		case "remote": {
			const o = parse(command, argv, ["-v", "--verbose"]);
			const [action, name, url] = o.rest;
			const remotes = await git.listRemotes({ fs, dir });
			if (action === undefined) for (const each of remotes) out(o.has("-v", "--verbose") ? `${each.remote}\t${each.url} (fetch)\n${each.remote}\t${each.url} (push)` : each.remote);
			else if (action === "get-url" && name !== undefined) {
				const found = remotes.find(({ remote }) => remote === name);
				if (found === undefined) throw new GitError(`No such remote '${name}'`, 2);
				out(found.url);
			} else if ((action === "add" || action === "set-url") && name !== undefined && url !== undefined) await git.addRemote({ fs, dir, remote: name, url: remoteUrl(url), force: action === "set-url" });
			else if ((action === "remove" || action === "rm") && name !== undefined) await git.deleteRemote({ fs, dir, remote: name });
			else throw new GitError(`git remote ${o.rest.join(" ")} isn't available in the cloud workspace's git; ${ELSEWHERE}`, 129);
			return 0;
		}
		case "config": {
			const o = parse(command, argv, ["--local", "--get"]);
			const [name, value] = o.rest;
			if (name === undefined) throw new GitError("name a setting", 129);
			// Where git pushes is the remote's to say, under its own rule.
			if (value !== undefined && !/^(user|branch|pull|init|commit)\./i.test(name)) throw new GitError(`${name} can't be set here`, 1);
			if (value !== undefined) await git.setConfig({ fs, dir, path: name, value });
			else {
				const found = await config(name);
				if (found === undefined) return 1;
				out(String(found));
			}
			return 0;
		}
		case "rev-parse": {
			const o = parse(command, argv, ["--show-toplevel", "--abbrev-ref", "--short", "--is-inside-work-tree", "--verify", "-q"]);
			if (o.has("--show-toplevel")) out(dir);
			if (o.has("--is-inside-work-tree")) out("true");
			for (const ref of o.rest) out(o.has("--abbrev-ref") ? ref === "HEAD" ? ((await branch()) ?? "HEAD") : ref : (await commitOf(ref)).slice(0, o.has("--short") ? 7 : 40));
			return 0;
		}
		case "ls-files": {
			const o = parse(command, argv, []);
			for (const path of (await git.listFiles({ fs, dir })).filter(matching([...o.rest, ...(o.paths ?? [])].map(inside)))) out(path);
			return 0;
		}
		default:
			throw new GitError(`git ${command} isn't available in the cloud workspace's git, which has ${HELP}; ${ELSEWHERE}`, 1);
	}

	async function sinceParent(oid: string, parent: string | undefined): Promise<Change[]> {
		if (parent !== undefined) return compare(TREE({ ref: parent }), TREE({ ref: oid }), () => true);
		const files = await git.listFiles({ fs, dir, ref: oid });
		return Promise.all(files.map(async (path) => ({ path, before: undefined, after: (await git.readBlob({ fs, dir, oid, filepath: path })).blob })));
	}
	/** Files as the index has them, or as a commit does (`staged` too, as checkout's). */
	async function restore(asked: readonly string[], ref: string | undefined, staged: boolean): Promise<number> {
		const source = ref === undefined ? undefined : await commitOf(ref);
		const known = new Map<string, { readonly oid: string; readonly mode: number }>();
		await git.walk({
			fs,
			dir,
			trees: [source === undefined ? STAGE() : TREE({ ref: source })],
			map: async (path, [entry]) => {
				if (entry && (await entry.type()) === "blob") known.set(path, { oid: (await entry.oid())!, mode: await entry.mode() });
			},
		});
		const files = new Set<string>();
		for (const each of asked) {
			const found = [...known.keys()].filter((path) => under(path, inside(each)));
			if (found.length === 0) throw new GitError(`pathspec '${each}' did not match any file(s) known to git`, 1);
			for (const path of found) files.add(path);
		}
		// Nothing is written through a link, nor over a folder.
		for (const path of files) {
			const parts = path.split("/");
			for (let i = 1; i <= parts.length; i++) {
				const found = await statOf(parts.slice(0, i).join("/"));
				if (found === undefined) break;
				if (found.isDirectory() === (i === parts.length)) throw new GitError(`${path}: ${parts.slice(0, i).join("/")} is ${i === parts.length ? "a folder" : "not a folder"} here. Move it first.`, 1);
			}
		}
		for (const path of files) {
			const { oid, mode } = known.get(path)!;
			const full = `${dir}/${path}`;
			const { blob } = await git.readBlob({ fs, dir, oid });
			await fs.promises.mkdir(full.replace(/\/[^/]*$/, ""), { recursive: true });
			const link = mode === 0o120000;
			if (link || (await statOf(path))?.isSymbolicLink()) await fs.promises.unlink(full).catch(() => {});
			if (link) await fs.promises.symlink(new TextDecoder().decode(blob), full);
			else {
				await fs.promises.writeFile(full, blob);
				await fs.promises.chmod(full, mode === 0o100755 ? 0o755 : 0o644);
			}
			if (source !== undefined && staged) await git.add({ fs, dir, filepath: path });
		}
		return 0;
	}
	async function unstage(asked: readonly string[]): Promise<void> {
		const rows = (await matrix()).filter(([, h, , s]) => h !== 0 || s !== 0);
		for (const each of asked) if (inside(each) !== "" && !rows.some(([path]) => under(path, inside(each)))) throw new GitError(`pathspec '${each}' did not match any file(s) known to git`, 1);
		const matches = matching(asked.map(inside));
		for (const [path, , , s] of rows) if (s !== 1 && matches(path)) await git.resetIndex({ fs, dir, filepath: path });
	}
}

function count(value: string): number {
	const n = Number(value);
	if (!Number.isInteger(n) || n < 1) throw new GitError(`'${value}' is not a number of commits`, 129);
	return n;
}

type Commit = { readonly message: string; readonly author: { readonly name: string; readonly email: string; readonly timestamp: number; readonly timezoneOffset: number } };
function described(oid: string, { message, author }: Commit): string {
	return `commit ${oid}\nAuthor: ${author.name} <${author.email}>\nDate:   ${new Date(author.timestamp * 1000).toISOString()}\n\n${message.trimEnd().split("\n").map((line) => `    ${line}`).join("\n")}`;
}
