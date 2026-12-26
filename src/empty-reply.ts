import type { AssistantMessage, AssistantMessageEventStream, Message } from "@earendil-works/pi-ai";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";

/**
 * A model sometimes ends its turn with nothing after a tool result: no text and no call. pi-durable takes any reply
 * that stops as the answer, so the task just ends, with nothing to say why. Such a reply is turned into an error here:
 * the first one that pi-durable retries (the failed attempt is left out of what the model is sent), and a second for the
 * same results one it doesn't, so the run fails and the chat says so.
 */

/** After one of these the run is over: a job's report ends it, and `run_outcome` is what an agent says at its end. */
const ENDS = new Set(["job_report", "run_outcome"]);
/** After these, saying nothing is a finished turn: a reaction stands in for a reply. */
const SILENT = new Set(["react"]);
/** Housekeeping: nothing to add after it is a finished turn when the answer was given with it, or just before. */
const AFTER_REPLY = new Set(["react", "project_notes", "agent_notes", "agent_report"]);
/** Results whose empty reply was asked for again, at most this many remembered. */
const REMEMBERED = 100;

type Block = { readonly type: string; readonly text?: string };
const says = (content: readonly Block[]) => content.some((block) => block.type === "text" && block.text?.trim());

/**
 * Whether a reply that stopped holds nothing: thinking alone says nothing to anyone. One cut off at the output limit
 * (`length`) is left as it is: asking again would likely hit the limit again, and a code review reports it (src/review/).
 */
function isEmpty(message: AssistantMessage): boolean {
	const stopped = message.stopReason === "stop" || message.stopReason === "toolUse";
	return stopped && !says(message.content) && !message.content.some((block) => block.type === "toolCall");
}

type Result = Extract<Message, { role: "toolResult" }>;

/** The tool round `turns` ends with up to `end`: the message that made the calls, and their results. */
function roundAt(turns: readonly Message[], end: number) {
	const results: Result[] = [];
	while (turns[end - 1]?.role === "toolResult") results.push(turns[--end] as Result);
	const asked = turns[end - 1];
	return results.length === 0 || asked?.role !== "assistant" ? undefined : { asked, results, before: end - 1 };
}

/**
 * Which tool results the model is owed a reply to, when saying nothing to them would leave the task unfinished: a name
 * for that round, or nothing when no reply is owed.
 */
export function owedReply(messages: readonly Message[]): string | undefined {
	const turns = messages.filter((message) => message.role !== "system");
	const last = roundAt(turns, turns.length);
	if (last === undefined) return undefined;
	const { asked, results } = last;
	if (results.some((result) => !result.isError && ENDS.has(result.toolName)) || results.every((result) => !result.isError && SILENT.has(result.toolName))) return undefined;
	// Back over the rounds of housekeeping: the answer may have come with an earlier one.
	for (let round: typeof last | undefined = last; round?.results.every((result) => !result.isError && AFTER_REPLY.has(result.toolName)); round = roundAt(turns, round.before)) {
		if (says(round.asked.content)) return undefined;
	}
	// Some providers use call ids again (call_0), so the time the calls were made is part of the name.
	return `${asked.timestamp}:${results[0]!.toolCallId}`;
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
