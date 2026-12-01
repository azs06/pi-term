/*
 * Main's threads (docs/threads.md §5), the actions on them: rename or pin (shown at once, then as the server's list has
 * it) and delete (confirmed in #chat-delete, which App renders apart from the sidebar, so the chat being deleted is kept
 * here for it).
 */
import { createStore } from "zustand/vanilla";
import { toast } from "../../lib/toast.ts";
import { commit, current } from "../../store/conversation.ts";
import { api, type ApiError } from "../../store/queries.ts";
import { applyRoute, here, replaceUrl } from "../../store/route.ts";
import type { State } from "../../store/types.ts";

export type Chat = State["conversations"][number];

/** A chat's name as the list shows it: an untitled one is a new chat. */
export const chatName = (chat: { title?: string } | undefined): string => chat?.title || "New chat";

/** Each chat's newest title change still in flight: only it may set or take back the name shown (patchChat). */
const titleChanges = new Map<number, number>();
let titleChangeSeq = 0;

/**
 * Rename or pin a chat: shown at once, then as the server's list has it. A rename shows the title the server saved
 * (it tidies spaces), and a refused one puts the name before it back, on its row and in the bar (a coding session's
 * name is only in the bar), also when the chat was opened meanwhile. A rename overtaken by a newer one of the same chat
 * changes nothing when it settles: the newer one's name stands.
 */
export async function patchChat(id: number, change: { title?: string; pinned?: boolean }, done?: string): Promise<void> {
	const before = current().conversations.find((c) => c.id === id);
	const changed = before && { ...before, ...change };
	const renaming = change.title !== undefined;
	// The name shown before: its row's, else the bar's (a session's).
	const priorTitle = before?.title ?? (id === current().focusId ? current().focus.title : undefined);
	const token = renaming ? ++titleChangeSeq : 0;
	if (renaming) titleChanges.set(id, token);
	const newest = () => !renaming || titleChanges.get(id) === token;
	commit((s) => {
		if (changed) s.conversations = s.conversations.map((c) => (c === before ? changed : c));
		if (id === s.focusId && renaming) s.focus = { ...s.focus, title: change.title! };
	});
	try {
		const saved = await api<{ title?: unknown }>(`/conversations/${id}`, { method: "PATCH", body: JSON.stringify(change) });
		const title = typeof saved?.title === "string" ? saved.title : undefined;
		if (renaming && newest() && title !== undefined && title !== change.title) {
			commit((s) => {
				s.conversations = s.conversations.map((c) => (c.id === id && c.title === change.title ? { ...c, title } : c));
				if (id === s.focusId && s.focus.title === change.title) s.focus = { ...s.focus, title };
			});
		}
		if (done) toast("info", done);
	} catch (error) {
		const back = newest();
		commit((s) => {
			// Only the row changed here goes back: a list that came since is the server's.
			if (before && back) s.conversations = s.conversations.map((c) => (c === changed ? before : c));
			// The bar too, if it still shows this rename's name (the chat may have been opened since it was sent).
			if (renaming && back && id === s.focusId && s.focus.title === change.title && priorTitle !== undefined) s.focus = { ...s.focus, title: priorTitle };
		});
		toast("error", `Could not change the chat: ${(error as Error).message ?? error}`);
	} finally {
		if (renaming && titleChanges.get(id) === token) titleChanges.delete(id);
	}
}

/** The chat #chat-delete asks about, while it is open. */
export const deleting = createStore<{ chat?: Pick<Chat, "id" | "title">; open: boolean }>(() => ({ open: false }));

/** Delete, once confirmed: ChatDeleteDialog asks, and calls deleteChat on "Delete". */
export function confirmDelete(chat: Pick<Chat, "id" | "title">): void {
	deleting.setState({ chat, open: true });
}

/** The chat goes from the list at once; the main chat takes its place if it was on screen. */
export async function deleteChat(chat: Pick<Chat, "id" | "title">): Promise<void> {
	const index = current().conversations.findIndex((c) => c.id === chat.id);
	const removed = index >= 0 ? current().conversations[index] : undefined;
	commit((s) => {
		if (removed) s.conversations = s.conversations.filter((c) => c !== removed);
	});
	if (current().focusId === chat.id) {
		replaceUrl(here());
		applyRoute();
	}
	try {
		await api(`/conversations/${chat.id}`, { method: "DELETE" });
		toast("info", "Chat deleted.");
	} catch (error) {
		// Gone already counts as deleted.
		if ((error as ApiError).status === 404) return;
		if (removed) commit((s) => void (s.conversations = [...s.conversations.slice(0, index), removed, ...s.conversations.slice(index)]));
		toast("error", `Could not delete the chat: ${(error as Error).message ?? error}`);
	}
}
