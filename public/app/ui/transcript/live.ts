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

/** The tail's words: the agent working, or waiting for the user's answer on a card above the composer. */
export function workingLabel(approvals: readonly Approval[], focusId: number): string {
	return waitingOnYou(approvals, focusId) ? "Waiting for your approval" : "Working";
}
