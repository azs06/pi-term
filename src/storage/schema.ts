/**
 * Which schema this install's database is at.
 *
 * Each store makes and alters its own tables as it is built (`CREATE TABLE IF NOT EXISTS`, then `ALTER`s guarded by a
 * look at the table), and that stays so: a store can't use a column before it has added it. What was missing is a
 * record: nothing said which of those changes a database had, so a backup couldn't say what it was a backup of, and a
 * deploy rolled back over a database the newer code had changed went unnoticed.
 *
 * `SCHEMA_VERSION` counts every change to the agent's own tables (AgentDO's database). `pt_schema` holds the versions
 * this database reached and when. Two tests (test/schema-version.test.ts) hold it to that: one pins the whole schema of
 * a new install to the version, so a table or column can't be added without adding a line to `SCHEMA_CHANGES`; the
 * other starts over a database as version 1 made it and requires the columns of a new install, so the change for
 * databases that exist can't be forgotten.
 *
 * Not covered: pi-durable's tables, which have their own version (`durable_schema`), and the other objects'
 * databases (the cloud workspace's files in src/workspace/store.ts, the sandbox's `awake` table in src/cloud/awake.ts).
 */

/** Every change, newest last. Add a line for each new table, column or index, and for a change of what rows mean. */
export const SCHEMA_CHANGES: readonly { readonly version: number; readonly about: string }[] = [
	{ version: 1, about: "Everything up to 2026-12-31: the tables and guarded changes of usage, agents, conversations, sessions, project chats, memory, activity, skills and scripts." },
];

export const SCHEMA_VERSION = SCHEMA_CHANGES.at(-1)!.version;

const TABLE = "CREATE TABLE IF NOT EXISTS pt_schema (version INTEGER PRIMARY KEY, at INTEGER NOT NULL, app TEXT NOT NULL) STRICT";

export type SchemaState = {
	/** The newest version this database reached. */
	readonly version: number;
	/** The version this code writes. */
	readonly code: number;
	/** The database was changed by newer code than this: a deploy was rolled back. This code may not know its columns. */
	readonly newer: boolean;
};

type Sql = { exec<T extends Record<string, SqlStorageValue>>(query: string, ...bindings: unknown[]): { toArray(): T[] } };

/**
 * Records the version the stores just brought the database to. Call once they are all built, memory's included. A database with no
 * record is one from before the record existed, or a new one: both are at this code's version now.
 */
export function recordSchema(sql: Sql, app: string, now: number): SchemaState {
	sql.exec(TABLE);
	const stored = sql.exec<{ version: number | null }>("SELECT MAX(version) AS version FROM pt_schema").toArray()[0]?.version ?? 0;
	if (stored < SCHEMA_VERSION) sql.exec("INSERT INTO pt_schema (version, at, app) VALUES (?, ?, ?)", SCHEMA_VERSION, now, app);
	return { version: Math.max(stored, SCHEMA_VERSION), code: SCHEMA_VERSION, newer: stored > SCHEMA_VERSION };
}

/** PiTerm's own tables and indexes as the database has them, in name order: what the version is a number for. */
export function ownSchema(sql: Sql): string[] {
	return sql
		.exec<{ name: string; tbl_name: string; sql: string | null }>("SELECT name, tbl_name, sql FROM sqlite_master WHERE type IN ('table', 'index') ORDER BY name")
		.toArray()
		.filter(({ tbl_name: table }) => !table.startsWith("_cf_") && !table.startsWith("sqlite_") && !DURABLE_TABLES.has(table) && table !== "pt_schema")
		.flatMap(({ sql: made }) => (made === null ? [] : made.replace(/\s+/g, " ").trim()));
}

/** pi-durable's (node_modules/@earendil-works/pi-durable/dist/storage/sqlite/schema.js). */
const DURABLE_TABLES: ReadonlySet<string> = new Set(["durable_schema", "durable_metadata", "record_ids", "conversations", "entries", "tasks", "submissions", "documents", "document_revisions"]);
