import type { Context } from "@earendil-works/chord/context";
import {
	type BinaryReader,
	type DirReader,
	err,
	type ExecutionEnv,
	ExecutionError,
	type FileChange,
	FileError,
	type FileInfo,
	type FileWatcher,
	ok,
	type Result,
	type ShellExecOptions,
	type ShellExecResult,
	type TextLineReader,
	type WatchTarget,
} from "@earendil-works/pi-durable/env";
import type { WorkspaceDO } from "./do.ts";
import { absolute, ROOT, TMP } from "./paths.ts";
import type { Reply, ShellOutcome } from "./protocol.ts";
import type { Entry, Writer } from "./store.ts";

/**
 * The cloud workspace as the agent's tools use it: the same interface as a machine (src/runner/remote-env.ts), answered
 * by a Durable Object that is always there.
 */

/** One RPC message holds 32 MB. */
const PIECE = 8 * 1024 * 1024;
/** Read into the agent's object in one go at most; more is read in ranges (`openBinaryReader`). */
const MOST_AT_ONCE = 32 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_TIMEOUT_MS = 10 * 60_000;

const infoOf = (entry: Entry): FileInfo => ({ name: entry.name, path: entry.path, kind: entry.kind, size: entry.size, mtimeMs: entry.mtimeMs });
const invalid = (message: string, path?: string) => err<never, FileError>(new FileError("invalid", message, path));
const quote = (word: string) => `'${word.replaceAll("'", "'\\''")}'`;

export class WorkspaceEnv implements ExecutionEnv {
	readonly id: string;

	constructor(
		private readonly workspace: DurableObjectStub<WorkspaceDO>,
		/** Who its changes are kept as (undo). */
		private readonly by: () => string,
		public cwd: string = ROOT,
	) {
		this.id = `workspace:${workspace.id.toString()}`;
	}

	private at(path: string): string {
		return absolute(path.startsWith("file://") ? decodeURIComponent(new URL(path).pathname) : path, this.cwd);
	}

	private writer(): Writer {
		return { by: this.by(), batch: crypto.randomUUID() };
	}

	private async file<T>(path: string, context: Context, call: (path: string) => Promise<Reply<T>>): Promise<Result<T, FileError>> {
		const at = this.at(path);
		if (context.abortSignal?.aborted === true) return err(new FileError("aborted", "The operation was aborted", at));
		let answer: Reply<T>;
		try {
			answer = await call(at);
		} catch (error) {
			return err(new FileError("unknown", `The cloud workspace did not answer: ${error instanceof Error ? error.message : String(error)}`, at));
		}
		return answer.ok ? ok(answer.value) : err(new FileError(answer.error.code, answer.error.message, answer.error.path ?? at));
	}

	async absolutePath(path: string, _context: Context): Promise<Result<string, FileError>> {
		return ok(this.at(path));
	}
	async joinPath(parts: string[], _context: Context): Promise<Result<string, FileError>> {
		const joined = parts.filter((part) => part !== "").join("/");
		if (joined === "") return ok(".");
		const folded = absolute(`/${joined}`, "/");
		return ok(joined.startsWith("/") ? folded : folded.slice(1) || ".");
	}

	async readBinaryFile(path: string, context: Context): Promise<Result<Uint8Array, FileError>> {
		const opened = await this.file(path, context, (at) => this.workspace.open(at));
		if (!opened.ok) return opened;
		const { entry, blob } = opened.value;
		if (entry.size > MOST_AT_ONCE) return invalid(`${entry.path} is ${Math.round(entry.size / 1024 / 1024)} MB, too large to read at once`, entry.path);
		const bytes = new Uint8Array(entry.size);
		for (let from = 0; from < entry.size; from += PIECE) {
			const piece = await this.file(path, context, () => this.workspace.readBlob(blob, from, PIECE));
			if (!piece.ok) return piece;
			bytes.set(piece.value, from);
		}
		return ok(bytes);
	}
	async readTextFile(path: string, context: Context): Promise<Result<string, FileError>> {
		const bytes = await this.readBinaryFile(path, context);
		return bytes.ok ? ok(Buffer.from(bytes.value).toString("utf8")) : bytes;
	}
	async readTextLines(path: string, options: { maxLines?: number } | undefined, context: Context): Promise<Result<string[], FileError>> {
		const text = await this.readTextFile(path, context);
		if (!text.ok) return text;
		const lines = text.value.split(/\r?\n/);
		if (lines.at(-1) === "") lines.pop();
		return ok(options?.maxLines === undefined ? lines : lines.slice(0, options.maxLines));
	}
	async openTextLineReader(path: string, context: Context): Promise<Result<TextLineReader, FileError>> {
		const text = await this.readTextFile(path, context);
		if (!text.ok) return text;
		const at = this.at(path);
		let from = 0;
		let closed = false;
		return ok({
			readLine: async (callContext) => {
				if (closed) return invalid("The reader is closed", at);
				if (callContext.abortSignal?.aborted === true) return err(new FileError("aborted", "The operation was aborted", at));
				if (from >= text.value.length) return ok(undefined);
				const end = text.value.indexOf("\n", from);
				const line = { text: text.value.slice(from, end === -1 ? undefined : end), terminated: end !== -1 };
				from = end === -1 ? text.value.length : end + 1;
				return ok(line);
			},
			close: async () => {
				closed = true;
			},
		});
	}
	async openBinaryReader(path: string, options: { noFollow?: boolean } | undefined, context: Context): Promise<Result<BinaryReader, FileError>> {
		const opened = await this.file(path, context, (at) => this.workspace.open(at, options?.noFollow === true));
		if (!opened.ok) return opened;
		const { entry, blob } = opened.value;
		let closed = false;
		const use = async <T>(callContext: Context, call: () => Promise<Reply<T>>): Promise<Result<T, FileError>> => (closed ? invalid("The reader is closed", entry.path) : this.file(entry.path, callContext, call));
		return ok({
			info: (callContext) => use(callContext, async () => ({ ok: true, value: infoOf(entry) })),
			read: async (offset, length, callContext) => {
				if (!Number.isInteger(offset) || !Number.isInteger(length) || offset < 0 || length < 0) return invalid("Not a byte range", entry.path);
				const size = Math.min(length, Math.max(0, entry.size - offset));
				if (size <= PIECE) return use(callContext, () => this.workspace.readBlob(blob, offset, size));
				const bytes = new Uint8Array(size);
				for (let from = 0; from < size; from += PIECE) {
					const piece = await use(callContext, () => this.workspace.readBlob(blob, offset + from, Math.min(PIECE, size - from)));
					if (!piece.ok) return piece;
					bytes.set(piece.value, from);
				}
				return ok(bytes);
			},
			scanLines: async ({ startLine, endLine }, callContext) => {
				if (!Number.isInteger(startLine) || startLine < 0 || (endLine !== undefined && (!Number.isInteger(endLine) || endLine <= startLine))) return invalid("Not a range of lines", entry.path);
				return use(callContext, () => this.workspace.scanLines(blob, entry.size, startLine, endLine));
			},
			close: async () => {
				closed = true;
			},
		});
	}

	writeFile(path: string, content: string | Uint8Array, context: Context): Promise<Result<void, FileError>> {
		const bytes = typeof content === "string" ? new TextEncoder().encode(content) : content;
		return this.file(path, context, (at) => this.workspace.write(at, bytes.byteLength <= PIECE ? bytes : new Blob([bytes as Uint8Array<ArrayBuffer>]).stream(), this.writer(), { parents: true }));
	}
	async appendFile(path: string, content: string | Uint8Array, context: Context): Promise<Result<void, FileError>> {
		const bytes = typeof content === "string" ? new TextEncoder().encode(content) : content;
		const writer = this.writer();
		for (let from = 0; from === 0 || from < bytes.byteLength; from += PIECE) {
			const added = await this.file(path, context, (at) => this.workspace.append(at, bytes.slice(from, from + PIECE), writer));
			if (!added.ok) return added;
		}
		return ok(undefined);
	}
	truncateFile(path: string, size: number, context: Context): Promise<Result<void, FileError>> {
		return this.file(path, context, (at) => this.workspace.truncate(at, size, this.writer()));
	}
	/** A write is on disk when it answers. */
	async flushFile(path: string, context: Context): Promise<Result<void, FileError>> {
		const found = await this.fileInfo(path, context);
		return found.ok ? ok(undefined) : found;
	}
	renameFile(sourcePath: string, destinationPath: string, context: Context): Promise<Result<void, FileError>> {
		return this.file(sourcePath, context, (at) => this.workspace.rename(at, this.at(destinationPath), this.writer()));
	}
	async fileInfo(path: string, context: Context): Promise<Result<FileInfo, FileError>> {
		const found = await this.file(path, context, (at) => this.workspace.stat(at, false));
		return found.ok ? ok(infoOf(found.value)) : found;
	}
	async listDir(path: string, context: Context): Promise<Result<FileInfo[], FileError>> {
		const listed = await this.file(path, context, (at) => this.workspace.list(at));
		return listed.ok ? ok(listed.value.map(infoOf)) : listed;
	}
	async openDirReader(path: string, context: Context): Promise<Result<DirReader, FileError>> {
		const at = this.at(path);
		const first = await this.file(path, context, (folder) => this.workspace.stat(folder));
		if (!first.ok) return first;
		if (first.value.kind !== "directory") return err(new FileError("not_directory", `${at} is not a folder`, at));
		// Listed at the first page, not here: what is removed before then is not an entry.
		let rest: FileInfo[] | undefined;
		let closed = false;
		return ok({
			next: async (maxEntries, callContext) => {
				if (closed) return invalid("The reader is closed", at);
				if (!Number.isInteger(maxEntries) || maxEntries < 1) return invalid("Not a number of entries", at);
				if (callContext.abortSignal?.aborted === true) return err(new FileError("aborted", "The operation was aborted", at));
				if (rest === undefined) {
					const listed = await this.listDir(at, callContext);
					if (!listed.ok) return listed;
					rest = listed.value;
				}
				const entries = rest.slice(0, maxEntries);
				rest = rest.slice(entries.length);
				return ok({ entries, done: rest.length === 0 });
			},
			close: async () => {
				closed = true;
			},
		});
	}
	async canonicalPath(path: string, context: Context): Promise<Result<string, FileError>> {
		const found = await this.file(path, context, (at) => this.workspace.stat(at));
		return found.ok ? ok(found.value.path) : found;
	}
	exists(path: string, context: Context): Promise<Result<boolean, FileError>> {
		return this.file(path, context, (at) => this.workspace.exists(at));
	}
	createDir(path: string, options: { recursive?: boolean } | undefined, context: Context): Promise<Result<void, FileError>> {
		return this.file(path, context, (at) => this.workspace.mkdir(at, options?.recursive !== false));
	}
	remove(path: string, options: { recursive?: boolean; force?: boolean } | undefined, context: Context): Promise<Result<void, FileError>> {
		return this.file(path, context, (at) => this.workspace.remove(at, this.writer(), options));
	}
	async createTempDir(prefix: string | undefined, context: Context): Promise<Result<string, FileError>> {
		const path = `${TMP}/${prefix ?? "tmp-"}${crypto.randomUUID().slice(0, 12)}`;
		const made = await this.createDir(path, undefined, context);
		return made.ok ? ok(path) : made;
	}
	async createTempFile(options: { prefix?: string; suffix?: string } | undefined, context: Context): Promise<Result<string, FileError>> {
		const path = `${TMP}/${options?.prefix ?? "tmp-"}${crypto.randomUUID().slice(0, 12)}${options?.suffix ?? ""}`;
		const made = await this.writeFile(path, "", context);
		return made.ok ? ok(path) : made;
	}

	/** As on a machine: nothing in a run watches files. */
	async watch(_targets: readonly WatchTarget[], _onChange: (change: FileChange) => void, _context: Context): Promise<Result<FileWatcher, FileError>> {
		return err(new FileError("not_supported", "Watching files is not available in the cloud workspace."));
	}

	async exec(command: string | readonly string[], options: ShellExecOptions | undefined, context: Context): Promise<Result<ShellExecResult, ExecutionError>> {
		if (typeof command !== "string" && command[0] === undefined) return err(new ExecutionError("spawn_error", "No command given"));
		const signal = context.abortSignal;
		const aborted = () => err<never, ExecutionError>(new ExecutionError("aborted", "The command was stopped"));
		const stopped = () => signal?.aborted === true;
		if (stopped()) return aborted();
		const id = crypto.randomUUID();
		const timeoutMs = Math.min(MAX_TIMEOUT_MS, options?.timeout === undefined ? DEFAULT_TIMEOUT_MS : options.timeout * 1000);
		const stop = () => void this.workspace.stop(id).catch(() => {});
		signal?.addEventListener("abort", stop, { once: true });
		let outcome: ShellOutcome;
		try {
			const script = typeof command === "string" ? command : command.map(quote).join(" ");
			outcome = await this.workspace.exec(id, { script, cwd: options?.cwd === undefined ? this.cwd : this.at(options.cwd), env: options?.env ?? {}, timeoutMs }, this.by());
		} catch (error) {
			if (stopped()) return aborted();
			return err(new ExecutionError("unknown", `The cloud workspace did not answer: ${error instanceof Error ? error.message : String(error)}`));
		} finally {
			signal?.removeEventListener("abort", stop);
		}
		// A list runs its program itself: one that isn't there never started.
		if (typeof command !== "string" && outcome.ok && outcome.exitCode === 127 && outcome.stdout === "") return err(new ExecutionError("spawn_error", outcome.stderr.trim() || `${command[0]}: not found`));
		if (outcome.stdout !== "") options?.onOutput?.(outcome.stdout, context, { stream: "stdout" });
		if (outcome.stderr !== "") options?.onOutput?.(outcome.stderr, context, { stream: "stderr" });
		const spillPath = await this.spill(outcome.stdout + outcome.stderr, options?.spill, context);
		if (outcome.ok) return ok({ exitCode: outcome.exitCode, ...(spillPath !== undefined && { spillPath }) });
		const failed = new ExecutionError(outcome.code, outcome.message);
		if (spillPath !== undefined) failed.spillPath = spillPath;
		return err(failed);
	}

	/** The whole output in a file, when it is more than the caller keeps. */
	private async spill(output: string, limits: ShellExecOptions["spill"], context: Context): Promise<string | undefined> {
		if (limits === undefined || (Buffer.byteLength(output) <= limits.afterBytes && output.split("\n").length <= limits.afterLines)) return undefined;
		const path = `${TMP}/output-${crypto.randomUUID().slice(0, 12)}.log`;
		return (await this.writeFile(path, output, context)).ok ? path : undefined;
	}

	async cleanup(_context: Context): Promise<void> {}
}
