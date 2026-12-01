import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import worker, { type Env } from "../src/index.ts";
import { HISTORY_PAGE_BYTES, historyPage, lightEntry, lightEvents, viewHead } from "../src/clients.ts";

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
