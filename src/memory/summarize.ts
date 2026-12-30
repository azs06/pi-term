import type { AssistantMessage, Context, Message, Models, ThinkingLevel } from "@earendil-works/pi-ai";
import type { ModelRef } from "@earendil-works/pi-durable";
import { COMPACT } from "./prompts.ts";
import { bytes, CUT } from "./view.ts";

// Apart from Memory so that `npm run eval:memory` (evals/memory.ts) runs what production runs.

/** A model that summarizes, and how it is asked. */
export type CompactorFallback = ModelRef & { readonly reasoning?: ThinkingLevel; readonly sessionId?: string };

export type LineOptions = { readonly node: number; readonly tries: number; readonly callMs: number; readonly lastTryReasoning?: ThinkingLevel };

/** What each means: MemoryOptions. */
export const LINE: LineOptions = { node: 512, tries: 3, callMs: 30_000, lastTryReasoning: "high" };

/** The model could not be asked, or its provider answered with an error. */
export class CompactorError extends Error {}

/** Cut text to at most `limit` UTF-8 bytes without splitting a character. */
export function cutBytes(text: string, limit: number): string {
	const encoded = new TextEncoder().encode(text);
	if (encoded.byteLength <= limit) return text;
	return new TextDecoder().decode(encoded.slice(0, limit)).replace(/�$/, "");
}

/** Cut text to at most `limit` UTF-8 bytes, keeping its start and its end: a reply's question is at its end. */
export function cutMiddle(text: string, limit: number): string {
	const encoded = new TextEncoder().encode(text);
	if (encoded.byteLength <= limit) return text;
	const mark = ` … ${CUT} … `;
	const half = Math.floor((limit - bytes(mark)) / 2);
	let from = encoded.byteLength - half;
	while ((encoded[from]! & 0xc0) === 0x80) from++; // not inside a character
	return `${cutBytes(text, half)}${mark}${new TextDecoder().decode(encoded.subarray(from))}`;
}

function assistantText(message: AssistantMessage): string {
	return message.content
		.filter((block) => block.type === "text")
		.map((block) => (block as { text: string }).text)
		.join("")
		.trim();
}

/**
 * Flash on OpenCode Go thinks unless told not to, and pi-ai's catalog says it can't be told. It can (docs/compactor-eval.md):
 * the line comes in a third of the time. Here and not in the provider, as a chat with no level set should think.
 */
const thinksUnasked = ({ provider, modelId }: CompactorFallback) => provider === "opencode-go" && modelId === "deepseek-v4.1-flash";

/** One line from one model, the shortest of its tries. `onReply`: each reply that was paid for. */
export async function summarize(models: Models, compactor: CompactorFallback, request: readonly Message[], options: LineOptions, onReply: (reply: AssistantMessage) => void): Promise<string> {
	const model = models.getModel(compactor.provider, compactor.modelId);
	if (model === undefined) throw new CompactorError(`compactor model ${compactor.provider}/${compactor.modelId} is not available`);
	const messages = [...request];
	const { node: limit, tries: most, callMs, lastTryReasoning } = options;
	const tries: string[] = [];
	const shortest = () => tries.reduce((a, b) => (bytes(b) < bytes(a) ? b : a));
	for (;;) {
		const last = tries.length === most;
		const reasoning = last ? lastTryReasoning : compactor.reasoning;
		let reply: AssistantMessage;
		try {
			reply = await models.completeSimple(model, { systemPrompt: COMPACT, messages } satisfies Context, {
				reasoning,
				sessionId: compactor.sessionId,
				signal: AbortSignal.timeout(callMs),
				...(reasoning === undefined && thinksUnasked(compactor) && { onPayload: (payload: unknown) => ({ ...(payload as object), thinking: { type: "disabled" } }) }),
			});
		} catch (error) {
			if (last) return shortest(); // that try only shortens a line there is already
			throw new CompactorError(error instanceof Error ? error.message : String(error));
		}
		const failed = reply.stopReason === "error" || reply.stopReason === "aborted";
		if (failed && last) return shortest();
		if (failed) throw new CompactorError(reply.errorMessage ?? reply.stopReason);
		onReply(reply);
		const line = assistantText(reply);
		if (!line) throw new Error("empty summary");
		tries.push(line);
		const size = bytes(line);
		if (size <= limit || tries.length > most || (tries.length === most && lastTryReasoning === undefined)) break;
		messages.push(reply, {
			role: "user",
			content: `That line is ${size} bytes; the limit is ${limit}. It must end where it is cut here:\n${cutBytes(line, limit)}| ← LIMIT`,
			timestamp: Date.now(),
		});
	}
	return shortest();
}
