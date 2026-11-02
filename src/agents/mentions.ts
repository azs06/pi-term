/**
 * Tagging an agent with "@" (the composer's picker): the user's message goes to the chat it was typed in as usual, and
 * each agent tagged gets it in its own chat too; its answer comes back into the chat the user tagged it from.
 *
 * - The message reaches the agent as the user's, not as a message between agents: it is not counted in any chain, and
 *   it runs as the user's own turns do, paused or over its limit (src/agents/caps.ts counts only unattended work). Its
 *   header names the chat it came from, so the agent knows its answer is shown there; photos stay in that chat.
 * - Only the submit frame's `mentions` field tags anyone: an "@Writer" typed without the picker, or a header typed into
 *   a chat, does nothing. The tag's record (KV `mention:<ref>`) is written by the server before the submit, and the
 *   answer is routed by it alone.
 * - Main can be tagged too, from a thread or an agent's chat (`MAIN_MENTION`): it gets the message in its chat the same
 *   way, and its answer goes back as an agent's does.
 * - The answer goes back as a `write` (`MENTION_ANSWER_KIND`), never an input: it starts no run there, so a tag can't
 *   set two chats answering each other. The chat's model reads it on its next turn (Main through its memory, others
 *   through the entry's model line), and the app shows it as the agent's.
 */

/** Main's id among the agents tagged: Main can be tagged from a thread or an agent's chat, as an agent is. */
export const MAIN_MENTION = "main";
/** Agents one message may tag (Main counted). */
export const MAX_MENTIONED_AGENTS = 3;
/** A tag's requestId in the agent's chat, and its record's KV key: `mention:<ref>`. */
export const MENTION_PREFIX = "mention:";
/**
 * The submission a tag became in the agent's chat (KV `mention-input:<submission id>`, its ref and when): a run's end
 * names its inputs by submission id, so the refs it answered are found by them.
 */
export const MENTION_INPUT_PREFIX = "mention-input:";
export type MentionInput = { readonly ref: string; readonly at: number };
/** The entry kind of a tagged agent's answer, written into the chat it was tagged from. */
export const MENTION_ANSWER_KIND = "pt.mention-answer";
/** How long a tag's record is kept: an answer after that (a run held for days) isn't routed back. */
export const MENTION_KEEP_MS = 7 * 24 * 60 * 60_000;
/** An answer's words, at most, as written back. */
export const MENTION_ANSWER_CHARS = 16_000;

/** Where a tag came from: the chat it was typed in (0 for the main chat), and the agent it went to. */
export type MentionRecord = { readonly origin: number; readonly agentId: string; readonly at: number };

/** A tagged agent's answer, as written into the chat it was tagged from. */
export type MentionAnswerData = { readonly ref: string; readonly agentId: string; readonly name: string; readonly text: string; readonly at: number };

/** A chat's name in a header: on one line, with no brackets to end it early. */
const headerName = (name: string) => name.replace(/[[\]\s·]+/g, " ").trim() || "a chat";

/** How a tag starts in the agent's chat: the user's, from which chat, and its ref. Never `[Message from agent …`. */
export function mentionHeader(from: string, ref: string, photos = false): string {
	const left = photos ? " (photos sent with it stayed there)" : "";
	return `[The user tagged you in their chat ${headerName(from)}, where your answer is shown too${left} · ref ${ref}]`;
}

/** A tag's chat name, ref and words, or undefined for any other text. For how it is shown: nothing routes by it. */
export function parseMention(text: string): { readonly from: string; readonly ref: string; readonly body: string } | undefined {
	const match = /^\[The user tagged you in their chat (.+?), where your answer is shown too(?: \(photos sent with it stayed there\))? · ref ([^\]\s]+)\]/.exec(text);
	if (match === null) return undefined;
	return { from: match[1]!, ref: match[2]!, body: text.slice(match[0].length).replace(/^\s+/, "") };
}

/** The refs of the tags among what was said to an agent (its user entries' texts). */
export function mentionRefs(texts: readonly string[]): string[] {
	return texts.flatMap((text) => {
		const ref = parseMention(text)?.ref;
		return ref === undefined ? [] : [ref];
	});
}

/** The line the chat's model reads for an answer written back (Main reads its memory's line instead). */
export function mentionAnswerLine(data: Pick<MentionAnswerData, "name" | "agentId" | "text">): string {
	return `[${headerName(data.name)} (${data.agentId}), the agent the user tagged, answered their message in its own chat; its words, not the user's:]\n\n${data.text}`;
}
