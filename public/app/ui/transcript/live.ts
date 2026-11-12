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

/**
 * What a failed call's row says under it: the first line of its result with any markup tags and a leading level tag
 * ("[error]") taken off, cut at its first sentence. The result's own words only; "" when it has none.
 */
export function failureReason(output: string): string {
	const line = output
		.replace(/<\/?[a-z][\w-]*>/gi, "")
		.split("\n")
		.map((l) => l.trim())
		.find(Boolean);
	if (!line) return "";
	const words = line.replace(/^\[[a-z]+\]\s*/i, "");
	const sentence = /^(.+?[.!?])(?=\s|$)/.exec(words)?.[1] ?? words;
	return sentence.length > 300 ? `${sentence.slice(0, 299)}…` : sentence;
}

/** A piece of a call's output as its opened card draws it: the tool's own text, or one of pi-term's notes with its level. */
export type OutputPart = { kind: "text"; text: string } | { kind: "note"; level: "error" | "warn" | "info"; text: string };

/** A block of pi-term's notes, as the harness appends it to a result (`<harness>\n[level] message…\n</harness>`). */
const HARNESS_BLOCK = /<harness>\n([\s\S]*?)\n<\/harness>/g;
const LEVEL = /^\[(error|warn|info)\] /;

/**
 * A call's output split for reading: the tool's own text as it is, and each line of a harness block a note with its
 * level, the tags and the "[error]" markers taken off. Words are never dropped: a note's later lines go with it, and a
 * line in the block with no level stays text. Undefined while the output has no whole block (none, or one streaming
 * in): the raw text is drawn then. Only markers inside a block are read, so a command's own "[error]" line stays output.
 */
export function outputParts(output: string): OutputPart[] | undefined {
	const parts: OutputPart[] = [];
	const text = (chunk: string) => {
		const trimmed = chunk.replace(/^\n+|\n+$/g, "");
		if (trimmed.trim()) parts.push({ kind: "text", text: trimmed });
	};
	let at = 0;
	for (const block of output.matchAll(HARNESS_BLOCK)) {
		text(output.slice(at, block.index));
		at = block.index + block[0].length;
		let note: (OutputPart & { kind: "note" }) | undefined;
		for (const line of block[1]!.split("\n")) {
			const level = LEVEL.exec(line);
			if (level) parts.push((note = { kind: "note", level: level[1] as "error" | "warn" | "info", text: line.slice(level[0].length) }));
			else if (note) note.text += `\n${line}`;
			else if (line.trim()) parts.push({ kind: "text", text: line });
		}
	}
	if (at === 0) return undefined;
	text(output.slice(at));
	return parts;
}

/** The tail's words: the agent working, or waiting for the user's answer on a card above the composer. */
export function workingLabel(approvals: readonly Approval[], focusId: number): string {
	return waitingOnYou(approvals, focusId) ? "Waiting for your approval" : "Working";
}
