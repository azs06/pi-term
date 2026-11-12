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

/** The tail's words: the agent working, or waiting for the user's answer on a card above the composer. */
export function workingLabel(approvals: readonly Approval[], focusId: number): string {
	return waitingOnYou(approvals, focusId) ? "Waiting for your approval" : "Working";
}
