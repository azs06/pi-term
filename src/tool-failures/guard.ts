import type { Context } from "@earendil-works/chord/context";
import type { Message } from "@earendil-works/pi-ai";
import { type ConversationId, defineExtension, type EntryRecord, GenerationTask, type HookApi, hook, type ToolDiagnostic, type ToolExecutionResult, type ToolHookCall, ToolTask } from "@earendil-works/pi-durable";
import { continueEmptyReply, guardEmptyReply } from "../empty-reply.ts";
import { simpleCommands } from "../approvals/shell.ts";
import { TASK_CHECK_PREFIX } from "../contracts/contracts.ts";
import type { ToolLedger } from "../usage/tools.ts";
import { type FailureKind, failureKind, failureText, outputText, type ResultLike } from "./kinds.ts";

/**
 * Tells the model when it is repeating itself: a call that fails the way one before it did gets a line saying how many
 * times that is, and to change the approach or tell the user. Advice on the result, never a refusal, since some
 * retries are right; and only ever added to the new result, so the cached prompt before it stays as it was.
 *
 * Nothing is kept for it. Each failure reads the chat's own recent history back, newest first, which outlives a
 * restart and is never out of step with what the model saw. The count starts again at whatever changes the
 * situation: a message from the user (or anyone else), a move to another machine, the same thing working, an hour.
 */

/** Failures further apart than this are not one attempt going round in circles. */
export const REPEAT_WINDOW_MS = 60 * 60_000;
/** From this many on, the line says to stop. */
export const STOP_AT = 4;
/** History read for one failure: a round is two entries or more, so this covers the last few dozen calls. */
const PAGE = 25;
const MAX_PAGES = 4;

type Args = Readonly<Record<string, unknown>>;
export type PastCall = { readonly name: string; readonly args: Args; readonly result: ResultLike };

/** Tools that run on the chat's machine: with it unreachable they all fail alike, whatever they were asked. */
const MACHINE = new Set(["read", "write", "edit", "bash", "powershell", "screenshot", "view_image", "watch_video"]);
/** Each call is its own piece of work (a command, a script), so only the very same one is a repeat. */
const EXACT = new Set(["bash", "powershell", "codemode"]);
/** They change where, or whether, the chat's tools run. */
const MOVES = new Set(["use_machine", "stay_on_cloud", "cloud_machine"]);
/** Work after which a command is worth running again. */
const CHANGES = new Set(["edit", "write", "claude_code"]);
/** What a call says or how much it asks for, not what it is aimed at: changing only these is still the same attempt. */
const CONTENT = new Set(["edits", "oldText", "newText", "content", "notes", "note", "text", "body", "message", "arguments", "timeout", "limit", "offset", "width", "height"]);
/** A longer string is content too, whatever it is called. */
const MAX_TARGET_CHARS = 200;

const sorted = (args: Args, keep: (key: string, value: unknown) => boolean) =>
	JSON.stringify(
		Object.keys(args)
			.filter((key) => keep(key, args[key]))
			.sort()
			.map((key) => [key, args[key]]),
	);
const wholeCall = (name: string, args: Args) => (typeof args.command === "string" && EXACT.has(name) ? args.command.trim() : sorted(args, () => true));
/** What the call is aimed at: the file, the server and its tool, the action. */
const target = (name: string, args: Args) =>
	EXACT.has(name) ? wholeCall(name, args) : sorted(args, (key, value) => !CONTENT.has(key) && !(typeof value === "string" && value.length > MAX_TARGET_CHARS));

/** An error with what differs from one time to the next taken out: times, ids, numbers, temporary paths. */
function fingerprint(name: string, result: ResultLike): string {
	// A command's error is its output; "exited with code 1" says nothing. Its end, as that is what is kept of a long one.
	const text = EXACT.has(name) ? `${outputText(result).slice(-2000)}\n${failureText(result)}` : failureText(result).split("\nReceived arguments:")[0]!.slice(0, 2000);
	return text
		.replace(/\u001b\[[0-9;]*m/g, "")
		.replace(/\/tmp\/[^\s'")]+/g, "/tmp/*")
		.replace(/\b[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}\b/gi, "#")
		.replace(/\b(?=[a-f]*\d)[0-9a-f]{7,}\b/gi, "#")
		.replace(/\d+/g, "#")
		.replace(/\s+/g, " ")
		.trim();
}

/** A command that waits for something is run again on purpose. */
const waits = (args: Args) => typeof args.command === "string" && /\bsleep\s+[\d.$]|\b(until|while)\s|\bgh\s+(pr\s+checks|run\s+(watch|view|list))\b/.test(args.command);

/** The ways a failed call can be the same as another: any one shared is enough. None: it is no failure to count. */
function waysOf(call: PastCall): { readonly kind: FailureKind; readonly ways: readonly string[] } | undefined {
	const kind = failureKind(call.result);
	if (kind === undefined || kind === "interrupted" || waits(call.args)) return undefined;
	const { name, args } = call;
	// No machine, or no checkout on it: the next command fails like this one, so another command is no other way.
	if (MACHINE.has(name) && (kind === "offline" || kind === "checkout")) return { kind, ways: [`machine:${kind}`] };
	const print = fingerprint(name, call.result);
	const same = `${name}:${wholeCall(name, args)}:`;
	if (EXACT.has(name)) return { kind, ways: [same + print] };
	// Looking for one thing after another isn't a repeat, though "not found" reads the same each time.
	if (kind === "not_found") return { kind, ways: [same + kind] };
	return { kind, ways: [same + kind, `${name}:${target(name, args)}:${print}`] };
}

/** Commands that only look, so that one between two others changes nothing for them. */
const LOOKS = new Set(["cd", "ls", "cat", "head", "tail", "grep", "rg", "pwd", "echo", "printf", "which", "type", "stat", "file", "wc", "date", "env", "ps", "lsof", "du", "df", "tree", "jq", "sort", "uniq", "true", "diff", "uname", "whoami"]);
const GIT_LOOKS = new Set(["status", "log", "diff", "show", "blame", "rev-parse", "ls-files", "grep", "describe"]);
export function onlyLooks(command: string): boolean {
	const line = command.replace(/\d?>&\d/g, "").replace(/[\d&]?>\s*\/dev\/null/g, "");
	// A file written, or a command inside another, which simpleCommands leaves as text.
	if (/>|`|\$\(/.test(line)) return false;
	return simpleCommands(line).every(([first, second]) => LOOKS.has(first!) || (first === "git" && GIT_LOOKS.has(second ?? "")));
}

/** Whether this earlier success means the failure now is a new one. */
function resets(past: PastCall, failed: PastCall, kind: FailureKind): boolean {
	if (MOVES.has(past.name)) return true;
	if (MACHINE.has(failed.name) && (kind === "offline" || kind === "checkout")) return MACHINE.has(past.name);
	if (past.name === failed.name && target(past.name, past.args) === target(failed.name, failed.args)) return true;
	if (!EXACT.has(failed.name)) return false;
	return CHANGES.has(past.name) || (past.name === "bash" && typeof past.args.command === "string" && !onlyLooks(past.args.command));
}

/** Where a result ran, by the machine extension's note on it (src/agent-do.ts). */
const ranOn = (result: ResultLike) => result.diagnostics?.find((diagnostic) => diagnostic.code === "machine")?.message;

/**
 * How many times in a row `failed` has now failed this way, itself included; 0 when it is no failure to count.
 * `rounds`: the calls before it, newest round first. Calls of one round run at once, none knowing how the others went,
 * so a round counts once.
 */
export function timesFailed(failed: PastCall, rounds: Iterable<readonly PastCall[]>): { readonly kind: FailureKind; readonly times: number } | undefined {
	const now = waysOf(failed);
	if (now === undefined) return undefined;
	let times = 1;
	const here = ranOn(failed.result);
	for (const round of rounds) {
		const moved = round.some((past) => {
			const there = ranOn(past.result);
			return here !== undefined && there !== undefined && here !== there;
		});
		if (moved || round.some((past) => past.result.isError !== true && resets(past, failed, now.kind))) break;
		if (round.some((past) => waysOf(past)?.ways.some((way) => now.ways.includes(way)))) times++;
	}
	return { kind: now.kind, times };
}

/** What to do instead, where the kind says. */
const INSTEAD: Partial<Record<FailureKind, string>> = {
	text_not_found: "Read those lines of the file again and copy them exactly.",
	text_not_unique: "Read the file again and include the lines around the text.",
	invalid_arguments: "Check the arguments against the tool's description or schema.",
	offline: "Another command or file fails the same way until the machine is back.",
	checkout: "Another command or file fails the same way until the cause is fixed.",
	denied: "Ask the user what they want instead.",
	timeout: "Do less in one call, or allow it more time.",
};

/** The line for the model; undefined for a first failure. */
export function repeatAdvice(kind: FailureKind, times: number): string | undefined {
	if (times < 2) return undefined;
	const lead = `This has now failed the same way ${times} times in a row.`;
	if (times >= STOP_AT) return `${lead} Stop trying it: tell the user what you were doing, what the error is, and what would unblock it.`;
	return [lead, "Don't repeat it as it is.", INSTEAD[kind], "Change the approach, or tell the user what is blocking."].filter((part) => part !== undefined).join(" ");
}

type ResultMessage = Extract<Message, { role: "toolResult" }>;

/** A stored result as the tool gave it: its content without the harness's own block, whose lines `data` keeps. */
function storedResult(entry: EntryRecord, message: ResultMessage): ResultLike {
	const diagnostics = (entry.data as { diagnostics?: readonly ToolDiagnostic[] } | undefined)?.diagnostics ?? [];
	const output = diagnostics.length > 0 && message.content.at(-1)?.type === "text" ? message.content.slice(0, -1) : message.content;
	return { isError: message.isError, output, diagnostics };
}

/** The chat's rounds before the one `callId` is in, newest first, as far back as the user's last message or the window. */
async function roundsBefore(callId: string, api: HookApi, context: Context): Promise<PastCall[][]> {
	const rounds: PastCall[][] = [];
	const oldest = api.now() - REPEAT_WINDOW_MS;
	let results = new Map<string, ResultLike>();
	let reached = false;
	let cursor: Awaited<ReturnType<HookApi["entries"]>>["next"];
	for (let page = 0; page < MAX_PAGES; page++) {
		const read = await api.entries({ order: "descending" }, PAGE, cursor, context);
		for (const entry of read.items) {
			// A summary of what came before stands in the user's voice, and is no message of theirs.
			if (entry.head !== undefined) continue;
			for (const message of entry.model ?? []) {
				if (message.role === "toolResult") {
					if (reached && message.timestamp < oldest) return rounds;
					results.set(message.toolCallId, storedResult(entry, message));
				} else if (message.role === "assistant") {
					const calls = message.content.filter((block) => block.type === "toolCall");
					if (reached) rounds.push(calls.flatMap((call) => (results.has(call.id) ? [{ name: call.name, args: call.arguments, result: results.get(call.id)! }] : [])));
					else reached = calls.some((call) => call.id === callId);
					results = new Map();
				} else if (message.role === "user" && reached && !carriesTaskOn(message.content)) return rounds;
			}
		}
		if (read.next === undefined) break;
		cursor = read.next;
	}
	return rounds;
}

/** PiTerm carrying a task on (src/contracts/) is the same turn going on: its failures still count as repeats. */
const carriesTaskOn = (content: string | readonly { type: string; text?: string }[]) => (typeof content === "string" ? content : (content[0]?.text ?? "")).startsWith(TASK_CHECK_PREFIX);

/**
 * Counts every call and failure for the Usage page, and adds the line above to a failure that repeats. Every chat with
 * tools has it, last of those that touch a result, so it reads what the others wrote.
 */
export function toolFailuresExtension(ledger: () => ToolLedger | undefined, isChat: (id: ConversationId) => boolean) {
	return defineExtension({
		name: "tool-failures",
		hooks: [
			hook(GenerationTask, {
				beforeRequest: continueEmptyReply,
				afterResponse: (message, api, context) => guardEmptyReply(message, api, context, isChat),
			}),
			hook(ToolTask, {
				async afterTool(call: ToolHookCall, result: ToolExecutionResult, api, context) {
					const kind = failureKind(result as ResultLike);
					try {
						ledger()?.record(call.name, kind, Date.now());
					} catch (error) {
						// Keeping score must never fail a call.
						console.warn(`tool call not counted: ${String(error)}`);
					}
					// A script's call goes back to the script, not to the model.
					if (kind === undefined || call.parent !== undefined) return undefined;
					try {
						const failed: PastCall = { name: call.name, args: call.arguments, result: result as ResultLike };
						const repeated = timesFailed(failed, await roundsBefore(call.id, api, context));
						const message = repeated === undefined ? undefined : repeatAdvice(repeated.kind, repeated.times);
						if (message === undefined) return undefined;
						return { ...result, diagnostics: [...(result.diagnostics ?? []), { severity: "warn" as const, code: "repeated_failure", message }] };
					} catch {
						// No advice, then: codemode's calls may not read the chat (src/codemode/extension.ts), and a stopped run can't.
						return undefined;
					}
				},
			}),
		],
	});
}
