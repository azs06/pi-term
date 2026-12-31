import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { afterEach, beforeEach, expect, it } from "vitest";
import { sendRestore } from "../../cli/restore.ts";

// `pt restore` (cli/restore.ts): the file is checked whole, then sent line by line in numbered batches.

const END = '{"end":true,"tables":1,"rows":3,"keys":0,"files":0,"skipped":0}';
let dir: string;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "pt-restore-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));
const file = (lines: string[]) => {
	const path = join(dir, "b.jsonl.gz");
	writeFileSync(path, gzipSync(`${lines.join("\n")}\n`));
	return path;
};

it("sends every line once, in order, in batches no larger than they should be", async () => {
	const row = (n: number) => JSON.stringify({ row: { id: n, body: "x".repeat(1_500_000) } });
	const lines = ['{"backup":1}', '{"table":"things","sql":"CREATE TABLE things (id, body)","indexes":[]}', row(1), row(2), row(3), END];
	const asked: { path: string; lines: number }[] = [];
	const got: string[] = [];
	const counts = await sendRestore(file(lines), async (path, body) => {
		asked.push({ path, lines: body?.split("\n").length ?? 0 });
		if (body !== undefined) {
			expect(body.length).toBeLessThanOrEqual(4_000_010);
			got.push(...body.split("\n"));
		}
		return path.includes("finish") ? { counts: { tables: 1, rows: 3, keys: 0, files: 0 } } : { next: 0 };
	});
	expect(got).toEqual(lines);
	expect(asked.map((each) => each.path)).toEqual(["/restore?step=begin", "/restore?step=lines&n=0", "/restore?step=lines&n=1", "/restore?step=finish"]);
	expect(counts).toEqual({ tables: 1, rows: 3, keys: 0, files: 0 });
});

it("asks nothing of the server for a file that isn't a whole backup", async () => {
	const asked: string[] = [];
	await expect(sendRestore(file(['{"backup":1}', '{"error":"bytes are missing from storage"}']), async (path) => asked.push(path))).rejects.toThrow("the backup failed part way");
	expect(asked).toEqual([]);
});

it("cancels what it sent when the server refuses a batch", async () => {
	const asked: string[] = [];
	const post = async (path: string) => {
		asked.push(path);
		if (path.includes("lines")) throw new Error("This backup is of a newer PiTerm");
		return {};
	};
	await expect(sendRestore(file(['{"backup":1}', END]), post)).rejects.toThrow("newer PiTerm");
	expect(asked).toEqual(["/restore?step=begin", "/restore?step=lines&n=0", "/restore?step=cancel"]);
});
