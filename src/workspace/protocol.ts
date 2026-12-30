import type { ExecutionErrorCode, FileErrorCode, LineScan } from "@earendil-works/pi-durable/env";
import type { PythonInput } from "./python.ts";
import type { Entry } from "./store.ts";

/**
 * What crosses between the workspace's Durable Object, the agent's (env.ts) and the shell's isolate (shell-worker.ts).
 * An expected failure is a value: thrown across RPC it would lose its fields and be logged as uncaught.
 */

export type Failure = { readonly code: FileErrorCode; readonly message: string; readonly path?: string; readonly errno?: string };
export type Reply<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: Failure };

export type Stop = "aborted" | "timeout";
export type Opened = { readonly entry: Entry; readonly blob: number };
export type { LineScan };

export const stoppedText = (why: Stop, input: ShellInput): string => (why === "timeout" ? `The command took longer than ${input.timeoutMs / 1000} s` : "The command was stopped");

export interface ShellInput {
	readonly script: string;
	readonly cwd: string;
	readonly env: Readonly<Record<string, string>>;
	readonly timeoutMs: number;
}

/** One request of the shell's `git`, to an Artifacts repo; the workspace's object adds the credential. */
export type GitRequest = { readonly url: string; readonly method: string; readonly headers: Readonly<Record<string, string>>; readonly body?: Uint8Array | ReadableStream<Uint8Array> };
export type GitAnswer = { readonly status: number; readonly headers: Record<string, string>; readonly body: ReadableStream<Uint8Array> };

export type ShellOutcome =
	| { readonly ok: true; readonly exitCode: number; readonly stdout: string; readonly stderr: string }
	| { readonly ok: false; readonly code: ExecutionErrorCode; readonly message: string; readonly stdout: string; readonly stderr: string };

/** The files as the shell's isolate reaches them: its only way out (do.ts `ShellHost`). */
export interface HostFiles {
	stat(path: string, follow: boolean): Promise<Reply<Entry>>;
	list(path: string): Promise<Reply<Entry[]>>;
	open(path: string): Promise<Reply<Opened>>;
	read(blob: number, offset: number, length: number): Promise<Reply<Uint8Array>>;
	write(path: string, content: Uint8Array | ReadableStream<Uint8Array>, exclusive: boolean): Promise<Reply<void>>;
	append(path: string, content: Uint8Array | ReadableStream<Uint8Array>): Promise<Reply<void>>;
	mkdir(path: string, recursive: boolean): Promise<Reply<void>>;
	remove(path: string, recursive: boolean, force: boolean): Promise<Reply<void>>;
	rename(from: string, to: string): Promise<Reply<void>>;
	copy(from: string, to: string): Promise<Reply<void>>;
	symlink(target: string, path: string): Promise<Reply<void>>;
	realpath(path: string): Promise<Reply<string>>;
	setMode(path: string, mode: number): Promise<Reply<void>>;
	setTime(path: string, mtimeMs: number): Promise<Reply<void>>;
	python(input: PythonInput): Promise<{ exitCode: number; stdout: string; stderr: string }>;
	git(request: GitRequest): Promise<Reply<GitAnswer>>;
	/** Waits until no other command of the workspace is in its git; `gitDone` lets the next one in. */
	gitTurn(): Promise<Reply<void>>;
	gitDone(): Promise<void>;
	/** Settles when the command is to stop, with why. */
	stopped(): Promise<Stop>;
}
