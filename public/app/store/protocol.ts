/*
 * The client protocol's own state: what the socket has asked and not yet heard back. Plain module state, never drawn;
 * store/connection.ts and store/chat.ts share it, and state.js's helpers (resendOnOpen, acceptOpened, queueEnd,
 * settleEnd, keepAnswer, seenToSend) are its tested rules. What the UI shows of it is published to `session`.
 */
import type { Draft, Outgoing, Temp } from "./types.ts";

/** The focus while a new chat is being made: no conversation has this id, so every frame naming one is dropped. */
export const PENDING_CHAT = 0;

/** An `open` (state.js resendOnOpen reads its `conversation`). */
export type Open = { type: "open"; conversation: number | "main" | { new: "thread" | "temp"; model?: { provider: string; modelId: string } }; requestId: string };
export type End = { type: "end"; conversationId: number; requestId: string; at?: number };
export type Keeping = { id: number; requestId: string; proceed: () => void };

export const protocol = {
	/**
	 * Sends not yet acknowledged; replayed on reconnect with the same requestId, which the agent deduplicates. Submits
	 * are kept on this device too (store/unsent.ts), so a reload or a closed tab replays them as well.
	 */
	outbox: new Map<string, Outgoing>(),
	/** The `open` sent last and not yet answered by `opened` (asked for again on reconnecting, for a new chat). */
	pendingOpen: undefined as Open | undefined,
	/** When `pendingOpen` was first sent (a new chat's isn't replayed once the server has forgotten its requestId). */
	pendingOpenAt: undefined as number | undefined,
	/** The requestId of the last `open` sent: its `opened` is the one that counts. */
	lastOpen: undefined as string | undefined,
	/** The requestId of a New chat's `open`, whose `opened` pushes the chat's URL (so Back goes to the chat before). */
	newChatRequest: undefined as string | undefined,
	/**
	 * What was sent to a new chat before it was made (a message typed at once), by its `open`'s requestId: sent to the
	 * chat when that `opened` names it, even if another chat is shown by then; back in a draft if it wasn't made.
	 */
	heldForChat: new Map<string | undefined, Outgoing[]>(),
	/** Each chat's unsent draft but the one on screen (that one is `composer.draft`), by chat id; kept on this device by store/unsent.ts. */
	drafts: new Map<number, Draft>(),
	/** The temporary chat, while there is one (published as session.temp). */
	temp: undefined as Temp | undefined,
	/**
	 * Ends asked for and not yet answered, by the temporary chat's id (state.js queueEnd): sent again on each new socket,
	 * and kept on this device too (state.js storeEnd), so a reload or a closed tab doesn't drop one.
	 */
	pendingEnds: new Map<number, End>(),
	/** A keep sent and not yet answered: the chat stays temporary on this page until its ack. */
	keeping: undefined as Keeping | undefined,
	/** The newest entry this page told the server it showed, by conversation (state.js seenToSend). */
	seenSent: new Map<number, number>(),
};
