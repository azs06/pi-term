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
