import { beforeEach, expect, it } from "vitest";
import { emptyState } from "../../public/app/state.js";
import { drawnWhole, forgetSeen, keepSeen, recallSeen, SEEN_CHATS, setReadingPlace, shownFromSeen, snapshotCame } from "../../public/app/store/seen.ts";
import type { State } from "../../public/app/store/types.ts";

const chat = (focusId: number, entries: unknown[] = [{ id: 1, kind: "message" }]): State => ({ ...(emptyState() as State), focusId, entries: entries as State["entries"] });

beforeEach(() => forgetSeen());

it("keeps a chat that finished opening, and draws it again from that until its snapshot comes", () => {
	const main = chat(1, [{ id: 1 }, { id: 2 }]);
	keepSeen(main, 1, false);
	const kept = recallSeen(1);
	expect(kept?.entries).toEqual([{ id: 1 }, { id: 2 }]);
	// A copy: the reducer changing the chat shown later doesn't change what was kept.
	expect(kept?.entries).not.toBe(main.entries);
	expect(shownFromSeen()).toBe(1);
	snapshotCame();
	expect(shownFromSeen()).toBeUndefined();
});

it("keeps nothing of a chat whose snapshot hadn't come, a temporary chat, a new chat or an empty one", () => {
	keepSeen(chat(5), undefined, false);
	keepSeen(chat(6), 1, false);
	keepSeen(chat(7), 7, true);
	keepSeen(chat(0), 0, false);
	keepSeen(chat(8, []), 8, false);
	for (const id of [5, 6, 7, 0, 8]) expect(recallSeen(id)).toBeUndefined();
	expect(shownFromSeen()).toBeUndefined();
});

it("forgets a chat left empty since it was kept, and keeps only the chats used most lately", () => {
	keepSeen(chat(3), 3, false);
	keepSeen(chat(3, []), 3, false);
	expect(recallSeen(3)).toBeUndefined();
	for (let id = 10; id < 10 + SEEN_CHATS + 1; id++) keepSeen(chat(id), id, false);
	expect(recallSeen(10)).toBeUndefined();
	expect(recallSeen(10 + SEEN_CHATS)).toBeDefined();
});

it("forgets one chat, and stops naming it as shown from what was kept", () => {
	keepSeen(chat(4), 4, false);
	recallSeen(4);
	forgetSeen(4);
	expect(shownFromSeen()).toBeUndefined();
	expect(recallSeen(4)).toBeUndefined();
});

it("calls a chat drawn whole once its whole snapshot is in, or while it is drawn from what was kept", () => {
	// Opened afresh: nothing drawn yet, so a partial snapshot is welcome.
	expect(drawnWhole(5, {})).toBe(false);
	// Its partial in: the whole is still to come.
	expect(drawnWhole(5, { loadedFocus: 5, partial: true })).toBe(false);
	// Its whole in: a reconnect's partial would cut it.
	expect(drawnWhole(5, { loadedFocus: 5, partial: false })).toBe(true);
	// Another chat's state says nothing of this one.
	expect(drawnWhole(5, { loadedFocus: 4 })).toBe(false);
	keepSeen(chat(5), 5, false);
	recallSeen(5);
	expect(drawnWhole(5, {})).toBe(true);
});

it("keeps the reading place with its own cached chat and clears it when pinned or forgotten", () => {
	const place = { focusId: 3, first: "21:0", top: 760 };
	setReadingPlace(place);
	keepSeen(chat(3), 3, false);
	keepSeen(chat(4), 4, false);
	expect(recallSeen(4)?.place).toBeUndefined();
	expect(recallSeen(3)?.place).toEqual(place);
	setReadingPlace();
	keepSeen(chat(3), 3, false);
	expect(recallSeen(3)?.place).toBeUndefined();
	setReadingPlace(place);
	forgetSeen(3);
	keepSeen(chat(3), 3, false);
	expect(recallSeen(3)?.place).toBeUndefined();
});
