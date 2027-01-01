import type { Context } from "@earendil-works/chord/context";
import { BACKGROUND_CONTEXT, withCancel } from "@earendil-works/chord/context";
import type { Result, ShellOutputInfo } from "@earendil-works/pi-durable/env";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import type { Context as ModelContext, Models } from "@earendil-works/pi-ai";
import {
	type AccessGrantFrame,
	type CallFrame,
	decode,
	ENV_METHODS,
	encode,
	READER_METHODS,
	GIT_RUN_ENV,
	RESTARTING,
	RUNNER_METHODS,
	type FromRunner,
	type ModelFrame,
	type CheckFrame,
	type ClaudeCodeState,
	type NotesFrame,
	type NotesKeepFrame,
	type ResetSessionsFrame,
	type SkillsSyncFrame,
	type InstructionsSetFrame,
	type WorkspaceSyncAnswer,
	type OutputFrame,
	type ReaderHandle,
	type RelayAccounts,
	type ReaderMethod,
	type ResultFrame,
	type SignIn,
	type SignInReports,
	type ToRunner,
} from "../src/runner/protocol.ts";
import { createHash } from "node:crypto";
import { resolve as resolvePath } from "node:path";
import { type AccessControl, canonical, scrubbedEnv } from "./access.ts";
import { type ConfinedFiles, confinedFiles, type FileHelper } from "./confined-files.ts";
import { openedFolderEnv } from "./git-proxy.ts";
import { callArgs, toResultFrame } from "./results.ts";

/** Streamed shell output is coalesced into one frame per call at most this often. */
const OUTPUT_FLUSH_MS = 50;
const MAX_CACHED_ENVS = 64;

const envs = new Map<string, NodeExecutionEnv>();
/** Variables added to every command's environment (the git settings that route GitHub through the runner). */
let shellExtras: Record<string, string> = {};
/** The same for a command that carries its run's git key (`GIT_RUN_ENV`): the git settings with that key's header. */
let runExtras: ((run: string) => Record<string, string>) | undefined;

/** Set the variables added to every command's environment; commands started afterwards get them. */
export function setShellEnv(extras: Record<string, string>, forRun?: (run: string) => Record<string, string>): void {
	shellExtras = extras;
	runExtras = forRun;
	envs.clear();
}

let runtime: Promise<Models> | undefined;

/**
 * pi's own model runtime: the same auth.json, models.json, and token refresh (with its file locking) as the `pi` CLI,
 * so relayed subscription logins never leave this machine and never race the CLI's refreshes. Loaded on first use.
 * The two `register` calls are for a release (scripts/build-pt.ts): pi-ai loads its OAuth flows and Bedrock by a computed
 * path, which a bundle cannot hold, unless given these loaders.
 */
export function modelRuntime(): Promise<Models> {
	runtime ??= Promise.all([import("@earendil-works/pi-coding-agent"), import("@earendil-works/pi-ai/lazy-oauth"), import("@earendil-works/pi-ai/lazy-bedrock-provider")]).then(([{ ModelRuntime }, oauth, bedrock]) => {
		oauth.registerLazyOAuthFlows();
		bedrock.registerLazyBedrockProvider();
		return ModelRuntime.create();
	});
	return runtime;
}

/**
 * What the relay can offer now: the models, and each provider's sign-in (why the others are left out). `unsure` holds
 * the providers whose check failed for a passing reason (a timeout, the network, pi's auth file locked), by why: their
 * sign-in is not known from this check, so they are in neither `models` nor `signIns`, and RelayWatch keeps what it
 * last knew of them (`unknown`, if nothing since it started). It is never sent.
 */
export type RelayStatus = {
	readonly models: readonly string[];
	readonly signIns: SignInReports;
	readonly unsure?: Readonly<Record<string, string>>;
	/** Account tags of the providers signed in with an account that names itself (`accountTag`), by provider id. */
	readonly accounts?: RelayAccounts;
	/** Claude Code's state on this machine (runner/claude-code.ts); absent when the check couldn't tell. */
	readonly claudeCode?: ClaudeCodeState;
};

/** The JWT claim a ChatGPT login's access token names its account under (pi-ai's openai-codex OAuth reads the same). */
const CHATGPT_AUTH_CLAIM = "https://api.openai.com/auth";

/**
 * An opaque tag of the account a provider's credential belongs to, for the hello's `relayAccounts`: a hash of the
 * provider and the account id a ChatGPT login's token names (its `chatgpt_account_id`), never the id or the token
 * itself. Undefined for a credential that names no account (an API key): such a machine is never counted as on the
 * same account as another.
 */
export function accountTag(provider: string, apiKey: string | undefined): string | undefined {
	const payload = apiKey?.split(".")[1];
	if (payload === undefined) return undefined;
	let account: unknown;
	try {
		const claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as Record<string, unknown>;
		account = (claims[CHATGPT_AUTH_CLAIM] as { chatgpt_account_id?: unknown } | undefined)?.chatgpt_account_id;
	} catch {
		return undefined;
	}
	if (typeof account !== "string" || account === "") return undefined;
	return createHash("sha256").update(`pi-term relay account\0${provider}\0${account}`).digest("base64url").slice(0, 16);
}

/**
 * The `provider/modelId` pairs this runner can relay, and each provider's sign-in. A provider counts only if its
 * credential actually resolves (an expired OAuth login is refreshed here, and one the provider refuses is left out, as
 * `failing`), so the cloud never routes to a model that is certain to fail.
 */
export async function relayStatus(
	providers: readonly string[],
	log: (message: string) => void,
	runtime?: Pick<Models, "getAuth" | "getAvailable">,
): Promise<RelayStatus> {
	const models = runtime ?? (await modelRuntime());
	const signIns: Record<string, SignIn> = {};
	const unsure: Record<string, string> = {};
	const accounts: Record<string, string> = {};
	const relayable = await Promise.all(
		providers.map(async (provider) => {
			try {
				const auth = await models.getAuth(provider);
				if (auth === undefined) {
					log(`not relaying ${provider}: no credential configured in pi`);
					signIns[provider] = { state: "signed-out" };
					return [];
				}
				const available = await models.getAvailable(provider);
				signIns[provider] = { state: "ok" };
				const tag = accountTag(provider, auth.auth?.apiKey);
				if (tag !== undefined) accounts[provider] = tag;
				return available;
			} catch (error) {
				const check = signInCheck(error);
				if (check.passing) {
					log(`could not check ${provider}'s sign-in for now: ${check.reason}`);
					unsure[provider] = check.reason;
				} else {
					log(`not relaying ${provider}: ${check.reason}`);
					signIns[provider] = { state: "failing", reason: check.reason };
				}
				return [];
			}
		}),
	);
	return {
		models: relayable.flat().map((model) => `${model.provider}/${model.id}`),
		signIns,
		...(Object.keys(unsure).length > 0 && { unsure }),
		accounts,
	};
}

/** HTTP statuses that refuse the saved login itself: signing in again is the fix. 408 and 429 are only "not now". */
const REFUSED = new Set([400, 401, 403]);

/**
 * What a failed sign-in check means, in a few fixed words: never the error's own text, which can hold an OAuth
 * response body and with it a token. `passing` is a failure that says nothing about the login (a timeout, the
 * network, a busy auth file, the provider's server erring): the check is tried again, and the login kept as it was.
 * Anything not known to be a refusal counts as passing, so a provider is hidden only when it certainly can't answer.
 */
export function signInCheck(error: unknown): { readonly passing: boolean; readonly reason: string } {
	// The error and its causes: pi wraps the provider's error ("OAuth refresh failed for openai: …").
	const chain: unknown[] = [];
	for (let each: unknown = error; each !== undefined && each !== null && chain.length < 8; each = (each as { cause?: unknown }).cause) chain.push(each);
	const names = chain.map((each) => (each instanceof Error ? each.name : ""));
	const text = chain.map((each) => (each instanceof Error ? each.message : String(each))).join("\n");
	const status = Number(/\((\d{3})\)|\bstatus:? (\d{3})\b|\bHTTP (\d{3})\b/i.exec(text)?.slice(1).find(Boolean) ?? 0);
	const grant = /\binvalid_grant\b/.test(text) ? " invalid_grant" : /\binvalid_client\b/.test(text) ? " invalid_client" : "";
	if (REFUSED.has(status)) return { passing: false, reason: `the provider refused the saved sign-in (HTTP ${status}${grant})` };
	if (status >= 400) return { passing: true, reason: `the provider's server answered HTTP ${status}` };
	if (grant) return { passing: false, reason: `the provider refused the saved sign-in (${grant.trim()})` };
	if (names.some((name) => name === "TimeoutError" || name === "AbortError") || /\btimed? ?out\b|\baborted\b/i.test(text)) return { passing: true, reason: "the sign-in check timed out" };
	if (/Credential store modify failed|ELOCKED|lock file|EBUSY/i.test(text)) return { passing: true, reason: "pi's auth file was busy" };
	if (/reconnect|issued client ID|requires a device ID|auth derivation failed|extract accountId/i.test(text)) return { passing: false, reason: "the saved sign-in can't be used; sign in again" };
	if (/fetch failed|network|socket|ECONN|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH/i.test(text)) return { passing: true, reason: "the provider couldn't be reached" };
	return { passing: true, reason: "the sign-in check failed" };
}

/** File methods by the access they need on their path arguments (`renameFile`: both). Others take no path. */
const READS = new Set<string>(["readTextFile", "readTextLines", "readBinaryFile", "openTextLineReader", "openBinaryReader", "openDirReader", "fileInfo", "listDir", "canonicalPath", "exists", "uploadFile", "readRange"]);
const WRITES = new Set<string>(["writeFile", "appendFile", "truncateFile", "flushFile", "createDir", "remove", "renameFile"]);
/** Methods that move or delete their path, and with it anything inside. */
const MOVES = new Set<string>(["remove", "renameFile"]);
/** Methods that open a reader, kept by the helper that opened it and served by the reader methods. */
const OPENS = new Set<string>(["openTextLineReader", "openBinaryReader", "openDirReader"]);
/** Methods that compute nothing from the disk, served here; every other file method runs in the confined helper. */
const PURE = new Set<string>(["absolutePath", "joinPath"]);

/** A temp name part: plain characters, so it cannot reach outside the temp folder (no `/`, and never `.` or `..`). */
function tempPart(part: unknown, allowEmpty: boolean): boolean {
	if (part === undefined) return true;
	return typeof part === "string" && /^[A-Za-z0-9._-]{0,64}$/.test(part) && !/^\.+$/.test(part) && (allowEmpty || part !== "");
}

/** The commands' own PATH, where the runner's must leave out folders they can write (cloud/entrypoint.sh). */
function commandPath(): { PATH?: string } {
	const path = process.env.PI_TERM_COMMAND_PATH;
	return path ? { PATH: path } : {};
}

/**
 * One NodeExecutionEnv per cwd, shared by every connection; the least recently used is dropped past the cap. Commands
 * run through the sandboxed shell, without credential-like environment variables, plus `setShellEnv`'s.
 */
function envFor(cwd: string, access: AccessControl): NodeExecutionEnv {
	const key = `${access.shellPath}\0${cwd}`;
	let env = envs.get(key);
	if (env !== undefined) {
		envs.delete(key);
	} else {
		env = new NodeExecutionEnv({ cwd, shellPath: access.shellPath, shellEnv: { ...scrubbedEnv(process.env), ...commandPath(), ...shellExtras } as NodeJS.ProcessEnv });
		if (envs.size >= MAX_CACHED_ENVS) envs.delete(envs.keys().next().value!);
	}
	envs.set(key, env);
	return env;
}

const isReaderCall = (method: string) => (READER_METHODS as readonly string[]).includes(method);

/** Each in the form its caller shows: a model request goes on to the next machine or to the cloud. */
function refusal(frame: CallFrame | ModelFrame): ResultFrame {
	const why = `this machine's runner is ${RESTARTING}. Try again in a minute`;
	const message = `Not run: ${why}.`;
	if (frame.type === "model") return { type: "result", id: frame.id, thrown: why };
	if (frame.method === "exec") return execError(frame.id, "shell_unavailable", message);
	return { type: "result", id: frame.id, ok: false, error: { kind: "file", code: "unknown", message } };
}

function execError(id: number, code: string, message: string): ResultFrame {
	return { type: "result", id, ok: false, error: { kind: "exec", code, message } };
}

/** What the notes sync needs from calls: wait for a sync before one, and hear about possible changes after. */
export type RunnerHooks = {
	readonly beforeCall?: () => Promise<void>;
	readonly afterChange?: () => void;
	/** Whether new work is refused, as the runner is about to be restarted. */
	readonly draining?: () => boolean;
};

/** Serves one connection's calls. Create a new one per connection and `close()` it when the socket closes. */
/**
 * The command as the confined shell runs it. Every command goes through the access wrapper (runner/access.ts: the
 * sandbox on a Mac, the agent's user on the cloud machine, the access config's variables), and NodeExecutionEnv gives
 * the wrapper only a string: a list it would start itself, outside all of that. So a program and its arguments become
 * one `exec` of them, each quoted: the shell parses nothing of theirs, and the program runs confined in its place.
 * Undefined for anything else (an empty list, a member that is not a string).
 */
export function shellCommandOf(command: unknown): string | undefined {
	if (typeof command === "string") return command;
	if (!Array.isArray(command) || command.length === 0 || !command.every((word) => typeof word === "string")) return undefined;
	return `exec -- ${command.map((word: string) => `'${word.replaceAll("'", `'\\''`)}'`).join(" ")}`;
}

export class RunnerServer {
	private readonly send: (frame: FromRunner) => void;
	private readonly inflight = new Map<number, { readonly cancel: (reason: string) => void; readonly what: string; readonly since: number }>();
	/** This connection's readers (line, binary, directory), each open in a file helper under the helper's own handle. */
	private readonly readers = new Map<number, { helper: FileHelper; handle: ReaderHandle }>();
	private nextReader = 1;
	private closed = false;

	private readonly access: AccessControl;
	private readonly files: ConfinedFiles;
	private readonly hooks: RunnerHooks;

	constructor(send: (frame: FromRunner) => void, access: AccessControl, hooks: RunnerHooks = {}) {
		this.send = send;
		this.access = access;
		this.files = confinedFiles(access);
		this.hooks = hooks;
	}

	async handle(frame: Exclude<ToRunner, NotesFrame | NotesKeepFrame | ResetSessionsFrame | CheckFrame | AccessGrantFrame | SkillsSyncFrame | InstructionsSetFrame | WorkspaceSyncAnswer>): Promise<void> {
		if (frame.type === "cancel") {
			this.inflight.get(frame.id)?.cancel("cancelled by the agent");
			return;
		}
		// What is read from a reader that is open is no new work.
		if (this.hooks.draining?.() && !(frame.type === "call" && isReaderCall(frame.method))) return this.reply(refusal(frame));
		const { context, cancel } = withCancel(BACKGROUND_CONTEXT);
		this.inflight.set(frame.id, { cancel, what: frame.type === "model" ? "a model's answer" : frame.method === "exec" ? "a command" : "a file call", since: Date.now() });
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

	/** What still runs, for who wants to restart the runner. */
	busy(): string[] {
		const running = [...this.inflight.values()].map(({ what, since }) => {
			const minutes = Math.floor((Date.now() - since) / 60_000);
			return minutes === 0 ? what : `${what} (${minutes} min)`;
		});
		return this.readers.size === 0 ? running : [...running, "a file being read"];
	}

	/** Cancel every in-flight call (their results are no longer wanted) and close open readers. */
	close(): void {
		this.closed = true;
		for (const { cancel } of this.inflight.values()) cancel("runner connection closed");
		this.inflight.clear();
		for (const { helper, handle } of this.readers.values()) {
			void helper.call("reader.close", "/", encode([handle]) as unknown[], BACKGROUND_CONTEXT).finally(() => {
				helper.readers--;
				helper.idle();
			});
		}
		this.readers.clear();
	}

	private reply(frame: FromRunner): void {
		if (!this.closed) this.send(frame);
	}

	private async dispatch(frame: CallFrame, context: Context): Promise<ResultFrame> {
		const args = callArgs(decode(frame.args));
		const denied = (message: string, path?: string): ResultFrame => ({
			type: "result",
			id: frame.id,
			ok: false,
			error: { kind: "file", code: "permission_denied", message, path },
		});

		if (isReaderCall(frame.method)) {
			const handle = (args[0] as ReaderHandle).$reader;
			const reader = this.readers.get(handle);
			if (reader === undefined) return { type: "result", id: frame.id, thrown: `unknown reader ${handle}` };
			if (frame.method === "reader.close") this.readers.delete(handle);
			// The reader's own arguments follow its handle, which goes to the helper as the helper's.
			const result = await reader.helper.call(frame.method as ReaderMethod, "/", encode([reader.handle, ...args.slice(1)]) as unknown[], context);
			if (frame.method === "reader.close") {
				reader.helper.readers--;
				reader.helper.idle();
			}
			return { ...result, id: frame.id };
		}

		if (!(ENV_METHODS as readonly string[]).includes(frame.method) && !(RUNNER_METHODS as readonly string[]).includes(frame.method)) {
			return { type: "result", id: frame.id, thrown: `unknown method ${frame.method}` };
		}
		const env = envFor(frame.cwd, this.access);
		const method = frame.method;

		if (method === "exec") {
			const unavailable = this.access.sandboxUnavailable();
			if (unavailable !== undefined) return execError(frame.id, "shell_unavailable", `shell unavailable on this machine: ${unavailable}`);
			// The command may name its own working directory, resolved against the environment's.
			const options = args[1] as { cwd?: string } | undefined;
			const where = options?.cwd ? resolvePath(frame.cwd, options.cwd) : frame.cwd;
			// Repos made since the last command are guarded in this one.
			this.access.guard();
			const refused = this.access.check(where, "read");
			if (refused !== undefined) return execError(frame.id, "spawn_error", `Cannot run commands here: ${refused}`);
			const unsettled = this.access.unsettled();
			if (unsettled !== undefined) return execError(frame.id, "spawn_error", `Cannot run commands now: ${unsettled}`);
			return this.exec(frame.id, env, args, context, where);
		}
		if (PURE.has(method)) {
			const call = env[method as "absolutePath" | "joinPath"] as (...params: unknown[]) => Promise<Result<unknown, unknown>>;
			return toResultFrame(frame.id, await call.call(env, ...args, context));
		}

		if (READS.has(method) || WRITES.has(method)) {
			const mode = WRITES.has(method) ? "write" : "read";
			for (const path of method === "renameFile" ? args.slice(0, 2) : args.slice(0, 1)) {
				const absolute = await env.absolutePath(path as string, context);
				if (!absolute.ok) return toResultFrame(frame.id, absolute);
				const refused = this.access.check(absolute.value, mode);
				if (refused !== undefined) return denied(refused, absolute.value);
				const inside = MOVES.has(method) ? this.access.protectedInside(absolute.value) : undefined;
				if (inside !== undefined) {
					const why = inside === canonical(absolute.value) ? "is granted by itself" : `holds ${inside}, which is protected or granted by itself`;
					return denied(`${absolute.value} ${why}, so it cannot be moved or deleted`, absolute.value);
				}
			}
		}
		if (method === "createTempDir" && !tempPart(args[0], false)) {
			return denied("a temp folder prefix must be a plain name (letters, digits, '.', '_', '-')");
		}
		if (method === "createTempFile") {
			const options = args[0] as { prefix?: unknown; suffix?: unknown } | undefined;
			if (!tempPart(options?.prefix, true) || !tempPart(options?.suffix, true)) {
				return denied("a temp file prefix and suffix must be plain names (letters, digits, '.', '_', '-')");
			}
		}

		// The checks above give the reasons; the confined helper makes the kernel hold the same line.
		const helper = this.files.helper();
		const result = { ...(await helper.call(method, frame.cwd, frame.args, context)), id: frame.id };
		if (OPENS.has(method) && "ok" in result && result.ok) {
			const handle = this.nextReader++;
			this.readers.set(handle, { helper, handle: result.value as ReaderHandle });
			helper.readers++;
			return { type: "result", id: frame.id, ok: true, value: { $reader: handle } satisfies ReaderHandle };
		}
		return result;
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

	private async exec(id: number, env: NodeExecutionEnv, args: unknown[], context: Context, where: string): Promise<ResultFrame> {
		const [given, rawOptions] = args as [unknown, (Record<string, unknown> & { streamOutput?: boolean; env?: Record<string, string> }) | undefined];
		const command = shellCommandOf(given);
		if (command === undefined) return execError(id, "spawn_error", "A command is a string, or a program and its arguments as a list of strings.");
		const { streamOutput, ...options } = rawOptions ?? {};
		// The run's git key becomes git's settings for this command, over the shared ones; never a variable of its own.
		const { [GIT_RUN_ENV]: run, ...own } = options.env ?? {};
		const git = typeof run === "string" ? runExtras?.(run) : undefined;
		if (this.access.inOpened(where)) options.env = { ...own, ...openedFolderEnv(git ?? shellExtras) };
		else if (run !== undefined) options.env = { ...own, ...git };
		let buffer = "";
		let stream: ShellOutputInfo["stream"] = "stdout";
		/** What the environment left out before the buffered text (`window`): a frame says it before its text. */
		let skipped: ShellOutputInfo["skipped"];
		let timer: ReturnType<typeof setTimeout> | undefined;
		const flush = () => {
			if (timer !== undefined) clearTimeout(timer);
			timer = undefined;
			if (buffer === "" && skipped === undefined) return;
			const frame: OutputFrame = { type: "output", id, text: buffer, stream, ...(skipped === undefined ? {} : { skipped }) };
			buffer = "";
			skipped = undefined;
			this.reply(frame);
		};
		const onOutput = streamOutput
			? (text: string, _context: Context, info: ShellOutputInfo) => {
					// An omission sits between the text buffered so far and this chunk: it starts a frame of its own.
					if (info.skipped !== undefined) {
						flush();
						skipped = info.skipped;
					}
					buffer += text;
					stream = info.stream;
					timer ??= setTimeout(flush, OUTPUT_FLUSH_MS);
				}
			: undefined;
		const ended = this.access.commandStarted(where);
		try {
			return toResultFrame(id, await env.exec(command, { ...options, onOutput }, context));
		} finally {
			for (const path of ended()) onOutput?.(`\nPiTerm: the git repo in ${path} has settings or hooks that would run something from the user's own git. If this command made it, remove them or the repo.\n`, context, { stream: "stderr" } as ShellOutputInfo);
			flush(); // output always precedes the result
		}
	}
}
