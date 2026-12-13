import { expect, test } from "vitest";
import { Lru } from "../../public/app/lib/lru.ts";

test("cache budgets respect recently read keys and can evict multiple entries", () => {
	const cache = new Lru<string, string>(3, { max: 8, weight: (key, value) => key.length + value.length });
	for (const key of ["a", "b", "c"]) cache.set(key, "1");
	expect(cache.get("a")).toBe("1");
	cache.set("d", "12345");
	expect(cache.size).toBe(2);
	expect(cache.get("a")).toBe("1");
	cache.set("d", "12345678");
	expect(cache.size).toBe(1);
	expect(cache.get("a")).toBe("1");
});

test("replacement, deletion and clearing release the cache budget", () => {
	const cache = new Lru<number, string>(2, { max: 4, weight: (_, value) => value.length });
	cache.set(1, "abcd");
	cache.set(1, "a");
	cache.set(2, "bcd");
	expect(cache.size).toBe(2);
	cache.delete(2);
	cache.set(3, "abc");
	expect(cache.size).toBe(2);
	cache.clear();
	cache.set(4, "a");
	cache.set(5, "b");
	cache.set(6, "c");
	expect(cache.size).toBe(2);
	expect(cache.get(4)).toBeUndefined();
});
