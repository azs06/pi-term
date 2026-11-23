/*
 * The chats seen on this page, as they last stood: opening one again draws its transcript at once, while its fresh
 * snapshot is on its way (chat.ts openChat), instead of a blank chat for the round trip. Only settled entries are kept,
 * never a live reply, running tools, queued messages or a busy flag: those come with the snapshot, which replaces
 * what was drawn from here. In memory only, for a few chats (a snapshot can be 768 KB), and never a temporary chat's.
 */
import { Lru } from "../lib/lru.ts";
import type { State } from "./types.ts";

/** What a chat seen before is drawn from until its snapshot comes. */
export type Seen = Pick<State, "entries" | "agent" | "usage">;

/** How many chats are kept: Main and the agents moved between most. */
export const SEEN_CHATS = 4;

const seen = new Lru<number, Seen>(SEEN_CHATS);

/**
 * Keep the chat shown as it stands, as it is left. Only one whose snapshot came (`loaded`: session.loadedFocus is its
 * id), so a chat left before it finished opening keeps no half state; not a temporary chat, which is meant to leave
 * nothing behind.
 */
export function keepSeen(state: Readonly<State>, loaded: number | undefined, temporary: boolean): void {
	if (temporary || loaded !== state.focusId || state.focusId <= 0) return;
	if (state.entries.length === 0) return void forgetSeen(state.focusId);
	seen.set(state.focusId, { entries: [...state.entries], agent: state.agent, usage: state.usage });
}

/** The chat drawn from what was kept, until its snapshot comes. */
let shown: number | undefined;

/** The chat as it was last seen on this page, if it was: drawn from it until its snapshot comes (snapshotCame). */
export function recallSeen(id: number): Seen | undefined {
	const kept = seen.get(id);
	shown = kept ? id : undefined;
	return kept;
}

/** The chat shown from what was kept, its snapshot not in yet. */
export function shownFromSeen(): number | undefined {
	return shown;
}

/** The chat shown is the server's own copy now. */
export function snapshotCame(): void {
	shown = undefined;
}

/** Forget a chat (deleted, say), or every chat (signed out). */
export function forgetSeen(id?: number): void {
	if (id === undefined) seen.clear();
	else seen.delete(id);
	if (id === undefined || id === shown) shown = undefined;
}

/**
 * Whether the chat shown is drawn whole already, so a partial snapshot of it (its newest entries, the whole following)
 * would only cut it to its tail and draw it again: its whole snapshot is in (a reconnect), or it is drawn from what was
 * kept of it.
 */
export function drawnWhole(focusId: number, session: { loadedFocus?: number; partial?: boolean }): boolean {
	return (session.loadedFocus === focusId && !session.partial) || shown === focusId;
}
