import { env, runInDurableObject } from "cloudflare:test";
import { expect, it } from "vitest";
import { ownSchema, recordSchema, SCHEMA_CHANGES, SCHEMA_VERSION } from "../src/storage/schema.ts";
import V1 from "./fixtures/schema-v1.json";

// The record of which schema a database is at (src/storage/schema.ts).

const inside = runInDurableObject as unknown as <T>(stub: DurableObjectStub, fn: (instance: any, state: DurableObjectState) => T | Promise<T>) => Promise<T>;

/**
 * PiTerm's own tables and indexes on a new install, as one hash. When this fails you changed the schema: add a line to
 * `SCHEMA_CHANGES` saying what changed, then put the hash the failure prints here.
 */
const PINNED = { version: 1, hash: "1c4cf710af5f9753909d8d162f75153861d999a823a80ca36cf1e86d3fce3fb2" };

it("pins a new install's schema to the version", async () => {
	const stub = env.AGENT.get(env.AGENT.idFromName("schema-pin"));
	await stub.fetch("https://agent/inspect");
	const made = await inside(stub, (_instance, state) => ownSchema(state.storage.sql));
	expect(made.length).toBeGreaterThan(20);
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(made.join("\n")));
	const hash = [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
	expect({ version: SCHEMA_VERSION, hash }).toEqual(PINNED);
});

it("numbers its changes one after another", () => {
	expect(SCHEMA_CHANGES.map((change) => change.version)).toEqual(SCHEMA_CHANGES.map((_, index) => index + 1));
});

it("records the version an install is at, once, and says so on /inspect", async () => {
	const stub = env.AGENT.get(env.AGENT.idFromName("schema-record"));
	const inspection = await (await stub.fetch("https://agent/inspect")).json<{ schema: unknown }>();
	expect(inspection.schema).toEqual({ version: SCHEMA_VERSION, code: SCHEMA_VERSION, newer: false });
	await inside(stub, (_instance, state) => {
		const rows = () => state.storage.sql.exec("SELECT version FROM pt_schema ORDER BY version").toArray();
		expect(rows()).toEqual([{ version: SCHEMA_VERSION }]);
		// A start after the first writes nothing more.
		expect(recordSchema(state.storage.sql, "later", 5)).toEqual({ version: SCHEMA_VERSION, code: SCHEMA_VERSION, newer: false });
		expect(rows()).toEqual([{ version: SCHEMA_VERSION }]);
	});
});

it("sees a database that newer code changed", async () => {
	const stub = env.AGENT.get(env.AGENT.idFromName("schema-newer"));
	await stub.fetch("https://agent/inspect");
	await inside(stub, (_instance, state) => {
		state.storage.sql.exec("INSERT INTO pt_schema (version, at, app) VALUES (?, ?, ?)", SCHEMA_VERSION + 1, 9, "newer");
		expect(recordSchema(state.storage.sql, "older", 10)).toEqual({ version: SCHEMA_VERSION + 1, code: SCHEMA_VERSION, newer: true });
		// And writes no record of its own over it.
		expect(state.storage.sql.exec("SELECT COUNT(*) AS n FROM pt_schema").toArray()[0]!.n).toBe(2);
	});
});

/** Each own table's columns: name, type, whether it may be empty, its default. Not the SQL's text, which an ALTER changes. */
const columns = (stub: DurableObjectStub) =>
	inside(stub, (_instance, state) => {
		const tables = state.storage.sql.exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND (name LIKE 'pt\\_%' ESCAPE '\\' OR name LIKE 'optchat\\_%' ESCAPE '\\' OR name IN ('usage_calls', 'tool_calls')) AND name NOT IN ('pt_schema', 'pt_marker') ORDER BY name").toArray();
		return Object.fromEntries(
			tables.map(({ name }) => [
				name,
				state.storage.sql
					.exec<{ name: string; type: string; notnull: number; dflt_value: string | null }>(`PRAGMA table_info("${name}")`)
					.toArray()
					.map((column) => `${column.name} ${column.type}${column.notnull ? " NOT NULL" : ""}${column.dflt_value === null ? "" : ` DEFAULT ${column.dflt_value}`}`)
					.sort(),
			]),
		);
	});

/**
 * The other half of the pin: a database as version 1 made it (test/fixtures/schema-v1.json, never edited) must come out
 * of a start with the columns a new install has. Add a column to a CREATE TABLE and forget the guarded ALTER for
 * databases that exist, and this fails.
 */
it("brings a version 1 database to the columns of a new install", async () => {
	const stub = env.AGENT.get(env.AGENT.idFromName("schema-upgrade"));
	await stub.fetch("https://agent/inspect");
	await inside(stub, (_instance, state) => {
		const made = (V1 as string[]).filter((sql) => sql.startsWith("CREATE TABLE"));
		for (const sql of made) state.storage.sql.exec(`DROP TABLE IF EXISTS "${/^CREATE TABLE (\w+)/.exec(sql)![1]}"`);
		state.storage.sql.exec("DROP TABLE IF EXISTS pt_schema");
		for (const sql of [...made, ...(V1 as string[]).filter((each) => !each.startsWith("CREATE TABLE"))]) state.storage.sql.exec(sql);
		// Proof below that this database is the one the next start meets.
		state.storage.sql.exec("CREATE TABLE pt_marker (n INTEGER)");
		return state.storage.sync();
	});
	// The object starts again over that database, as after a deploy. Ending it in the same call would undo the writes.
	await inside(stub, (_instance, state) => state.abort("start again over the version 1 database")).catch(() => undefined);
	// The first call after may still meet the object that ended.
	const again = env.AGENT.get(env.AGENT.idFromName("schema-upgrade"));
	const response = await again.fetch("https://agent/inspect").catch(() => again.fetch("https://agent/inspect"));
	expect((await response.json<{ schema: unknown }>()).schema).toEqual({ version: SCHEMA_VERSION, code: SCHEMA_VERSION, newer: false });
	expect(await inside(again, (_instance, state) => state.storage.sql.exec("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'pt_marker'").toArray()[0]!.n)).toBe(1);
	const fresh = env.AGENT.get(env.AGENT.idFromName("schema-upgrade-fresh"));
	await fresh.fetch("https://agent/inspect");
	const [upgraded, made] = [await columns(again), await columns(fresh)];
	expect(Object.keys(upgraded).length).toBeGreaterThan(15);
	expect(upgraded).toEqual(made);
});
