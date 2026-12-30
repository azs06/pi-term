import { WorkerEntrypoint } from "cloudflare:workers";
import { Bash, type Command, defineCommand, type FsStat, type IFileSystem } from "just-bash";
import type { Entry } from "./store.ts";
import { type Failure, type HostFiles, type Reply, type ShellInput, type ShellOutcome, type Stop, stoppedText } from "./protocol.ts";
import { type GitFs, runGit } from "./git.ts";
import { absolute, HOME, isInside } from "./paths.ts";

/**
 * The cloud workspace's shell, in an isolate of its own (a Dynamic Worker: do.ts): bash and the usual text commands
 * written in TypeScript (just-bash), over the workspace's files. It has no network and no bindings; the files it is
 * handed are all it reaches. scripts/shell-bundle.ts builds this file with its packages into one module.
 */

const PIECE = 8 * 1024 * 1024;
/** What one command may hold of one file: the isolate has 128 MB. */
const MOST_IN_MEMORY = 48 * 1024 * 1024;
const MAX_OUTPUT = 8 * 1024 * 1024;
/** How long an entry that came with its folder's listing answers for itself: `ls -l` and `find` ask for each. */
const LISTED_MS = 250;

/** Programs people reach for that only the sandbox or a machine has: say so, rather than "command not found". */
const ELSEWHERE = ["node", "npm", "npx", "pnpm", "yarn", "bun", "pip", "pip3", "uv", "ffmpeg", "convert", "magick", "pandoc", "docker", "make", "gcc", "go", "cargo", "php", "ruby", "sqlite3", "yq", "apt", "apt-get", "ssh", "curl", "wget", "gh"];

const ERRNO: Partial<Record<Failure["code"], string>> = { not_found: "ENOENT", is_directory: "EISDIR", not_directory: "ENOTDIR", permission_denied: "EACCES", invalid: "EINVAL" };
const TEXT: Record<string, string> = { ENOENT: "no such file or directory", EISDIR: "illegal operation on a directory", ENOTDIR: "not a directory", EACCES: "permission denied", EEXIST: "file already exists", ENOTEMPTY: "directory not empty" };

const statOf = (entry: Entry): FsStat => ({
	isFile: entry.kind === "file",
	isDirectory: entry.kind === "directory",
	isSymbolicLink: entry.kind === "symlink",
	mode: entry.mode,
	size: entry.size,
	mtime: new Date(entry.mtimeMs),
	identity: entry.path,
});
const DEVICE: FsStat = { isFile: true, isDirectory: false, isSymbolicLink: false, mode: 0o666, size: 0, mtime: new Date(0) };

class HostFs implements IFileSystem {
	private readonly listed = new Map<string, { entry: Entry; at: number }>();

	constructor(private readonly host: HostFiles) {}

	private async ask<T>(reply: Promise<Reply<T>>, doing: string, path: string): Promise<T> {
		const answer = await reply;
		if (answer.ok) return answer.value;
		const errno = answer.error.errno ?? ERRNO[answer.error.code];
		const known = errno === undefined ? undefined : TEXT[errno];
		throw Object.assign(new Error(known === undefined ? answer.error.message : `${errno}: ${known}, ${doing} '${path}'`), { code: errno });
	}

	/** Files changed by another way than this object. */
	forget(): void {
		this.listed.clear();
	}

	/** Anything written may change what a listing said. */
	private change<T>(reply: Promise<Reply<T>>, doing: string, path: string): Promise<T> {
		this.listed.clear();
		return this.ask(reply, doing, path).finally(() => this.listed.clear());
	}

	async readFileBuffer(path: string): Promise<Uint8Array> {
		if (path === "/dev/null") return new Uint8Array(0);
		const { entry, blob } = await this.ask(this.host.open(path), "open", path);
		if (entry.size > MOST_IN_MEMORY) throw new Error(`${path} is ${Math.round(entry.size / 1024 / 1024)} MB, too large for the built-in shell: use the sandbox or a machine for it`);
		if (entry.size <= PIECE) return this.ask(this.host.read(blob, 0, entry.size), "read", path);
		const bytes = new Uint8Array(entry.size);
		for (let at = 0; at < entry.size; at += PIECE) bytes.set(await this.ask(this.host.read(blob, at, PIECE), "read", path), at);
		return bytes;
	}

	async readFile(path: string, options?: Parameters<IFileSystem["readFile"]>[1]): Promise<string> {
		const encoding = typeof options === "string" ? options : options?.encoding;
		const bytes = await this.readFileBuffer(path);
		return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString(encoding ?? "utf8");
	}

	private bytes(content: string | Uint8Array, options: Parameters<IFileSystem["writeFile"]>[2]): Uint8Array {
		if (typeof content !== "string") return content;
		const encoding = typeof options === "string" ? options : options?.encoding;
		return new Uint8Array(Buffer.from(content, encoding ?? "utf8"));
	}

	async writeFile(path: string, content: string | Uint8Array, options?: Parameters<IFileSystem["writeFile"]>[2]): Promise<void> {
		if (path === "/dev/null") return;
		const bytes = this.bytes(content, options);
		// One RPC message holds 32 MB: a larger file goes as a stream.
		await this.change(this.host.write(path, bytes.byteLength <= PIECE ? bytes : new Blob([bytes as Uint8Array<ArrayBuffer>]).stream(), false), "open", path);
	}

	async appendFile(path: string, content: string | Uint8Array, options?: Parameters<IFileSystem["writeFile"]>[2]): Promise<void> {
		if (path === "/dev/null") return;
		const bytes = this.bytes(content, options);
		await this.change(this.host.append(path, bytes.byteLength <= PIECE ? bytes : new Blob([bytes as Uint8Array<ArrayBuffer>]).stream()), "open", path);
	}

	async createExclusive(path: string, options: { mode: number; directory?: boolean }): Promise<void> {
		if (options.directory === true) await this.change(this.host.mkdir(path, false), "mkdir", path);
		else await this.change(this.host.write(path, new Uint8Array(0), true), "open", path);
		await this.change(this.host.setMode(path, options.mode), "chmod", path);
	}

	async exists(path: string): Promise<boolean> {
		if (path === "/dev/null") return true;
		return (await this.host.stat(path, true)).ok;
	}

	private recent(path: string): Entry | undefined {
		const held = this.listed.get(path);
		return held !== undefined && Date.now() - held.at < LISTED_MS ? held.entry : undefined;
	}

	async stat(path: string): Promise<FsStat> {
		if (path === "/dev/null") return DEVICE;
		const held = this.recent(path);
		return statOf(held !== undefined && held.kind !== "symlink" ? held : await this.ask(this.host.stat(path, true), "stat", path));
	}

	async lstat(path: string): Promise<FsStat> {
		if (path === "/dev/null") return DEVICE;
		return statOf(this.recent(path) ?? (await this.ask(this.host.stat(path, false), "lstat", path)));
	}

	private async entries(path: string): Promise<Entry[]> {
		const entries = await this.ask(this.host.list(path), "scandir", path);
		const at = Date.now();
		// Only under the name it was asked by: through a link, the entries' own paths are elsewhere.
		for (const entry of entries) this.listed.set(`${path === "/" ? "" : path}/${entry.name}`, { entry, at });
		return entries;
	}

	async readdir(path: string): Promise<string[]> {
		return (await this.entries(path)).map(({ name }) => name);
	}

	async readdirWithFileTypes(path: string) {
		return (await this.entries(path)).map(({ name, kind }) => ({ name, isFile: kind === "file", isDirectory: kind === "directory", isSymbolicLink: kind === "symlink" }));
	}

	async mkdir(path: string, options?: { recursive?: boolean }): Promise<void> {
		await this.change(this.host.mkdir(path, options?.recursive === true), "mkdir", path);
	}

	async rm(path: string, options?: { recursive?: boolean; force?: boolean }): Promise<void> {
		await this.change(this.host.remove(path, options?.recursive === true, options?.force === true), "rm", path);
	}

	async cp(source: string, destination: string, options?: { recursive?: boolean }): Promise<void> {
		const stat = await this.stat(source);
		if (!stat.isDirectory) return this.change(this.host.copy(source, destination), "cp", source);
		if (options?.recursive !== true) throw Object.assign(new Error(`EISDIR: illegal operation on a directory, cp '${source}'`), { code: "EISDIR" });
		// By where the links lead: a copy into itself would never end.
		const [from, at] = [await this.realpath(source), destination.lastIndexOf("/")];
		const to = (await this.exists(destination)) ? await this.realpath(destination) : `${await this.realpath(destination.slice(0, at) || "/")}${destination.slice(at)}`;
		if (isInside(to, from)) throw new Error(`cannot copy '${source}' into itself`);
		await this.copyFolder(source, destination);
	}

	private async copyFolder(source: string, destination: string): Promise<void> {
		if (!(await this.exists(destination))) await this.mkdir(destination, { recursive: true });
		for (const { name, kind } of await this.entries(source)) {
			const [from, to] = [`${source}/${name}`, `${destination}/${name}`];
			if (kind === "symlink") await this.symlink(await this.readlink(from), to);
			else if (kind === "directory") await this.copyFolder(from, to);
			else await this.change(this.host.copy(from, to), "cp", from);
		}
	}

	async mv(source: string, destination: string): Promise<void> {
		await this.change(this.host.rename(source, destination), "rename", source);
	}

	resolvePath(base: string, path: string): string {
		// `~` is the shell's to expand: here it is a name like any other.
		return absolute(path.startsWith("~") ? `./${path}` : path, base);
	}

	/** Used only to match patterns without listing folders; the shell lists them instead. */
	getAllPaths(): string[] {
		return [];
	}

	async chmod(path: string, mode: number): Promise<void> {
		await this.change(this.host.setMode(path, mode), "chmod", path);
	}

	async symlink(target: string, path: string): Promise<void> {
		await this.change(this.host.symlink(target, path), "symlink", path);
	}

	async link(existing: string, path: string): Promise<void> {
		await this.cp(existing, path);
	}

	async readlink(path: string): Promise<string> {
		const entry = await this.ask(this.host.stat(path, false), "readlink", path);
		if (entry.target === undefined) throw Object.assign(new Error(`EINVAL: invalid argument, readlink '${path}'`), { code: "EINVAL" });
		return entry.target;
	}

	async realpath(path: string): Promise<string> {
		return this.ask(this.host.realpath(path), "realpath", path);
	}

	async utimes(path: string, _atime: Date, mtime: Date): Promise<void> {
		await this.change(this.host.setTime(path, mtime.getTime()), "utimes", path);
	}
}

const elsewhere = ELSEWHERE.map((name) =>
	defineCommand(name, async () => ({
		stdout: "",
		stderr: `${name}: not available in the built-in cloud shell; it needs a machine (borrow_machine)\n`,
		exitCode: 127,
	})),
);

/** `python3` runs in an isolate of its own (python.ts); options that change nothing here are dropped. */
const python = (host: HostFiles, fs: HostFs, name: string) =>
	defineCommand(name, async (args, ctx) => {
		const rest = [...args];
		for (;;) {
			const flags = /^-([uBsSEIObqP]*)([WXcm]?)(.*)$/s.exec(rest[0] ?? "");
			if (flags === null || rest[0] === "-" || (flags[2] === "" && flags[3] !== "")) break;
			rest.shift();
			const [, , last, value] = flags;
			if (last === "c" || last === "m") {
				rest.unshift(`-${last}`, ...(value === "" ? [] : [value!]));
				break;
			}
			// -W and -X take a value, here or as the next word.
			if (last !== "" && value === "") rest.shift();
		}
		if (rest[0] === "--version" || rest[0] === "-V") rest.splice(0, rest.length, "-c", "import sys; print('Python', sys.version.split()[0])");
		if ((rest[0] === "-m" && ["pip", "venv", "ensurepip"].includes(rest[1] ?? "")) || (["-c", "-m"].includes(rest[0] ?? "") && rest[1] === undefined))
			return { stdout: "", stderr: rest[1] === undefined ? `${name}: ${rest[0]} needs an argument\n` : `${name}: ${rest[1]} is not available here: only the standard library is; packages need the sandbox or a machine\n`, exitCode: 2 };
		return host
			.python({ args: rest.length === 0 ? ["-"] : rest, stdin: textOf(String(ctx.stdin), "bytes"), cwd: ctx.cwd, env: Object.fromEntries(ctx.env) })
			.finally(() => fs.forget());
	});

/** The workspace's files as isomorphic-git asks for them. It tells a link from a file by the mode's type bits. */
export const gitFs = (fs: HostFs): GitFs => {
	const stat = async (found: Promise<FsStat>) => {
		const { isFile, isDirectory, isSymbolicLink, mode, size, mtime } = await found;
		const ms = mtime.getTime();
		return { type: isDirectory ? "dir" : isSymbolicLink ? "symlink" : "file", mode: (isDirectory ? 0o040000 : isSymbolicLink ? 0o120000 : 0o100000) | (mode & 0o777), size, ino: 0, uid: 0, gid: 0, dev: 0, mtimeMs: ms, ctimeMs: ms, isFile: () => isFile, isDirectory: () => isDirectory, isSymbolicLink: () => isSymbolicLink };
	};
	return {
		promises: {
			readFile: async (path: string, options?: string | { encoding?: string }) => {
				const bytes = await fs.readFileBuffer(path);
				const encoding = typeof options === "string" ? options : options?.encoding;
				return encoding === undefined ? bytes : new TextDecoder().decode(bytes);
			},
			writeFile: async (path: string, content: string | Uint8Array, options?: { mode?: number }) => {
				await fs.writeFile(path, content);
				if (typeof options?.mode === "number") await fs.chmod(path, options.mode);
			},
			unlink: (path: string) => fs.rm(path),
			readdir: (path: string) => fs.readdir(path),
			mkdir: (path: string, options?: { recursive?: boolean }) => fs.mkdir(path, options),
			rmdir: async (path: string) => {
				if ((await fs.readdir(path)).length > 0) throw Object.assign(new Error(`ENOTEMPTY: directory not empty, rmdir '${path}'`), { code: "ENOTEMPTY" });
				await fs.rm(path, { recursive: true });
			},
			stat: (path: string) => stat(fs.stat(path)),
			lstat: (path: string) => stat(fs.lstat(path)),
			readlink: (path: string) => fs.readlink(path),
			symlink: (target: string, path: string) => fs.symlink(target, path),
			chmod: (path: string, mode: number) => fs.chmod(path, mode),
		},
	};
};

const git = (host: HostFiles, fs: HostFs) =>
	defineCommand("git", async (args, ctx) => {
		// The library's locks are the isolate's, and a command can't wake another request's: one git at a time.
		const turn = await host.gitTurn();
		if (!turn.ok) return { stdout: "", stderr: `fatal: ${turn.error.message}\n`, exitCode: 128 };
		return runGit(args, {
			fs: gitFs(fs),
			http: {
				async request({ url, method = "GET", headers = {}, body }) {
					const pieces: Uint8Array[] = [];
					if (body !== undefined) for await (const piece of body) pieces.push(piece);
					const blob = new Blob(pieces as Uint8Array<ArrayBuffer>[]);
					const answer = await host.git({ url, method, headers, ...(body !== undefined && { body: blob.size <= PIECE ? new Uint8Array(await blob.arrayBuffer()) : blob.stream() }) });
					if (!answer.ok) throw new Error(answer.error.message);
					const { status, headers: said, body: from } = answer.value;
					return { url, method, statusCode: status, statusMessage: "", headers: said, body: from as unknown as AsyncIterableIterator<Uint8Array> };
				},
			},
			cwd: ctx.cwd,
			env: ctx.env,
			remove: (path) => fs.rm(path, { recursive: true, force: true }),
			rename: (from, to) => fs.mv(from, to),
			exists: (path) => fs.exists(path),
		}).finally(() => host.gitDone());
	});

/** What a program wrote, as text: just-bash says when it holds bytes, one a character. */
const textOf = (output: string, kind?: string): string => (kind === "bytes" ? Buffer.from(output, "latin1").toString("utf8") : output);

/** Spellings that just-bash's commands don't take, made into ones they do: `cp -a`, `xargs -I{}`. */
function spellings(bash: Bash): void {
	const commands = (bash as unknown as { commands: Map<string, Command> }).commands;
	const respell = (name: string, change: (arg: string) => string[]) => {
		const command = commands.get(name);
		if (command !== undefined) commands.set(name, { ...command, execute: (args, ctx) => command.execute(args.flatMap(change), ctx) });
	};
	respell("cp", (arg) => (/^-[a-zA-Z]*a/.test(arg) ? [arg.replace("a", "rp")] : [arg]));
	respell("xargs", (arg) => (/^-I./.test(arg) ? ["-I", arg.slice(2)] : [arg]));
}

export default class extends WorkerEntrypoint {
	async run(host: HostFiles, input: ShellInput): Promise<ShellOutcome> {
		const stop = new AbortController();
		let why: Stop | undefined;
		void host.stopped().then(
			(reason) => {
				why = reason;
				stop.abort();
			},
			() => {},
		);
		try {
			const fs = new HostFs(host);
			const bash = new Bash({
				fs,
				cwd: input.cwd,
				env: { HOME, USER: "pi", LOGNAME: "pi", SHELL: "/bin/bash", LANG: "C.UTF-8", TERM: "dumb", ...input.env },
				customCommands: elsewhere,
				// It guards a Node process from what a script might reach by breaking out of the shell, with hooks workerd
				// lacks. Here that is this isolate: nothing but the files it was handed.
				defenseInDepth: false,
				executionLimits: { maxCommandCount: 1_000_000, maxLoopIterations: 1_000_000, maxAwkIterations: 5_000_000, maxSedIterations: 1_000_000, maxJqIterations: 1_000_000, maxWorkUnits: 20_000_000, maxOutputSize: MAX_OUTPUT, maxLiveBytes: 80 * 1024 * 1024 },
			});
			for (const name of ["python3", "python"]) bash.registerCommand(python(host, fs, name));
			bash.registerCommand(git(host, fs));
			spellings(bash);
			const result = await bash.exec(input.script, { signal: stop.signal, rawScript: true });
			const output = { stdout: textOf(result.stdout, result.stdoutKind), stderr: result.stderr };
			if (why !== undefined) return { ok: false, code: why, message: stoppedText(why, input), ...output };
			return { ok: true, exitCode: result.exitCode, ...output };
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			if (why !== undefined) return { ok: false, code: why, message: stoppedText(why, input), stdout: "", stderr: "" };
			return { ok: false, code: "unknown", message, stdout: "", stderr: "" };
		}
	}
}
