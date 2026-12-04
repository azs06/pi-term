import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import worker, { type Env } from "../src/index.ts";
import { buildBoundedSnapshot, HISTORY_PAGE_BYTES, historyPage, lightEntry, lightEvents, readHistoryPage, viewHead } from "../src/clients.ts";

type Entry = Parameters<typeof lightEntry>[0];
const screenshot = "A".repeat(300_000);
const toolResult = (id: number, data = screenshot) =>
	({ id, conversationId: 9, kind: "pi.tool-result", model: [{ role: "toolResult", toolCallId: "t", toolName: "view_image", content: [{ type: "text", text: "shot.png:" }, { type: "image", data, mimeType: "image/png" }], isError: false, timestamp: 1 }] }) as unknown as Entry;
const user = (id: number, text = "x".repeat(200)) => ({ id, conversationId: 9, kind: "pi.user", model: [{ role: "user", content: [{ type: "text", text }, { type: "image", data: screenshot, mimeType: "image/png" }] }] }) as unknown as Entry;

it("sends a tool result's images without their data, and keeps its text and a user's photo", () => {
	const light = lightEntry(toolResult(5)) as unknown as { model: { content: unknown[] }[] };
	expect(light.model[0]!.content).toEqual([{ type: "text", text: "shot.png:" }, { type: "image", mimeType: "image/png", data: "", omitted: true }]);
	expect(JSON.stringify(light).length).toBeLessThan(1000);
	// The stored entry is untouched; a user's photo is drawn in the chat, so kept.
	expect(JSON.stringify(toolResult(5)).length).toBeGreaterThan(300_000);
	const photo = user(6);
	expect(lightEntry(photo)).toBe(photo);
	// Nothing to take: the same object.
	const plain = toolResult(7, "");
	expect(lightEntry(plain)).toBe(plain);
});

it("pages a chat's history back from an entry, newest first within the limit, oldest first in the page", () => {
	const entries = Array.from({ length: 3000 }, (_, i) => user(i + 1, "y".repeat(500)) as Entry).map((e) => ({ ...e, model: [{ role: "user", content: "y".repeat(500) }] }) as unknown as Entry);
	const first = historyPage(entries, 2001);
	const ids = first.entries.map((e) => e.id as unknown as number);
	expect(ids.at(-1)).toBe(2000);
	expect(ids).toEqual(ids.toSorted((a, b) => a - b));
	expect(JSON.stringify(first.entries).length).toBeLessThanOrEqual(HISTORY_PAGE_BYTES);
	expect(first.more).toBe(true);
	// Walking back reaches the first entry, and then says there is no more.
	let before = ids[0]!;
	let more = first.more;
	let pages = 1;
	while (more) {
		const page = historyPage(entries, before);
		before = page.entries[0]!.id as unknown as number;
		more = page.more;
		pages++;
	}
	expect(before).toBe(1);
	expect(pages).toBeGreaterThan(2);
});

it("pages light entries, so screenshots don't crowd out the history", () => {
	const entries = [user(1), toolResult(2), toolResult(3), toolResult(4)].map((e, i) => (i === 0 ? ({ ...e, model: [{ role: "user", content: "hi" }] } as unknown as Entry) : e));
	const page = historyPage(entries, 5);
	expect(page.entries.map((e) => e.id)).toEqual([1, 2, 3, 4]);
	expect(page.more).toBe(false);
	// One entry at least, however large.
	expect(historyPage([user(1)], 2, 10).entries).toHaveLength(1);
	// Before the first: nothing.
	expect(historyPage(entries, 1)).toEqual({ entries: [], more: false });
});

it("pages a compacted chat's view: its head marker leads, newer by id, and comes with the page that reaches the start", () => {
	const plain = (id: number) => ({ id, conversationId: 9, kind: "pi.user", model: [{ role: "user", content: "z".repeat(300) }] }) as unknown as Entry;
	const marker = { id: 900, conversationId: 9, kind: "pi.compaction", head: 100, data: { summary: "before" } } as unknown as Entry;
	const view = [marker, ...Array.from({ length: 2000 }, (_, i) => plain(100 + i))];
	const first = historyPage(view, 1500, 64 * 1024);
	expect(first.entries.length).toBeGreaterThan(0);
	expect(first.entries.at(-1)!.id).toBe(1499);
	expect(first.more).toBe(true);
	expect(first.entries.some((e) => e.id === 900)).toBe(false);
	let page = first;
	while (page.more) page = historyPage(view, page.entries[0]!.id as unknown as number, 64 * 1024);
	expect(page.entries[0]!.id).toBe(900);
	expect(page.entries[1]!.id).toBe(100);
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
	// Nothing to take: the same event.
	expect(light[2]).toBe(events[2]);
});

it("pages nothing before a compacted view's head marker itself, and says which compaction a view starts from", () => {
	const plain = (id: number) => ({ id, conversationId: 9, kind: "pi.user", model: [{ role: "user", content: "x" }] }) as unknown as Entry;
	const marker = { id: 12, conversationId: 9, kind: "pi.compaction", head: 9, data: {} } as unknown as Entry;
	const view = [marker, plain(9), plain(10), plain(11), plain(13)];
	expect(historyPage(view, 12)).toEqual({ entries: [], more: false });
	expect(historyPage(view, 13).entries.map((e) => e.id)).toEqual([12, 9, 10, 11]);
	expect(viewHead({ type: "snapshot", entries: view } as never)).toBe(12);
	expect(viewHead({ type: "snapshot", entries: [plain(1)] } as never)).toBeUndefined();
});

it("reads a page from storage as it would be cut from the whole view, and reads no further than the page", async () => {
	// Stored: 1..40, compacted twice (markers 21 with head 11, and 41 with head 25); and a chat never compacted.
	const text = (id: number) => ({ ...user(id), model: [{ role: "user", content: "x".repeat(200) }] });
	const stored = [...Array.from({ length: 20 }, (_, i) => text(i + 1)), { ...text(21), head: 11 }, ...Array.from({ length: 19 }, (_, i) => text(i + 22)), { ...text(41), head: 25 }, text(42), text(43)] as any[];
	for (const [marker, all] of [[stored[40], stored], [undefined, stored.filter((entry) => entry.head === undefined)]] as const) {
		let asked = 0;
		const conversation = {
			entries: async (query: { minEntryId?: number; maxEntryId?: number }, limit: number, cursor: number | undefined) => {
				const matching = all.filter((entry) => entry.id <= (query.maxEntryId ?? Infinity) && entry.id >= (query.minEntryId ?? 0)).toReversed();
				const from = cursor ?? 0;
				asked += Math.min(limit, matching.length - from);
				return { items: matching.slice(from, from + limit), next: from + limit < matching.length ? from + limit : undefined };
			},
		};
		// The view a snapshot holds: the marker, then what is not a marker from its head on.
		const view = marker === undefined ? all : [marker, ...all.filter((entry) => entry.head === undefined && entry.id >= marker.head)];
		for (const limit of [1, 300, 1000, HISTORY_PAGE_BYTES]) {
			for (let before = 0; before <= 45; before++) {
				expect(await readHistoryPage(conversation as never, marker, before, limit), `before ${before}, limit ${limit}`).toEqual(historyPage(view, before, limit));
			}
		}
		// A small page of a long chat costs one read of storage, not the chat.
		asked = 0;
		const long = { entries: (query: never, limit: number, cursor: never) => conversation.entries(query, Math.min(limit, 5), cursor) };
		expect((await readHistoryPage(long as never, marker, 43, 300)).more).toBe(true);
		expect(asked).toBeLessThanOrEqual(5);
	}
});

it("serves a chat's history only to a signed-in client, through the Worker", async () => {
	const testEnv = { ...env, PI_TERM_TOKEN: "client-only" } as Env;
	const ask = (headers: Record<string, string>) => worker.fetch(new Request("https://agent/conversations/1/entries?before=5&agent=history-gate", { headers }), testEnv);
	const refused = await ask({});
	expect(refused.status).toBeGreaterThanOrEqual(400);
	expect(refused.status).not.toBe(404);
	expect((await ask({ authorization: "Bearer wrong" })).status).toBeGreaterThanOrEqual(400);
	const allowed = await ask({ authorization: "Bearer client-only" });
	expect(allowed.status).toBe(200);
	expect(await allowed.json()).toEqual({ entries: [], more: false });
	// A chat no client may open (none such, or deleted) is refused as the socket's open is.
	const unknown = await worker.fetch(new Request("https://agent/conversations/424242/entries?before=5&agent=history-gate", { headers: { authorization: "Bearer client-only" } }), testEnv);
	expect(unknown.status).toBe(404);
});

it("buildBoundedSnapshot fires onPartial from the window before backfill, bounds storage reads, and respects compaction markers and stale()", async () => {
	const plain = (id: number, size = 400) => ({ id, conversationId: 9, kind: "pi.user", model: [{ role: "user", content: "x".repeat(size) }] }) as unknown as Entry;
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

	// 1. Long uncompacted chat: 500 entries in storage, window holds 491..500 (`before: 490`).
	// `onPartial` must fire BEFORE any storage page is read, and backfill stops once `maxBytes` is reached.
	const all500 = Array.from({ length: 500 }, (_, i) => plain(i + 1, 400));
	const events: string[] = [];
	let pagesRead = 0;
	const pagedStore = (items: Entry[], pageSize = 20) =>
		({
			id: 9 as never,
			entries: async (query: { minEntryId?: number; maxEntryId?: number }, _limit: number, cursor: number | undefined) => {
				pagesRead++;
				events.push(`read:${pagesRead}`);
				const matching = items.filter((e) => (e.id as unknown as number) <= ((query.maxEntryId as unknown as number) ?? Infinity) && (e.id as unknown as number) >= ((query.minEntryId as unknown as number) ?? 0)).toReversed();
				const from = cursor ?? 0;
				return { items: matching.slice(from, from + pageSize), next: from + pageSize < matching.length ? from + pageSize : undefined };
			},
		}) as unknown as Parameters<typeof buildBoundedSnapshot>[0];
	const partials: { ids: number[]; truncated: number; head?: number }[] = [];
	const built = await buildBoundedSnapshot(pagedStore(all500), baseSnapshot(all500.slice(490), { tail: 500, before: 490 }), {
		headMarker: async () => undefined,
		parts: true,
		maxBytes: 12_000,
		firstBytes: 2_000,
		onPartial: (frame) => {
			events.push("partial");
			partials.push({ ids: frame.snapshot.entries.map((e) => e.id as unknown as number), truncated: frame.truncated, head: frame.head });
		},
	});
	expect(built).toBeDefined();
	expect(events[0]).toBe("partial"); // partial sent BEFORE backfill reads
	expect(partials).toHaveLength(1);
	expect(partials[0]!.ids.at(-1)).toBe(500);
	expect(partials[0]!.truncated).toBeGreaterThan(0);
	// Stopped well before reading all 500 entries (500 / 20 = 25 pages).
	expect(pagesRead).toBeLessThan(5);
	expect(built!.truncated).toBeGreaterThan(0);
	expect(built!.snapshot.entries.at(-1)!.id).toBe(500);
	// Internal tail/before metadata stripped from wire snapshot.
	expect("tail" in built!.snapshot).toBe(false);
	expect("before" in built!.snapshot).toBe(false);

	// 2. Compacted chat with marker inside window: zero calls to headMarker, marker prepended when not truncated.
	const marker = { id: 50, conversationId: 9, kind: "pi.compaction", head: 48, data: { summary: "sum" } } as unknown as Entry;
	let headCalls = 0;
	const inWindow = await buildBoundedSnapshot(pagedStore([]), baseSnapshot([marker, plain(48, 50), plain(49, 50), plain(51, 50)], { tail: 51 }), {
		headMarker: async () => {
			headCalls++;
			return undefined;
		},
		maxBytes: 20_000,
	});
	expect(headCalls).toBe(0);
	expect(inWindow!.head).toBe(50);
	expect(inWindow!.truncated).toBe(0);
	expect(inWindow!.snapshot.entries.map((e) => e.id)).toEqual([50, 48, 49, 51]);

	// 3. Compacted chat with marker outside window: calls headMarker(id, tail), stops at marker.head, omits marker when truncated.
	const outsideMarker = { id: 400, conversationId: 9, kind: "pi.compaction", head: 390, data: { summary: "sum" } } as unknown as Entry;
	let markerMaxArg: unknown;
	pagesRead = 0;
	const truncatedCompacted = await buildBoundedSnapshot(
		pagedStore([...all500.slice(0, 399), outsideMarker, ...all500.slice(400)]),
		baseSnapshot(all500.slice(490), { tail: 500, before: 490 }),
		{
			headMarker: async (_id, maxId) => {
				markerMaxArg = maxId;
				return outsideMarker;
			},
			maxBytes: 8_000,
		},
	);
	expect(markerMaxArg).toBe(500);
	expect(truncatedCompacted!.head).toBe(400);
	expect(truncatedCompacted!.truncated).toBeGreaterThan(0);
	expect(truncatedCompacted!.snapshot.entries[0]!.id).not.toBe(400);

	// 4. Oversized newest entry is still kept (never drops to 0 entries).
	const huge = plain(1, 5_000);
	const oversized = await buildBoundedSnapshot(pagedStore([huge]), baseSnapshot([huge], { tail: 1 }), {
		headMarker: async () => undefined,
		maxBytes: 1_000,
	});
	expect(oversized!.snapshot.entries.map((e) => e.id)).toEqual([1]);

	// 5. `stale()` returning true aborts backfill and returns undefined.
	let checks = 0;
	const aborted = await buildBoundedSnapshot(pagedStore(all500, 5), baseSnapshot(all500.slice(495), { tail: 500, before: 495 }), {
		headMarker: async () => undefined,
		stale: () => ++checks >= 2,
		maxBytes: 100_000,
	});
	expect(aborted).toBeUndefined();

	// 6. Window already fills >= maxBytes with 0 in-window drops while `raw.before` exists: skips backfill AND still sets truncated > 0.
	pagesRead = 0;
	const fullWindow = await buildBoundedSnapshot(pagedStore(all500), baseSnapshot([plain(500, 2_000)], { tail: 500, before: 499 }), {
		headMarker: async () => undefined,
		maxBytes: 1_000,
	});
	expect(pagesRead).toBe(0);
	expect(fullWindow!.snapshot.entries.map((e) => e.id)).toEqual([500]);
	expect(fullWindow!.truncated).toBeGreaterThan(0);
});
