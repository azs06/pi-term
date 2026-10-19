import type { AssistantMessage } from "@earendil-works/pi-ai";
import { type ConversationId, defineExtension, GenerationTask, hook } from "@earendil-works/pi-durable";
import { callFrom, type UsageLedger } from "./ledger.ts";

/**
 * Writes every answer the provider sends into the usage ledger, in the main chat and in side conversations alike (a
 * job run, a helper): they are all one Harness, and a conversation's agent lists this extension. `viaMac` names the
 * providers relayed through the Mac's own login, which pi-term isn't billed for. `isThread`: a conversation that is
 * another chat of the user's (docs/threads.md), counted apart from the main chat and from side work.
 */
export function usageExtension(
	ledger: () => UsageLedger | undefined,
	root: () => ConversationId,
	viaMac: (provider: string) => boolean,
	isThread: (conversationId: ConversationId) => boolean = () => false,
) {
	return defineExtension({
		name: "usage",
		hooks: [
			hook(GenerationTask, {
				afterResponse(message: AssistantMessage, api) {
					try {
						const source = api.conversationId === root() ? "chat" : isThread(api.conversationId) ? "thread" : "side";
						const call = callFrom(message, source, Date.now(), viaMac);
						if (call !== undefined) ledger()?.record({ ...call, conversationId: api.conversationId });
					} catch (error) {
						// Keeping score must never fail a reply.
						console.warn(`usage not recorded: ${String(error)}`);
					}
				},
			}),
		],
	});
}
