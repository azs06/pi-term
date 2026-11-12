/*
 * What a message offers under it (Rows.tsx MessageActions) and in its long-press menu (MessageMenu.tsx): which
 * actions, what Copy copies, and what Edit puts in the composer.
 */
import type { AssistantItem, TranscriptItem, UserItem } from "../../store/types.ts";

export type MessageAction = "copy" | "edit" | "react";

/**
 * A message's actions. A settled reply (its last text, which carries the entry its reactions go to): Copy and React. The
 * user's own message: Copy and Edit; one they tagged this agent in from another chat (`via`) is not theirs to edit here,
 * so Copy only. A reply still streaming, and every other row (tools, thinking, notices, cards), has none.
 */
export function actionsFor(item: TranscriptItem): MessageAction[] {
	if (item.kind === "assistant") return !item.live && item.entry !== undefined ? ["copy", "react"] : [];
	if (item.kind === "user") return item.via === undefined ? ["copy", "edit"] : ["copy"];
	return [];
}

/** What Copy copies: the message's own text, as written (a reply's Markdown source, not its drawn HTML). */
export function copyText(item: UserItem | AssistantItem): string {
	return item.text;
}

/**
 * The newest reply, when it is the chat's last word: its row always shows its actions. Read back from the end past rows
 * that aren't messages (tools, thinking, notices); a message of the user's after it, or a reply still streaming, means
 * there is none.
 */
export function lastReplyId(ids: readonly string[], items: ReadonlyMap<string, TranscriptItem>): string | undefined {
	for (let i = ids.length - 1; i >= 0; i--) {
		const id = ids[i] as string;
		const item = items.get(id);
		if (item?.kind === "user") return undefined;
		if (item?.kind === "assistant") return !item.live && item.entry !== undefined ? id : undefined;
	}
	return undefined;
}

/**
 * The composer's text after Edit: the message's words, to change and send as a new message. Words already typed there
 * are kept, the message's after them, so Edit never throws a draft away.
 */
export function editedDraft(draft: string, text: string): string {
	return draft.trim() === "" ? text : `${draft.replace(/\s+$/, "")}\n\n${text}`;
}
