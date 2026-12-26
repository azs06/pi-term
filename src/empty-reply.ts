import type { AssistantMessage, AssistantMessageEventStream, Message } from "@earendil-works/pi-ai";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";

/**
 * A model sometimes ends its turn with nothing after a tool result: no text and no call. pi-durable takes any reply
 * that stops as the answer, so the task just ends, with nothing to say why. Such a reply is turned into an error here:
 * the first one that pi-durable retries (the failed attempt is left out of what the model is sent), and a second for the
 * same results one it doesn't, so the run fails and the chat says so.
 */

/** After these, saying nothing is a finished turn: a reaction stands in for a reply. */
const SILENT = new Set(["react"]);
/** Housekeeping: nothing to add after one is a finished turn when the message that called it had already said something. */
const AFTER_REPLY = new Set(["react", "project_notes", "agent_notes"]);
/** Results whose empty reply was asked for again, at most this many remembered. */
const REMEMBERED = 100;

type Block = { readonly type: string; readonly text?: string };
const says = (content: readonly Block[]) => content.some((block) => block.type === "text" && block.text?.trim());

/** Whether a reply that stopped holds nothing: thinking alone says nothing to anyone. */
function isEmpty(message: AssistantMessage): boolean {
	const answers = message.stopReason === "stop" || message.stopReason === "length" || message.stopReason === "toolUse";
	return answers && !says(message.content) && !message.content.some((block) => block.type === "toolCall");
}

/**
 * The call id of the last tool result, when the model is owed a reply to tool results and saying nothing to them would
 * leave the task unfinished.
 */
export function owedReply(messages: readonly Message[]): string | undefined {
	const turns = messages.filter((message) => message.role !== "system");
	let end = turns.length;
	const results: Extract<Message, { role: "toolResult" }>[] = [];
	while (turns[end - 1]?.role === "toolResult") results.push(turns[--end] as (typeof results)[number]);
	const asked = turns[end - 1];
	if (results.length === 0 || asked?.role !== "assistant") return undefined;
	const fine = results.every((result) => !result.isError && (SILENT.has(result.toolName) || (AFTER_REPLY.has(result.toolName) && says(asked.content))));
	return fine ? undefined : results[0]!.toolCallId;
}

export function emptyReplyGuard(log: (line: string) => void = (line) => console.warn(line)) {
	const retried = new Set<string>();
	/** `stream`, the model's reply to `messages`; `session`: the request's provider session, one per conversation. */
	return (stream: AssistantMessageEventStream, messages: readonly Message[], session = ""): AssistantMessageEventStream => {
		const owed = owedReply(messages);
		if (owed === undefined) return stream;
		const key = `${session}:${owed}`;
		const judged = (message: AssistantMessage): AssistantMessage | undefined => {
			if (!isEmpty(message)) {
				// Some providers use call ids again (call_0): a later round starts over.
				retried.delete(key);
				return undefined;
			}
			const again = !retried.delete(key);
			if (again) {
				retried.add(key);
				if (retried.size > REMEMBERED) retried.delete(retried.values().next().value!);
			}
			const model = `${message.provider}/${message.model}`;
			const blocks = message.content.map((block) => block.type).join(",") || "none";
			log(`empty reply from ${model}: stopReason ${message.stopReason} (${message.rawStopReason ?? "?"}), blocks ${blocks}, output tokens ${message.usage.output}; ${again ? "asking again" : "a second time"}`);
			// pi-durable retries an error worded as a provider's passing one (pi-ai `isRetryableAssistantError`), and no other.
			const errorMessage = again
				? `Provider returned an error: ${model} ended its turn with an empty reply.`
				: `${model} ended its turn with an empty reply twice, so this stopped before it was finished. Send a message to go on.`;
			return { ...message, stopReason: "error", errorMessage };
		};
		const out = createAssistantMessageEventStream();
		void (async () => {
			for await (const event of stream) {
				const failed = event.type === "done" ? judged(event.message) : undefined;
				if (failed !== undefined) {
					out.push({ type: "error", reason: "error", error: failed });
					out.end(failed);
					return;
				}
				out.push(event);
			}
			out.end(await stream.result());
		})();
		return out;
	};
}
