import { env, runInDurableObject } from "cloudflare:test";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createAgentDeps, setAgentDepsFactory } from "../src/agent-do.ts";
import { backupEnd, lastLine } from "../src/backup/end.ts";
import { BACKUP_FORMAT, type BackupEntry, type BackupFiles, backupLines, backupName, backupRunning, backupStream, bareUrl, kept } from "../src/backup/export.ts";
import worker, { type Env, workspaceStub } from "../src/index.ts";
import { ROOT } from "../src/workspace/paths.ts";

// A backup of the whole install (src/backup/export.ts): what is in it, and what never is.

const TOKEN = "test-backup-token";
const productionDeps = createAgentDeps;
const inside = runInDurableObject as unknown as <T>(stub: DurableObjectStub, fn: (instance: any, state: DurableObjectState) => T | Promise<T>) => Promise<T>;
const testEnv = () => ({ ...env, PI_TERM_TOKEN: TOKEN }) as Env;
const get = (path: string, agent: string, token = TOKEN) => worker.fetch(new Request(`https://pi.test${path}?agent=${agent}`, { headers: { authorization: `Bearer ${token}` } }), testEnv());

async function lines(response: Response): Promise<any[]> {
	const text = await new Response(response.body!.pipeThrough(new DecompressionStream("gzip"))).text();
	return text.trimEnd().split("\n").map((line) => JSON.parse(line));
}

beforeEach(() => {
	const faux = fauxProvider({ provider: "faux", models: [{ id: "chat" }] });
	faux.setResponses([fauxAssistantMessage("The harbour opens at nine.")]);
	setAgentDepsFactory(() => {
		const models = createModels();
		models.setProvider(faux.provider as never);
		return { models, model: { provider: "faux", modelId: "chat" }, approvals: false };
	});
});
afterEach(() => setAgentDepsFactory(productionDeps));

describe("what a key's value is in a backup", () => {
	it("keeps settings, and nothing it wasn't told to keep", () => {
		expect(kept("reminders", [{ id: "r1" }])).toEqual({ value: [{ id: "r1" }] });
		expect(kept("job:abc", { title: "Brief" })).toEqual({ value: { title: "Brief" } });
		expect(kept("plugin:x:settings", { on: true })).toEqual({ value: { on: true } });
		expect(kept("forget-pending", [{ from: 3, n: 2 }])).toEqual({ value: [{ from: 3, n: 2 }] });
		for (const key of ["plugin:x:asked", "runner-token:mac", "cli-token:t1", "push-vapid", "push-subscriptions", "plugin:x:grant", "plugin:x:secret", "plugin:x:secrets", "connector-sign-ins", "job-run:abc", "runner-hello:mac", "cloud-snapshot", "a-key-added-later"]) {
			expect(kept(key, { anything: true }), key).toBeUndefined();
		}
	});

	it("keeps a setting and drops the secret it is stored with", () => {
		expect(kept("connectors", [{ name: "Linear", url: "https://mcp.linear.app/mcp", revision: 2, secret: { iv: "x", data: "y" } }])).toEqual({ value: [{ name: "Linear", url: "https://mcp.linear.app/mcp", revision: 2 }] });
		// A key in a connector's address goes too: its query, and any user name.
		expect(kept("connectors", [{ name: "Search", url: "https://user:pw@api.example/mcp?apiKey=SECRET#x", revision: 1, api: { docs: "https://api.example/docs?token=SECRET", auth: "bearer" } }])).toEqual({
			value: [{ name: "Search", url: "https://api.example/mcp", revision: 1, api: { docs: "https://api.example/docs", auth: "bearer" } }],
		});
		expect(bareUrl("not a url")).toBe("not a url");
		expect(kept("sandbox", { chosen: "fly", size: "small", providers: { fly: { key: { iv: "x", data: "y" } } } })).toEqual({ value: { chosen: "fly", size: "small" } });
		expect(kept("event-source:s1", { id: "s1", name: "Deploys", secret: "whsec", urlKey: "k", createdAt: 1 })).toEqual({ value: { id: "s1", name: "Deploys", createdAt: 1 } });
	});
});

it("names the file by the day in the install's time zone", () => {
	expect(backupName(Date.UTC(2026, 11, 31, 20, 0), "Asia/Dhaka")).toBe("piterm-backup-2027-01-01.jsonl.gz");
});

it("needs the sign-in every other data route needs", async () => {
	expect((await get("/backup", "backup-auth", "wrong")).status).toBe(401);
});

it("refuses a page of another site, which could start the work without reading it", async () => {
	const from = (site: string) => worker.fetch(new Request("https://pi.test/backup?agent=backup-site", { headers: { authorization: `Bearer ${TOKEN}`, "sec-fetch-site": site } }), testEnv());
	expect((await from("cross-site")).status).toBe(403);
	expect((await from("same-site")).status).toBe(403);
});

it("holds the chat, the settings and the workspace's files, and no secret", async () => {
	const agent = "backup-whole";
	const stub = env.AGENT.get(env.AGENT.idFromName(agent));
	const submitted = await (await stub.fetch("https://agent/submit", { method: "POST", body: JSON.stringify({ text: "When does the harbour open?" }) })).json<{ submissionId: string }>();
	expect((await (await stub.fetch(`https://agent/wait?submission=${submitted.submissionId}`)).json<{ status: string }>()).status).toBe("done");
	await inside(stub, (_instance, state) => {
		const kv = state.storage.kv;
		kv.put("git-identity", { name: "Ada", email: "ada@example.com" });
		kv.put("connectors", [{ name: "Linear", url: "https://mcp.linear.app/mcp", revision: 1, secret: { iv: "SEALED-IV", data: "SEALED-DATA" } }]);
		kv.put("runner-token:mac", { hash: "TOKEN-HASH", name: "Mac" });
		kv.put("push-vapid", { privateKey: "VAPID-PRIVATE" });
		kv.put("event-source:s1", { id: "s1", name: "Deploys", secret: "WEBHOOK-SECRET", urlKey: "URL-KEY", createdAt: 1 });
	});
	const workspace = workspaceStub(testEnv(), new URL(`https://pi.test/?agent=${agent}`), true)!;
	const big = new Uint8Array(700_000).map((_, index) => index % 251);
	expect((await workspace.write(`${ROOT}/notes/plan.md`, new TextEncoder().encode("# Plan\n"), { by: "user", batch: "b1" }, { parents: true })).ok).toBe(true);
	expect((await workspace.write(`${ROOT}/big.bin`, big, { by: "user", batch: "b2" })).ok).toBe(true);

	expect(await backupEnd((await get("/backup", agent)).body!)).toMatchObject({ end: true, files: expect.any(Number), skipped: 0 });
	const response = await get("/backup", agent);
	expect(response.status).toBe(200);
	expect(response.headers.get("content-disposition")).toMatch(/^attachment; filename="piterm-backup-\d{4}-\d{2}-\d{2}\.jsonl\.gz"$/);
	const all = await lines(response);
	expect(all[0]).toMatchObject({ backup: BACKUP_FORMAT, zone: expect.any(String) });
	expect(all.at(-1)).toMatchObject({ end: true });

	// Every table with how it was made, the transcript among them.
	const tables = all.filter((line) => line.table !== undefined);
	expect(tables.map((table) => table.name ?? table.table)).toEqual(expect.arrayContaining(["entries", "conversations", "optchat_messages", "pt_conversations", "usage_calls", "durable_metadata"]));
	expect(tables.every((table) => typeof table.sql === "string" && table.sql.startsWith("CREATE TABLE"))).toBe(true);
	expect(tables.find((table) => table.table === "entries").indexes.length).toBeGreaterThan(0);
	expect(tables.some((table) => table.table.startsWith("_cf_") || table.table === "pt_tool_images")).toBe(false);
	const text = JSON.stringify(all);
	expect(text).toContain("When does the harbour open?");
	expect(text).toContain("The harbour opens at nine.");
	expect(all.at(-1).rows).toBe(all.filter((line) => line.row !== undefined).length);

	// Settings, with the secrets they are stored beside taken out, and no key that is one.
	const keys = Object.fromEntries(all.filter((line) => line.key !== undefined).map((line) => [line.key, line.value]));
	expect(keys["git-identity"]).toEqual({ name: "Ada", email: "ada@example.com" });
	expect(keys.connectors).toEqual([{ name: "Linear", url: "https://mcp.linear.app/mcp", revision: 1 }]);
	expect(keys["event-source:s1"]).toEqual({ id: "s1", name: "Deploys", createdAt: 1 });
	expect(Object.keys(keys).filter((key) => key.startsWith("runner-token:") || key.startsWith("push-"))).toEqual([]);
	for (const secret of ["SEALED-IV", "SEALED-DATA", "TOKEN-HASH", "VAPID-PRIVATE", "WEBHOOK-SECRET", "URL-KEY"]) expect(text, secret).not.toContain(secret);

	// The workspace's files, a large one in pieces that join to what was written.
	const at = (path: string) => all.findIndex((line) => line.file === path);
	expect(all[at(`${ROOT}/notes`)]).toMatchObject({ kind: "directory" });
	expect(atob(all[at(`${ROOT}/notes/plan.md`) + 1].bytes)).toBe("# Plan\n");
	const pieces: string[] = [];
	for (let index = at(`${ROOT}/big.bin`) + 1; all[index]?.bytes !== undefined; index++) pieces.push(atob(all[index].bytes));
	expect(pieces.length).toBeGreaterThan(1);
	const joined = Uint8Array.from(pieces.join(""), (char) => char.charCodeAt(0));
	expect(joined.length).toBe(big.length);
	expect(joined.every((byte, index) => byte === big[index])).toBe(true);
});

it("reads a table of many rows through, a few at a time, and a BLOB as base64", async () => {
	const rows = Array.from({ length: 50 }, (_, index) => ({ id: index + 1, body: new Uint8Array([index, 255]).buffer as ArrayBuffer }));
	const storage = {
		sql: {
			exec: (query: string, ...bindings: unknown[]) => ({
				toArray: () => {
					if (query.includes("type = 'table'")) return [{ name: "things", sql: "CREATE TABLE things (id INTEGER PRIMARY KEY, body BLOB)" }, { name: "_cf_KV", sql: "CREATE TABLE _cf_KV (key TEXT)" }];
					if (query.includes("type = 'index'")) return [];
					const [after, most] = bindings as [number, number];
					return rows.filter((row) => row.id > after).slice(0, most).map((row) => ({ $rowid: row.id, ...row }));
				},
			}),
		},
		kv: { list: () => [], get: () => undefined },
	};
	const out: any[] = [];
	for await (const line of backupLines({ storage: storage as never, app: "test", zone: "UTC", now: 0 })) out.push(line);
	const got = out.filter((line) => line.row !== undefined);
	expect(got.map((line) => line.row.id)).toEqual(rows.map((row) => row.id));
	expect(got[3].row.body).toEqual({ $bytes: btoa(String.fromCharCode(3, 255)) });
	expect(out.at(-1)).toEqual({ end: true, tables: 1, rows: 50, keys: 0, files: 0, skipped: 0 });
});

// ---- A made-up install, to see what the real one can't easily be made to do.

type Made = { rows?: number; rowChars?: number; keys?: Record<string, unknown>; withoutRowid?: Record<string, SqlStorageValue>[] };
function storage({ rows = 0, rowChars = 10, keys = {}, withoutRowid }: Made = {}) {
	const read = { rows: 0, lists: 0 };
	// The backup's copies: which table each is of, or the rows put into one made empty (the kept keys).
	const copies = new Map<string, string | Record<string, SqlStorageValue>[]>();
	return {
		read,
		copies,
		sql: {
			// Done when asked, as the real one does: a statement's rows aren't always read.
			exec: (query: string, ...bindings: unknown[]) => {
				const done = ((): unknown[] => {
					if (query.includes("type = 'table'")) return query.includes("LIKE") ? [] : [{ name: "things", sql: "CREATE TABLE things (id INTEGER PRIMARY KEY, body TEXT)" }, ...(withoutRowid ? [{ name: "counters", sql: "CREATE TABLE counters (day TEXT PRIMARY KEY, n INTEGER) WITHOUT ROWID" }] : [])];
					if (query.includes("type = 'index'")) return [];
					const copied = /^CREATE TABLE "(backup__\w+)" AS SELECT \* FROM "(\w+)"/.exec(query);
					if (copied) return copies.set(copied[1]!, copied[2]!), [];
					const made = /^CREATE TABLE "(backup__\w+)" \(/.exec(query);
					if (made) return copies.set(made[1]!, []), [];
					const put = /^INSERT INTO "(backup__\w+)" \(last, text\)/.exec(query);
					if (put) {
						const into = copies.get(put[1]!) as Record<string, SqlStorageValue>[];
						return into.push({ n: into.length + 1, last: bindings[0] as number, text: bindings[1] as string }), [];
					}
					const dropped = /^DROP TABLE IF EXISTS "(backup__\w+)"/.exec(query);
					if (dropped) return copies.delete(dropped[1]!), [];
					const paged = / FROM "(backup__\w+)" WHERE rowid > \?/.exec(query);
					// Whatever else it asks (how much there is to copy): nothing.
					if (!paged) return [];
					const from = copies.get(paged[1]!)!;
					const [after, most] = bindings as [number, number];
					const start = Math.max(after, 0);
					if (from !== "things") return (from === "counters" ? withoutRowid! : (from as Record<string, SqlStorageValue>[])).slice(start, start + most).map((row, index) => ({ $rowid: start + index + 1, ...row }));
					const batch = Array.from({ length: Math.min(most, rows - start) }, (_, index) => ({ $rowid: start + index + 1, id: start + index + 1, body: "x".repeat(rowChars) }));
					read.rows += batch.length;
					return batch;
				})();
				return { toArray: () => done };
			},
		},
		kv: { list: () => (read.lists++, Object.entries(keys)), get: (key: string) => keys[key] },
	};
}
const all = async (source: Parameters<typeof backupLines>[0]) => {
	const out: any[] = [];
	for await (const line of backupLines(source)) out.push(line);
	return out;
};
const source = (made: ReturnType<typeof storage>, files?: BackupFiles) => ({ storage: made as never, files, app: "test", zone: "UTC", now: 0 });
const bodyOf = (text: string) => new Response(text).body as ReadableStream<Uint8Array>;

it("reads a table that has no rowids whole", async () => {
	const out = await all(source(storage({ withoutRowid: [{ day: "2026-12-30", n: 4 }, { day: "2026-12-31", n: 9 }] })));
	const at = out.findIndex((line) => line.table === "counters");
	expect(out.slice(at + 1, at + 3)).toEqual([{ row: { day: "2026-12-30", n: 4 } }, { row: { day: "2026-12-31", n: 9 } }]);
});

it("lists the keys in one go, and writes them as they were then: a key gone since is still in it", async () => {
	const keys: Record<string, unknown> = { reminders: [1], "git-identity": { name: "Ada" }, "push-vapid": { privateKey: "x" }, "draft:1": "é😀".repeat(400_000) };
	const made = storage({ keys });
	const lines = backupLines(source(made));
	const out: any[] = [];
	for await (const line of lines) {
		out.push(line);
		// The agent deletes one and changes another while the backup waits for the download.
		if ((line as { key?: string }).key === "reminders") {
			delete keys["git-identity"];
			keys["draft:1"] = "changed";
		}
	}
	expect(made.read.lists).toBe(1);
	// A long value is kept in pieces, none of which ends inside a character.
	expect(out.filter((line) => line.key !== undefined)).toEqual([{ key: "reminders", value: [1] }, { key: "git-identity", value: { name: "Ada" } }, { key: "draft:1", value: "é😀".repeat(400_000) }]);
	expect(out.at(-1)).toMatchObject({ end: true, keys: 3 });
	expect(made.copies.size).toBe(0);
});

it("counts the kept keys in what it would copy", async () => {
	const keys = { "draft:1": "x".repeat(50_000), "push-vapid": { privateKey: "y".repeat(50_000) } };
	const header = async (limits: { rows?: number; bytes?: number }) => (await all({ ...source(storage({ keys })), limits }))[0];
	expect(await header({ bytes: 60_000 })).toMatchObject({ snapshot: true });
	expect(await header({ bytes: 40_000 })).toMatchObject({ snapshot: false });
	expect(await header({ rows: 1 })).toMatchObject({ snapshot: true });
	expect(await header({ rows: 0 })).toMatchObject({ snapshot: false });
	// Read as the install runs, it is in the file all the same.
	const out = await all({ ...source(storage({ keys })), limits: { bytes: 40_000 } });
	expect(out.filter((line) => line.key !== undefined)).toEqual([{ key: "draft:1", value: keys["draft:1"] }]);
	expect(out.at(-1)).toMatchObject({ end: true, keys: 1 });
});

it("goes on past a file that went away, and says the size of the bytes it gives", async () => {
	const entries: BackupEntry[] = [
		{ path: "/home/pi/workspace", kind: "directory", size: 0, mtimeMs: 1, mode: 0o755 },
		{ path: "/home/pi/workspace/gone.md", kind: "file", size: 5, mtimeMs: 1, mode: 0o644 },
		{ path: "/home/pi/workspace/grown.md", kind: "file", size: 2, mtimeMs: 1, mode: 0o644 },
		{ path: "/home/pi/workspace/link", kind: "symlink", size: 0, mtimeMs: 1, mode: 0o777, target: "grown.md" },
	];
	const files: BackupFiles = {
		entries: async (after) => entries.filter((entry) => after === undefined || entry.path > after),
		read: async (path) => (path.endsWith("gone.md") ? { gone: "nothing is at that path" } : { entry: { ...entries[2]!, size: 6, mtimeMs: 2 }, body: bodyOf("longer") }),
	};
	const out = await all(source(storage(), files));
	expect(out).toContainEqual({ skipped: "/home/pi/workspace/gone.md", why: "nothing is at that path" });
	const at = out.findIndex((line) => line.file === "/home/pi/workspace/grown.md");
	expect(out[at]).toMatchObject({ size: 6, mtimeMs: 2 });
	expect(atob(out[at + 1].bytes)).toBe("longer");
	expect(out).toContainEqual({ file: "/home/pi/workspace/link", kind: "symlink", size: 0, mtimeMs: 1, mode: 0o777, target: "grown.md" });
	expect(out.at(-1)).toMatchObject({ end: true, files: 3, skipped: 1 });
});

it("lists more files than it asks for at once", async () => {
	const entries: BackupEntry[] = Array.from({ length: 1203 }, (_, index) => ({ path: `/home/pi/workspace/f${String(index).padStart(5, "0")}`, kind: "directory", size: 0, mtimeMs: 1, mode: 0o755 }));
	const asked: (string | undefined)[] = [];
	const files: BackupFiles = {
		entries: async (after, most) => (asked.push(after), entries.filter((entry) => after === undefined || entry.path > after).slice(0, most)),
		read: async () => ({ gone: "not a file" }),
	};
	const out = await all(source(storage(), files));
	expect(out.filter((line) => line.file !== undefined).map((line) => line.file)).toEqual(entries.map((entry) => entry.path));
	expect(asked).toEqual([undefined, entries[499]!.path, entries[999]!.path]);
});

it("ends a backup that failed part way in an error line, which reads as not whole", async () => {
	const files: BackupFiles = {
		entries: async () => [{ path: "/home/pi/workspace/a.bin", kind: "file", size: 4, mtimeMs: 1, mode: 0o644 }],
		read: async () => ({
			entry: { path: "/home/pi/workspace/a.bin", kind: "file", size: 4, mtimeMs: 1, mode: 0o644 },
			body: new ReadableStream<Uint8Array>({ pull: (controller) => controller.error(new Error("bytes are missing from storage")) }),
		}),
	};
	const out = await all(source(storage({ rows: 3 }), files));
	expect(out.at(-1)).toEqual({ error: "bytes are missing from storage" });
	expect(out.some((line) => line.end === true)).toBe(false);
	await expect(backupEnd(backupStream(source(storage({ rows: 3 }), files)))).rejects.toThrow("The backup failed part way: bytes are missing from storage");
	// One whose connection closed early has no last line to trust.
	expect(() => lastLine('{"row":{"id":1')).toThrow("The backup was cut short.");
	expect(() => lastLine('{"row":{"id":1}}')).toThrow("The backup was cut short.");
	expect(await backupEnd(backupStream(source(storage({ rows: 3 }))))).toMatchObject({ end: true, rows: 3 });
});

it("reads no further than the download has taken", async () => {
	// 4,000 rows of 50 KB: 200 MB, which the object could never hold.
	const made = storage({ rows: 4_000, rowChars: 50_000 });
	const reader = backupStream(source(made)).getReader();
	await reader.read();
	await new Promise((done) => setTimeout(done, 300));
	expect(made.read.rows).toBeLessThan(400);
	const before = made.read.rows;
	await new Promise((done) => setTimeout(done, 300));
	expect(made.read.rows).toBe(before);
	await reader.cancel();
});

// ---- One moment of the install, in the real object.

describe("a backup made while the install works", () => {
	const ROWS = 300;
	type Sql = DurableObjectState["storage"]["sql"];
	type Limits = { rows?: number; bytes?: number; idleMs?: number };
	const copiesIn = (sql: Sql) => sql.exec("SELECT name FROM sqlite_master WHERE name LIKE 'backup%'").toArray().length;
	/** A ledger and the count kept beside it, as a chat's rows and its counters are, and enough of it that one read can't take it all. */
	const fill = (state: DurableObjectState) => {
		const { sql, kv } = state.storage;
		sql.exec("CREATE TABLE aa_ledger (id INTEGER PRIMARY KEY, body TEXT NOT NULL)");
		sql.exec("CREATE TABLE zz_count (singleton INTEGER PRIMARY KEY, n INTEGER NOT NULL)");
		sql.exec("CREATE TABLE zz_days (day TEXT PRIMARY KEY, n INTEGER NOT NULL) WITHOUT ROWID");
		for (let id = 1; id <= ROWS; id++) sql.exec("INSERT INTO aa_ledger (id, body) VALUES (?, ?)", id, `${id}:${"x".repeat(10_000)}`);
		sql.exec("INSERT INTO zz_count (singleton, n) VALUES (1, ?)", ROWS);
		sql.exec("INSERT INTO zz_days (day, n) VALUES ('2026-12-31', 4)");
		kv.put("git-identity", { name: "Ada" });
		kv.put("draft:1", "before");
	};
	// Read as a slow download reads it: nothing is taken ahead of what was asked for.
	const from = (state: DurableObjectState, limits?: Limits) => backupStream({ storage: state.storage, app: "test", zone: "UTC", now: 0, limits }).getReader();
	const unpacked = async (chunks: Uint8Array[]) => {
		const text = await new Response(new Blob(chunks).stream().pipeThrough(new DecompressionStream("gzip"))).text();
		return text.trimEnd().split("\n").map((line) => JSON.parse(line));
	};
	const rest = async (reader: ReadableStreamDefaultReader<Uint8Array>, first: Uint8Array) => {
		const chunks = [first];
		for (let next = await reader.read(); !next.done; next = await reader.read()) chunks.push(next.value);
		return unpacked(chunks);
	};
	const whole = async (state: DurableObjectState, limits?: Limits) => {
		const reader = from(state, limits);
		return rest(reader, (await reader.read()).value!);
	};
	const rowsIn = (lines: any[], table: string): any[] | undefined => {
		const at = lines.findIndex((line) => line.table === table);
		const rows: any[] = [];
		for (let index = at + 1; lines[index]?.row !== undefined; index++) rows.push(lines[index].row);
		return at < 0 ? undefined : rows;
	};
	const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));

	it("is the install as it was when the download began, whatever is written meanwhile", async () => {
		const stub = env.AGENT.get(env.AGENT.idFromName("backup-moment"));
		const out = await inside(stub, async (_instance, state) => {
			const { sql, kv } = state.storage;
			fill(state);
			const reader = from(state);
			const first = (await reader.read()).value!;
			// The download has its first bytes and waits. Meanwhile a row the backup has read goes, one it hasn't read
			// changes, one is added, the count follows them, and so do the keys.
			sql.exec("DELETE FROM aa_ledger WHERE id = 1");
			sql.exec("UPDATE aa_ledger SET body = 'changed' WHERE id = ?", ROWS);
			sql.exec("INSERT INTO aa_ledger (id, body) VALUES (?, 'new')", ROWS + 1);
			sql.exec("UPDATE zz_count SET n = n + 1");
			sql.exec("UPDATE zz_count SET n = n - 1");
			sql.exec("UPDATE zz_count SET n = n - 1");
			sql.exec("UPDATE zz_days SET n = 5");
			sql.exec("CREATE TABLE zz_later (id INTEGER PRIMARY KEY)");
			kv.put("draft:1", "after");
			kv.delete("git-identity");
			kv.put("reminders", [{ id: "r1" }]);
			const during = copiesIn(sql);
			const lines = await rest(reader, first);
			return { lines, during, copies: copiesIn(sql), running: backupRunning(state.storage), live: sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM aa_ledger").toArray()[0]!.n };
		});
		expect(out.lines[0]).toMatchObject({ backup: BACKUP_FORMAT, snapshot: true });
		const ledger = rowsIn(out.lines, "aa_ledger")!;
		expect(ledger.map((row) => row.id)).toEqual(Array.from({ length: ROWS }, (_, index) => index + 1));
		expect(ledger.every((row) => row.body.startsWith(`${row.id}:x`))).toBe(true);
		// The count is the count of the rows beside it.
		expect(rowsIn(out.lines, "zz_count")).toEqual([{ singleton: 1, n: ledger.length }]);
		expect(rowsIn(out.lines, "zz_days")).toEqual([{ day: "2026-12-31", n: 4 }]);
		expect(rowsIn(out.lines, "zz_later")).toBeUndefined();
		const keys = Object.fromEntries(out.lines.filter((line) => line.key !== undefined).map((line) => [line.key, line.value]));
		expect(keys).toMatchObject({ "git-identity": { name: "Ada" }, "draft:1": "before" });
		expect(keys.reminders).toBeUndefined();
		expect(out.lines.some((line) => String(line.table).startsWith("backup__"))).toBe(false);
		expect(out.lines.at(-1)).toMatchObject({ end: true, rows: out.lines.filter((line) => line.row !== undefined).length });
		// The install itself has what was written, and none of the backup's copies.
		expect(out.live).toBe(ROWS);
		expect(out.during).toBeGreaterThan(0);
		expect(out.copies).toBe(0);
		expect(out.running).toBe(false);
	});

	it("holds no message written after it began, though the transcript is read where it is, and counters that agree with it", async () => {
		const faux = fauxProvider({ provider: "faux", models: [{ id: "chat" }] });
		faux.setResponses([fauxAssistantMessage("The harbour opens at nine."), fauxAssistantMessage("The ferry leaves at ten.")]);
		setAgentDepsFactory(() => {
			const models = createModels();
			models.setProvider(faux.provider as never);
			return { models, model: { provider: "faux", modelId: "chat" }, approvals: false };
		});
		const stub = env.AGENT.get(env.AGENT.idFromName("backup-transcript"));
		const say = async (text: string) => {
			const submitted = await (await stub.fetch("https://agent/submit", { method: "POST", body: JSON.stringify({ text }) })).json<{ submissionId: string }>();
			expect((await (await stub.fetch(`https://agent/wait?submission=${submitted.submissionId}`)).json<{ status: string }>()).status).toBe("done");
		};
		await say("When does the harbour open?");
		// The backup begins, and waits on its download in the ledger, before the transcript's tables.
		let reader!: ReadableStreamDefaultReader<Uint8Array>;
		const chunks: Uint8Array[] = [];
		const threadText = (sql: Sql) => sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM pt_thread_text").toArray()[0]!.n;
		const indexed = "INSERT INTO pt_thread_text (conversation_id, entry_id, role, at, text) VALUES (990001, ?, 'user', 1, ?)";
		const before = await inside(stub, async (_instance, state) => {
			fill(state);
			// The search text as a finished run leaves it: a row per message.
			state.storage.sql.exec(indexed, 1, "harbour hours");
			reader = from(state);
			chunks.push((await reader.read()).value!);
			const { sql } = state.storage;
			return {
				copied: sql.exec<{ name: string }>("SELECT name FROM sqlite_master WHERE name LIKE 'backup%'").toArray().length,
				tables: sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'backup%' AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' AND name <> 'pt_tool_images' AND name NOT LIKE 'pt\\_script\\_%' ESCAPE '\\'").toArray()[0]!.n,
				entries: sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM entries").toArray()[0]!.n,
				threadText: threadText(sql),
				counters: sql.exec<{ next_id: string; next_seq: number }>("SELECT next_id, next_seq FROM durable_metadata").toArray()[0]!,
			};
		});
		// The transcript, its ids and the search text are not copied; the keys are, in one table more.
		expect(before.copied).toBe(before.tables - 3 + 1 + 1);
		await say("And when does the ferry leave?");
		const lines = await inside(stub, async (_instance, state) => {
			// The new message is stored, and its search text, before the download has read either table.
			expect(state.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM entries").toArray()[0]!.n).toBeGreaterThan(before.entries);
			state.storage.sql.exec(indexed, 2, "timetable of the boats");
			expect(threadText(state.storage.sql)).toBeGreaterThan(before.threadText);
			for (let next = await reader.read(); !next.done; next = await reader.read()) chunks.push(next.value);
			return unpacked(chunks);
		});
		expect(lines[0]).toMatchObject({ snapshot: true });
		expect(lines.at(-1)).toMatchObject({ end: true });
		const text = JSON.stringify(lines);
		expect(text).toContain("When does the harbour open?");
		expect(text).toContain("The harbour opens at nine.");
		expect(text).not.toContain("ferry");
		const entries = rowsIn(lines, "entries")!;
		expect(entries.length).toBe(before.entries);
		// The search text up to where it stood: the row there then, none of those written since.
		const searched = rowsIn(lines, "pt_thread_text")!;
		expect(searched.length).toBe(before.threadText);
		expect(searched.map((row) => row.text)).toContain("harbour hours");
		expect(text).not.toContain("timetable of the boats");
		// The counters are those of the moment, and past every row in the file.
		expect(rowsIn(lines, "durable_metadata")).toEqual([{ singleton: 1, ...before.counters }]);
		expect(Math.max(...entries.map((row) => row.commit_seq))).toBeLessThan(before.counters.next_seq);
		const ids = rowsIn(lines, "record_ids")!;
		expect(Math.max(...ids.map((row) => row.id))).toBeLessThan(Number(before.counters.next_id));
		// Every id names a record that is in the file, and every record has its id.
		const idsOf = (type: string) => ids.filter((row) => row.record_type === type).map((row) => row.id).sort((a, b) => a - b);
		for (const [type, table] of [["entry", "entries"], ["conversation", "conversations"], ["task", "tasks"], ["submission", "submissions"]] as const) {
			expect(idsOf(type), type).toEqual(rowsIn(lines, table)!.map((row) => row.id).sort((a, b) => a - b));
		}
		expect(idsOf("entry").length).toBeGreaterThan(0);
		expect(new Set(ids.map((row) => row.id)).size).toBe(ids.length);
	});

	it("leaves no copy behind when the download is given up, and the next backup drops one that was left", async () => {
		const stub = env.AGENT.get(env.AGENT.idFromName("backup-given-up"));
		const counts = await inside(stub, async (_instance, state) => {
			const { sql } = state.storage;
			fill(state);
			sql.exec("CREATE TABLE restore__things (id INTEGER PRIMARY KEY)");
			const reader = from(state);
			await reader.read();
			const during = copiesIn(sql);
			await reader.cancel();
			const after = copiesIn(sql);
			const running = backupRunning(state.storage);
			sql.exec('CREATE TABLE "backup__0badc0de__0" AS SELECT * FROM zz_count');
			const lines = await whole(state);
			return { during, after, running, left: copiesIn(sql), end: lines.at(-1), tables: lines.filter((line) => line.table !== undefined).map((line) => line.table) };
		});
		expect(counts.during).toBeGreaterThan(0);
		expect(counts.after).toBe(0);
		expect(counts.running).toBe(false);
		expect(counts.left).toBe(0);
		expect(counts.end).toMatchObject({ end: true });
		expect(counts.tables).toContain("aa_ledger");
		expect(counts.tables.some((table: string) => table.startsWith("backup__"))).toBe(false);
		// What a restore nobody finished left staged is not in it: a restore would refuse the file.
		expect(counts.tables.some((table: string) => table.startsWith("restore__"))).toBe(false);
	});

	it("drops the copies an object that stopped in the middle left, when it starts again", async () => {
		const stub = env.AGENT.get(env.AGENT.idFromName("backup-stopped"));
		const during = await inside(stub, async (_instance, state) => {
			fill(state);
			await from(state).read();
			return copiesIn(state.storage.sql);
		});
		expect(during).toBeGreaterThan(0);
		await inside(stub, (_instance, state) => state.abort("stopped in the middle of a backup")).catch(() => {});
		const again = async () => inside(env.AGENT.get(env.AGENT.idFromName("backup-stopped")), (_instance, state) => ({ copies: copiesIn(state.storage.sql), running: backupRunning(state.storage), ledger: state.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM aa_ledger").toArray()[0]!.n }));
		// The call that meets the ended object is made twice.
		expect(await again().catch(again)).toEqual({ copies: 0, running: false, ledger: ROWS });
	});

	it("refuses a second download while one is going, and gives one again once it is over", async () => {
		const stub = env.AGENT.get(env.AGENT.idFromName("backup-second"));
		const out = await inside(stub, async (instance, state) => {
			fill(state);
			const reader = from(state);
			const get = () => instance.fetch(new Request("https://agent/backup")) as Promise<Response>;
			// Refused from the moment the first is answered, read or not.
			const unread = await get();
			await reader.read();
			const second = await get();
			const refused = { unread: unread.status, status: second.status, text: await second.text(), copies: copiesIn(state.storage.sql) };
			await reader.cancel();
			const third = await get();
			const end = await backupEnd(third.body!);
			return { refused, third: third.status, end, copies: copiesIn(state.storage.sql), running: backupRunning(state.storage) };
		});
		expect(out.refused).toMatchObject({ unread: 409, status: 409, text: "A backup is already being downloaded." });
		expect(out.refused.copies).toBeGreaterThan(0);
		expect(out).toMatchObject({ third: 200, end: { end: true }, copies: 0, running: false });
	});

	it("gives up a download nobody reads from, and its copies with it", async () => {
		const stub = env.AGENT.get(env.AGENT.idFromName("backup-idle"));
		const out = await inside(stub, async (_instance, state) => {
			fill(state);
			const reader = from(state, { idleMs: 100 });
			await reader.read();
			const during = { copies: copiesIn(state.storage.sql), running: backupRunning(state.storage) };
			await pause(400);
			const after = { copies: copiesIn(state.storage.sql), running: backupRunning(state.storage) };
			const read = await reader.read().then(() => "read", String);
			// One never read at all is given up the same way.
			const unread = from(state, { idleMs: 100 });
			const claimed = backupRunning(state.storage);
			await pause(400);
			return { during, after, read, claimed, free: backupRunning(state.storage), unread: await unread.read().then(() => "read", () => "given up") };
		});
		expect(out.during.copies).toBeGreaterThan(0);
		expect(out.during.running).toBe(true);
		expect(out.after).toEqual({ copies: 0, running: false });
		expect(out.read).toContain("wasn't read for too long");
		expect(out).toMatchObject({ claimed: true, free: false, unread: "given up" });
	});

	it("reads the install as it runs when a copy can't be made, and leaves no copy", async () => {
		const stub = env.AGENT.get(env.AGENT.idFromName("backup-failed-copy"));
		const out = await inside(stub, async (_instance, state) => {
			fill(state);
			// An install out of the day's writes, or of storage: the fourth copy is refused.
			let made = 0;
			const sql = state.storage.sql;
			const storage = {
				kv: state.storage.kv,
				transactionSync: <T>(run: () => T) => state.storage.transactionSync(run),
				sql: {
					exec: (query: string, ...bindings: unknown[]) => {
						if (query.startsWith('CREATE TABLE "backup__') && ++made === 4) throw new Error("Exceeded allowed rows written in Durable Objects free tier.");
						return sql.exec(query, ...bindings);
					},
				},
			};
			const reader = backupStream({ storage: storage as never, app: "test", zone: "UTC", now: 0 }).getReader();
			const first = (await reader.read()).value!;
			const during = copiesIn(sql);
			const lines = await rest(reader, first);
			return { lines, made, during, copies: copiesIn(sql), running: backupRunning(storage) };
		});
		expect(out.made).toBe(4);
		expect(out.during).toBe(0);
		expect(out.lines[0]).toMatchObject({ backup: BACKUP_FORMAT, snapshot: false });
		expect(out.lines.at(-1)).toMatchObject({ end: true, rows: out.lines.filter((line) => line.row !== undefined).length });
		expect(rowsIn(out.lines, "aa_ledger")!.length).toBe(ROWS);
		expect(rowsIn(out.lines, "zz_days")).toEqual([{ day: "2026-12-31", n: 4 }]);
		expect(out.lines.find((line) => line.key === "draft:1").value).toBe("before");
		expect(out).toMatchObject({ copies: 0, running: false });
	});

	it("lets go of its place when the download fails on a value that can't be written", async () => {
		const stub = env.AGENT.get(env.AGENT.idFromName("backup-bad-value"));
		const out = await inside(stub, async (_instance, state) => {
			fill(state);
			state.storage.kv.put("draft:2", 10n);
			const reader = from(state);
			const failed = await (async () => {
				for (let next = await reader.read(); !next.done; next = await reader.read());
				return "read";
			})().catch(String);
			return { failed, copies: copiesIn(state.storage.sql), running: backupRunning(state.storage) };
		});
		expect(out.failed).toContain("BigInt");
		expect(out).toMatchObject({ copies: 0, running: false });
	});

	it("reads an install too large to copy as it runs, and says it is not one moment", async () => {
		const stub = env.AGENT.get(env.AGENT.idFromName("backup-large"));
		const out = await inside(stub, async (_instance, state) => {
			const { sql, kv } = state.storage;
			fill(state);
			const read = async (limits: Limits) => {
				const reader = from(state, limits);
				const first = (await reader.read()).value!;
				const during = copiesIn(sql);
				sql.exec("INSERT INTO aa_ledger (body) VALUES ('new')");
				sql.exec("UPDATE zz_count SET n = n + 1");
				kv.put("draft:1", `${kv.get<string>("draft:1")}+`);
				return { during, lines: await rest(reader, first) };
			};
			// 300 rows of 10 KB: over a limit of 100 rows, and over one of 1 MB.
			return { rows: await read({ rows: 100 }), bytes: await read({ bytes: 1_000_000 }), fits: await read({ rows: 400, bytes: 4_000_000 }), copies: copiesIn(sql) };
		});
		for (const [index, large] of [out.rows, out.bytes].entries()) {
			expect(large.during).toBe(0);
			expect(large.lines[0]).toMatchObject({ backup: BACKUP_FORMAT, snapshot: false });
			// Whole all the same, with what was written meanwhile in it.
			expect(large.lines.at(-1)).toMatchObject({ end: true, rows: large.lines.filter((line) => line.row !== undefined).length });
			expect(rowsIn(large.lines, "aa_ledger")!.length).toBe(ROWS + index + 1);
			expect(rowsIn(large.lines, "zz_count")).toEqual([{ singleton: 1, n: ROWS + index + 1 }]);
			expect(rowsIn(large.lines, "zz_days")).toEqual([{ day: "2026-12-31", n: 4 }]);
			expect(large.lines.find((line) => line.key === "draft:1").value).toBe(`before${"+".repeat(index + 1)}`);
		}
		expect(out.fits.during).toBeGreaterThan(0);
		expect(out.fits.lines[0]).toMatchObject({ snapshot: true });
		expect(rowsIn(out.fits.lines, "aa_ledger")!.length).toBe(ROWS + 2);
		expect(out.fits.lines.find((line) => line.key === "draft:1").value).toBe("before++");
		expect(out.copies).toBe(0);
	});
});
