 // Unread state and what this page reports as shown (docs/threads.md §18.8)
import { shallow } from "zustand/shallow";
import { forgetSentOnReset, inSightOf, markUnread, seenToSend, shownUnread, unreadOf } from "../state.js";
import { MEDIA, mediaQuery } from "../lib/media.ts";
import { app, patch, type ConvView } from "./app.ts";
import { useLiveConv, useApp } from "./hooks.ts";
import { isConnected, sendRaw } from "./connection.ts";
import { current, same } from "./conversation.ts";
import { protocol } from "./protocol.ts";
import type { LastMessage, Mark, State, Summary } from "./types.ts";

/** The chat marked unread while it was the one shown: not counted as read until the user has gone to another (markAgentUnread). */
export const heldUnread = new Set<number>();
/** Each chat's last "Mark as unread" reset this device has taken in (its `at`). */
const resetsSeen = new Map<number, number>();

 /** Returns whether this call held it, so a failed request can let it go again. */
export function holdUnread(id: number): boolean {
	const held = !heldUnread.has(id);
	heldUnread.add(id);
	return held;
}

export function trackUnread(): void {
	const state = current();
	const { ui, session, prefs, chats } = app.getState();
	// Before the first frame nothing is known: no row is unread, and no mark is dropped.
	if (state.summaries.length === 0) {
		if (chats.inSight !== undefined) patch("chats", { inSight: undefined });
		return;
	}
	const sight = inSightOf({
		tab: ui.tab,
		visible: document.visibilityState === "visible",
		loaded: session.loadedFocus,
		focusId: state.focusId,
		dialog: document.querySelector("dialog[open]") !== null,
		drawer: prefs.sidebarOpen && !mediaQuery(MEDIA.wide).matches,
	});
	// A chat marked unread is held so until the user goes to another chat: a drawer or dialog over it doesn't end that.
	for (const id of heldUnread) if (id !== state.focusId) heldUnread.delete(id);
	const inSight = sight !== undefined && heldUnread.has(sight) ? undefined : sight;
	// A "Mark as unread" made on any device: what this one last said it showed of that chat no longer holds, so showing
	// it says so again (and the server ends the reset), even at the same entry.
	forgetSentOnReset(state.summaries, resetsSeen, protocol.seenSent);
	// What is unread is the server's (docs/threads.md §18.8): this device says what it showed, and every device's showing
	// counts.
	if (isConnected()) {
		const seen = seenToSend(state as State, inSight, protocol.seenSent);
		if (seen && sendRaw(seen)) protocol.seenSent.set(seen.conversationId, seen.entryId);
	}
	const next = markUnread(chats.marks, state.summaries, inSight);
	// markUnread builds a new object every time: kept while equal, so nothing reading the marks (or saving them) runs.
	const marks = same(next, chats.marks) ? chats.marks : next;
	if (marks !== chats.marks || inSight !== chats.inSight) patch("chats", { marks, inSight });
}

const watched = (s: ReturnType<typeof app.getState>) => [s.conv.summaries, s.conv.focusId, s.conv.ids, s.session.loadedFocus, s.session.connected, s.ui.tab, s.prefs.sidebarOpen] as const;

/** Keep the marks current from now on (main.tsx, once). */
export function installUnread(): () => void {
	const track = () => trackUnread();
	const stop = app.subscribe(watched, track, { equalityFn: shallow });
	document.addEventListener("visibilitychange", track);
	// A dialog closing, or the drawer, uncovers the chat: what came while it was covered is read now (`close` doesn't
	// bubble, so it is captured; the drawer is prefs.sidebarOpen, watched above).
	document.addEventListener("close", track, true);
	const wide = mediaQuery(MEDIA.wide);
	wide.addEventListener("change", track);
	trackUnread();
	return () => {
		stop();
		document.removeEventListener("visibilitychange", track);
		document.removeEventListener("close", track, true);
		wide.removeEventListener("change", track);
	};
}

export type ChatSummary = Summary & { unread: number };

export type SummaryInputs = {
	summaries: Summary[];
	focusId: number;
	loadedFocus: number | undefined;
	last: LastMessage | undefined;
	busy: boolean;
	marks: Record<string, Mark>;
	inSight: number | undefined;
};

export const summaryInputs = (s: ReturnType<typeof app.getState>, conv: ConvView = s.conv): SummaryInputs => ({
	summaries: conv.summaries,
	focusId: conv.focusId,
	loadedFocus: s.session.loadedFocus,
	last: conv.last,
	busy: conv.busy,
	marks: s.chats.marks,
	inSight: s.chats.inSight,
});

/**
 * A conversation's row as the sidebar shows it: the server's summary (the last thing said, busy), with the one on
 * screen taken from its own transcript (a reply's words show as they stream, and busy follows its events).
 */
export function chatSummary(id: number, inputs: SummaryInputs, fallback?: Partial<Omit<Summary, "kind">> & { kind?: string }): ChatSummary {
	const row = (inputs.summaries.find((r) => r.id === id) ?? fallback ?? { id, kind: "thread", title: "", updatedAt: 0, pinned: false, busy: false }) as Summary;
	if (id !== inputs.focusId || inputs.loadedFocus !== id) return { ...row, unread: unreadOf(inputs.marks[id], row) };
	const last = inputs.last;
	// Covered (a dialog, the phone's drawer), what came meanwhile is still unread.
	return {
		...row,
		// The transcript's last message, which names no entry
		...(last && { last: { ...last, at: last.at ?? row.last?.at } as Summary["last"] }),
		busy: inputs.busy,
		unread: shownUnread(id, inputs.inSight, inputs.marks[id], row),
	};
}

/**
 * chatSummary for one row, as a hook (the agents' rows): each selects only its own mark, and only the row of the chat
 * on screen reads the live words, so a streaming reply redraws no other row.
 */
export function useChatSummary(row: Summary): ChatSummary {
	const live = useApp((s) => s.conv.focusId === row.id && s.session.loadedFocus === row.id);
	const mark = useApp((s) => s.chats.marks[row.id]);
	const inSight = useApp((s) => (live ? s.chats.inSight : undefined));
	const last = useLiveConv((c) => (live ? c.last : undefined));
	const busy = useApp((s) => (live ? s.conv.busy : row.busy));
	if (!live) return { ...row, unread: unreadOf(mark, row) };
	// Covered (a dialog, the phone's drawer), what came meanwhile is still unread.
	return { ...row, ...(last && { last: { ...last, at: last.at ?? row.last?.at } as Summary["last"] }), busy, unread: shownUnread(row.id, inSight, mark, row) };
}
