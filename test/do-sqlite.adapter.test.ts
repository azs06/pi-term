import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import { applySqliteMigrations, SQLITE_MIGRATIONS, SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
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

it("counts the rows a statement changed, as SQLite does (not index writes), also inside a transaction", async () => {
	await inProbe(async (db) => {
		await db.exec("CREATE TABLE t (v INTEGER); CREATE INDEX t_v ON t (v)");
		expect(await db.runCounted("INSERT INTO t (v) VALUES (1), (2), (3)")).toBe(3);
		expect(await db.runCounted("UPDATE t SET v = v + 10 WHERE v > ?", 1)).toBe(2);
		expect(await db.runCounted("DELETE FROM t WHERE v = ?", 99)).toBe(0);
		expect(await db.transaction((tx) => tx.runCounted("DELETE FROM t"))).toBe(3);
	});
});

it("migrates a database pi-durable 1.0 wrote (schema 1) to schema 2 in place, keeping its tasks", async () => {
	await inProbe(async (db) => {
		await applySqliteMigrations(db, SQLITE_MIGRATIONS.slice(0, 1));
		const record = JSON.stringify({ id: 5, conversationId: 1, kind: "pi.tool", version: 1, state: { status: "terminal" } });
		await db.run("INSERT INTO tasks (id, conversation_id, kind, status, abort_requested, background, record) VALUES (?, ?, ?, ?, ?, ?, ?)", 5, 1, "pi.tool", "terminal", 0, 0, record);
		await SqliteStorage.open(db);
		expect(await db.get("SELECT version FROM durable_schema")).toEqual({ version: 2 });
		expect(await db.all("SELECT id, kind, status, record FROM tasks")).toEqual([{ id: 5, kind: "pi.tool", status: "terminal", record }]);
		// The status schema 2 adds.
		expect(await db.runCounted("UPDATE tasks SET status = 'sleeping' WHERE id = 5")).toBe(1);
	});
});
