import type { FactoryMeter } from "./factory.ts";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { Context } from "@earendil-works/chord/context";
import { CompactionTask, type ConversationId, defineExtension, GenerationTask, type HookApi, hook, ProviderDoc } from "@earendil-works/pi-durable";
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
 * (§18.11, with its id), counted apart from the main chat and from side work. `session`: told each conversation's
 * provider session before its requests and after its answers, since that id is all a relayed request carries
 * (src/agent-do.ts orders the relaying machines by the chat's); this extension is the one every conversation has.
 */
export function usageExtension(
	ledger: () => UsageLedger | undefined,
	root: () => ConversationId,
	viaMac: (provider: string) => boolean,
	chatOf: (conversationId: ConversationId) => ChatSource | undefined = () => undefined,
	session: (sessionId: string, conversationId: ConversationId) => void = () => {},
	factoryMeter?: FactoryMeter,
	helperOf?: (conversationId: ConversationId) => number | undefined,
) {
	/** Tell `session` whose provider session this is (made at a conversation's first request, so known after it). */
	const noteSession = async (api: HookApi, context: Context) => {
		try {
			const sessionId = (await api.snapshot(ProviderDoc, api.conversationId, context))?.sessionId;
			if (sessionId !== undefined) session(sessionId, api.conversationId);
		} catch (error) {
			console.warn(`provider session not noted: ${String(error)}`);
		}
	};
	return defineExtension({
		name: "usage",
		hooks: [
			hook(GenerationTask, {
				beforeRequest: async (_request, api, context) => {
					if (factoryMeter) {
						const owner = helperOf?.(api.conversationId);
						if (owner !== undefined && owner !== api.conversationId) factoryMeter.incomplete(owner);
						factoryMeter.before(api.conversationId);
					}
					await noteSession(api, context);
					return undefined;
				},
				async afterResponse(message: AssistantMessage, api, context) {
					await noteSession(api, context);
					try {
						const chat = api.conversationId === root() ? { source: "chat" as const } : (chatOf(api.conversationId) ?? { source: "side" as const });
						const call = callFrom(message, chat.source, Date.now(), viaMac);
						factoryMeter?.after(api.conversationId, message.usage?.input === undefined || message.usage.output === undefined ? undefined : call);
						if (call !== undefined) ledger()?.record({ ...call, conversationId: api.conversationId, ...("agentId" in chat && chat.agentId !== undefined ? { agentId: chat.agentId } : {}) });
					} catch (error) {
						// Keeping score must never fail a reply.
						console.warn(`usage not recorded: ${String(error)}`);
					}
				},
			}),
			// A compaction asks the model too, often before its run's first request (its answer: src/agent-do.ts recordCompaction).
			hook(CompactionTask, {
				beforeCompact: async (_compaction, api, context) => {
					await noteSession(api, context);
					return undefined;
				},
			}),
		],
	});
}
