import { DurableObject, RpcTarget } from "cloudflare:workers";
import { LineScanner } from "@earendil-works/pi-durable/env";
import type { Failure, HostFiles, LineScan, Opened, Reply, ShellInput, ShellOutcome } from "./protocol.ts";
import { filesFor, type PythonInput } from "./python.ts";
import { PYTHON_RUNNER } from "./python-runner.ts";
import shellCode, { SHELL_ID } from "./shell-bundle.js";
import { type Content, type Entry, FileStore, StoreError, type Version, type Writer } from "./store.ts";

/**
 * The cloud workspace: the files every agent has without a machine (store.ts), and a shell over them (shell-worker.ts).
 * A Durable Object of its own, apart from the agent's: a heavy command can't slow the chats, and Cloudflare's recovery,
 * which takes a whole object back in time, would not take the chats with it.
 */

export interface WorkspaceBindings {
	/** Dynamic Workers, where the shell runs; without it only files work. */
	LOADER?: WorkerLoader;
	FILES?: R2Bucket;
}

/** CPU, not waiting: a command that computes this long belongs on the sandbox. */
const CPU_MS = 30_000;
/** Past a command's own time limit, how long its isolate has to answer. */
const GRACE_MS = 3_000;
const SWEEP_MS = 6 * 3_600_000;
const COMPATIBILITY_DATE = "2026-08-15";

function failure(error: unknown): Failure {
	if (error instanceof StoreError) return { code: error.code, message: error.message, ...(error.path !== undefined && { path: error.path }), ...(error.errno !== undefined && { errno: error.errno }) };
	return { code: "unknown", message: error instanceof Error ? error.message : String(error) };
}

async function reply<T>(work: () => T | Promise<T>): Promise<Reply<T>> {
	try {
		return { ok: true, value: await work() };
	} catch (error) {
		return { ok: false, error: failure(error) };
	}
}

/** Names the isolate by its code: a new runner gets a new one. */
let pythonHash: Promise<string> | undefined;
const pythonId = () =>
	(pythonHash ??= crypto.subtle.digest("SHA-256", new TextEncoder().encode(PYTHON_RUNNER)).then((digest) =>
		[...new Uint8Array(digest).slice(0, 8)].map((byte) => byte.toString(16).padStart(2, "0")).join(""),
	));

/** The files as one command reaches them. */
class ShellHost extends RpcTarget implements HostFiles {
	constructor(
		private readonly store: FileStore,
		private readonly writer: Writer,
		private readonly stopping: Promise<void>,
		private readonly wrote: () => void,
		private readonly run: (input: PythonInput, host: ShellHost) => ReturnType<HostFiles["python"]>,
	) {
		super();
	}
	private change<T>(work: () => T | Promise<T>): Promise<Reply<T>> {
		this.wrote();
		return reply(work);
	}
	stat(path: string, follow: boolean) {
		return reply(() => this.store.stat(path, follow));
	}
	list(path: string) {
		return reply(() => this.store.list(path));
	}
	open(path: string) {
		return reply(() => this.store.open(path));
	}
	read(blob: number, offset: number, length: number) {
		return reply(() => this.store.readBlob(blob, offset, length));
	}
	write(path: string, content: Content, exclusive: boolean) {
		return this.change(() => this.store.write(path, content, this.writer, { exclusive }));
	}
	append(path: string, bytes: Uint8Array) {
		return this.change(() => this.store.append(path, bytes, this.writer));
	}
	mkdir(path: string, recursive: boolean) {
		return this.change(() => this.store.mkdir(path, { recursive }));
	}
	remove(path: string, recursive: boolean, force: boolean) {
		return this.change(() => this.store.remove(path, this.writer, { recursive, force }));
	}
	rename(from: string, to: string) {
		return this.change(() => this.store.rename(from, to, this.writer));
	}
	copy(from: string, to: string) {
		return this.change(() => this.store.copy(from, to, this.writer));
	}
	symlink(target: string, path: string) {
		return this.change(() => this.store.symlink(target, path));
	}
	realpath(path: string) {
		return reply(() => this.store.stat(path).path);
	}
	setMode(path: string, mode: number) {
		return this.change(() => this.store.setMode(path, mode));
	}
	setTime(path: string, mtimeMs: number) {
		return this.change(() => this.store.setTime(path, mtimeMs));
	}
	/** Whole files, each known to be small. */
	readMany(blobs: readonly number[]) {
		return reply(() => Promise.all(blobs.map((blob) => this.store.readBlob(blob, 0, Number.MAX_SAFE_INTEGER))));
	}
	python(input: PythonInput) {
		return this.run(input, this);
	}
	stopped(): Promise<void> {
		return this.stopping;
	}
}

export class WorkspaceDO extends DurableObject<WorkspaceBindings> {
	private readonly store: FileStore;
	private readonly running = new Map<string, () => void>();
	private swept = false;

	constructor(ctx: DurableObjectState, env: WorkspaceBindings) {
		super(ctx, env);
		this.store = new FileStore(ctx.storage, env.FILES, `workspace-files/${ctx.id.toString()}/`);
	}

	/** Something may have been left to clear up: look again in a few hours. */
	private wrote(): void {
		if (this.swept) return;
		this.swept = true;
		void this.ctx.storage.getAlarm().then((alarm) => (alarm === null ? this.ctx.storage.setAlarm(Date.now() + SWEEP_MS) : undefined));
	}

	private change<T>(work: () => T | Promise<T>): Promise<Reply<T>> {
		this.wrote();
		return reply(work);
	}

	override async alarm(): Promise<void> {
		this.swept = false;
		if (await this.store.sweep()) await this.ctx.storage.setAlarm(Date.now() + SWEEP_MS);
	}

	// ---- Files

	stat(path: string, follow = true): Promise<Reply<Entry>> {
		return reply(() => this.store.stat(path, follow));
	}
	exists(path: string): Promise<Reply<boolean>> {
		return reply(() => this.store.exists(path));
	}
	list(path: string): Promise<Reply<Entry[]>> {
		return reply(() => this.store.list(path));
	}
	tree(path: string, most: number): Promise<Reply<Entry[]>> {
		return reply(() => this.store.tree(path, most));
	}
	open(path: string, noFollow = false): Promise<Reply<Opened>> {
		return reply(() => this.store.open(path, noFollow));
	}
	readBlob(blob: number, offset: number, length: number): Promise<Reply<Uint8Array>> {
		return reply(() => this.store.readBlob(blob, offset, length));
	}
	scanLines(blob: number, size: number, startLine: number, endLine: number | undefined): Promise<Reply<LineScan>> {
		return reply(async () => {
			const scanner = new LineScanner(startLine, endLine);
			for await (const piece of this.store.pieces(blob, size)) scanner.push(piece);
			return scanner.finish();
		});
	}
	/** A whole file, streamed. */
	stream(path: string): Promise<Reply<{ entry: Entry; body: ReadableStream<Uint8Array> }>> {
		return reply(() => {
			const { entry, blob } = this.store.open(path);
			return { entry, body: this.store.stream(blob, entry.size) };
		});
	}
	write(path: string, content: Content, writer: Writer, options?: { parents?: boolean; exclusive?: boolean }): Promise<Reply<void>> {
		return this.change(() => this.store.write(path, content, writer, options));
	}
	append(path: string, bytes: Uint8Array, writer: Writer): Promise<Reply<void>> {
		return this.change(() => this.store.append(path, bytes, writer, { parents: true }));
	}
	truncate(path: string, size: number, writer: Writer): Promise<Reply<void>> {
		return this.change(() => this.store.truncate(path, size, writer));
	}
	rename(from: string, to: string, writer: Writer): Promise<Reply<void>> {
		return this.change(() => this.store.rename(from, to, writer));
	}
	mkdir(path: string, recursive: boolean): Promise<Reply<void>> {
		return this.change(() => this.store.mkdir(path, { recursive }));
	}
	remove(path: string, writer: Writer, options?: { recursive?: boolean; force?: boolean }): Promise<Reply<void>> {
		return this.change(() => this.store.remove(path, writer, options));
	}
	/** Many small files in one call: each call is a round trip. */
	writeMany(files: readonly { path: string; bytes: Uint8Array }[], writer: Writer): Promise<Reply<void>> {
		return this.change(async () => {
			for (const { path, bytes } of files) await this.store.write(path, bytes, writer, { parents: true });
		});
	}
	usage(): Promise<Reply<{ files: number; bytes: number; versionBytes: number }>> {
		return reply(() => this.store.usage());
	}

	// ---- Undo

	versions(path: string, most?: number): Promise<Reply<Version[]>> {
		return reply(() => this.store.versions(path, most));
	}
	restore(id: number, writer: Writer): Promise<Reply<string>> {
		return this.change(() => this.store.restore(id, writer));
	}
	restoreBatch(batch: string, writer: Writer): Promise<Reply<string[]>> {
		return this.change(() => this.store.restoreBatch(batch, writer));
	}

	// ---- Shell

	/** Runs a command; `id` names it for `stop`, and what it deletes for undo. */
	async exec(id: string, input: ShellInput, by: string): Promise<ShellOutcome> {
		const loader = this.env.LOADER;
		if (loader === undefined) return { ok: false, code: "shell_unavailable", message: "The built-in shell needs Dynamic Workers, which are not set up here.", stdout: "", stderr: "" };
		let stop = () => {};
		const stopping = new Promise<void>((resolve) => (stop = resolve));
		this.running.set(id, stop);
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			// One isolate for each workspace, whatever the command: it is billed by the day, and must not be another's.
			const worker = loader.get(`workspace-shell-${SHELL_ID}-${this.ctx.id.toString()}`, async () => ({
				compatibilityDate: COMPATIBILITY_DATE,
				mainModule: "shell.js",
				modules: { "shell.js": shellCode },
				env: {},
				globalOutbound: null,
				limits: { cpuMs: CPU_MS },
			}));
			const shell = worker.getEntrypoint() as unknown as { run(host: HostFiles, input: ShellInput): Promise<ShellOutcome> };
			const host = new ShellHost(this.store, { by, batch: id }, stopping, () => this.wrote(), (python, files) => this.python(python, files));
			const late = new Promise<ShellOutcome>((resolve) => {
				const answer = (code: "timeout" | "aborted", message: string) => resolve({ ok: false, code, message, stdout: "", stderr: "" });
				timer = setTimeout(() => answer("timeout", `The command took longer than ${input.timeoutMs / 1000} s`), input.timeoutMs + GRACE_MS);
				void stopping.then(() => setTimeout(() => answer("aborted", "The command was stopped"), GRACE_MS));
			});
			return await Promise.race([shell.run(host, input), late]);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			if (/cpu/i.test(message)) return { ok: false, code: "timeout", message: `The command computed for more than ${CPU_MS / 1000} s: use the sandbox or a machine for it`, stdout: "", stderr: "" };
			if (/memory/i.test(message)) return { ok: false, code: "unknown", message: "The command needed more memory than the built-in shell has (128 MB): use the sandbox or a machine for it", stdout: "", stderr: "" };
			return { ok: false, code: "unknown", message, stdout: "", stderr: "" };
		} finally {
			clearTimeout(timer);
			// Ends the isolate's wait for it.
			stop();
			this.running.delete(id);
		}
	}

	/** One script at a time: they share the isolate's files and state. */
	private pythonTurn: Promise<unknown> = Promise.resolve();

	private python(input: PythonInput, host: ShellHost): ReturnType<HostFiles["python"]> {
		const turn = this.pythonTurn.then(() => this.runPython(input, host));
		this.pythonTurn = turn;
		return turn;
	}

	private async runPython(input: PythonInput, host: ShellHost): ReturnType<HostFiles["python"]> {
		const failed = (message: string) => ({ exitCode: 1, stdout: "", stderr: `python3: ${message}\n` });
		try {
			const { task, left } = await filesFor(this.store, input);
			const worker = this.env.LOADER!.get(`workspace-python-${await pythonId()}-${this.ctx.id.toString()}`, async () => ({
				compatibilityDate: COMPATIBILITY_DATE,
				compatibilityFlags: ["python_workers"],
				mainModule: "main.py",
				modules: { "main.py": PYTHON_RUNNER },
				env: {},
				globalOutbound: null,
				limits: { cpuMs: CPU_MS },
			}));
			const python = worker.getEntrypoint() as unknown as { run(host: HostFiles, task: string): Promise<string> };
			const result = JSON.parse(await python.run(host, JSON.stringify(task))) as { exitCode: number; stdout: string; stderr: string };
			// Said only when it failed: what it went without is then the likely cause.
			if (result.exitCode !== 0 && left.length > 0) result.stderr += `python3: ${left.length} larger file${left.length === 1 ? " was" : "s were"} left out of this run (${left.slice(0, 3).join(", ")}${left.length > 3 ? ", …" : ""}): name a file in the script to include it, or use the sandbox\n`;
			return result;
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			if (/cpu/i.test(message)) return failed(`stopped after computing for ${CPU_MS / 1000} s: use the sandbox or a machine for it`);
			if (/memory/i.test(message)) return failed("needed more memory than there is here (128 MB): use the sandbox or a machine for it");
			return failed(message);
		}
	}

	stop(id: string): void {
		this.running.get(id)?.();
	}
}
