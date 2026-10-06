import type { Context } from "@earendil-works/chord";
import { BACKGROUND_CONTEXT, withCancel } from "@earendil-works/chord/context";
import { ExecutionError, FileError, type Result, type TextLineReader } from "@earendil-works/pi-durable/env";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import type { Context as ModelContext, Models } from "@earendil-works/pi-ai";
import {
	type CallFrame,
	decode,
	ENV_METHODS,
	type EnvMethod,
	encode,
	type FromRunner,
	type ModelFrame,
	type NotesFrame,
	type ReaderHandle,
	type ResultFrame,
	type ToRunner,
	type WireError,
} from "../src/runner/protocol.ts";
import { resolve as resolvePath } from "node:path";
import { type AccessControl, scrubbedEnv } from "./access.ts";

/** Streamed shell output is coalesced into one frame per call at most this often. */
const OUTPUT_FLUSH_MS = 50;
const MAX_CACHED_ENVS = 64;

const envs = new Map<string, NodeExecutionEnv>();

let runtime: Promise<Models> | undefined;

/**
 * pi's own model runtime: the same auth.json, models.json, and token refresh (with its file locking) as the `pi` CLI,
 * so relayed subscription logins never leave this machine and never race the CLI's refreshes. Loaded on first use.
 */
export function modelRuntime(): Promise<Models> {
	runtime ??= import("@earendil-works/pi-coding-agent").then(({ ModelRuntime }) => ModelRuntime.create());
	return runtime;
}

/**
 * The `provider/modelId` pairs this runner can relay. A provider counts only if its credential actually resolves
 * (an expired OAuth login is refreshed here, and one that cannot be refreshed is left out), so the cloud never routes
 * to a model that is certain to fail.
 */
export async function relayableModels(
	providers: readonly string[],
	log: (message: string) => void,
): Promise<string[]> {
	const models = await modelRuntime();
	const relayable = await Promise.all(
		providers.map(async (provider) => {
			try {
				if ((await models.getAuth(provider)) === undefined) {
					log(`not relaying ${provider}: no credential configured in pi`);
					return [];
				}
				return await models.getAvailable(provider);
			} catch (error) {
				log(`not relaying ${provider}: ${(error instanceof Error ? error.message : String(error)).split("\n")[0]}`);
				return [];
			}
		}),
	);
	return relayable.flat().map((model) => `${model.provider}/${model.id}`);
}

/** File methods by the access they need on their path arguments (`renameFile`: both). Others take no path. */
const READS = new Set<string>(["readTextFile", "readTextLines", "readBinaryFile", "openTextLineReader", "fileInfo", "listDir", "canonicalPath", "exists"]);
const WRITES = new Set<string>(["writeFile", "appendFile", "truncateFile", "flushFile", "createDir", "remove", "renameFile"]);

/**
 * One NodeExecutionEnv per cwd, shared by every connection; the least recently used is dropped past the cap. Commands
 * run through the sandboxed shell, without credential-like environment variables.
 */
function envFor(cwd: string, access: AccessControl): NodeExecutionEnv {
	const key = `${access.shellPath}\0${cwd}`;
	let env = envs.get(key);
	if (env !== undefined) {
		envs.delete(key);
	} else {
		env = new NodeExecutionEnv({ cwd, shellPath: access.shellPath, shellEnv: scrubbedEnv(process.env) as NodeJS.ProcessEnv });
		if (envs.size >= MAX_CACHED_ENVS) envs.delete(envs.keys().next().value!);
	}
	envs.set(key, env);
	return env;
}

function toWireError(error: unknown): WireError | undefined {
	if (error instanceof FileError) return { kind: "file", code: error.code, message: error.message, path: error.path };
	if (error instanceof ExecutionError) {
		return { kind: "exec", code: error.code, message: error.message, spillPath: error.spillPath };
	}
	return undefined;
}

function execError(id: number, code: string, message: string): ResultFrame {
	return { type: "result", id, ok: false, error: { kind: "exec", code, message } };
}

function toResultFrame(id: number, result: Result<unknown, unknown>): ResultFrame {
	if (result.ok) return { type: "result", id, ok: true, value: encode(result.value) };
	const error = toWireError(result.error);
	return error ? { type: "result", id, ok: false, error } : { type: "result", id, thrown: String(result.error) };
}

/** What the notes sync needs from calls: wait for a sync before one, and hear about possible changes after. */
export type RunnerHooks = { readonly beforeCall?: () => Promise<void>; readonly afterChange?: () => void };

/** Serves one connection's calls. Create a new one per connection and `close()` it when the socket closes. */
export class RunnerServer {
	private readonly send: (frame: FromRunner) => void;
	private readonly inflight = new Map<number, (reason: string) => void>();
	private readonly readers = new Map<number, TextLineReader>();
	private nextReader = 1;
	private closed = false;

	private readonly access: AccessControl;
	private readonly hooks: RunnerHooks;

	constructor(send: (frame: FromRunner) => void, access: AccessControl, hooks: RunnerHooks = {}) {
		this.send = send;
		this.access = access;
		this.hooks = hooks;
	}

	async handle(frame: Exclude<ToRunner, NotesFrame>): Promise<void> {
		if (frame.type === "cancel") {
			this.inflight.get(frame.id)?.("cancelled by the agent");
			return;
		}
		const { context, cancel } = withCancel(BACKGROUND_CONTEXT);
		this.inflight.set(frame.id, cancel);
		try {
			if (frame.type === "model") {
				this.reply(await this.model(frame, context));
				return;
			}
			// A notes sync in progress finishes first, so the call sees the pulled notes.
			await this.hooks.beforeCall?.();
			this.reply(await this.dispatch(frame, context));
			if (frame.method === "exec" || WRITES.has(frame.method)) this.hooks.afterChange?.();
		} catch (error) {
			this.reply({ type: "result", id: frame.id, thrown: error instanceof Error ? error.message : String(error) });
		} finally {
			this.inflight.delete(frame.id);
		}
	}

	/** Cancel every in-flight call (their results are no longer wanted) and close open readers. */
	close(): void {
		this.closed = true;
		for (const cancel of this.inflight.values()) cancel("runner connection closed");
		this.inflight.clear();
		for (const reader of this.readers.values()) void reader.close(BACKGROUND_CONTEXT);
		this.readers.clear();
	}

	private reply(frame: FromRunner): void {
		if (!this.closed) this.send(frame);
	}

	private async dispatch(frame: CallFrame, context: Context): Promise<ResultFrame> {
		// Arrays cross the wire with `undefined` encoded as null; methods expect undefined for omitted options.
		const args = (decode(frame.args) as unknown[]).map((arg) => (arg === null ? undefined : arg));

		if (frame.method === "reader.readLine" || frame.method === "reader.close") {
			const handle = (args[0] as ReaderHandle).$reader;
			const reader = this.readers.get(handle);
			if (reader === undefined) return { type: "result", id: frame.id, thrown: `unknown reader ${handle}` };
			if (frame.method === "reader.close") {
				this.readers.delete(handle);
				await reader.close(context);
				return { type: "result", id: frame.id, ok: true, value: null };
			}
			return toResultFrame(frame.id, await reader.readLine(context));
		}

		if (!(ENV_METHODS as readonly string[]).includes(frame.method)) {
			return { type: "result", id: frame.id, thrown: `unknown method ${frame.method}` };
		}
		const env = envFor(frame.cwd, this.access);
		const method = frame.method as EnvMethod;

		if (method === "exec") {
			if (process.platform !== "darwin" && this.access.policy().shell !== "container") {
				return execError(frame.id, "shell_unavailable", "Shell commands need the macOS sandbox; this runner is not on macOS.");
			}
			// The command may name its own working directory, resolved against the environment's.
			const options = args[1] as { cwd?: string } | undefined;
			const where = options?.cwd ? resolvePath(frame.cwd, options.cwd) : frame.cwd;
			const denied = this.access.check(where, "read");
			if (denied !== undefined) return execError(frame.id, "spawn_error", `Cannot run commands here: ${denied}`);
			return this.exec(frame.id, env, args, context);
		}

		if (READS.has(method) || WRITES.has(method)) {
			const mode = WRITES.has(method) ? "write" : "read";
			for (const path of method === "renameFile" ? args.slice(0, 2) : args.slice(0, 1)) {
				const absolute = await env.absolutePath(path as string, context);
				if (!absolute.ok) return toResultFrame(frame.id, absolute);
				const denied = this.access.check(absolute.value, mode);
				if (denied !== undefined) {
					return { type: "result", id: frame.id, ok: false, error: { kind: "file", code: "permission_denied", message: denied, path: absolute.value } };
				}
			}
		}

		if (method === "openTextLineReader") {
			const result = await env.openTextLineReader(args[0] as string, context);
			if (!result.ok) return toResultFrame(frame.id, result);
			const handle = this.nextReader++;
			this.readers.set(handle, result.value);
			return { type: "result", id: frame.id, ok: true, value: { $reader: handle } satisfies ReaderHandle };
		}

		const call = env[method] as (...params: unknown[]) => Promise<Result<unknown, unknown>>;
		return toResultFrame(frame.id, await call.call(env, ...args, context));
	}

	/** Stream one model request; deltas go out without `partial`, everything else whole. */
	private async model(frame: ModelFrame, context: Context): Promise<ResultFrame> {
		const models = await modelRuntime();
		const model = models.getModel(frame.provider, frame.modelId);
		if (model === undefined) return { type: "result", id: frame.id, thrown: `unknown model ${frame.provider}/${frame.modelId}` };
		const options = decode(frame.options) as Record<string, unknown>;
		const messages = decode(frame.messages) as ModelContext["messages"];
		const stream = models.streamSimple(model, { messages }, { ...options, signal: context.abortSignal });
		for await (const event of stream) {
			const wire: Record<string, unknown> = { ...event };
			if (event.type.endsWith("_delta")) delete wire.partial;
			this.reply({ type: "model-event", id: frame.id, event: encode(wire) as Record<string, unknown> });
		}
		return { type: "result", id: frame.id, ok: true, value: null };
	}

	private async exec(id: number, env: NodeExecutionEnv, args: unknown[], context: Context): Promise<ResultFrame> {
		const [command, rawOptions] = args as [string, (Record<string, unknown> & { streamOutput?: boolean }) | undefined];
		const { streamOutput, ...options } = rawOptions ?? {};
		let buffer = "";
		let timer: ReturnType<typeof setTimeout> | undefined;
		const flush = () => {
			timer = undefined;
			if (buffer === "") return;
			const text = buffer;
			buffer = "";
			this.reply({ type: "output", id, text });
		};
		const onOutput = streamOutput
			? (text: string) => {
					buffer += text;
					timer ??= setTimeout(flush, OUTPUT_FLUSH_MS);
				}
			: undefined;
		try {
			return toResultFrame(id, await env.exec(command, { ...options, onOutput }, context));
		} finally {
			if (timer !== undefined) clearTimeout(timer);
			flush(); // output always precedes the result
		}
	}
}
