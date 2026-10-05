import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import { DurableObjectSqliteDatabase } from "../src/storage/do-sqlite.ts";

function inProbe(fn: (db: DurableObjectSqliteDatabase) => Promise<void>) {
	const stub = env.STORAGE_PROBE.get(env.STORAGE_PROBE.newUniqueId());
	return runInDurableObject(stub, (_instance, state) => fn(new DurableObjectSqliteDatabase(state.storage)));
}

it("rolls back every write when the callback rejects", async () => {
	await inProbe(async (db) => {
		await db.exec("CREATE TABLE t (v TEXT)");
		await db.run("INSERT INTO t (v) VALUES (?)", "kept");
		const failure = new Error("boom");
		await expect(
			db.transaction(async (tx) => {
				await tx.run("INSERT INTO t (v) VALUES (?)", "discarded");
				expect(await tx.all("SELECT v FROM t")).toHaveLength(2); // the transaction sees its own write
				throw failure;
			}),
		).rejects.toBe(failure);
		expect(await db.all("SELECT v FROM t")).toEqual([{ v: "kept" }]);
	});
});

it("queues outside operations behind an open transaction", async () => {
	await inProbe(async (db) => {
		await db.exec("CREATE TABLE t (v INTEGER)");
		let release!: () => void;
		const gate = new Promise<void>((resolve) => (release = resolve));
		const tx = db.transaction(async (handle) => {
			await handle.run("INSERT INTO t (v) VALUES (1)");
			await gate;
			await handle.run("INSERT INTO t (v) VALUES (2)");
		});
		const outside = db.all<{ v: number }>("SELECT v FROM t");
		release();
		await tx;
		expect((await outside).map((row) => row.v)).toEqual([1, 2]);
	});
});

it("round-trips blobs and bigints", async () => {
	await inProbe(async (db) => {
		await db.exec("CREATE TABLE t (b BLOB, n INTEGER)");
		await db.run("INSERT INTO t (b, n) VALUES (?, ?)", new Uint8Array([1, 2, 3]), 42n);
		const row = await db.get<{ b: Uint8Array; n: number }>("SELECT b, n FROM t");
		expect(row?.b).toEqual(new Uint8Array([1, 2, 3]));
		expect(row?.n).toBe(42);
	});
});

it("rejects handles used after the transaction settles", async () => {
	await inProbe(async (db) => {
		await db.exec("CREATE TABLE t (v INTEGER)");
		let leaked!: Parameters<Parameters<typeof db.transaction>[0]>[0];
		await db.transaction(async (tx) => {
			leaked = tx;
		});
		await expect(leaked.run("INSERT INTO t (v) VALUES (1)")).rejects.toThrow(/no longer active/);
	});
});
