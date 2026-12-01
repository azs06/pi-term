import type { Context } from "@earendil-works/chord";
import {
	err,
	type ExecutionEnv,
	ExecutionError,
	type ExecutionErrorCode,
	FileError,
	type FileErrorCode,
	type FileInfo,
	ok,
	type Result,
	type ShellExecOptions,
	type ShellExecResult,
	type TextLine,
	type TextLineReader,
} from "@earendil-works/pi-durable/env";
import { join, resolve } from "./posix-path.ts";
import {
	type CallMethod,
	decode,
	encode,
	type FromRunner,
	type ModelFrame,
	type InstructionsFrame,
	type SkillsFrame,
	type NotesFlushed,
	type NotesReport,
	type NotesRequest,
	type ReaderHandle,
	type RelayFrame,
	type RunnerHello,
	type ToRunner,
	type UploadResult,
	type WireError,
} from "./protocol.ts";

/** The cloud machine's runner id (src/cloud/box.ts); it never sleeps, so its silences mean something else. */
const CLOUD_RUNNER = "cloud";

export type Settled =
	| { readonly ok: true; readonly value: unknown }
	| { readonly ok: false; readonly error: WireError }
	| { readonly thrown: string };

type Pending = {
	readonly resolve: (settled: Settled) => void;
	readonly onOutput?: (text: string) => void;
	readonly onEvent?: (event: Record<string, unknown>) => void;
};

/** Minimal socket surface, so tests can drive a link without a real WebSocket. */
export interface RunnerSocket {
	send(data: string): void;
	close(code?: number, reason?: string): void;
}

export type RunnerLiveness = {
	/** A runner silent this long (no heartbeat, no frame) is treated as gone: the Mac is usually asleep. */
	readonly staleMs: number;
	/** How often in-flight calls check for staleness. */
	readonly checkMs: number;
	/** A runner heard from this recently needs no check before a run picks it (`check`). */
	readonly freshMs: number;
	/** Silent this long, a heartbeat was missed: a call checks the runner first, and an in-flight call checks it too. */
	readonly quietMs: number;
	/** How long a check waits for the runner's answer before giving up on it. */
	readonly answerMs: number;
	/** Newest time the runtime answered the runner's heartbeat on our behalf, if known. */
	readonly heartbeatAt: () => number | undefined;
};

/** One connected runner: correlates calls with results over its socket, and gives up on it when it goes silent. */
export class RunnerLink {
	private readonly pending = new Map<number, Pending>();
	private nextId = 1;
	private closedReason: string | undefined;
	private watchdog: ReturnType<typeof setInterval> | undefined;
	/** The check under way, shared by everyone who asks meanwhile. */
	private checking: Promise<boolean> | undefined;

	constructor(
		readonly runnerId: string,
		readonly socket: RunnerSocket,
		public hello: RunnerHello | undefined,
		private readonly liveness: RunnerLiveness,
		/** When the runner was last heard from before this link existed (e.g. its hello, before a hibernation). */
		private lastFrameAt: number,
	) {}

	get closed(): boolean {
		return this.closedReason !== undefined;
	}

	/** Connected and heard from recently. */
	get alive(): boolean {
		if (this.closed) return false;
		return this.silentFor() <= this.liveness.staleMs;
	}

	/** Since the runner was last heard from: a frame, or a heartbeat the runtime answered. */
	private silentFor(): number {
		return Date.now() - Math.max(this.lastFrameAt, this.liveness.heartbeatAt() ?? 0);
	}

	/**
	 * Whether the runner answers now. One heard from within `freshMs` does; otherwise a `check` frame must come back
	 * within `answerMs`, and a runner that stays silent meanwhile (no answer, no heartbeat) is given up on at once.
	 * `alive` alone trusts a runner for up to `staleMs` after its last heartbeat: a Mac that just fell asleep (or woke
	 * for a moment and slept again) would get the call, and it would hang until the watchdog gave up. A runner too old
	 * to answer checks is only trusted so.
	 */
	check(freshMs = this.liveness.freshMs): Promise<boolean> {
		if (!this.alive) return Promise.resolve(false);
		if (this.silentFor() <= freshMs || this.hello?.checks !== true) return Promise.resolve(true);
		this.checking ??= (async () => {
			const asked = Date.now();
			let timer: ReturnType<typeof setTimeout> | undefined;
			const answered = await Promise.race([
				this.request((id) => ({ type: "check", id }), undefined, {}).then(() => true),
				new Promise<false>((resolve) => (timer = setTimeout(() => resolve(false), this.liveness.answerMs))),
			]);
			clearTimeout(timer);
			// A heartbeat that came meanwhile says it is there, only slow to answer.
			if (!answered && this.silentFor() > Date.now() - asked) this.giveUp(`no answer to a check within ${Math.round(this.liveness.answerMs / 1000)}s; ${this.asleep()}`);
			return this.alive;
		})().finally(() => (this.checking = undefined));
		return this.checking;
	}

	call(method: CallMethod, cwd: string, args: unknown[], context: Context, onOutput?: (text: string) => void): Promise<Settled> {
		return this.request((id) => ({ type: "call", id, method, cwd, args: encode(args) as unknown[] }), context.abortSignal, { onOutput });
	}

	/** Stream one model request through the runner; `onEvent` sees each event, the promise settles at the end. */
	model(request: Omit<ModelFrame, "type" | "id">, signal: AbortSignal | undefined, onEvent: (event: Record<string, unknown>) => void): Promise<Settled> {
		return this.request((id) => ({ type: "model", id, ...request }), signal, { onEvent });
	}

	private request(
		frame: (id: number) => ToRunner,
		signal: AbortSignal | undefined,
		handlers: Pick<Pending, "onOutput" | "onEvent">,
	): Promise<Settled> {
		if (this.closedReason !== undefined) return Promise.resolve(disconnected(this.closedReason));
		const id = this.nextId++;
		return new Promise<Settled>((resolve) => {
			const onAbort = () => this.send({ type: "cancel", id });
			this.pending.set(id, {
				resolve: (settled) => {
					signal?.removeEventListener("abort", onAbort);
					resolve(settled);
				},
				...handlers,
			});
			this.send(frame(id));
			if (signal?.aborted) onAbort();
			else signal?.addEventListener("abort", onAbort, { once: true });
			this.watchdog ??= setInterval(() => this.checkAlive(), this.liveness.checkMs);
		});
	}

	private checkAlive(): void {
		if (this.pending.size === 0) {
			clearInterval(this.watchdog);
			this.watchdog = undefined;
			return;
		}
		if (this.alive) {
			// A Mac that missed a heartbeat is asked now rather than waited out (a check gives up on a silent runner). The
			// cloud machine keeps its full `staleMs`: giving up on it spends the run's one crash restart.
			if (this.runnerId !== CLOUD_RUNNER && this.silentFor() > this.liveness.quietMs) void this.check(this.liveness.quietMs);
			return;
		}
		this.giveUp(`no heartbeat for ${Math.round(this.liveness.staleMs / 1000)}s; ${this.asleep()}`);
	}

	private asleep(): string {
		return this.runnerId === CLOUD_RUNNER ? "the cloud machine stopped responding, perhaps out of memory" : "the computer is probably asleep";
	}

	/** Settle every call as disconnected and drop the socket; the runner connects again when it can. */
	private giveUp(reason: string): void {
		this.close(reason);
		try {
			this.socket.close(4001, "runner stopped responding");
		} catch {
			// Already closed.
		}
	}

	/** Feed one frame from the runner (notes, instructions, skills, and relay frames are the AgentDO's, not the link's). */
	handle(frame: Exclude<FromRunner, NotesRequest | NotesReport | NotesFlushed | InstructionsFrame | SkillsFrame | RelayFrame>): void {
		this.lastFrameAt = Date.now();
		if (frame.type === "hello") {
			this.hello = frame;
			return;
		}
		const pending = this.pending.get(frame.id);
		if (pending === undefined) return;
		if (frame.type === "output") {
			pending.onOutput?.(frame.text);
			return;
		}
		if (frame.type === "model-event") {
			pending.onEvent?.(frame.event);
			return;
		}
		this.pending.delete(frame.id);
		pending.resolve(frame);
	}

	/** Settle every in-flight call as disconnected; later calls settle the same way at once. */
	close(reason: string): void {
		if (this.closedReason !== undefined) return;
		this.closedReason = reason;
		clearInterval(this.watchdog);
		this.watchdog = undefined;
		const pending = [...this.pending.values()];
		this.pending.clear();
		for (const call of pending) call.resolve(disconnected(reason));
	}

	private send(frame: ToRunner): void {
		try {
			this.socket.send(JSON.stringify(frame));
		} catch (error) {
			this.close(`send failed: ${String(error)}`);
		}
	}
}

function disconnected(reason: string): Settled {
	return { ok: false, error: { kind: "exec", code: "unknown", message: `The runner disconnected (${reason}).` } };
}

const FILE_ERROR_CODES = new Set<string>([
	"aborted",
	"not_found",
	"permission_denied",
	"not_directory",
	"is_directory",
	"invalid",
	"not_supported",
	"unknown",
]);

function toFileResult<T>(settled: Settled, map: (value: unknown) => T = (value) => decode(value) as T): Result<T, FileError> {
	if ("thrown" in settled) throw new Error(settled.thrown);
	if (settled.ok) return ok(map(settled.value));
	const code = (FILE_ERROR_CODES.has(settled.error.code) ? settled.error.code : "unknown") as FileErrorCode;
	return err(new FileError(code, settled.error.message, settled.error.path));
}

function toExecResult(settled: Settled): Result<ShellExecResult, ExecutionError> {
	if ("thrown" in settled) throw new Error(settled.thrown);
	if (settled.ok) return ok(decode(settled.value) as ShellExecResult);
	const error = new ExecutionError(settled.error.code as ExecutionErrorCode, settled.error.message);
	if (settled.error.spillPath !== undefined) error.spillPath = settled.error.spillPath;
	return err(error);
}

/**
 * ExecutionEnv whose files and processes live on a runner. The link is looked up per call, so an environment built
 * while the runner was offline works once it reconnects, and one built while online fails cleanly after it leaves.
 * `reconnect`, if given, is awaited once per call that finds the runner gone, before the call gives up (the cloud
 * machine is restarted this way).
 */
export class RemoteExecutionEnv implements ExecutionEnv {
	readonly id: string;

	constructor(
		readonly runnerId: string,
		public cwd: string,
		private readonly link: () => RunnerLink | undefined,
		private readonly reconnect?: (signal: AbortSignal | undefined) => Promise<void>,
		/**
		 * Wraps each call: the cloud machine's calls take turns with saves of ~/cloud and wait out a move off it, and each
		 * call records where it went (src/agent-do.ts). It may answer for the call instead (a refusal).
		 */
		private readonly gate?: (call: () => Promise<Settled>) => Promise<Settled>,
		/** Variables added to each command's environment, read as it starts: the run's git key (src/runner/git-run.ts). */
		private readonly execEnv?: () => Promise<Record<string, string> | undefined>,
		/** The offline error as the agent is told it, given the standard one: why a start failed, and what it can do. */
		private readonly offlineText?: (standard: string) => string,
	) {
		this.id = `runner:${runnerId}`;
	}

	get online(): RunnerHello | undefined {
		const link = this.link();
		return link?.alive ? link.hello : undefined;
	}

	/** The current link, if the runner is reachable through it. */
	private liveLink(): RunnerLink | undefined {
		const link = this.link();
		return link?.alive ? link : undefined;
	}

	private offline(): Promise<Settled> {
		const standard =
			this.runnerId === CLOUD_RUNNER
				? "The cloud machine is offline: it did not start, or stopped and could not be restarted."
				: `The runner "${this.runnerId}" is offline (${this.runnerId === "mac" ? "the Mac" : "the machine"} may be asleep or disconnected).`;
		return Promise.resolve({ ok: false, error: { kind: "exec", code: "shell_unavailable", message: this.offlineText?.(standard) ?? standard } });
	}

	private call(method: CallMethod, args: unknown[], context: Context, onOutput?: (text: string) => void): Promise<Settled> {
		const run = async () => {
			if (this.liveLink() === undefined) await this.reconnect?.(context.abortSignal);
			const link = this.liveLink();
			return link === undefined ? this.offline() : link.call(method, this.cwd, args, context, onOutput);
		};
		return this.gate === undefined ? run() : this.gate(run);
	}

	private async file<T>(method: CallMethod, args: unknown[], context: Context): Promise<Result<T, FileError>> {
		return toFileResult<T>(await this.call(method, args, context));
	}

	/** Pure path math is answered here, as the runner's NodeExecutionEnv would; only `file://` URLs go remote. */
	async absolutePath(path: string, context: Context): Promise<Result<string, FileError>> {
		if (path.startsWith("file://")) return this.file<string>("absolutePath", [path], context);
		if (path === "~" || path.startsWith("~/")) {
			const home = this.online?.home;
			if (home === undefined) return this.file<string>("absolutePath", [path], context);
			path = path === "~" ? home : join(home, path.slice(2));
		}
		return ok(resolve(this.cwd, path));
	}
	async joinPath(parts: string[], _context: Context): Promise<Result<string, FileError>> {
		return ok(join(...parts));
	}
	readTextFile(path: string, context: Context) {
		return this.file<string>("readTextFile", [path], context);
	}
	readTextLines(path: string, options: { maxLines?: number } | undefined, context: Context) {
		return this.file<string[]>("readTextLines", [path, options], context);
	}
	readBinaryFile(path: string, context: Context) {
		return this.file<Uint8Array>("readBinaryFile", [path], context);
	}
	writeFile(path: string, content: string | Uint8Array, context: Context) {
		return this.file<void>("writeFile", [path, content], context);
	}
	appendFile(path: string, content: string | Uint8Array, context: Context) {
		return this.file<void>("appendFile", [path, content], context);
	}
	truncateFile(path: string, size: number, context: Context) {
		return this.file<void>("truncateFile", [path, size], context);
	}
	flushFile(path: string, context: Context) {
		return this.file<void>("flushFile", [path], context);
	}
	renameFile(sourcePath: string, destinationPath: string, context: Context) {
		return this.file<void>("renameFile", [sourcePath, destinationPath], context);
	}
	fileInfo(path: string, context: Context) {
		return this.file<FileInfo>("fileInfo", [path], context);
	}
	/** Up to `length` bytes of a file from `offset` (see `RunnerMethod`). */
	readRange(path: string, offset: number, length: number, context: Context) {
		return this.file<Uint8Array>("readRange", [path, offset, length], context);
	}
	/** Send a file on this machine to `url` in parts of `partSize` bytes (see `RunnerMethod`). */
	uploadFile(path: string, url: string, partSize: number, context: Context) {
		return this.file<UploadResult>("uploadFile", [path, url, partSize], context);
	}
	listDir(path: string, context: Context) {
		return this.file<FileInfo[]>("listDir", [path], context);
	}
	canonicalPath(path: string, context: Context) {
		return this.file<string>("canonicalPath", [path], context);
	}
	exists(path: string, context: Context) {
		return this.file<boolean>("exists", [path], context);
	}
	createDir(path: string, options: { recursive?: boolean } | undefined, context: Context) {
		return this.file<void>("createDir", [path, options], context);
	}
	remove(path: string, options: { recursive?: boolean; force?: boolean } | undefined, context: Context) {
		return this.file<void>("remove", [path, options], context);
	}
	createTempDir(prefix: string | undefined, context: Context) {
		return this.file<string>("createTempDir", [prefix], context);
	}
	createTempFile(options: { prefix?: string; suffix?: string } | undefined, context: Context) {
		return this.file<string>("createTempFile", [options], context);
	}

	/**
	 * A reader handle names a reader kept by one runner connection, and a new connection numbers its readers afresh. So
	 * the reader stays bound to the link that opened it: once that link is gone, its reads fail instead of reaching
	 * whatever reader has the same number on the next connection.
	 */
	async openTextLineReader(path: string, context: Context): Promise<Result<TextLineReader, FileError>> {
		if (this.liveLink() === undefined) await this.reconnect?.(context.abortSignal);
		const origin = this.liveLink();
		if (origin === undefined) return toFileResult(await this.offline());
		const settled = await origin.call("openTextLineReader", this.cwd, [path], context);
		const viaOrigin = (method: CallMethod, args: unknown[], callContext: Context): Promise<Settled> => {
			if (origin.alive && this.link() === origin) return origin.call(method, this.cwd, args, callContext);
			if (this.liveLink() === undefined) return this.offline();
			return Promise.resolve({
				ok: false,
				error: { kind: "file", code: "unknown", message: `The runner reconnected since ${path} was opened; open it again.`, path },
			});
		};
		return toFileResult(settled, (value) => {
			const handle = value as ReaderHandle;
			const reader: TextLineReader = {
				readLine: async (readContext) =>
					toFileResult<TextLine | undefined>(await viaOrigin("reader.readLine", [handle], readContext)),
				close: async (closeContext) => {
					await viaOrigin("reader.close", [handle], closeContext);
				},
			};
			return reader;
		});
	}

	async exec(command: string, options: ShellExecOptions | undefined, context: Context): Promise<Result<ShellExecResult, ExecutionError>> {
		const { onOutput, ...rest } = options ?? {};
		const extra = await this.execEnv?.();
		const settled = await this.call(
			"exec",
			[command, { ...rest, ...(extra !== undefined && { env: { ...rest.env, ...extra } }), streamOutput: onOutput !== undefined }],
			context,
			onOutput && ((text) => onOutput(text, context)),
		);
		return toExecResult(settled);
	}

	async cleanup(_context: Context): Promise<void> {}
}

/**
 * An ExecutionEnv whose machine is chosen at its first real use. The harness also builds an environment for every
 * model turn (prompt sections may read it), and choosing there would start the cloud machine for a plain chat message.
 */
export class DeferredExecutionEnv implements ExecutionEnv {
	/** One namespace for every machine this may resolve to: file-mutation ordering then spans them, which is harmless. */
	readonly id = "runner:machine";
	private target: Promise<ExecutionEnv> | undefined;
	/** The env `target` resolved to, once it has. */
	private resolved: ExecutionEnv | undefined;
	/** The starting folder before the machine is known: a guess unless the conversation set one. */
	private readonly guess: string;
	/**
	 * The folders this env said it was in before its machine was known, or before the run moved machines. bash reads
	 * `cwd` when its call starts, before the machine is chosen: a folder from this list is another machine's (or a guess),
	 * so its command starts in the chosen machine's folder instead (`exec`).
	 */
	private readonly earlier = new Set<string>();

	/**
	 * `cwd` is used until the machine is chosen. The chosen machine's env then decides the starting folder, unless
	 * `cwd` was changed meanwhile. `moved`, asked at each call, says the run's machine is no longer the one resolved
	 * (it gave up on the cloud machine, or the Mac went away): the env is resolved again, and the new machine's starting
	 * folder applies.
	 */
	constructor(
		public cwd: string,
		private readonly resolve: (signal: AbortSignal | undefined) => Promise<ExecutionEnv>,
		private readonly moved?: (resolved: ExecutionEnv) => boolean | Promise<boolean>,
	) {
		this.guess = cwd;
		this.earlier.add(cwd);
	}

	private async env(context: Context): Promise<ExecutionEnv> {
		const resolved = this.resolved;
		// Calls side by side may all find it moved: the first resolves again, the rest use that.
		if (resolved !== undefined && (await this.moved?.(resolved)) === true && this.resolved === resolved) {
			this.resolved = undefined;
			this.earlier.add(this.cwd);
			this.target = this.resolve(context.abortSignal).then((env) => {
				this.cwd = env.cwd;
				return (this.resolved = env);
			});
		}
		this.target ??= this.resolve(context.abortSignal).then((env) => {
			if (this.cwd === this.guess) this.cwd = env.cwd;
			else env.cwd = this.cwd;
			return (this.resolved = env);
		});
		return this.target;
	}

	async absolutePath(path: string, context: Context) {
		return (await this.env(context)).absolutePath(path, context);
	}
	async joinPath(parts: string[], _context: Context): Promise<Result<string, FileError>> {
		return ok(join(...parts));
	}
	async readTextFile(path: string, context: Context) {
		return (await this.env(context)).readTextFile(path, context);
	}
	async readTextLines(path: string, options: { maxLines?: number } | undefined, context: Context) {
		return (await this.env(context)).readTextLines(path, options, context);
	}
	async readBinaryFile(path: string, context: Context) {
		return (await this.env(context)).readBinaryFile(path, context);
	}
	async openTextLineReader(path: string, context: Context) {
		return (await this.env(context)).openTextLineReader(path, context);
	}
	async writeFile(path: string, content: string | Uint8Array, context: Context) {
		return (await this.env(context)).writeFile(path, content, context);
	}
	async appendFile(path: string, content: string | Uint8Array, context: Context) {
		return (await this.env(context)).appendFile(path, content, context);
	}
	async truncateFile(path: string, size: number, context: Context) {
		return (await this.env(context)).truncateFile(path, size, context);
	}
	async flushFile(path: string, context: Context) {
		return (await this.env(context)).flushFile(path, context);
	}
	async renameFile(sourcePath: string, destinationPath: string, context: Context) {
		return (await this.env(context)).renameFile(sourcePath, destinationPath, context);
	}
	async fileInfo(path: string, context: Context) {
		return (await this.env(context)).fileInfo(path, context);
	}
	/** The machine chosen for this env (choosing it now if it isn't yet). */
	async machine(context: Context): Promise<string | undefined> {
		const env = await this.env(context);
		return env instanceof RemoteExecutionEnv ? env.runnerId : undefined;
	}
	/** Upload a file from the chosen machine (see `RemoteExecutionEnv.uploadFile`); also names that machine. */
	async uploadFile(path: string, url: string, partSize: number, context: Context) {
		const env = (await this.env(context)) as RemoteExecutionEnv;
		return { runnerId: env.runnerId, result: await env.uploadFile(path, url, partSize, context) };
	}
	async listDir(path: string, context: Context) {
		return (await this.env(context)).listDir(path, context);
	}
	async canonicalPath(path: string, context: Context) {
		return (await this.env(context)).canonicalPath(path, context);
	}
	async exists(path: string, context: Context) {
		return (await this.env(context)).exists(path, context);
	}
	async createDir(path: string, options: { recursive?: boolean } | undefined, context: Context) {
		return (await this.env(context)).createDir(path, options, context);
	}
	async remove(path: string, options: { recursive?: boolean; force?: boolean } | undefined, context: Context) {
		return (await this.env(context)).remove(path, options, context);
	}
	async createTempDir(prefix: string | undefined, context: Context) {
		return (await this.env(context)).createTempDir(prefix, context);
	}
	async createTempFile(options: { prefix?: string; suffix?: string } | undefined, context: Context) {
		return (await this.env(context)).createTempFile(options, context);
	}
	async exec(command: string, options: ShellExecOptions | undefined, context: Context) {
		const env = await this.env(context);
		// A folder read before the machine was chosen (or before a move) is a guess, or another machine's: the command
		// starts in this machine's folder. One the conversation set stays (it is then this env's folder too).
		const stale = options?.cwd !== undefined && options.cwd !== env.cwd && this.cwd === env.cwd && this.earlier.has(options.cwd);
		return env.exec(command, stale ? { ...options, cwd: env.cwd } : options, context);
	}
	async cleanup(_context: Context): Promise<void> {}
}
