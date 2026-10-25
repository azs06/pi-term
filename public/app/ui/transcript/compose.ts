import { flushSync } from "react-dom";
import { composerInput } from "../../lib/focus.ts";
import { app, newDraft } from "../../store/app.ts";
import { goToChat, replaceDraft } from "../../store/chat.ts";
import { current } from "../../store/conversation.ts";
import { protocol } from "../../store/protocol.ts";

/**
 * Put `text` in chat `id`'s composer and go there, the cursor after it: Change it on an approval card ("Change the
 * reply to @alice: "), for the user to finish. What was typed there already is kept, before it.
 */
export function composeIn(id: number, text: string): void {
	const typed = (current().focusId === id ? app.getState().composer.draft.text : (protocol.drafts.get(id)?.text ?? "")).trim();
	const value = typed ? `${typed}\n\n${text}` : text;
	let done = false;
	const ready = () => {
		if (done || current().focusId !== id) return;
		done = true;
		window.removeEventListener("hashchange", ready);
		// Drawn now, so the caret can go after it.
		flushSync(() => replaceDraft({ text: value }));
		const input = composerInput.current;
		input?.focus();
		input?.setSelectionRange(value.length, value.length);
	};
	if (current().focusId === id) return ready();
	protocol.drafts.set(id, { ...(protocol.drafts.get(id) ?? newDraft()), text: value });
	// The router opens it now, or on the hashchange the URL's move fires (its listener came first, so the chat is shown).
	window.addEventListener("hashchange", ready, { once: true });
	goToChat(id);
	ready();
}
