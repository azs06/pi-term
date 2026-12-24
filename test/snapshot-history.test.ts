import { expect, it } from "vitest";
import { buildBoundedSnapshot, HISTORY_PAGE_BYTES, lightEntry, lightEvents, readHistoryPage } from "../src/clients.ts";

type Entry = Parameters<typeof lightEntry>[0];
const screenshot = "A".repeat(300_000);
const toolResult = (id: number, data = screenshot) =>
	({ id, conversationId: 9, kind: "pi.tool-result", model: [{ role: "toolResult", toolCallId: "t", toolName: "view_image", content: [{ type: "text", text: "shot.png:" }, { type: "image", data, mimeType: "image/png" }], isError: false, timestamp: 1 }] }) as unknown as Entry;
const plain = (id: number, size = 400) => ({ id, conversationId: 9, kind: "pi.user", model: [{ role: "user", content: "x".repeat(size) }] }) as unknown as Entry;
/** A chat's stored entries, read newest first as `Conversation.entries()` reads them, and how many were read. */
const store = (items: readonly Entry[], pageSize = Infinity) => {
	const read = { pages: 0, entries: 0 };
	const conversation = {
		entries: async (query: { minEntryId?: number; maxEntryId?: number }, limit: number, cursor: number | undefined) => {
			const matching = items.filter((entry) => (entry.id as unknown as number) <= (query.maxEntryId ?? Infinity) && (entry.id as unknown as number) >= (query.minEntryId ?? 0)).toReversed();
			const from = cursor ?? 0;
			const to = from + Math.min(limit, pageSize);
			read.pages++;
			read.entries += Math.min(to, matching.length) - from;
			return { items: matching.slice(from, to), next: to < matching.length ? to : undefined };
		},
	} as unknown as Parameters<typeof readHistoryPage>[0];
	return { conversation, read };
};
const idsOf = (entries: readonly Entry[]) => entries.map((entry) => entry.id as unknown as number);
const user = (id: number, text = "x".repeat(200)) => ({ id, conversationId: 9, kind: "pi.user", model: [{ role: "user", content: [{ type: "text", text }, { type: "image", data: screenshot, mimeType: "image/png" }] }] }) as unknown as Entry;

it("sends a tool result's images without their data, and keeps its text and a user's photo", () => {
	const light = lightEntry(toolResult(5)) as unknown as { model: { content: unknown[] }[] };
	expect(light.model[0]!.content).toEqual([{ type: "text", text: "shot.png:" }, { type: "image", mimeType: "image/png", data: "", omitted: true }]);
	expect(JSON.stringify(light).length).toBeLessThan(1000);
	// The stored entry is untouched; a user's photo is drawn in the chat, so kept.
	expect(JSON.stringify(toolResult(5)).length).toBeGreaterThan(300_000);
	const photo = user(6);
	expect(lightEntry(photo)).toBe(photo);
	const plain = toolResult(7, "");
	expect(lightEntry(plain)).toBe(plain);
});

it("pages a chat's history back from an entry, newest first within the limit, oldest first in the page", async () => {
	const { conversation } = store(Array.from({ length: 3000 }, (_, i) => plain(i + 1, 500)));
	const first = await readHistoryPage(conversation, 2001);
	const ids = idsOf(first.entries);
	expect(ids.at(-1)).toBe(2000);
	expect(ids).toEqual(ids.toSorted((a, b) => a - b));
	expect(JSON.stringify(first.entries).length).toBeLessThanOrEqual(HISTORY_PAGE_BYTES);
	expect(first.more).toBe(true);
	// Walking back reaches the first entry, and then says there is no more.
	let before = ids[0]!;
	let more = first.more;
	let pages = 1;
	while (more) {
		const page = await readHistoryPage(conversation, before);
		before = idsOf(page.entries)[0]!;
		more = page.more;
		pages++;
	}
	expect(before).toBe(1);
	expect(pages).toBeGreaterThan(2);
});

it("pages light entries, so screenshots don't crowd out the history", async () => {
	const { conversation } = store([plain(1), toolResult(2), toolResult(3), toolResult(4)]);
	const page = await readHistoryPage(conversation, 5);
	expect(idsOf(page.entries)).toEqual([1, 2, 3, 4]);
	expect(page.more).toBe(false);
	// One entry at least, however large.
	expect((await readHistoryPage(store([user(1)]).conversation, 2, 10)).entries).toHaveLength(1);
	expect(await readHistoryPage(conversation, 1)).toEqual({ entries: [], more: false });
});

it("strips a tool result's images from its message_start too, not only from its entry", () => {
	const message = { role: "toolResult", toolCallId: "t", toolName: "view_image", content: [{ type: "text", text: "shot.png:" }, { type: "image", data: screenshot, mimeType: "image/png" }], isError: false, timestamp: 1 };
	const assistant = { role: "assistant", content: [{ type: "text", text: "hi" }] };
	const events = [
		{ type: "message_start", message },
		{ type: "message_end", entry: toolResult(9) },
		{ type: "message_start", message: assistant },
	] as unknown as Parameters<typeof lightEvents>[0];
	const light = lightEvents(events);
	expect(JSON.stringify(light).length).toBeLessThan(2000);
	expect((light[0] as unknown as { message: { content: unknown[] } }).message.content[1]).toEqual({ type: "image", mimeType: "image/png", data: "", omitted: true });
	expect(light[2]).toBe(events[2]);
});

it("pages through a compacted chat's whole transcript, each compaction in its place, and reads no further than the page", async () => {
	// 1..43, compacted twice: at 21 (keeping from 11) and at 41 (keeping from 25).
	const all = Array.from({ length: 43 }, (_, i) => ({ ...plain(i + 1, 200), ...(i + 1 === 21 && { head: 11 }), ...(i + 1 === 41 && { head: 25 }) }) as unknown as Entry);
	for (const limit of [1, 300, 1000, HISTORY_PAGE_BYTES]) {
		for (let before = 0; before <= 45; before++) {
			const page = await readHistoryPage(store(all).conversation, before, limit);
			const older = idsOf(all).filter((id) => id < before);
			expect(idsOf(page.entries), `before ${before}, limit ${limit}`).toEqual(older.slice(older.length - page.entries.length));
			expect(page.entries.length > 0, `before ${before}, limit ${limit}`).toBe(older.length > 0);
			expect(page.more, `before ${before}, limit ${limit}`).toBe(page.entries.length < older.length);
		}
	}
	// A small page of a long chat costs one read of storage, not the chat.
	const { conversation, read } = store(all, 5);
	expect((await readHistoryPage(conversation, 43, 300)).more).toBe(true);
	expect(read).toEqual({ pages: 1, entries: 5 });
});

it("buildBoundedSnapshot fires onPartial from the window before backfill, bounds storage reads, and respects stale()", async () => {
	const baseSnapshot = (entries: Entry[], extra: { tail?: number; before?: number } = {}) =>
		({
			type: "snapshot" as const,
			entries,
			...(extra.tail !== undefined ? { tail: extra.tail as never } : {}),
			...(extra.before !== undefined ? { before: extra.before as never } : {}),
			tools: [],
			compactions: [],
			inbox: [],
			agent: { model: null, thinkingLevel: "off" } as never,
			usage: {} as never,
		});

	// 1. Long chat: 500 entries in storage, window holds 491..500 (`before: 490`), a compaction among them.
	// `onPartial` must fire BEFORE any storage page is read, and backfill stops once `maxBytes` is reached.
	const all500 = Array.from({ length: 500 }, (_, i) => ({ ...plain(i + 1), ...(i + 1 === 488 && { head: 480 }) }) as unknown as Entry);
	const long = store(all500, 20);
	const partials: { ids: number[]; truncated: number; pages: number }[] = [];
	const built = await buildBoundedSnapshot(long.conversation, baseSnapshot(all500.slice(490), { tail: 500, before: 490 }), {
		parts: true,
		maxBytes: 12_000,
		firstBytes: 2_000,
		onPartial: (frame) => partials.push({ ids: idsOf(frame.snapshot.entries), truncated: frame.truncated, pages: long.read.pages }),
	});
	expect(built).toBeDefined();
	expect(partials).toHaveLength(1);
	expect(partials[0]!.pages).toBe(0); // partial sent BEFORE backfill reads
	expect(partials[0]!.ids.at(-1)).toBe(500);
	expect(partials[0]!.truncated).toBeGreaterThan(0);
	// Stopped well before reading all 500 entries (500 / 20 = 25 pages).
	expect(long.read.pages).toBeLessThan(5);
	expect(built!.truncated).toBeGreaterThan(0);
	// The newest entries without a gap, past the compaction (488) and what it summarizes too.
	const kept = idsOf(built!.snapshot.entries);
	expect(kept[0]).toBeLessThan(480);
	expect(kept).toEqual(idsOf(all500).slice(kept[0]! - 1));
	expect("tail" in built!.snapshot).toBe(false);
	expect("before" in built!.snapshot).toBe(false);

	// 2. Oversized newest entry is still kept (never drops to 0 entries).
	const huge = plain(1, 5_000);
	const oversized = await buildBoundedSnapshot(store([huge]).conversation, baseSnapshot([huge], { tail: 1 }), { maxBytes: 1_000 });
	expect(oversized!.snapshot.entries.map((e) => e.id)).toEqual([1]);

	// 3. `stale()` returning true aborts backfill and returns undefined.
	let checks = 0;
	const aborted = await buildBoundedSnapshot(store(all500, 5).conversation, baseSnapshot(all500.slice(495), { tail: 500, before: 495 }), {
		stale: () => ++checks >= 2,
		maxBytes: 100_000,
	});
	expect(aborted).toBeUndefined();

	// 4. Window already fills >= maxBytes with 0 in-window drops while `raw.before` exists: skips backfill AND still sets truncated > 0.
	const unread = store(all500);
	const fullWindow = await buildBoundedSnapshot(unread.conversation, baseSnapshot([plain(500, 2_000)], { tail: 500, before: 499 }), { maxBytes: 1_000 });
	expect(unread.read.pages).toBe(0);
	expect(fullWindow!.snapshot.entries.map((e) => e.id)).toEqual([500]);
	expect(fullWindow!.truncated).toBeGreaterThan(0);
});
