/*
 * The chats seen on this page, as they last stood: opening one again draws its transcript at once, while its fresh
 * snapshot is on its way (chat.ts openChat), instead of a blank chat for the round trip. Only settled entries are kept,
 * never a live reply, running tools, queued messages or a busy flag: those come with the snapshot, which replaces
 * what was drawn from here. In memory only, for a few chats (a snapshot can be 768 KB), and never a temporary chat's.
 */
import { Lru } from "../lib/lru.ts";
import type { State } from "./types.ts";

export type ReadingPlace = { focusId: number; first: string; top: number };
export type Seen = Pick<State, "entries" | "agent" | "usage"> & { place?: ReadingPlace };

/** The current scroller, sampled by its existing scroll handler without notifying store subscribers. */
let reading: ReadingPlace | undefined;
export function setReadingPlace(place?: ReadingPlace): void {
	reading = place;
}

/** How many chats are kept: Main and the agents moved between most. */
export const SEEN_CHATS = 4;

const seen = new Lru<number, Seen>(SEEN_CHATS);

/**
 * Only a chat whose snapshot came (`loaded`: session.loadedFocus), so one left before it finished opening keeps no half
 * state; never a temporary chat, which is meant to leave nothing behind.
 */
export function keepSeen(state: Readonly<State>, loaded: number | undefined, temporary: boolean): void {
	if (temporary || loaded !== state.focusId || state.focusId <= 0) return;
	if (state.entries.length === 0) return void forgetSeen(state.focusId);
	const place = reading?.focusId === state.focusId ? reading : undefined;
	seen.set(state.focusId, { entries: [...state.entries], agent: state.agent, usage: state.usage, place });
}

/** The chat drawn from what was kept, until its snapshot comes. */
let shown: number | undefined;

export function recallSeen(id: number): Seen | undefined {
	const kept = seen.get(id);
	reading = kept?.place;
	shown = kept ? id : undefined;
	return kept;
}

export function shownFromSeen(): number | undefined {
	return shown;
}

export function snapshotCame(): void {
	shown = undefined;
}

export function forgetSeen(id?: number): void {
	if (id === undefined || reading?.focusId === id) reading = undefined;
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
