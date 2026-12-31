import type { Context } from "@earendil-works/chord/context";
import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import { Type } from "typebox";
import { ownFolderGitScript, OUTWARD_COMMANDS, STAGE_BY_NAME } from "../approvals/shell.ts";
import type { RunnerHello } from "../runner/protocol.ts";

/**
 * `claude_code`: hand a task to Claude Code on one of the user's own machines (the Mac, with one), signed in with
 * their own Claude subscription. It runs the unmodified `claude` CLI headless (`claude -p`) with its own prompt, tools
 * and CLAUDE.md, the way the user would script it themselves: Claude Code doing a task, never a model behind
 * pi-term's loop (a subscription login powering another agent is what Anthropic's terms keep for its own apps). So
 * only on the user's machines, never the cloud machine, only from the user's chats, and never as a fallback: with no
 * machine of theirs awake the tool says so. Which machine: src/runner/relay-route.ts `claudeCodeOrder` (the one named,
 * else the chat's, the primary, then any signed in); a resume goes back to the machine its session ran on. Any machine
 * but the chat's and the primary asks the user first, as moving the chat there does (src/agent-do.ts
 * `claudeCodeElsewhere`).
 *
 * It runs through the runner's `exec`, inside the same sandbox as the agent's bash (the folders in access.jsonc; the
 * Claude login needs `keychain` and `~/.claude` in `toolWritePaths`). pi-term's approvals check the agent's own
 * commands, not Claude Code's, so a PreToolUse hook refuses the same outward commands the approvals would ask about
 * (pushes, deploys, publishing, requests that change something, remote shells, mail): Claude Code reports them, and
 * the agent runs them through its own bash, where they wait for the user. Like the approvals, the hook reads command
 * lines; it is not a wall (`python -c "requests.post(…)"` passes both).
 */

export type MachineAccess = {
	/** The machine's runner id, and how the result names it (empty with one machine of the user's: "the Mac" as before). */
	readonly runnerId: string;
	readonly label: string;
	readonly hello: RunnerHello;
	/** Where it works when the call names no folder: a coding session's checkout. */
	readonly folder?: string;
	/** The folder is the user's own clone, where a coding session works (docs/folder-access.md). */
	readonly own?: OwnClone;
	/** Run a command on the machine, starting in `cwd` (the runner refuses a folder its access config doesn't grant). */
	readonly exec: (command: string, options: { cwd: string; timeout: number; onOutput: (text: string) => void }, context: Context) => Promise<{ ok: true; exitCode: number } | { ok: false; message: string }>;
};

/** `branches`: those `git checkout` may name there. `theirs`: files the user changed. */
export type OwnClone = { readonly branches: readonly string[]; readonly theirs: readonly string[] };

/** `MachineAccess`'s name from when Claude Code ran only on the Mac. */
export type MacAccess = MachineAccess;

/**
 * What the AgentDO gives the tool: the machine for a call (`machine` and `resume` as the agent passed them), or why
 * there is none, said for the agent; and where a session ran, so a resume goes back there. On a machine other than the
 * chat's and the primary, the user approves the call on a card first (`taskId`, the call's, names it).
 */
export type ClaudeCodeHost = {
	readonly machine: (conversationId: number, asked: { readonly machine?: string; readonly resume?: string; readonly task?: string; readonly folder?: string }, context: Context, taskId: string) => Promise<MachineAccess | { readonly error: string }>;
	readonly sessionRan?: (sessionId: string, runnerId: string) => void;
};

/**
 * What a Claude Code session id may be (they are UUIDs): a resume the agent passes and a session a machine reports are
 * KV keys (src/agent-do.ts `claude-session:`), so anything else is refused, or not recorded.
 */
export const CLAUDE_SESSION_ID = /^[A-Za-z0-9_-]{1,64}$/;

/** Lines the Mac-side filter prints for the Worker; everything else is Claude Code's or the shell's own output. */
const MARK = "@@PI ";

/** Final text kept for the agent; Claude Code's summary is usually far shorter. */
export const MAX_RESULT_CHARS = 20_000;

const DEFAULT_MINUTES = 30;
const MAX_MINUTES = 120;

/** Added to Claude Code's own system prompt (not replacing it), so it knows what is refused and who reads its answer. */
export const APPENDED_PROMPT =
	"You were started by PiTerm, the user's personal agent, which reads your final message and reports to the user. Commands that reach outside this machine (git push, deploys, publishing, requests that change something, gh writes, ssh) are refused here by the user's policy. Don't work around a refusal: finish the rest, commit locally if that's the task, and end your final message with the exact commands that were refused.";

/**
 * The script the Mac runs beside Claude Code: `hook` is the PreToolUse hook (refuse outward commands), `filter`
 * condenses Claude Code's stream-json into short marked lines, `auth` checks `claude auth status` is a claude.ai login.
 * `own`: in the user's own clone, the hook also refuses git that throws work away, by the function the approvals use.
 */
export function piScript(own?: OwnClone): string {
	const patterns = JSON.stringify(OUTWARD_COMMANDS.map(([pattern, what]) => [pattern.source, pattern.flags, what]));
	return `
import { createReadStream, writeSync } from "node:fs";
const mode = process.argv[2];
// fd 0 as a file stream, decoded as UTF-8 across reads: process.stdin never ends on a FIFO on macOS.
const input = () => createReadStream(null, { fd: 0, encoding: "utf8" });
const MARK = ${JSON.stringify(MARK)};
const patterns = ${patterns}.map(([source, flags, what]) => [new RegExp(source, flags), what]);
// Stricter than the approvals' parser: any git line with a push in it is refused (git log | grep push too); the agent can run it.
patterns.push([/\\bgit\\b[\\s\\S]*\\bpush\\b/, "Push code"]);
// Synchronous writes: an exit right after must not drop what is still queued for the pipe.
const out = (event) => writeSync(1, MARK + JSON.stringify(event) + "\\n");
const say = (text) => writeSync(2, text + "\\n");
const clip = (text, n) => { const flat = String(text ?? "").replace(/\\s+/g, " ").trim(); return flat.length > n ? flat.slice(0, n) + "…" : flat; };
async function stdin() { let text = ""; for await (const chunk of input()) text += chunk; return text; }

${own === undefined ? "" : ownFolderGitScript()}
if (mode === "hook") {
	let call;
	try { call = JSON.parse(await stdin()); } catch { say("PiTerm: unreadable tool call, refused"); process.exit(2); }
	const input = call.tool_input ?? {};
	const refuse = (what, detail) => { say("Refused by the user's PiTerm policy (" + what + "): " + detail + ". Don't work around it; finish the rest and list this command in your final message, and PiTerm's agent will run it with the user's approval."); process.exit(2); };
	if (String(call.tool_name).startsWith("mcp__")) refuse("Use a connector", call.tool_name);
	if (call.tool_name === "Bash") {
		const command = String(input.command ?? "");
		// Quotes and backslashes out too, as the shell takes them out: g'it' pu""sh is a push.
		const bare = command.replace(/['"\\\\]/g, "");
		const hit = patterns.find(([pattern]) => pattern.test(command) || pattern.test(bare));
		if (hit) refuse(hit[1], clip(command, 300));
${
	own === undefined
		? ""
		: `		let all = false;
		try { all = stagesAll(command); } catch {}
		if (all) { say("Refused by PiTerm: " + clip(command, 300) + ". " + ${JSON.stringify(STAGE_BY_NAME)}); process.exit(2); }
		let loses = true;
		try { loses = destructiveGit(command, ${JSON.stringify(own.branches)}); } catch {}
		if (loses) { say("Refused by PiTerm: this is the user's own folder, and the command could throw their work away: " + clip(command, 300) + ". Don't work around it. Leave it, and end with the command in your final message, so the user can be asked, or the work done in a copy of the repo."); process.exit(2); }`
}
	}
	const path = String(input.file_path ?? input.notebook_path ?? "");
	if (/(?:^|\\/)\\.git\\/(?:config$|hooks\\/)/.test(path)) refuse("Change where git pushes", path);
	process.exit(0);
}

if (mode === "auth") {
	let status = {};
	try { status = JSON.parse(await stdin()); } catch {}
	if (status.loggedIn === true && status.authMethod === "claude.ai") process.exit(0);
	out({ t: "fail", why: status.loggedIn ? "Claude Code on the Mac is signed in with " + status.authMethod + ", not a Claude subscription (claude.ai); run claude /login there" : "Claude Code on the Mac is not signed in; run claude, then /login, on the Mac" });
	process.exit(4);
}

if (mode === "filter") {
	// Any crash ends at once (a signal: exit would wait on the blocked FIFO read), and the command then stops Claude Code.
	const crash = (error) => { say("PiTerm filter: " + (error?.stack ?? error)); process.kill(process.pid, "SIGTERM"); };
	process.on("uncaughtException", crash);
	process.on("unhandledRejection", crash);
	const summary = (name, input) => {
		const pick = input.command ?? input.file_path ?? input.notebook_path ?? input.pattern ?? input.url ?? input.query ?? input.description ?? input.prompt ?? "";
		return clip(pick, 160);
	};
	let rest = "";
	const line = (text) => {
		if (text.trim() === "") return;
		let event;
		try { event = JSON.parse(text); } catch { return out({ t: "raw", text: clip(text, 400) }); }
		if (event.type === "system" && event.subtype === "init") {
			out({ t: "init", session: event.session_id, model: event.model, apiKeySource: event.apiKeySource });
			// Never bill an API key: this tool is for the subscription. The command stops Claude Code when this exits early.
			// A signal, not process.exit: exit waits on the read still blocked on the FIFO.
			if (event.apiKeySource && event.apiKeySource !== "none") { out({ t: "fail", why: "Claude Code would use an API key (" + event.apiKeySource + "), not the Claude subscription; stopped" }); process.kill(process.pid, "SIGTERM"); }
		} else if (event.type === "assistant") {
			for (const block of event.message?.content ?? []) {
				if (block.type === "tool_use") out({ t: "tool", name: block.name, on: summary(block.name, block.input ?? {}) });
				else if (block.type === "text" && String(block.text ?? "").trim()) out({ t: "say", text: clip(block.text, 300) });
			}
		} else if (event.type === "result") {
			const denials = (event.permission_denials ?? []).map((d) => d.tool_name + ": " + clip(d.tool_input?.command ?? d.tool_input?.file_path ?? JSON.stringify(d.tool_input ?? {}), 300));
			out({ t: "result", subtype: event.subtype, isError: event.is_error === true, text: String(event.result ?? "").slice(0, ${MAX_RESULT_CHARS}), session: event.session_id, turns: event.num_turns, denials });
		}
	};
	for await (const chunk of input()) {
		const lines = (rest + chunk).split("\\n");
		rest = lines.pop();
		for (const text of lines) line(text);
	}
	line(rest);
	process.exit(0);
}
process.exit(64);
`;
}

const quote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

function delimiter(texts: readonly string[]): string {
	for (;;) {
		const bytes = crypto.getRandomValues(new Uint8Array(8));
		const word = `PI_TERM_${Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")}`;
		if (!texts.some((text) => text.includes(word))) return word;
	}
}

export type ClaudeCodeRun = {
	readonly dir: string;
	readonly folder: string;
	readonly task: string;
	readonly mode: "edit" | "read";
	readonly maxTurns: number;
	readonly resume?: string;
	readonly model?: string;
	readonly own?: OwnClone;
};

/** Added to the prompt in the user's own clone. */
const ownPrompt = ({ theirs }: OwnClone) =>
	` This folder is the user's own clone, not a copy: stay on the branch checked out, and leave files and changes you didn't make alone, the ones git ignores too. Stage files by name, never git add -A, git add . or commit -a. Git that throws work away (clean, reset --hard, checkout or restore of files, stash drop, branch -D) is refused; undo your own edits by editing.${theirs.length === 0 ? "" : ` The user changed these files, so don't change or commit them: ${theirs.slice(0, 50).join(", ")}${theirs.length > 50 ? ` and ${theirs.length - 50} more (see git status)` : ""}.`}`;

/** The whole run as one shell command: write the helper files, check the login, run Claude Code, list what changed. */
export function claudeCodeCommand(run: ClaudeCodeRun): string {
	const script = piScript(run.own);
	const end = delimiter([script, run.task]);
	// Claude Code runs the call when a hook fails with anything but 2, so whatever goes wrong in it is a 2.
	const settings = JSON.stringify({ disableAllHooks: false, hooks: { PreToolUse: [{ matcher: "*", hooks: [{ type: "command", command: `node ${run.dir}/pi.mjs hook || exit 2` }] }] } });
	const flags = [
		"-p",
		"--output-format stream-json",
		"--verbose",
		`--settings ${quote(`${run.dir}/settings.json`)}`,
		// The user's MCP connectors (mail, docs…) act outside the machine where no hook can read them.
		"--strict-mcp-config",
		"--permission-mode acceptEdits",
		"--allowedTools Bash",
		...(run.mode === "read" ? ["--disallowedTools 'Edit,MultiEdit,Write,NotebookEdit'"] : []),
		`--append-system-prompt ${quote(`${APPENDED_PROMPT}${run.own === undefined ? "" : ownPrompt(run.own)}`)}`,
		`--max-turns ${run.maxTurns}`,
		...(run.resume ? [`--resume ${quote(run.resume)}`] : []),
		...(run.model ? [`--model ${quote(run.model)}`] : []),
	];
	return [
		`dir=${quote(run.dir)}`,
		`trap 'rm -rf "$dir"' EXIT`,
		// A run killed at its time limit or stopped (SIGKILL) never reaches the trap: clear what such runs left.
		`find /tmp/ -maxdepth 1 -name 'pi-term-claude-*' -user "$(id -u)" -mmin +${MAX_MINUTES + 10} -exec rm -rf {} + 2>/dev/null`,
		`mkdir -p "$dir" && chmod 700 "$dir" || exit 3`,
		`cat > "$dir/pi.mjs" <<'${end}'`,
		script,
		end,
		`cat > "$dir/task.txt" <<'${end}'`,
		run.task,
		end,
		`printf '%s' ${quote(settings)} > "$dir/settings.json"`,
		`command -v claude >/dev/null || { echo '${MARK}{"t":"fail","why":"Claude Code (claude) is not installed on the Mac, or not on the PATH commands get"}'; exit 3; }`,
		`claude auth status 2>/dev/null | node "$dir/pi.mjs" auth || exit 4`,
		`cd ${quote(run.folder)} || exit 5`,
		// Edits need a folder the sandbox lets the agent write (the runner checked only that it may be read).
		...(run.mode === "edit"
			? [`probe=$(mktemp ./.pi-term-write-probe.XXXXXX 2>/dev/null) && rm -f "$probe" || { echo '${MARK}{"t":"fail","why":"the folder is read-only for the agent on the Mac; use mode read, or clone the repo into a read-write folder"}'; exit 7; }`]
			: []),
		// Its own login only: an API key in the environment would win over the subscription.
		// Claude Code in the background, through a FIFO, so its pid is known: in -p mode it outlives a closed pipe, so when
		// the filter stops early (an API key would be billed) the command stops it.
		`mkfifo "$dir/stream" || exit 3`,
		`env -u ANTHROPIC_API_KEY -u ANTHROPIC_AUTH_TOKEN claude ${flags.join(" ")} < "$dir/task.txt" > "$dir/stream" 2>&1 &`,
		"claude_pid=$!",
		`node "$dir/pi.mjs" filter < "$dir/stream"`,
		"code=$?",
		`if [ "$code" -ne 0 ]; then kill "$claude_pid" 2>/dev/null; wait "$claude_pid"; else wait "$claude_pid"; code=$?; fi`,
		`if git rev-parse --git-dir >/dev/null 2>&1; then echo '${MARK}{"t":"status"}'; git status --short 2>/dev/null | head -60; fi`,
		"exit $code",
	].join("\n");
}

type Marked =
	| { t: "init"; session?: string; model?: string }
	| { t: "tool"; name: string; on: string }
	| { t: "say"; text: string }
	| { t: "fail"; why: string }
	| { t: "raw"; text: string }
	| { t: "status" }
	| { t: "result"; subtype?: string; isError: boolean; text: string; session?: string; turns?: number; denials: string[] };

/** The session a machine's output names, when it can be one (CLAUDE_SESSION_ID); the output is the machine's to say. */
const sessionId = (value: unknown): string | undefined => (typeof value === "string" && CLAUDE_SESSION_ID.test(value) ? value : undefined);

/** Reads the run's output as it streams: marked events, then (after `status`) `git status --short` lines. */
export class RunReader {
	result: Extract<Marked, { t: "result" }> | undefined;
	session: string | undefined;
	failure: string | undefined;
	readonly changed: string[] = [];
	readonly raw: string[] = [];
	private rest = "";
	private inStatus = false;

	private readonly progress: (line: string) => void;

	constructor(progress: (line: string) => void) {
		this.progress = progress;
	}

	push(chunk: string): void {
		const lines = (this.rest + chunk).split("\n");
		this.rest = lines.pop() ?? "";
		for (const line of lines) this.line(line);
	}

	end(): void {
		if (this.rest !== "") this.line(this.rest);
		this.rest = "";
	}

	private keep(line: string): void {
		this.raw.push(line.slice(0, 400));
		if (this.raw.length > 20) this.raw.shift();
	}

	private line(line: string): void {
		if (!line.startsWith(MARK)) {
			if (this.inStatus) {
				if (line.trim() !== "") this.changed.push(line);
			} else if (line.trim() !== "") this.keep(line);
			return;
		}
		let event: Marked;
		try {
			event = JSON.parse(line.slice(MARK.length)) as Marked;
		} catch {
			return;
		}
		if (event.t === "init") {
			this.session = sessionId(event.session);
			this.progress(`Claude Code started (${event.model ?? "default model"})`);
		} else if (event.t === "tool") this.progress(`${event.name}${event.on ? `: ${event.on}` : ""}`);
		else if (event.t === "say") this.progress(`> ${event.text}`);
		else if (event.t === "fail") this.failure = event.why;
		else if (event.t === "raw") this.keep(event.text);
		else if (event.t === "status") this.inStatus = true;
		else if (event.t === "result") {
			this.result = event;
			this.session = sessionId(event.session) ?? this.session;
		}
	}
}

/**
 * The folder asked for, with `~` expanded, and whether a grant in the Mac's access config lets the agent write there
 * (any covering read-write grant does, as on the runner). The runner checks the folder itself when the command starts
 * there, canonically (symlinks, case), so a folder no grant seems to cover here is left for it to refuse.
 */
export function grantedFolder(hello: RunnerHello, asked: string | undefined): { path: string; writable: boolean | undefined } | { error: string } {
	const expand = (raw: string) => (raw === "~" ? hello.home : raw.startsWith("~/") ? `${hello.home}/${raw.slice(2)}` : raw).replace(/\/+$/, "") || "/";
	const path = expand(asked ?? hello.defaultCwd ?? hello.home);
	if (!path.startsWith("/")) return { error: `Give the folder as an absolute path or ~/…, not ${asked}.` };
	if (path.split("/").includes("..")) return { error: `The folder can't contain "..": ${asked}.` };
	const covering = (hello.access?.folders ?? []).filter((folder) => {
		const root = expand(folder.path);
		return root === "/" || path === root || path.startsWith(`${root}/`);
	});
	return { path, writable: covering.length === 0 ? undefined : covering.some((folder) => folder.access === "read-write") };
}

const Parameters = Type.Object({
	task: Type.String({
		minLength: 1,
		maxLength: 20_000,
		description:
			"The whole brief, as you'd give a capable engineer who hasn't seen this chat: the goal, the relevant files or links, constraints, how to check the work (tests to run), and what to report back. For a follow-up with resume, just the next instruction.",
	}),
	folder: Type.Optional(Type.String({ description: "Where it works on the machine: a repo or folder inside the granted folders (absolute or ~/…). Default: a coding session's checkout, else the machine's starting folder" })),
	mode: Type.Optional(
		Type.Union([Type.Literal("edit"), Type.Literal("read")], {
			description: "edit (default): it may change files there and run commands; read: no file edits (reviews, investigations; its commands still run, inside the sandbox)",
		}),
	),
	resume: Type.Optional(Type.String({ description: "A session id from an earlier claude_code result, to continue that session (it continues on the machine it ran on)" })),
	machine: Type.Optional(Type.String({ description: "Which of the user's machines runs it, by name or id, or \"primary\"; default: the chat's machine, else the primary, else any signed in to Claude Code. Never the cloud machine. On any machine but the chat's and the primary, the user approves it in the app first" })),
	model: Type.Optional(Type.String({ pattern: "^[A-Za-z0-9._\\-\\[\\]]{1,60}$", description: "Claude Code's --model (opus, sonnet, haiku, or a full model id); default: the Mac's Claude Code default" })),
	max_turns: Type.Optional(Type.Integer({ minimum: 1, maximum: 200, description: "Most agent turns it may take (default 60)" })),
	minutes: Type.Optional(Type.Integer({ minimum: 1, maximum: MAX_MINUTES, description: `Time limit (default ${DEFAULT_MINUTES})` })),
});

export function claudeCodeExtension(host: ClaudeCodeHost) {
	const claudeCode = defineTool({
		name: "claude_code",
		description:
			"Delegate a coding task to Claude Code on the user's Mac (or another of their own machines: machine), using their Claude subscription: fixing a bug, implementing a change, refactoring, reviewing code or a diff, investigating a codebase. It works on its own with its own tools (minutes, not seconds) and returns its final report, a session id to continue it, and the files it changed. Only while that machine is online; it never runs on the cloud machine, and sees that machine's files and checkouts, never the cloud machine's (push work from there first). It can't push, deploy, publish or send requests that change something (those are refused and listed in its report): do those steps yourself afterwards, where the user's approvals apply. Check its work (git diff, tests) before telling the user it's done. Use it when the user asks for Claude Code, or for substantial coding work in a repo on the Mac.",
		parameters: Parameters,
		async execute(args, api, context) {
			const out = (text: string, isError = false) => ({ output: [{ type: "text" as const, text }], ...(isError && { isError: true }) });
			const access = await host.machine(
				api.conversationId as unknown as number,
				{ ...(args.machine !== undefined && { machine: args.machine }), ...(args.resume !== undefined && { resume: args.resume }), task: args.task, ...(args.folder !== undefined && { folder: args.folder }) },
				context,
				String(api.taskId),
			);
			if ("error" in access) return out(access.error, true);
			const on = access.label === "" ? "" : ` on ${access.label}`;
			const folder = grantedFolder(access.hello, args.folder ?? access.folder);
			if ("error" in folder) return out(folder.error, true);
			const mode = args.mode ?? "edit";
			if (mode === "edit" && folder.writable === false)
				return out(`${folder.path} is read-only for the agent${on || " on the Mac"}. Use mode "read", or clone the repo into a read-write folder and work there.`, true);
			const reader = new RunReader((line) => api.output(`${line}\n`));
			const command = claudeCodeCommand({
				dir: `/tmp/pi-term-claude-${crypto.randomUUID()}`,
				folder: folder.path,
				task: args.task,
				mode,
				maxTurns: args.max_turns ?? 60,
				resume: args.resume,
				model: args.model,
				own: access.own,
			});
			const ran = await access.exec(command, { cwd: folder.path, timeout: (args.minutes ?? DEFAULT_MINUTES) * 60, onOutput: (text) => reader.push(text) }, context);
			reader.end();
			// Its session lives on this machine: a resume goes back here.
			if (reader.session !== undefined) host.sessionRan?.(reader.session, access.runnerId);
			const session = reader.session === undefined ? "" : `\nSession: ${reader.session} (pass it as resume to continue${on === "" ? "" : `; it continues${on}`}).`;
			if (!ran.ok) return out(`Claude Code did not finish: ${ran.message}${session}${tail(reader)}`, true);
			// The command's own checks say "the Mac", as they did with one machine; with several, the machine it ran on.
			if (reader.failure !== undefined) return out(`Claude Code could not run: ${access.label === "" ? reader.failure : reader.failure.replaceAll("the Mac", access.label)}.`, true);
			const result = reader.result;
			if (result === undefined) return out(`Claude Code ended without a result (exit ${ran.exitCode}).${session}${tail(reader)}`, true);
			const how =
				result.subtype === "error_max_turns"
					? `It stopped at the turn limit before finishing (${result.turns} turns); resume to let it continue.`
					: result.isError
						? `It ended with an error (${result.subtype ?? "error"}).`
						: `Finished in ${result.turns ?? "?"} turns.`;
			const refused = result.denials.length === 0 ? "" : `\n\nRefused by policy (run these yourself if they are needed; they will ask the user):\n${result.denials.map((d) => `- ${d}`).join("\n")}`;
			const changed = reader.changed.length === 0 ? "" : `\n\nChanged in ${folder.path} (git status):\n${reader.changed.join("\n")}`;
			const text = `Claude Code in ${folder.path}${on} (${mode}). ${how}${session}\n\nIts report:\n${result.text || "(empty)"}${refused}${changed}`;
			return { ...out(text, result.isError), details: { session: reader.session ?? null, turns: result.turns ?? null, folder: folder.path, machine: access.runnerId } };
		},
	});
	return defineExtension({ name: "claude-code", tools: [claudeCode] });
}

function tail(reader: RunReader): string {
	return reader.raw.length === 0 ? "" : `\nLast output:\n${reader.raw.slice(-8).join("\n")}`;
}
