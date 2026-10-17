import { RpcTarget } from "cloudflare:workers";

/**
 * A codemode script's run in a Dynamic Worker (Worker Loader): a fresh isolate with no bindings and no network, whose
 * only way out is the bridge it is handed, so every tool call comes back here to run with the agent's own checks.
 */

/** What the script's isolate sends back: its return value and console lines, or the error that ended it. */
export type ScriptResult = { readonly ok: true; readonly value?: string; readonly logs: string[] } | { readonly ok: false; readonly error: string; readonly logs: string[] };

/** Console output a script keeps at most (characters); more is cut, and the script is told. */
export const LOG_CHARS = 60_000;

/** The isolate's CPU time per run: glue code and filtering need little, a runaway loop is stopped. */
export const CPU_MS = 2_000;

const COMPATIBILITY_DATE = "2026-08-15";

/** The script's tool calls, answered by the Durable Object. */
export class ToolBridge extends RpcTarget {
	constructor(private readonly handler: (name: string, argsJson: string) => Promise<string>) {
		super();
	}

	/** A failure comes back as a value, thrown again inside the script: thrown across RPC, the runtime logs it as uncaught. */
	async call(name: string, argsJson: string): Promise<{ text: string } | { error: string }> {
		try {
			return { text: await this.handler(name, argsJson) };
		} catch (error) {
			return { error: error instanceof Error ? error.message : String(error) };
		}
	}
}

/**
 * The isolate's module: the script as the body of an async function, with `tools.<name>(args)` calling back over the
 * bridge and `console` collecting lines. Arguments and results cross as JSON text.
 */
function moduleText(code: string, line: number): string {
	const lineCount = code.split("\n").length;
	return `import { WorkerEntrypoint } from "cloudflare:workers";
// A stack names lines of this module: keep the frames in the script, counted from its first line, and drop the rest.
const lines = (text) => text.split("\\n").flatMap((frame) => {
	if (!/^\\s+at /.test(frame)) return [frame];
	const at = /script\\.js:(\\d+)/.exec(frame);
	const line = at === null ? 0 : Number(at[1]) - ${line - 1};
	return line >= 1 && line <= ${lineCount} ? [frame.replace(/script\\.js:\\d+/, "line " + line)] : [];
}).join("\\n");
const cap = (text) => text.length > ${LOG_CHARS} ? text.slice(0, ${LOG_CHARS}) + "\\n[cut at ${LOG_CHARS} characters]" : text;
const show = (value) => {
	if (typeof value === "string") return value;
	if (value instanceof Error) return lines(value.stack ?? String(value));
	try { return JSON.stringify(value, null, 2) ?? String(value); } catch { return String(value); }
};
export default class extends WorkerEntrypoint {
	async run(bridge) {
		const logs = [];
		let size = 0;
		const log = (...values) => {
			if (size > ${LOG_CHARS}) return;
			const line = values.map(show).join(" ");
			size += line.length;
			logs.push(size > ${LOG_CHARS} ? line.slice(0, line.length - (size - ${LOG_CHARS})) + "\\n[console output cut at ${LOG_CHARS} characters]" : line);
		};
		const console = { log, info: log, warn: log, error: log, debug: log };
		const tools = new Proxy({}, {
			get: (_target, name) => typeof name !== "string" || name === "then" ? undefined : async (args) => {
				const answer = await bridge.call(name, JSON.stringify(args ?? {}));
				if ("error" in answer) throw new Error(answer.error);
				return answer.text;
			},
		});
		try {
			const value = await (async () => {
${code}
			})();
			return { ok: true, value: value === undefined ? undefined : cap(show(value)), logs };
		} catch (error) {
			return { ok: false, error: cap(show(error)), logs };
		}
	}
}
`;
}

/** The module's line where the script starts. */
const SCRIPT_LINE = moduleText("\0", 0).split("\n").indexOf("\0") + 1;

export function scriptModule(code: string): string {
	return moduleText(code, SCRIPT_LINE);
}

/**
 * Run `code` in a new isolate; rejects when the isolate can't start (a syntax error) or `signal` aborts. With `fresh`
 * (a loader id never used before), the run gets an isolate of its own instead of the one identical scripts share.
 */
export async function runScript(loader: WorkerLoader, code: string, bridge: ToolBridge, signal?: AbortSignal, fresh?: string): Promise<ScriptResult> {
	signal?.throwIfAborted();
	const source = scriptModule(code);
	const settings = { compatibilityDate: COMPATIBILITY_DATE, limits: { cpuMs: CPU_MS } };
	// Identical modules share an isolate: the id is the hash of everything that makes it up.
	const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify([source, settings]))));
	signal?.throwIfAborted(); // an abort while hashing would never fire its event again
	const id = fresh ?? `codemode-${[...digest.slice(0, 16)].map((byte) => byte.toString(16).padStart(2, "0")).join("")}`;
	const worker = loader.get(id, async () => ({ ...settings, mainModule: "script.js", modules: { "script.js": source }, env: {}, globalOutbound: null }));
	const entrypoint = worker.getEntrypoint() as unknown as { run(bridge: ToolBridge): Promise<ScriptResult> };
	const run = entrypoint.run(bridge);
	if (signal === undefined) return run;
	return Promise.race([
		run,
		new Promise<never>((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason ?? new Error("aborted")), { once: true })),
	]);
}
