import { type ChildProcess, spawn } from "node:child_process";
import { resolve } from "node:path";
import type { Context } from "@earendil-works/chord/context";
import { type CallFrame, type CallMethod, type CancelFrame, READER_METHODS, type ResultFrame } from "../src/runner/protocol.ts";
import { type AccessControl, scrubbedEnv } from "./access.ts";

const HELPER = resolve(import.meta.dirname, "file-helper.ts");

/** The agent's file methods, and the ones the runner asks for itself (notes media and keeping notes: runner/media-files.ts). */
export type HelperMethod = CallMethod | "hashFile" | "downloadFile" | "readPointerFiles" | "copyFile";

/** Methods that change nothing: a helper that dies during any other may or may not have done it. */
const CHANGES_NOTHING = new Set<string>(["readTextFile", "readTextLines", "readBinaryFile", "readRange", "openTextLineReader", "openBinaryReader", "openDirReader", "fileInfo", "listDir", "canonicalPath", "absolutePath", "joinPath", "exists", "hashFile", "readPointerFiles", ...READER_METHODS]);

function stoppedDuring(method: HelperMethod, why: string): string {
	if (CHANGES_NOTHING.has(method)) return `the file helper stopped (${why}); it starts again on the next call`;
	return `the file helper stopped (${why}) during this ${method}, so whether it was done is unknown: check the file before trying again`;
}

/**
 * One file helper process (runner/file-helper.ts), confined under the policy current when it started. Calls carry the
 * agent's wire arguments through unchanged; results come back with the helper's own call ids.
 */
export class FileHelper {
	readonly generation: number;
	private readonly child: ChildProcess | undefined;
	/** Why no helper runs: there is no sandbox to run it in, and it never runs unconfined. */
	private readonly unavailable: string | undefined;
	private readonly pending = new Map<number, { method: HelperMethod; settle: (frame: ResultFrame) => void }>();
	private nextId = 1;
	/** Line readers open in this process; it stays until they are closed. */
	readers = 0;
	private retired = false;
	exited = false;

	constructor(access: AccessControl) {
		this.generation = access.generation;
		const confinement = access.nodeConfinement();
		if ("unavailable" in confinement) {
			this.unavailable = `file tools unavailable on this machine: ${confinement.unavailable}`;
			this.exited = true;
			return;
		}
		const { command, args } = confinement;
		const env: NodeJS.ProcessEnv = { ...process.env };
		for (const key of Object.keys(scrubbedEnv(process.env))) delete env[key];
		this.child = spawn(command, [...args, HELPER], { cwd: "/", env, stdio: ["ignore", "inherit", "inherit", "ipc"], serialization: "json" });
		this.child.on("message", (frame: ResultFrame) => {
			const call = this.pending.get(frame.id);
			this.pending.delete(frame.id);
			call?.settle(frame);
			this.idle();
		});
		const fail = (why: string) => {
			this.exited = true;
			for (const [id, { method, settle }] of this.pending) settle({ type: "result", id, thrown: stoppedDuring(method, why) });
			this.pending.clear();
		};
		this.child.on("error", (error) => fail(error.message));
		this.child.on("exit", (code, signal) => fail(signal ?? `exit code ${code}`));
		this.idle();
	}

	/** Whether calls can still reach it: its channel can close a while before its process is seen to exit. */
	get alive(): boolean {
		return !this.exited && this.child?.connected === true;
	}

	/** Run one call in the helper. The result's id is the helper's; the caller puts back its own. */
	call(method: HelperMethod, cwd: string, args: unknown[], context: Context): Promise<ResultFrame> {
		if (this.exited) return Promise.resolve({ type: "result", id: 0, thrown: this.unavailable ?? "the file helper is not running" });
		const id = this.nextId++;
		const child = this.child!;
		return new Promise((resolve) => {
			this.pending.set(id, { method, settle: resolve });
			child.ref();
			child.channel?.ref();
			// The frame type names the agent's methods; the helper also knows the runner's own (HelperMethod).
			this.send({ type: "call", id, method: method as CallMethod, cwd, args }, (error) => {
				if (!this.pending.delete(id)) return;
				resolve({ type: "result", id, thrown: `the file helper could not be reached (${error.message}), so nothing was done: try again` });
				this.idle();
			});
			context.abortSignal?.addEventListener("abort", () => this.pending.has(id) && this.send({ type: "cancel", id }), { once: true });
		});
	}

	/** Stop once nothing is in flight and no reader is open. */
	retire(): void {
		this.retired = true;
		this.idle();
	}

	idle(): void {
		if (this.child === undefined || this.pending.size > 0) return;
		if (this.retired && this.readers === 0) {
			if (this.child.connected) this.child.disconnect();
			return;
		}
		// An idle helper does not keep the runner (or a test) alive.
		this.child.unref();
		this.child.channel?.unref();
	}

	/**
	 * Queue a frame for the helper. `failed` hears if it could not be sent. `child.send`'s own `false` is not that: it
	 * also answers so when the message is queued behind more than the channel writes at once (about 128 KB, as a large
	 * file's write is, and whatever is sent while the helper is busy), and the message still arrives.
	 */
	private send(frame: CallFrame | CancelFrame, failed: (error: Error) => void = () => {}): void {
		try {
			// With a callback a failure comes there, not as an 'error' event that would fail every other call.
			this.child!.send(frame, (error) => error && failed(error));
		} catch (error) {
			failed(error as Error);
		}
	}
}

/** The helper for the current policy: started on first use, and replaced once the policy changes. */
export class ConfinedFiles {
	private current: FileHelper | undefined;
	private readonly access: AccessControl;

	constructor(access: AccessControl) {
		this.access = access;
	}

	helper(): FileHelper {
		this.access.policy(); // reloads a changed config, which bumps the generation
		const current = this.current;
		if (current?.alive && current.generation === this.access.generation) return current;
		current?.retire();
		this.current = new FileHelper(this.access);
		return this.current;
	}
}

const shared = new WeakMap<AccessControl, ConfinedFiles>();

/** One helper per access policy, shared by every connection. */
export function confinedFiles(access: AccessControl): ConfinedFiles {
	let files = shared.get(access);
	if (files === undefined) shared.set(access, (files = new ConfinedFiles(access)));
	return files;
}
