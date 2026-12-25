import { chatHash, sessionHash } from "../state.js";
import { app } from "./app.ts";
import { applyRoute, here, replaceUrl } from "./route.ts";

/**
 * A project's chat whose first message started a coding session (the summary's `handed`): whoever is on that chat goes on
 * to the session, in its place in the history, so Back leads to the project. Only as it happens: a chat opened later
 * (from the session's link back to it) stays open.
 */

/** Chats asked on this device whose hand-over it may not have seen happen: the session can start before the chat shows. */
const asked = new Set<number>();
export const chatAsked = (id: number): void => void asked.add(id);

const handedOf = (id: number): number | undefined => app.getState().conv.summaries.find((row) => row.id === id)?.handed;

export function installHanded(): void {
	let last: { id: number; handed: number | undefined } | undefined;
	const look = () => {
		const { conv, composer } = app.getState();
		const id = conv.focusId;
		const handed = handedOf(id);
		const now = asked.has(id) || (last?.id === id && last.handed === undefined);
		last = { id, handed };
		if (handed === undefined || !now || location.hash !== chatHash(id)) return;
		asked.delete(id);
		// Something being written there is for that chat.
		if (composer.draft.text.trim() || composer.draft.photos.length > 0 || composer.draft.attachments.length > 0) return;
		replaceUrl(here() + sessionHash(handed));
		applyRoute();
	};
	app.subscribe((s) => `${s.conv.focusId} ${s.conv.summaries.find((row) => row.id === s.conv.focusId)?.handed ?? ""}`, look);
}
