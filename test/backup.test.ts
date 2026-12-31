import { env, runInDurableObject } from "cloudflare:test";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createAgentDeps, setAgentDepsFactory } from "../src/agent-do.ts";
import { backupEnd, lastLine } from "../src/backup/end.ts";
import { BACKUP_FORMAT, type BackupEntry, type BackupFiles, backupLines, backupName, backupStream, bareUrl, kept } from "../src/backup/export.ts";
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
	return {
		read,
		sql: {
			exec: (query: string, ...bindings: unknown[]) => ({
				toArray: () => {
					if (query.includes("type = 'table'")) return [{ name: "things", sql: "CREATE TABLE things (id INTEGER PRIMARY KEY, body TEXT)" }, ...(withoutRowid ? [{ name: "counters", sql: "CREATE TABLE counters (day TEXT PRIMARY KEY, n INTEGER) WITHOUT ROWID" }] : [])];
					if (query.includes("type = 'index'")) return [];
					if (query.includes('"counters"')) return withoutRowid!;
					const [after, most] = bindings as [number, number];
					const from = Math.max(after, 0);
					const batch = Array.from({ length: Math.min(most, rows - from) }, (_, index) => ({ $rowid: from + index + 1, id: from + index + 1, body: "x".repeat(rowChars) }));
					read.rows += batch.length;
					return batch;
				},
			}),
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

it("lists the keys in one go, then reads each: a key gone since isn't written", async () => {
	const keys: Record<string, unknown> = { reminders: [1], "git-identity": { name: "Ada" }, "push-vapid": { privateKey: "x" } };
	const made = storage({ keys });
	const lines = backupLines(source(made));
	const out: any[] = [];
	for await (const line of lines) {
		out.push(line);
		// The agent deletes one while the backup waits for the download.
		if ((line as { key?: string }).key === "reminders") delete keys["git-identity"];
	}
	expect(made.read.lists).toBe(1);
	expect(out.filter((line) => line.key !== undefined).map((line) => line.key)).toEqual(["reminders"]);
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
