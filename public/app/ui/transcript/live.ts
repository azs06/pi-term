import { agentOverLimit, holdsChat, MAIN_CONVERSATION, mainLabel, toolGroupSummary } from "../../state.js";
import type { Approval } from "../../store/types.ts";
import type { FaceExpression } from "../common/faces.ts";

/**
 * Whether the chat shown is held up on the user (state.js holdsChat, the rule its sidebar row reads too): an approval it
 * asked for, or a helper working for its agent did, still waiting. The strip lists every chat's approvals, so another
 * chat's card doesn't count, and nor does a parked one (the agent stopped waiting on it). `agentId`: the agent whose
 * chat is shown, if it is one.
 */
export function waitingOnYou(approvals: readonly Approval[], focusId: number, agentId?: string): boolean {
	return approvals.some((approval) => holdsChat(approval, { id: focusId, agentId }));
}

/**
 * Whether Main waits on you, as Main's row, its chat's header and its chat's live line say it: a card that holds its
 * chat (waitingOnYou), or Main's proposal of an agent or of an agent's new settings (`kind: "agent"`), undecided and not
 * parked. Display only: the proposal holds no task (state.js holdsChat leaves it out, so sending and the composer are
 * unchanged), but it is a question Main waits on you for, and waiting on you outranks working.
 */
export function mainWaiting(approvals: readonly Approval[]): boolean {
	return waitingOnYou(approvals, MAIN_CONVERSATION) || approvals.some((approval) => approval.kind === "agent" && approval.decision === undefined && !approval.parkedAt);
}

export function emptyTitle(kind: "main" | "temp" | "agent" | "thread", name: string | undefined): string {
	if (kind === "agent") return `Message ${name || "this agent"}`;
	if (kind === "temp") return `Message ${mainLabel()}, not saved`;
	return `Message ${mainLabel()}`;
}

/**
 * Whether the chat's running task is held up on the user's answer: waitingOnYou, less a proposed schedule, whose tool
 * has answered already (src/jobs/extension.ts), so the task runs on while its card waits. What the composer says a
 * message does reads this.
 */
export function taskWaitsOnYou(approvals: readonly Approval[], focusId: number, agentId?: string): boolean {
	return waitingOnYou(
		approvals.filter((approval) => approval.kind !== "schedule"),
		focusId,
		agentId,
	);
}

/**
 * A chat's run, said once in the chat (its live line, or the approval card's header) and once on its sidebar row, each
 * time with the status dot beside its words. Waiting on the user wins over working, so a turn held for an answer is
 * never also drawn as working: nothing green anywhere while it waits. Paused, over today's limit and a scheduled run
 * that failed are an agent's (its summary's lastRun); a chat with none of these has no state to say.
 */
export type RunState = "waiting" | "working" | "paused" | "over" | "failed";
export function runState({ waiting, busy, paused = false, over = false, failed = false }: { waiting: boolean; busy: boolean; paused?: boolean; over?: boolean; failed?: boolean }): RunState | undefined {
	if (waiting) return "waiting";
	if (busy) return "working";
	if (paused) return "paused";
	if (over) return "over";
	if (failed) return "failed";
	return undefined;
}

/**
 * An agent's run as its sidebar row has it (state.js agentRows: the row's `state`, waiting on an approval, paused or
 * over today's limit; its summary's busy and last run): the one rule its row and the "@" picker's row both read.
 */
export function rowRun(row: { busy?: boolean; state?: string; agent?: { lastRun?: { outcome?: string } | null } }): RunState | undefined {
	return runState({ waiting: row.state === "approval", busy: row.busy === true, paused: row.state === "paused", over: row.state === "over", failed: row.agent?.lastRun?.outcome === "failed" });
}

/**
 * Main's run, the one rule every place Main shows reads (its sidebar row, its chat's header and empty screen, the "@"
 * list): waiting on you while a card holds its chat or its proposal waits (mainWaiting), else working while it runs. `busy`: its chat's own, while it is the
 * chat shown (its events are ahead of the rows); else its row's in the `summaries` frame.
 */
export function mainRun(summaries: readonly { id: number; busy?: boolean }[], approvals: readonly Approval[], busy?: boolean): RunState | undefined {
	return runState({ waiting: mainWaiting(approvals), busy: busy ?? summaries.find((row) => row.id === MAIN_CONVERSATION)?.busy === true });
}

export type OverLimitKind = ReturnType<typeof agentOverLimit>;

/** A run's words on an agent's row: RUN_WORDS, "Paused by Main", and which daily limit was reached. */
export function runWords(run: RunState | undefined, pausedReason?: string, overLimit?: OverLimitKind): string | undefined {
	if (run === "paused" && pausedReason === "main") return `Paused by ${mainLabel()}`;
	if (run === "over") {
		if (overLimit === "runs") return "Daily run limit reached";
		if (overLimit === "budget") return "Over today's budget";
	}
	return run && RUN_WORDS[run];
}

export const RUN_WORDS: Record<RunState, string> = { waiting: "Waiting for your approval", working: "Working", paused: "Paused", over: "Over today's limit", failed: "Last run failed" };

/** What a run waits on before its tools can run (the server's `machine` frame, src/clients.ts `stage`), said in place of "Working". */
export const STAGE_WORDS: Record<"machine" | "files" | "checkout", string> = { machine: "Starting the sandbox", files: "Restoring your files", checkout: "Preparing the checkout" };

export const RUN_TONE: Record<RunState, "turn" | "working" | "idle" | "stopped" | "failed"> = { waiting: "turn", working: "working", paused: "idle", over: "stopped", failed: "failed" };

export const RUN_FACE: Record<RunState, FaceExpression> = { waiting: "turn", working: "working", paused: "asleep", over: "asleep", failed: "failed" };

export function faceExpression(run: RunState | undefined): FaceExpression {
	return run === undefined ? "ready" : RUN_FACE[run];
}

export function agentRunState(
	agent: { paused?: boolean; dailyUsd?: number | null; runsPerDay?: number | null; today?: { usd?: number; runs?: number; overLimit?: boolean }; lastRun?: { outcome?: string } | null } | undefined,
	waiting: boolean,
	busy: boolean,
): RunState | undefined {
	return runState({ waiting, busy, paused: agent?.paused === true, over: agentOverLimit(agent) !== undefined, failed: agent?.lastRun?.outcome === "failed" });
}

export type ToolState = "starting" | "running" | "waiting" | "done" | "failed";

export function toolState(status: string | undefined, isError: boolean, waiting: boolean): ToolState {
	if (status === "done") return isError ? "failed" : "done";
	if (waiting) return "waiting";
	return status === "running" ? "running" : "starting";
}

export const TOOL_STATE_WORDS: Record<ToolState, string> = { starting: "starting", running: "running", waiting: "waiting for you", done: "done", failed: "failed" };

/**
 * Whether a call's row ends in the block cursor: the cursor has one place in PiTerm, the end of a shell command's line
 * while that command runs. Not while it starts or waits on your approval, not once it is done, and no other tool.
 */
export function shellCursor(name: string | undefined, state: ToolState): boolean {
	return name === "bash" && state === "running";
}

/** An ISO 8601 time as a result writes it ("2026-11-12T08:38:59.802Z"). */
const ISO_TIME = /\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})/g;

/** A time as the chat says it: "14:38" today, "12 Nov, 14:38" on another day (this device's clock and locale). */
export function shortTime(at: number, now = Date.now()): string {
	const date = new Date(at);
	const time = date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
	return date.toDateString() === new Date(now).toDateString() ? time : `${date.toLocaleDateString([], { day: "numeric", month: "short" })}, ${time}`;
}

/**
 * What a failed call's row says under it: the first line of its result with any markup tags and a leading level tag
 * ("[error]") taken off, cut at its first sentence, an ISO time in it said as a clock time (`time`). The result's own
 * words only; "" when it has none. The rest, notes to the model included, stays behind Show notes (ToolOutput.tsx).
 */
export function failureReason(output: string, time: (at: number) => string = shortTime): string {
	const line = output
		.replace(/<\/?[a-z][\w-]*>/gi, "")
		.split("\n")
		.map((l) => l.trim())
		.find(Boolean);
	if (!line) return "";
	const words = line.replace(/^\[[a-z]+\]\s*/i, "").replace(ISO_TIME, (iso) => {
		const at = Date.parse(iso);
		return Number.isNaN(at) ? iso : time(at);
	});
	const sentence = /^(.+?[.!?])(?=\s|$)/.exec(words)?.[1] ?? words;
	return sentence.length > 300 ? `${sentence.slice(0, 299)}…` : sentence;
}

/**
 * A burst's summary cut for drawing: its words, and the "2 failed" state.js toolGroupSummary ends it with (after " · ")
 * when `failed` of its calls failed, so only the state carries the danger colour. `state` is "" when none failed.
 */
export function summaryParts(summary: string, failed: number): { words: string; state: string } {
	const suffix = ` · ${failed} failed`;
	return failed > 0 && summary.endsWith(suffix) ? { words: summary.slice(0, -suffix.length), state: suffix.slice(3) } : { words: summary, state: "" };
}

export type OutputPart = { kind: "text"; text: string } | { kind: "note"; level: "error" | "warn" | "info"; text: string };

/** pi-term's notes on a result, as the harness appends them after the tool's own text (`<harness>\n[level] message…\n</harness>`). */
const OPEN = "<harness>\n";
const HARNESS_BLOCK = /^<harness>\n([\s\S]*)\n<\/harness>\s*$/;
const LEVEL = /^\[(error|warn|info)\] /;

/**
 * A call's output split for reading: the tool's own text as it is, then each line of the harness block that ends it a
 * note with its level, the tags and the "[error]" markers taken off. Words are never dropped: a note's later lines go
 * with it, and a line in the block with no level stays text. Undefined while the output doesn't end in a whole block
 * (none, or one streaming in): the raw text is drawn then. Only the block the harness appends counts, so a command's own
 * "[error]" line, or a block it merely printed before more of its output, stays output.
 */
export function outputParts(output: string): OutputPart[] | undefined {
	const start = output.lastIndexOf(OPEN);
	const block = start < 0 ? null : HARNESS_BLOCK.exec(output.slice(start));
	if (!block) return undefined;
	const parts: OutputPart[] = [];
	const own = output.slice(0, start).replace(/^\n+|\n+$/g, "");
	if (own.trim()) parts.push({ kind: "text", text: own });
	let note: (OutputPart & { kind: "note" }) | undefined;
	for (const line of block[1]!.split("\n")) {
		const level = LEVEL.exec(line);
		if (level) parts.push((note = { kind: "note", level: level[1] as "error" | "warn" | "info", text: line.slice(level[0].length) }));
		else if (note) note.text += `\n${line}`;
		else if (line.trim()) parts.push({ kind: "text", text: line });
	}
	return parts;
}

/**
 * What an opened call shows of its output's parts: every part, or for a failed call only the tool's own text until its
 * notes are asked for (`notes`, its Show notes). A failed call's line already says why in plain words (failureReason),
 * and pi-term's notes are written to the model ("tell the user…"), so they wait behind Show notes; what the command
 * itself printed stays in view. Shown, they are labelled notes like any call's, never the harness's tags.
 */
export function shownParts(parts: readonly OutputPart[], failed: boolean, notes = false): OutputPart[] {
	return failed && !notes ? parts.filter((part) => part.kind === "text") : [...parts];
}

/** pi-term's note naming the machine a call ran on (src/agent-do.ts afterTool): "Ran on the cloud machine.", and so on. */
const RAN_ON = /^Ran on (.+)\.$/;

/**
 * Where a call ran, as its opened card labels it: from pi-term's "Ran on …" note (the agent's words), in the app's: "your
 * runner" with one, a runner's name with several, the sandbox, or the cloud. Undefined when no note says.
 */
export function ranOnLabel(parts: readonly OutputPart[] | undefined): string | undefined {
	const note = parts?.findLast((part) => part.kind === "note" && part.level === "info" && RAN_ON.test(part.text));
	const where = note === undefined ? undefined : RAN_ON.exec(note.text)![1]!;
	if (where === undefined) return undefined;
	if (where === "the user's computer") return "Ran on your machine";
	if (where === "the cloud machine") return "Ran in the sandbox";
	if (where === "the cloud workspace") return "Ran in the cloud";
	const named = /^the user's machine "(.+)"$/.exec(where);
	return `Ran on ${named ? named[1] : where}`;
}

/** The notes an opened call lists: all but the "Ran on …" one, which its label says (ranOnLabel). */
export function withoutRanOn(parts: readonly OutputPart[]): OutputPart[] {
	return parts.filter((part) => !(part.kind === "note" && part.level === "info" && RAN_ON.test(part.text)));
}

export function notesToggle(parts: readonly OutputPart[] | undefined, failed: boolean, open: boolean): string | undefined {
	if (!failed || !parts?.some((part) => part.kind === "note")) return undefined;
	return open ? "Hide notes" : "Show notes";
}

/**
 * A burst's line while its calls are going: how many there are, not state.js's "Running 1 command, reading 1 file…",
 * which the open calls under it already say one by one (and say "waiting", not running, while an approval holds them).
 * Its summary once they are done.
 */
export function groupLabel(summary: string, active: boolean, calls: number): string {
	if (!active) return summary;
	return calls === 1 ? "1 tool call" : `${calls} tool calls`;
}

export type RowKind = { id: string; kind: string | undefined; live?: boolean; active?: boolean };

const TURN_BOUNDARIES = new Set(["user", "report", "agent-message", "brief", "divider", "job", "capture", "ticker", "github", "plugin"]);

/**
 * One "Thinking ›" per turn: a finished turn's thoughts (between two of the user's messages) are drawn as its first
 * thinking fold, which holds all of them in order when opened; its later folds are drawn as nothing. Only how they are
 * drawn: the rows stay in the store, and no word is dropped. The turn still going (the last, while `busy`) keeps each
 * fold where it came, so nothing jumps under the reader while it runs.
 */
export function thinkingFolds(rows: readonly RowKind[], busy: boolean): { merged: Map<string, string[]>; hidden: Set<string> } {
	const merged = new Map<string, string[]>();
	const hidden = new Set<string>();
	let turn: string[] = [];
	const close = () => {
		if (turn.length > 1) {
			merged.set(turn[0] as string, turn);
			for (const id of turn.slice(1)) hidden.add(id);
		}
		turn = [];
	};
	for (const row of rows) {
		if (row.kind === "user") close();
		else if (row.kind === "thinking" && !row.live) turn.push(row.id);
	}
	if (!busy) close();
	return { merged, hidden };
}

/**
 * One trace rail per contiguous run of settled thinking and tool bursts in a finished turn: the run's first row draws a
 * single fold holding all of its thoughts and tool calls in order, and the later rows in that run are hidden. The last
 * turn while `busy` stays unmerged so live thinking and running tool bursts never jump under the reader; an active tool
 * burst or live thinking row also breaks any run so live work always stays visible. Any run containing an id in `pinned`
 * (for example, a row currently holding keyboard focus while the turn settles) stays unmerged so the reader never loses
 * focus or an open tool output.
 */
export function turnTraces(rows: readonly RowKind[], busy: boolean, pinned?: ReadonlySet<string>): { merged: Map<string, string[]>; hidden: Set<string> } {
	const merged = new Map<string, string[]>();
	const hidden = new Set<string>();
	let runs: string[][] = [];
	let current: string[] = [];
	const flushRun = () => {
		if (current.length > 1) runs.push(current);
		current = [];
	};
	const closeTurn = () => {
		flushRun();
		for (const run of runs) {
			if (pinned && run.some((id) => pinned.has(id))) continue;
			merged.set(run[0] as string, run);
			for (const id of run.slice(1)) hidden.add(id);
		}
		runs = [];
	};
	for (const row of rows) {
		if (row.kind !== undefined && TURN_BOUNDARIES.has(row.kind)) {
			closeTurn();
		} else if ((row.kind === "thinking" && !row.live) || (row.kind === "tools" && !row.active)) {
			current.push(row.id);
		} else {
			flushRun();
		}
	}
	if (!busy) closeTurn();
	return { merged, hidden };
}

export function traceSummary(hasThinking: boolean, tools: readonly { name: string; args?: unknown; status?: string; isError?: boolean }[]): { words: string; state: string } {
	if (tools.length === 0) return { words: "Thinking", state: "" };
	const failed = tools.filter((tool) => tool.status === "done" && tool.isError).length;
	const parts = summaryParts(toolGroupSummary(tools, false), failed);
	if (!hasThinking) return parts;
	const lower = /^[A-Z][a-z]/.test(parts.words) ? `${parts.words.charAt(0).toLowerCase()}${parts.words.slice(1)}` : parts.words;
	return { words: `Thought · ${lower}`, state: parts.state };
}

/** Which waiting card is open in a stack: the one the user opened while it still waits, else the first. */
export function openCard(ids: readonly string[], picked: string | undefined): string | undefined {
	return picked !== undefined && ids.includes(picked) ? picked : ids[0];
}
