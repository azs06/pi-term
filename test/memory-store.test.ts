import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import { MemoryStore } from "../src/memory/store.ts";

function withStorage(fn: (storage: DurableObjectStorage) => void) {
	return runInDurableObject(env.STORAGE_PROBE.get(env.STORAGE_PROBE.newUniqueId()), (_instance, state) => fn(state.storage));
}

it("reads node texts from SQLite, keeps which are built across a reload, and forgets them on reset", async () => {
	await withStorage((storage) => {
		const store = new MemoryStore(storage);
		expect(store.text(0, 0)).toBeUndefined();
		store.putNode(0, 0, "a");
		store.putNode(0, 1, "b");
		store.putNode(0, 3, "d");
		store.putNode(1, 0, "ab");
		expect(store.text(0, 0)).toBe("a");
		expect(store.firstUnbuiltAt(0)).toBe(2);
		expect(store.firstUnbuiltAt(1)).toBe(1);
		expect(store.firstUnbuiltAt(2)).toBe(0);

		// A replaced text is not served from the cache.
		store.putNode(0, 0, "a2");
		expect(store.text(0, 0)).toBe("a2");

		const reloaded = new MemoryStore(storage);
		expect([reloaded.text(0, 0), reloaded.text(0, 1), reloaded.text(0, 2), reloaded.text(0, 3)]).toEqual(["a2", "b", undefined, "d"]);
		expect(reloaded.has(1, 0)).toBe(true);
		expect(reloaded.firstUnbuiltAt(0)).toBe(2);

		reloaded.reset(0);
		expect(reloaded.text(0, 0)).toBeUndefined();
		expect(reloaded.has(1, 0)).toBe(false);
		expect(reloaded.firstUnbuiltAt(0)).toBe(0);
	});
});

it("serves more nodes than it caches", async () => {
	await withStorage((storage) => {
		const store = new MemoryStore(storage);
		for (let i = 0; i < 5000; i++) store.putNode(0, i, `n${i}`);
		for (let i = 0; i < 5000; i += 7) expect(store.text(0, i)).toBe(`n${i}`);
		expect(store.text(0, 0)).toBe("n0");
		expect(store.firstUnbuiltAt(0)).toBe(5000);
	});
});

it("searches the log by every word, case ignored, newest first, within kind, dates and the cut", async () => {
	await withStorage((storage) => {
		const store = new MemoryStore(storage);
		const day = (d: number) => Date.UTC(2026, 9, d);
		store.appendMessages(
			[
				{ message: { kind: "user", text: "Push the Live Ticker branch" }, entry: 1, date: day(10) },
				{ message: { kind: "tool", text: 'bash {"command":"git push origin pi/live-ticker"}' }, entry: 2, date: day(11) },
				{ message: { kind: "echo", text: "error: 100% of 30_000 failed" }, entry: 3, date: day(12) },
				{ message: { kind: "tool", text: 'recall {"query":"ticker"}' }, entry: 4, date: day(13) },
				{ message: { kind: "talk", text: "Pushed the ticker." }, entry: 5, date: day(14) },
				{ message: { kind: "user", text: "Meeting Ömer in Москва" }, entry: 6, date: day(14) },
			],
			6,
		);
		const ids = (words: string[], filter: Partial<Parameters<MemoryStore["search"]>[1]> = {}) =>
			store.search(words, { below: store.total, limit: 10, ...filter }).hits.map((hit) => hit.i);

		// Every word, any case; an earlier recall call never matches its own words.
		expect(ids(["ticker"])).toEqual([4, 1, 0]);
		expect(ids(["LIVE", "ticker"])).toEqual([1, 0]);
		expect(ids(["live-ticker", "push"])).toEqual([1]);
		// % and _ are matched as themselves, not as LIKE wildcards.
		expect(ids(["100%"])).toEqual([2]);
		expect(ids(["30_000"])).toEqual([2]);
		expect(ids(["3%0"])).toEqual([]);
		// Kind, dates and the cut narrow it; the total counts past the limit.
		expect(ids(["ticker"], { kind: "user" })).toEqual([0]);
		expect(ids([], { after: day(11), before: day(13) })).toEqual([2, 1]);
		expect(ids(["ticker"], { below: 4 })).toEqual([1, 0]);
		expect(store.search(["the"], { below: 5, limit: 1 })).toMatchObject({ total: 2, hits: [{ i: 4 }] });
		// Other letters match as written: SQLite folds only ASCII case.
		expect(ids(["Ömer", "Москва"])).toEqual([5]);
		expect(ids(["MEETING"])).toEqual([5]);
	});
});
