import { defineExtension, section } from "@earendil-works/pi-durable";

/**
 * What a temporary chat's agent is told (docs/threads.md §3.3, §7): nothing of the chat is meant to last. It has no
 * memory to write to (that is the main chat's), but the files every chat shares (USER.md, the notes repo, skills) are
 * within reach, so the prompt asks it to leave them alone unless the user asks in this chat. Kept as a thread ("Keep it
 * as a chat"), the conversation loses this extension.
 */
export const TEMP_CHAT_PROMPT = `## Temporary chat

This is a temporary chat. The user asked for nothing of it to be kept: it is in no chat list or search, nothing of it reaches your memory or the main chat, and it is deleted when they leave it. Don't write anything about this conversation or the user into lasting places (USER.md, the notes repo, skills, or other files kept for later) unless the user asks you to in this chat. Work they ask for (code, files in a project) is theirs to keep as usual.`;

export const TEMP_CHAT_EXTENSION = "temp-chat";

export function tempChatNoticeExtension() {
	return defineExtension({ name: TEMP_CHAT_EXTENSION, sections: [section("temporary-chat", () => TEMP_CHAT_PROMPT)] });
}
