import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { pinned, tar } from "../../scripts/build-pt.ts";

let dir: string;
beforeEach(() => void (dir = mkdtempSync(join(tmpdir(), "pi-term-build-pt-"))));
afterEach(() => rmSync(dir, { recursive: true, force: true }));

it("takes a download only with its pinned sha256, and checks a kept one again", async () => {
	const sum = (text: string) => createHash("sha256").update(text).digest("hex");
	const server = createServer((_request, response) => response.end("the archive"));
	await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
	const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
	const path = join(dir, "node", "archive");
	try {
		await expect(pinned(path, url, sum("another"))).rejects.toThrow(/expected/);
		expect(existsSync(path)).toBe(false);
		await pinned(path, url, sum("the archive"));
		writeFileSync(path, "changed since");
		await pinned(path, url, sum("the archive"));
		expect(readFileSync(path, "utf8")).toBe("the archive");
		expect(readdirSync(join(dir, "node"))).toEqual(["archive"]);
	} finally {
		server.close();
		server.closeAllConnections();
	}
	// Kept and right: the server is not asked.
	await pinned(path, url, sum("the archive"));
});

it("makes an archive tar unpacks, the same whatever order its files come in", () => {
	const big = Buffer.alloc(100_000, 7);
	const files: [string, { data: Uint8Array; executable: boolean }][] = [
		["pt/pt", { data: Buffer.from("#!/bin/sh\nexit 0\n"), executable: true }],
		["pt/node/big", { data: big, executable: false }],
		["pt/even", { data: Buffer.alloc(512, 1), executable: false }],
	];
	const archive = tar(new Map(files));
	expect(archive.equals(tar(new Map([...files].reverse())))).toBe(true);
	writeFileSync(join(dir, "a.tar"), archive);
	const unpacked = spawnSync("sh", ["-c", "umask 000; tar -xf a.tar"], { cwd: dir, encoding: "utf8" });
	expect(unpacked.stderr).toBe("");
	expect(unpacked.status).toBe(0);
	expect(readFileSync(join(dir, "pt/node/big")).equals(big)).toBe(true);
	expect(readFileSync(join(dir, "pt/even")).length).toBe(512);
	expect(statSync(join(dir, "pt/pt")).mode & 0o777).toBe(0o755);
	expect(statSync(join(dir, "pt/even")).mode & 0o777).toBe(0o644);
	for (const folder of ["pt", "pt/node"]) expect(statSync(join(dir, folder)).mode & 0o777, folder).toBe(0o755);
});
