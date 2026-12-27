import type { Context } from "@earendil-works/chord/context";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { type ConversationId, type GenerationHooks, type HookApi, LiveDoc } from "@earendil-works/pi-durable";

/** After one of these the run is over: a job's report ends it, and run_outcome records the agent's final assessment. */
const ENDS = new Set(["job_report", "run_outcome"]);
const AFTER_REPLY = new Set(["react", "project_notes", "agent_notes", "agent_report"]);
const emptyError = (message: AssistantMessage) => `Provider returned an error: ${message.provider}/${message.model} ended its turn with an empty reply.`;
const says = (message: AssistantMessage) => message.content.some((block) => block.type === "text" && block.text.trim());

async function* history(api: HookApi, context: Context) {
	let cursor: Awaited<ReturnType<HookApi["entries"]>>["next"];
	do {
		const page = await api.entries({ order: "descending" }, 8, cursor, context);
		for (const entry of page.items) {
			if (entry.head !== undefined) continue; // A compaction summary isn't a new user request.
			for (const message of entry.model?.toReversed() ?? []) {
				if (message.role === "system") continue;
				const emptyRetry = entry.byTaskId === api.taskId && message.role === "assistant" && message.stopReason === "error" && message.errorMessage === emptyError(message);
				yield { message, emptyRetry };
			}
		}
		cursor = page.next;
	} while (cursor !== undefined);
}

/** Runs after Main builds its memory view. Only change the outgoing request, never the stored messages. */
export const continueEmptyReply: GenerationHooks["beforeRequest"] = async ({ messages }, api, context) => {
	const live = await api.snapshot(LiveDoc, api.conversationId, context);
	if ((live?.generation?.attempt ?? 1) <= 1) return undefined;
	const latest = await history(api, context).next();
	if (latest.done || !latest.value.emptyRetry) return undefined;
	return { messages: [...messages, { role: "user", content: "Your last reply was empty. Continue the task, or answer the user.", timestamp: api.now() }] };
};

/**
 * Read only on an empty answer. The transcript commits the failed reply and the retry together, so restarting
 * the object loses neither. A new user message or tool round starts with a fresh retry, even for reused call ids.
 */
async function replyDue(api: HookApi, context: Context, chat: boolean) {
	let retried = false;
	let results = false;
	let housekeeping = true;
	let reactions = true;
	let ends = false;
	let previousRound = false;
	for await (const { message, emptyRetry } of history(api, context)) {
		if (message.role === "user") {
			// A reaction alone can answer the user. Look past it first in case earlier work still needs an answer.
			if (previousRound && reactions) return undefined;
			return previousRound || results || chat ? { retried } : undefined;
		}
		if (message.role === "toolResult") {
			results = true;
			ends ||= !message.isError && ENDS.has(message.toolName);
			reactions &&= !message.isError && message.toolName === "react";
			housekeeping &&= !message.isError && AFTER_REPLY.has(message.toolName);
			continue;
		}
		if (message.stopReason === "error" || message.stopReason === "aborted") {
			if (!results && !previousRound && emptyRetry) retried = true;
			continue;
		}
		if (!results) return previousRound || chat ? { retried } : undefined;
		if (!previousRound && ends) return undefined;
		if (!housekeeping) return { retried };
		if (says(message)) return undefined;
		// An earlier round of housekeeping may already have included the answer.
		previousRound = true;
		results = false;
	}
	return previousRound || results || chat ? { retried } : undefined;
}

/**
 * pi-durable runs afterResponse on the terminal message before classifying it. This also covers streams
 * completed with end(message) alone. No second stream, or extra provider call outside the harness's budget.
 */
export async function guardEmptyReply(message: AssistantMessage, api: HookApi, context: Context, isChat: (id: ConversationId) => boolean) {
	if (message.stopReason !== "stop" && message.stopReason !== "toolUse" && message.stopReason !== "length") return;
	if (says(message) || message.content.some((block) => block.type === "toolCall")) return;
	const chat = isChat(api.conversationId);
	const limited = message.stopReason === "length";
	if (limited && !chat) return; // e.g. a code review reports its own cutoff
	const due = await replyDue(api, context, chat);
	if (!due) return;
	const model = `${message.provider}/${message.model}`;
	const blocks = message.content.map((block) => block.type).join(",") || "none";
	console.warn(`empty reply from ${model}: stopReason ${message.stopReason} (${message.rawStopReason ?? "?"}), blocks ${blocks}, output tokens ${message.usage.output}`);
	message.stopReason = "error";
	// Only the first empty stop uses pi-ai's retryable provider-error wording.
	message.errorMessage = limited
		? `${model} reached its output limit before writing an answer. Send a message to continue.`
		: due.retried
			? `${model} ended its turn with an empty reply twice. Send a message to continue.`
			: emptyError(message);
}
