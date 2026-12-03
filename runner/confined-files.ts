import { type ChildProcess, spawn } from "node:child_process";
import { resolve } from "node:path";
import type { Context } from "@earendil-works/chord/context";
import type { CallFrame, CallMethod, CancelFrame, ResultFrame } from "../src/runner/protocol.ts";
import { type AccessControl, scrubbedEnv } from "./access.ts";

const HELPER = resolve(import.meta.dirname, "file-helper.ts");

/** The agent's file methods, and the ones the runner asks for itself (notes media and keeping notes: runner/media-files.ts). */
export type HelperMethod = CallMethod | "hashFile" | "downloadFile" | "readPointerFiles" | "copyFile";

/**
 * One file helper process (runner/file-helper.ts), confined under the policy current when it started. Calls carry the
 * agent's wire arguments through unchanged; results come back with the helper's own call ids.
 */
export class FileHelper {
	readonly generation: number;
	private readonly child: ChildProcess | undefined;
	/** Why no helper runs: there is no sandbox to run it in, and it never runs unconfined. */
	private readonly unavailable: string | undefined;
	private readonly pending = new Map<number, (frame: ResultFrame) => void>();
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
			const settle = this.pending.get(frame.id);
			this.pending.delete(frame.id);
			settle?.(frame);
			this.idle();
		});
		const fail = (why: string) => {
			this.exited = true;
			for (const [id, settle] of this.pending) settle({ type: "result", id, thrown: `the file helper stopped: ${why}` });
			this.pending.clear();
		};
		this.child.on("error", (error) => fail(error.message));
		this.child.on("exit", (code, signal) => fail(signal ?? `exit code ${code}`));
		this.idle();
	}

	/** Run one call in the helper. The result's id is the helper's; the caller puts back its own. */
	call(method: HelperMethod, cwd: string, args: unknown[], context: Context): Promise<ResultFrame> {
		if (this.exited) return Promise.resolve({ type: "result", id: 0, thrown: this.unavailable ?? "the file helper is not running" });
		const id = this.nextId++;
		const child = this.child!;
		return new Promise((resolve) => {
			this.pending.set(id, resolve);
			child.ref();
			child.channel?.ref();
			// The frame type names the agent's methods; the helper also knows the runner's own (HelperMethod).
			if (!this.send({ type: "call", id, method: method as CallMethod, cwd, args })) {
				this.pending.delete(id);
				resolve({ type: "result", id, thrown: "the file helper is not running" });
				return;
			}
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

	private send(frame: CallFrame | CancelFrame): boolean {
		try {
			return this.child !== undefined && this.child.connected && this.child.send(frame);
		} catch {
			return false;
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
		if (current !== undefined && !current.exited && current.generation === this.access.generation) return current;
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
