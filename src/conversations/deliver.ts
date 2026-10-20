import { type ConversationId, ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";

/**
 * Where reminders, tickers and background helpers deliver (docs/threads.md §16.3): into the chat that set them. Each
 * record keeps that chat's conversation id as `deliverTo`, left out for the main chat, so a record from before threads
 * had these tools is the main chat's. Deleting a thread cancels what it set; anything left over for a thread deleted
 * since (a race with the delete) is dropped when it comes due, never sent to the main chat instead: its words would
 * become the main chat's memory, and deleting a thread is how its content goes (§16.1).
 *
 * An agent's chat is one like a thread's (§18.3): what it sets delivers there, and deleting the agent cancels it.
 * A temporary chat sets none of them: it ends when the user leaves it, and they would outlive it.
 */

/**
 * What a conversation is to these tools: the main chat, a thread, a dedicated agent's chat (docs/threads.md §18.3, its
 * own like a thread's), a temporary chat, or none of the user's (a helper's, a job's).
 */
export type ChatKind = "main" | "thread" | "agent" | "temp";
export type ChatOf = (conversationId: ConversationId) => ChatKind | undefined;

/** Without the AgentDO's index of chats (tests, a bare extension): the main chat only. */
export const mainChatOnly: ChatOf = (id) => (id === ROOT_CONVERSATION_ID ? "main" : undefined);

/** The `deliverTo` a record set from this conversation keeps: none for the main chat. */
export function deliverToOf(conversationId: ConversationId): number | undefined {
	return conversationId === ROOT_CONVERSATION_ID ? undefined : (conversationId as unknown as number);
}

/** Whether a record belongs to this conversation's chat (one without `deliverTo` is the main chat's). */
export function deliversTo(record: { readonly deliverTo?: number }, conversationId: ConversationId): boolean {
	return record.deliverTo === deliverToOf(conversationId);
}
