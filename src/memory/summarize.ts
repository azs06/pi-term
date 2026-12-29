import type { AssistantMessage, Context, Message, Models, ThinkingLevel } from "@earendil-works/pi-ai";
import type { ModelRef } from "@earendil-works/pi-durable";
import { COMPACT } from "./prompts.ts";
import { bytes } from "./view.ts";

// Apart from Memory so that `npm run eval:memory` (evals/memory.ts) runs what production runs.

/** A model that summarizes, and how it is asked. */
export type CompactorFallback = ModelRef & { readonly reasoning?: ThinkingLevel; readonly sessionId?: string };

export type LineOptions = { readonly node: number; readonly tries: number; readonly lastTryReasoning?: ThinkingLevel };

/** What each means: MemoryOptions. */
export const LINE: LineOptions = { node: 512, tries: 3, lastTryReasoning: "high" };

/** The model could not be asked, or its provider answered with an error. */
export class CompactorError extends Error {}

/** Cut text to at most `limit` UTF-8 bytes without splitting a character. */
export function cutBytes(text: string, limit: number): string {
	const encoded = new TextEncoder().encode(text);
	if (encoded.byteLength <= limit) return text;
	return new TextDecoder().decode(encoded.slice(0, limit)).replace(/�$/, "");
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
	const { node: limit, tries: most, lastTryReasoning } = options;
	const tries: string[] = [];
	for (;;) {
		const last = tries.length === most;
		const reasoning = last ? lastTryReasoning : compactor.reasoning;
		let reply: AssistantMessage;
		try {
			reply = await models.completeSimple(model, { systemPrompt: COMPACT, messages } satisfies Context, {
				reasoning,
				sessionId: compactor.sessionId,
				...(reasoning === undefined && thinksUnasked(compactor) && { onPayload: (payload: unknown) => ({ ...(payload as object), thinking: { type: "disabled" } }) }),
			});
		} catch (error) {
			throw new CompactorError(error instanceof Error ? error.message : String(error));
		}
		if (reply.stopReason === "error" || reply.stopReason === "aborted") throw new CompactorError(reply.errorMessage ?? reply.stopReason);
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
	return tries.reduce((a, b) => (bytes(b) < bytes(a) ? b : a));
}
