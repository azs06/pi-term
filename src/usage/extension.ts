import type { AssistantMessage } from "@earendil-works/pi-ai";
import { type ConversationId, defineExtension, GenerationTask, hook } from "@earendil-works/pi-durable";
import { callFrom, type UsageLedger } from "./ledger.ts";

/**
 * A conversation of the user's other than the main chat, as the ledger counts it; or side work an agent started (its
 * helpers), counted as side work but against that agent (docs/threads.md §18.11).
 */
export type ChatSource = { readonly source: "thread" } | { readonly source: "agent" | "side"; readonly agentId: string };

/**
 * Writes every answer the provider sends into the usage ledger, in the main chat and in side conversations alike (a
 * job run, a helper): they are all one Harness, and a conversation's agent lists this extension. `viaMac` names the
 * providers relayed through the Mac's own login, which pi-term isn't billed for. `chatOf`: what a conversation other
 * than the main chat is to the ledger, when it is one of the user's: another chat (docs/threads.md) or an agent's
 * (§18.11, with its id), counted apart from the main chat and from side work.
 */
export function usageExtension(
	ledger: () => UsageLedger | undefined,
	root: () => ConversationId,
	viaMac: (provider: string) => boolean,
	chatOf: (conversationId: ConversationId) => ChatSource | undefined = () => undefined,
) {
	return defineExtension({
		name: "usage",
		hooks: [
			hook(GenerationTask, {
				afterResponse(message: AssistantMessage, api) {
					try {
						const chat = api.conversationId === root() ? { source: "chat" as const } : (chatOf(api.conversationId) ?? { source: "side" as const });
						const call = callFrom(message, chat.source, Date.now(), viaMac);
						if (call !== undefined) ledger()?.record({ ...call, conversationId: api.conversationId, ...("agentId" in chat && chat.agentId !== undefined ? { agentId: chat.agentId } : {}) });
					} catch (error) {
						// Keeping score must never fail a reply.
						console.warn(`usage not recorded: ${String(error)}`);
					}
				},
			}),
		],
	});
}
