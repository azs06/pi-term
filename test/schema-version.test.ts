import { env, runInDurableObject } from "cloudflare:test";
import { expect, it } from "vitest";
import { ownSchema, recordSchema, SCHEMA_CHANGES, SCHEMA_VERSION } from "../src/storage/schema.ts";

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
