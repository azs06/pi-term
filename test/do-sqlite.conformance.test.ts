import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { registerStorageConformance } from "@earendil-works/pi-durable/testing";
import { describe, expect, it } from "vitest";
import { openDurableObjectStorage } from "../src/storage/do-sqlite.ts";

registerStorageConformance({ describe, expect, it }, "Durable Object SQLite", async (use) => {
	const stub = env.STORAGE_PROBE.get(env.STORAGE_PROBE.newUniqueId());
	await runInDurableObject(stub, async (_instance, state) => {
		const storage = await openDurableObjectStorage(state.storage);
		await use(storage);
	});
});
