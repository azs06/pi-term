import type { Context } from "@earendil-works/chord/context";
import type { Message } from "@earendil-works/pi-ai";
import {
	AssistantEntry, ROOT_CONVERSATION_ID, ToolResultEntry, ToolTask, type Storage, type ToolTaskInput, type ToolTaskResult,
} from "@earendil-works/pi-durable";
import { digest } from "./digest.ts";
import { toolBatch, type Round, type ToolReceipt } from "./protocol.ts";
import { sourceOf } from "./references.ts";

/** Rebuild from the immutable assistant and each tool's atomic task/entry commit. Only the
 * current batch matters. Older history can include edits and synthetic missing results. */
export async function committedRound(storage: Pick<Storage, "task">, context: Context, round: Round, messages: readonly Message[]): Promise<Round> {
	if (!round.turn) return round;
	const at = messages.findLastIndex((message) => message.role === "assistant");
	const last = messages[at];
	if (last?.role !== "assistant" || last.stopReason !== "toolUse") {
		if (round.head < round.first) throw new Error("Missing committed proposal");
		return round;
	}
	const source = sourceOf(last);
	if (source?.origin?.kind !== AssistantEntry.kind || source.index !== 0 || source.entry <= round.first ||
		source.entry >= round.cutoff) throw new Error("Uncommitted proposal");
	// The outline deliberately omits arguments. Hash the original calls, never the placeholders.
	const assistant = await source.load();
	const calls = assistant.role === "assistant" && toolBatch(assistant);
	const results = messages.slice(at + 1).filter((message) => message.role === "toolResult");
	if (!calls || calls.length !== results.length) throw new Error("Incomplete tool batch");
	const receipt: ToolReceipt = {
		assistant: source.entry, generation: source.origin.task, proposal: digest(calls), results: [],
	};
	for (const [index, result] of results.entries()) {
		const ref = sourceOf(result);
		const call = calls[index];
		if (ref?.origin?.kind !== ToolResultEntry.kind || ref.index !== 0 || ref.entry <= source.entry || ref.entry > round.cutoff ||
			result.toolCallId !== call.id || result.toolName !== call.name) throw new Error("Uncommitted tool result");
		const task = await storage.task(ref.origin.task, context);
		if (!task || task.id !== ref.origin.task || task.kind !== ToolTask.definition.name || task.owner !== source.origin.task ||
			task.conversationId !== ROOT_CONVERSATION_ID || task.state.status !== "terminal") throw new Error("Unsettled tool task");
		const input = task.input as ToolTaskInput;
		const outcome = task.state.outcome;
		const settled = outcome.result as ToolTaskResult | undefined;
		// Version 1 model tasks predate the kind discriminator.
		if (!input || (input.kind !== undefined && input.kind !== "model") || input.assistant !== source.entry || input.callId !== call.id ||
			!settled || (settled.kind !== undefined && settled.kind !== "model") || settled.entryId !== ref.entry ||
			(outcome.status !== "completed" && !result.isError)) throw new Error("Mismatched tool task");
		receipt.results.push({ task: task.id, entry: ref.entry, error: result.isError });
	}
	return { ...round, receipt };
}
