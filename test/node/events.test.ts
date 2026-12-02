import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Conversation, EntryRecord } from "@earendil-works/pi-durable";
import { expect, it } from "vitest";
import { activeEntries } from "../../src/conversations/events.ts";

/** A conversation whose history is these entries, paged newest first as `Conversation.entries()` pages it. */
function history(entries: { id: number; head?: number }[], pageSize = 2): Conversation {
	const records = entries.map((entry) => ({ ...entry, conversationId: 1, kind: entry.head === undefined ? "pi.user" : "pi.compaction" })) as unknown as EntryRecord[];
	return {
		entries: async (query: { maxEntryId?: number }, _limit: number, cursor: number | undefined) => {
			const newestFirst = records.filter((entry) => query.maxEntryId === undefined || (entry.id as unknown as number) <= query.maxEntryId).toReversed();
			const from = cursor ?? 0;
			const items = newestFirst.slice(from, from + pageSize);
			return { items, next: from + pageSize < newestFirst.length ? from + pageSize : undefined };
		},
	} as unknown as Conversation;
}

const ids = (entries: EntryRecord[]) => entries.map((entry) => entry.id);

it("reads the active transcript as pi-durable 1.0's view held it: the newest head marker, then the entries from its head", async () => {
	// 1..4, a compaction at 5 keeping from 3, 6, a second compaction at 7 keeping from 4, then 8 and 9.
	const conversation = history([{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }, { id: 5, head: 3 }, { id: 6 }, { id: 7, head: 4 }, { id: 8 }, { id: 9 }]);
	expect(ids(await activeEntries(conversation, 9 as never, BACKGROUND_CONTEXT))).toEqual([7, 4, 6, 8, 9]);
	// Up to an earlier entry: the marker before it.
	expect(ids(await activeEntries(conversation, 6 as never, BACKGROUND_CONTEXT))).toEqual([5, 3, 4, 6]);
	// Never compacted, or empty.
	expect(ids(await activeEntries(history([{ id: 1 }, { id: 2 }, { id: 3 }]), 3 as never, BACKGROUND_CONTEXT))).toEqual([1, 2, 3]);
	expect(await activeEntries(history([]), undefined, BACKGROUND_CONTEXT)).toEqual([]);
});
