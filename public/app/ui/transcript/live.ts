/*
 * What the chat's tail says while it is busy (ChatView's Working row).
 */
import type { Approval } from "../../store/types.ts";

/**
 * Whether the chat shown is held up on the user: an approval it asked for that is still waiting, or one a helper working
 * for this agent asked for (the card names the agent's chat, as state.js agentState reads it). The strip lists every
 * chat's approvals, so another chat's card doesn't count, and nor does a parked one (the agent stopped waiting on it).
 */
export function waitingOnYou(approvals: readonly Approval[], focusId: number): boolean {
	const ours = (approval: Approval) => String(approval.conversationId) === String(focusId) || (approval.agent as { conversationId?: unknown } | undefined)?.conversationId === focusId;
	return approvals.some((approval) => !approval.parkedAt && approval.decision === undefined && ours(approval));
}

/** A tool call's state as its row draws it (its node and its word). */
export type ToolState = "starting" | "running" | "waiting" | "done" | "failed";

/** Done or failed once it has its result; until then waiting while the chat waits on the user, else starting or running. */
export function toolState(status: string | undefined, isError: boolean, waiting: boolean): ToolState {
	if (status === "done") return isError ? "failed" : "done";
	if (waiting) return "waiting";
	return status === "running" ? "running" : "starting";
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

/** A piece of a call's output as its opened card draws it: the tool's own text, or one of pi-term's notes with its level. */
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

/** The button under an opened call's output: Show notes / Hide notes on a failed call with notes to show, else none. */
export function notesToggle(parts: readonly OutputPart[] | undefined, failed: boolean, open: boolean): string | undefined {
	if (!failed || !parts?.some((part) => part.kind === "note")) return undefined;
	return open ? "Hide notes" : "Show notes";
}

/** The tail's words: the agent working, or waiting for the user's answer on a card above the composer. */
export function workingLabel(approvals: readonly Approval[], focusId: number): string {
	return waitingOnYou(approvals, focusId) ? "Waiting for your approval" : "Working";
}
