/* An empty list's one action (Today, Artifacts): the main chat, its composer started with the words that fill the list. */
import { focusComposer } from "../../lib/focus.ts";
import { MAIN_CONVERSATION } from "../../state.js";
import { composeIn, goToChat } from "../../store/chat.ts";
import { current } from "../../store/conversation.ts";
import { showTab } from "../../store/route.ts";

/**
 * Main's chat with `text` in its composer and the caret after it, for the person to finish and send. No text: the
 * chat, its composer focused, what was typed there kept as it is (composeIn would add a blank line to it).
 */
export function askMain(text: string): void {
	const onMain = current().focusId === MAIN_CONVERSATION;
	// Already Main's chat under the page: the chat comes back in the page's place (composeIn only moves the URL to another).
	if (onMain) showTab("agent");
	if (text) return composeIn(MAIN_CONVERSATION, text);
	if (!onMain) {
		window.addEventListener("hashchange", () => requestAnimationFrame(focusComposer), { once: true });
		goToChat(MAIN_CONVERSATION);
	}
	requestAnimationFrame(focusComposer);
}
