import { DurableObject, RpcTarget } from "cloudflare:workers";
import { LineScanner } from "@earendil-works/pi-durable/env";
import { artifactsGitRoute, gitScope, lendArtifactsRemote, proxyArtifactsGit } from "../artifacts/git-proxy.ts";
import { ARTIFACTS_GIT_BASE } from "../artifacts/names.ts";
import { stoppedText } from "./protocol.ts";
import type { Failure, GitAnswer, GitRequest, HostFiles, LineScan, Opened, Reply, ShellInput, ShellOutcome, Stop } from "./protocol.ts";
import { filesFor, type PythonInput, type PythonResult, save } from "./python.ts";
import { PYTHON_RUNNER } from "./python-runner.ts";
import shellCode, { SHELL_ID } from "./shell-bundle.js";
import { TMP } from "./paths.ts";
import type { WorkspaceSyncAnswer, WorkspaceSyncAsk } from "../runner/protocol.ts";
import { RESTORE_BATCH, storeFiles, storeRecords, sweepHashes, type SyncRecords, WorkspaceSync } from "./sync.ts";
import { type ByteRange, type Content, type DeletedBatch, type Entry, FileStore, StoreError, type Version, type Writer } from "./store.ts";

/**
 * The cloud workspace: the files every agent has without a machine (store.ts), and a shell over them (shell-worker.ts).
 * A Durable Object of its own, apart from the agent's: a heavy command can't slow the chats, and Cloudflare's recovery,
 * which takes a whole object back in time, would not take the chats with it.
 */

export interface WorkspaceBindings {
	/** Dynamic Workers, where the shell runs; without it only files work. */
	LOADER?: WorkerLoader;
	FILES?: R2Bucket;
	/** The agent's git repos, which the shell's `git` reaches. */
	ARTIFACTS?: Parameters<typeof lendArtifactsRemote>[0];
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

/** What a script's isolate reaches: the bytes it was handed the numbers of, and a scratch folder for what it sends back. */
class PythonHost extends RpcTarget {
	constructor(
		private readonly store: FileStore,
		private readonly blobs: ReadonlySet<number>,
		private readonly place: (n: number) => string,
		private readonly writer: Writer,
	) {
		super();
	}
	private given(blob: number): number {
		if (!this.blobs.has(blob)) throw new StoreError("permission_denied", "Not one of this script's files");
		return blob;
	}
	read(blob: number, offset: number, length: number) {
		return reply(() => this.store.readBlob(this.given(blob), offset, length));
	}
	/** Whole files, each known to be small. */
	readMany(blobs: readonly number[]) {
		return reply(() => Promise.all(blobs.map((blob) => this.store.readBlob(this.given(blob), 0, Number.MAX_SAFE_INTEGER))));
	}
	put(n: number, bytes: Uint8Array) {
		return reply(() => this.store.write(this.place(Number(n)), bytes, this.writer, { parents: true }));
	}
}

/** The files as one command reaches them, until it ends: whatever its isolate still does then changes nothing. */
class ShellHost extends RpcTarget implements HostFiles {
	constructor(
		private readonly store: FileStore,
		private readonly writer: Writer,
		private readonly stopping: Promise<Stop>,
		private readonly wrote: () => void,
		private readonly run: (input: PythonInput) => ReturnType<HostFiles["python"]>,
		private readonly remote: (request: GitRequest) => Promise<GitAnswer>,
		private readonly turns: { take(): Promise<void>; done(): void },
	) {
		super();
	}
	private change<T>(work: () => T | Promise<T>): Promise<Reply<T>> {
		this.wrote();
		return reply(() => {
			if (this.writer.ended?.() === true) throw new StoreError("aborted", "The command was stopped");
			return work();
		});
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
	append(path: string, content: Content) {
		return this.change(() => this.store.append(path, content, this.writer));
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
	python(input: PythonInput) {
		this.wrote();
		return this.run(input);
	}
	git(request: GitRequest) {
		return reply(() => {
			if (this.writer.ended?.() === true) throw new StoreError("aborted", "The command was stopped");
			return this.remote(request);
		});
	}
	gitTurn() {
		return reply(() => this.turns.take());
	}
	async gitDone() {
		this.turns.done();
	}
	stopped(): Promise<Stop> {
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
	tree(path: string, most: number, after?: string): Promise<Reply<Entry[]>> {
		return reply(() => this.store.tree(path, most, after));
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
	/** A file (or byte range of it), streamed, never past the opened entry's size. */
	stream(path: string, range?: ByteRange): Promise<Reply<{ entry: Entry; body: ReadableStream<Uint8Array> }>> {
		return reply(async () => {
			const { entry, blob } = this.store.open(path);
			return { entry, body: await this.store.stream(blob, entry.size, range) };
		});
	}
	write(path: string, content: Content, writer: Writer, options?: { parents?: boolean; exclusive?: boolean; expected?: { readonly mtimeMs: number; readonly size: number }; within?: string }): Promise<Reply<void>> {
		return this.change(() => this.restoring(writer, () => this.store.write(path, content, writer, options)));
	}
	append(path: string, content: Content, writer: Writer): Promise<Reply<void>> {
		return this.change(() => this.store.append(path, content, writer, { parents: true }));
	}
	truncate(path: string, size: number, writer: Writer): Promise<Reply<void>> {
		return this.change(() => this.store.truncate(path, size, writer));
	}
	rename(from: string, to: string, writer: Writer, options?: { exclusive?: boolean }): Promise<Reply<void>> {
		return this.change(() => this.store.rename(from, to, writer, options));
	}
	/** Where a path leads once its links are followed (`last`: the final name's too), whether or not anything is there. */
	resolved(path: string, last: boolean): Promise<Reply<string>> {
		return reply(() => this.store.resolve(path, last));
	}
	mkdir(path: string, recursive: boolean): Promise<Reply<void>> {
		return this.change(() => this.store.mkdir(path, { recursive }));
	}
	/** A link at `path` to `target`, as written (a restored backup's, src/backup/restore.ts). */
	symlink(target: string, path: string): Promise<Reply<void>> {
		return this.change(() => this.store.symlink(target, path));
	}
	remove(path: string, writer: Writer, options?: { recursive?: boolean; force?: boolean }): Promise<Reply<void>> {
		return this.change(() => this.store.remove(path, writer, options));
	}
	/** One file of several, which are then removed (a restored backup's long file). */
	join(parts: readonly string[], path: string, writer: Writer): Promise<Reply<void>> {
		return this.change(() => this.restoring(writer, () => this.store.join(parts, path, writer)));
	}
	/** Many small files in one call: each call is a round trip. */
	writeMany(files: readonly { path: string; bytes: Uint8Array }[], writer: Writer): Promise<Reply<void>> {
		return this.change(() =>
			this.restoring(writer, async () => {
				for (const { path, bytes } of files) await this.store.write(path, bytes, writer, { parents: true });
			}),
		);
	}
	// ---- Sync with the machines' copies of the folder (sync.ts)

	private syncing: WorkspaceSync | undefined;
	private recording: SyncRecords | undefined;
	private get records(): SyncRecords {
		return (this.recording ??= storeRecords(this.ctx.storage.sql));
	}
	private get sync(): WorkspaceSync {
		return (this.syncing ??= new WorkspaceSync(storeFiles(this.store, this.ctx.storage.sql), this.records));
	}
	/**
	 * A backup's files being put back (the restore's writer, src/agent-do.ts `/restore`): what the machines and this
	 * side remember of each other says nothing of these files, so all of it is dropped, before each write and after it.
	 */
	private async restoring<T>(writer: Writer, work: () => T | Promise<T>): Promise<T> {
		if (writer.batch !== RESTORE_BATCH) return work();
		this.records.reset();
		try {
			return await work();
		} finally {
			this.records.reset();
		}
	}
	/** One frame of a machine's sync, and its answer. Whether that machine may sync is the caller's to decide. */
	async syncFrame(machine: string, frame: WorkspaceSyncAsk): Promise<WorkspaceSyncAnswer> {
		const sync = this.sync;
		if (frame.type === "workspace-put") {
			this.wrote();
			return sync.put(machine, frame);
		}
		if (frame.type === "workspace-get") return sync.get(machine, frame);
		// Once a pass, at its first frame: the hashes of versions no file has any more.
		if (frame.probe === true) sweepHashes(this.ctx.storage.sql);
		return sync.compare(machine, frame);
	}

	usage(): Promise<Reply<{ files: number; bytes: number; versionBytes: number }>> {
		return reply(() => this.store.usage());
	}

	// ---- Undo

	versions(path: string, most?: number): Promise<Reply<Version[]>> {
		return reply(() => this.store.versions(path, most));
	}
	readVersion(id: number, maxBytes?: number): Promise<Reply<{ version: Version; bytes: Uint8Array }>> {
		return reply(() => this.store.readVersion(id, maxBytes));
	}
	deletedBatches(path: string, most?: number): Promise<Reply<DeletedBatch[]>> {
		return reply(() => this.store.deletedBatches(path, most));
	}
	restore(id: number, writer: Writer, within?: string): Promise<Reply<string>> {
		return this.change(() => this.store.restore(id, writer, within));
	}
	restoreBatch(batch: string, writer: Writer, within?: string): Promise<Reply<string[]>> {
		return this.change(() => this.store.restoreBatch(batch, writer, within));
	}

	// ---- Shell

	/** Runs a command; `id` names it for `stop`, and what it deletes for undo. `mayPush`: whether the user approved a push, asked at each write of its git. */
	async exec(id: string, input: ShellInput, by: string, mayPush?: () => Promise<boolean>): Promise<ShellOutcome> {
		const loader = this.env.LOADER;
		if (loader === undefined) return { ok: false, code: "shell_unavailable", message: "The built-in shell needs Dynamic Workers, which are not set up here.", stdout: "", stderr: "" };
		let ended = false;
		let stop = (_why: Stop) => {};
		const stopping = new Promise<Stop>((resolve) => {
			stop = (why) => {
				ended = true;
				resolve(why);
			};
		});
		this.running.set(id, () => stop("aborted"));
		const writer: Writer = { by, batch: id, ended: () => ended };
		let grace: ReturnType<typeof setTimeout> | undefined;
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			// One isolate for each workspace, whatever the command: it is billed by the day, and must not be another's.
			const worker = loader.get(`workspace-shell-${SHELL_ID}-${this.ctx.id.toString()}${this.gitLeft === 0 ? "" : `-${this.gitLeft}`}`, async () => ({
				compatibilityDate: COMPATIBILITY_DATE,
				mainModule: "shell.js",
				modules: { "shell.js": shellCode },
				env: {},
				globalOutbound: null,
				limits: { cpuMs: CPU_MS },
			}));
			const shell = worker.getEntrypoint() as unknown as { run(host: HostFiles, input: ShellInput): Promise<ShellOutcome> };
			const host = new ShellHost(this.store, writer, stopping, () => this.wrote(), (python) => this.python(python, writer, stopping), (request) => this.gitRequest(request, mayPush, () => ended), this.gitTurns(stopping));
			const late = new Promise<ShellOutcome>((resolve) => {
				timer = setTimeout(() => stop("timeout"), input.timeoutMs);
				void stopping.then((code) => {
					grace = setTimeout(() => resolve({ ok: false, code, message: stoppedText(code, input), stdout: "", stderr: "" }), GRACE_MS);
				});
			});
			const outcome = shell.run(host, input);
			// After a late answer nobody waits for it.
			outcome.catch(() => {});
			return await Promise.race([outcome, late]);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			if (/cpu/i.test(message)) return { ok: false, code: "timeout", message: `The command computed for more than ${CPU_MS / 1000} s: use the sandbox or a machine for it`, stdout: "", stderr: "" };
			if (/memory/i.test(message)) return { ok: false, code: "unknown", message: "The command needed more memory than the built-in shell has (128 MB): use the sandbox or a machine for it", stdout: "", stderr: "" };
			return { ok: false, code: "unknown", message, stdout: "", stderr: "" };
		} finally {
			clearTimeout(timer);
			// Ends the isolate's wait for it, and what it may still change.
			stop("aborted");
			await stopping;
			clearTimeout(grace);
			this.running.delete(id);
		}
	}

	private gitTurn: Promise<void> = Promise.resolve();
	/** Commands stopped inside their git, whose isolate still holds the library's locks: the next commands get a new one. */
	private gitLeft = 0;

	/** One command's turns at git, which the workspace's commands take one after another. */
	private gitTurns(stopping: Promise<Stop>): { take(): Promise<void>; done(): void } {
		const left = this.gitLeft;
		let release: (() => void) | undefined;
		const done = () => {
			release?.();
			release = undefined;
		};
		void stopping.then(() => {
			if (release !== undefined && this.gitLeft === left) this.gitLeft++;
			done();
		});
		return {
			take: async () => {
				const before = this.gitTurn;
				let end = () => {};
				this.gitTurn = new Promise((resolve) => (end = resolve));
				const stopped = await Promise.race([before.then(() => false), stopping.then(() => true)]);
				// Stopped while it waited: the one behind it still waits for the one before.
				if (stopped) {
					void before.then(end);
					throw new StoreError("aborted", "The command was stopped");
				}
				if (this.gitLeft !== left) {
					end();
					throw new StoreError("aborted", "a git command beside this one was stopped midway: run this again");
				}
				release = end;
			},
			done,
		};
	}

	/** Tests answer for the repos' server. */
	private fetcher: typeof fetch = (...args) => fetch(...args);

	/** The shell's `git` to one of the agent's Artifacts repos, and nowhere else, with a credential the isolate never sees. */
	private async gitRequest({ url, method, headers, body }: GitRequest, mayPush: (() => Promise<boolean>) | undefined, ended: () => boolean): Promise<GitAnswer> {
		const refuse = (status: number, text: string): GitAnswer => ({ status, headers: {}, body: new Blob([text]).stream() });
		const at = new URL(url);
		const route = url.startsWith(ARTIFACTS_GIT_BASE) ? artifactsGitRoute(at.pathname.slice(1)) : undefined;
		if (route === undefined) return refuse(403, "the cloud workspace's git reaches the agent's Artifacts repos only");
		if (this.env.ARTIFACTS === undefined) return refuse(503, "Artifacts is not set up (the ARTIFACTS binding)");
		const scope = gitScope(route, at.searchParams);
		if (scope === "write" && (await mayPush?.()) !== true) return refuse(403, "a push to an artifact repo needs the user's approval: run git push as its own command, so the app asks them");
		const lent = await lendArtifactsRemote(this.env.ARTIFACTS, route.repo, scope);
		if ("error" in lent) return refuse(lent.status, lent.error);
		if (ended()) return refuse(499, "the command was stopped");
		const response = await proxyArtifactsGit(new Request(url, { method, headers: { ...headers }, ...(method === "POST" && { body: body as BodyInit }) }), route, lent, this.fetcher);
		return { status: response.status, headers: Object.fromEntries(response.headers), body: response.body ?? new Blob([]).stream() };
	}

	/** One script at a time: they share the isolate's files and state. */
	private pythonTurn: Promise<unknown> = Promise.resolve();
	/** Counts the isolates left behind with a script that was stopped and may never end. */
	private pythonLeft = 0;

	private python(input: PythonInput, writer: Writer, stopping: Promise<Stop>): ReturnType<HostFiles["python"]> {
		const stopped = { exitCode: 130, stdout: "", stderr: "" };
		const turn = this.pythonTurn.then(async () => {
			if (writer.ended?.() === true) return stopped;
			const state = { running: false };
			const run = this.runPython(input, writer, state);
			return Promise.race([
				run,
				stopping.then(() => {
					// Every command settles this as it ends: only a script still in the isolate costs it.
					if (state.running) this.pythonLeft++;
					return stopped;
				}),
			]);
		});
		this.pythonTurn = turn;
		return turn;
	}

	private async runPython(input: PythonInput, writer: Writer, state: { running: boolean }): ReturnType<HostFiles["python"]> {
		const failed = (message: string) => ({ exitCode: 1, stdout: "", stderr: `python3: ${message}\n` });
		const folder = `${TMP}/.python-${crypto.randomUUID()}`;
		const piece = (n: number) => `${folder}/${n}`;
		try {
			const task = await filesFor(this.store, input);
			const id = await pythonId();
			// Stopped meanwhile, the next script may be in the isolate already. Nothing is waited for from here to the run.
			if (writer.ended?.() === true) return failed("stopped");
			const left = this.pythonLeft === 0 ? "" : `-${this.pythonLeft}`;
			const worker = this.env.LOADER!.get(`workspace-python-${id}-${this.ctx.id.toString()}${left}`, async () => ({
				compatibilityDate: COMPATIBILITY_DATE,
				compatibilityFlags: ["python_workers"],
				mainModule: "main.py",
				modules: { "main.py": PYTHON_RUNNER },
				env: {},
				globalOutbound: null,
				limits: { cpuMs: CPU_MS },
			}));
			const python = worker.getEntrypoint() as unknown as { run(host: PythonHost, task: string): Promise<string> };
			state.running = true;
			const answer = await python.run(new PythonHost(this.store, new Set(task.files.map(({ blob }) => blob)), piece, writer), JSON.stringify(task)).finally(() => (state.running = false));
			const result = JSON.parse(answer) as PythonResult;
			let { exitCode, stderr } = result;
			try {
				const kept = await save(this.store, task, result, piece, (n) => `${folder}/whole-${n}`, writer);
				for (const each of kept) stderr += `python3: ${each}\n`;
				if (kept.length > 0) exitCode ||= 1;
			} catch (error) {
				stderr += `python3: none of the files this script changed were saved: ${error instanceof Error ? error.message : String(error)}\n`;
				exitCode ||= 1;
			}
			return { exitCode, stdout: result.stdout, stderr };
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			if (/cpu/i.test(message)) return failed(`stopped after computing for ${CPU_MS / 1000} s: use the sandbox or a machine for it`);
			if (/memory/i.test(message)) return failed("needed more memory than there is here (128 MB): use the sandbox or a machine for it");
			return failed(message);
		} finally {
			this.store.remove(folder, writer, { recursive: true, force: true });
		}
	}

	stop(id: string): void {
		this.running.get(id)?.();
	}
}
