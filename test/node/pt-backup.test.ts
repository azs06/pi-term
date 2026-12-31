import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { afterEach, beforeEach, expect, it } from "vitest";
import { checkBackup, saveBackup } from "../../cli/backup.ts";

// `pt backup` keeps a file only once it is known whole (cli/backup.ts): the server ends a failed one the same way.

const WHOLE = gzipSync('{"backup":1}\n{"row":{"id":1}}\n{"end":true,"tables":1,"rows":1,"keys":0,"files":0,"skipped":0}\n');
const FAILED = gzipSync('{"backup":1}\n{"error":"bytes are missing from storage"}\n');
const body = (bytes: Uint8Array) => new Response(bytes).body!;

let dir: string;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "pt-backup-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

it("saves a whole backup, for this user only, and says what is in it", async () => {
	const path = join(dir, "b.jsonl.gz");
	expect(await saveBackup(body(WHOLE), path)).toMatchObject({ rows: 1, files: 0, skipped: 0, bytes: WHOLE.length });
	expect(readFileSync(path).equals(WHOLE)).toBe(true);
	expect(statSync(path).mode & 0o777).toBe(0o600);
	expect(existsSync(`${path}.part`)).toBe(false);
	expect(await checkBackup(path)).toMatchObject({ end: true, rows: 1 });
});

it("keeps nothing of one cut short or failed part way, so the same name can be tried again", async () => {
	const path = join(dir, "b.jsonl.gz");
	await expect(saveBackup(body(WHOLE.subarray(0, WHOLE.length - 12)), path)).rejects.toThrow("the backup was cut short");
	await expect(saveBackup(body(gzipSync('{"backup":1}\n{"row":{"id":1}}\n')), path)).rejects.toThrow("the backup was cut short");
	await expect(saveBackup(body(FAILED), path)).rejects.toThrow("the backup failed part way: bytes are missing from storage");
	expect(existsSync(path)).toBe(false);
	expect(existsSync(`${path}.part`)).toBe(false);
	expect(await saveBackup(body(WHOLE), path)).toMatchObject({ rows: 1 });
});

it("never writes over a file that is there", async () => {
	const path = join(dir, "b.jsonl.gz");
	writeFileSync(path, "mine");
	await expect(saveBackup(body(WHOLE), path)).rejects.toThrow("is already there");
	expect(readFileSync(path, "utf8")).toBe("mine");
});
