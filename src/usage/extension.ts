import type { AssistantMessage } from "@earendil-works/pi-ai";
import { type ConversationId, defineExtension, GenerationTask, hook } from "@earendil-works/pi-durable";
import { callFrom, type UsageLedger } from "./ledger.ts";

/**
 * Writes every answer the provider sends into the usage ledger, in the main chat and in side conversations alike (a
 * job run, a helper): they are all one Harness, and a conversation's agent lists this extension. `viaMac` names the
 * providers relayed through the Mac's own login, which pi-term isn't billed for.
 */
export function usageExtension(ledger: () => UsageLedger | undefined, root: () => ConversationId, viaMac: (provider: string) => boolean) {
	return defineExtension({
		name: "usage",
		hooks: [
			hook(GenerationTask, {
				afterResponse(message: AssistantMessage, api) {
					try {
						const call = callFrom(message, api.conversationId === root() ? "chat" : "side", Date.now(), viaMac);
						if (call !== undefined) ledger()?.record(call);
					} catch (error) {
						// Keeping score must never fail a reply.
						console.warn(`usage not recorded: ${String(error)}`);
					}
				},
			}),
		],
	});
}
