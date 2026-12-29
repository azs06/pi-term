import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { buildBundle, pack, tar } from "../../scripts/build-pt.ts";
import { allowed, licences } from "../../scripts/licences.ts";
import { pinned } from "../../scripts/pt-node.ts";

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

it("builds the same archive twice, with every bundled package's licence and no file that a build leaves behind", async () => {
	const release = { version: "0.2.0", commit: "a".repeat(40), protocol: 1, platform: "test" };
	const metafile = await buildBundle(join(dir, "one"), release);
	await buildBundle(join(dir, "elsewhere/two"), release);
	expect(pack(join(dir, "one")).equals(pack(join(dir, "elsewhere/two")))).toBe(true);
	const text = readFileSync(join(dir, "one/LICENSES.txt"), "utf8");
	const packages = new Set(Object.keys(metafile.inputs).map((input) => /.*node_modules\/((?:@[^/]+\/)?[^/]+)\//.exec(input)?.[1]).filter((name) => name !== undefined));
	expect(packages.size).toBeGreaterThan(50);
	for (const name of packages) expect(text).toContain(`\n${name} `);
	// undici's, for code it copied into lib/milo and lib/web/fetch.
	for (const holder of ["Paolo Insogna", "Ethan Arrowood"]) expect(text).toContain(holder);
	expect(text).toContain("Permission is hereby granted");
}, 60_000);

it("takes nothing from outside the checkout, such as a folder above's node_modules", async () => {
	writeFileSync(join(dir, "stray.js"), "export const stray = 1;");
	await expect(buildBundle(join(dir, "out"), { version: "0.2.0", commit: "a".repeat(40), protocol: 1, platform: "test" }, { entryPoints: { stray: join(dir, "stray.js") } })).rejects.toThrow(/from outside this checkout: .*stray\.js/);
}, 60_000);

it("refuses a bundled package whose licence has no text, or isn't allowed, and names them all", () => {
	const add = (name: string, license: unknown, files: Record<string, string> = {}) => {
		mkdirSync(join(dir, "node_modules", name), { recursive: true });
		for (const [file, text] of Object.entries({ "package.json": JSON.stringify({ name, version: "1.0.0", license }), ...files })) writeFileSync(join(dir, "node_modules", name, file), text);
	};
	add("fine", "MIT", { "LICENCE.md": "the text", "NOTICE": "the notice" });
	add("textless", "Apache-2.0", { "NOTICE": "no licence" });
	mkdirSync(join(dir, "node_modules/textless/lib/copied"), { recursive: true });
	writeFileSync(join(dir, "node_modules/textless/lib/copied/LICENSE"), "a part's only");
	add("copyleft", "GPL-3.0-only", { LICENSE: "the text" });
	add("silent", undefined, { LICENSE: "the text" });
	add("standardwebhooks", "Apache-2.0");
	add("dropped", "GPL-3.0-only");
	const bundling = (...names: string[]) => ({ inputs: {}, outputs: { "pt.js": { bytes: 1, imports: [], exports: [], inputs: { "cli/pt.ts": { bytesInOutput: 1 }, "node_modules/dropped/index.js": { bytesInOutput: 0 }, ...(names.includes("textless") && { "node_modules/textless/lib/copied/x.js": { bytesInOutput: 1 } }), ...Object.fromEntries(names.map((name) => [`node_modules/${name}/index.js`, { bytesInOutput: 1 }])) } } } });
	expect(licences(bundling("fine"), dir)).toMatch(/^=+\nfine 1\.0\.0 \(MIT\)\n\nthe text\n\nthe notice\n\n$/);
	// standardwebhooks: its text here is for the MIT licence it has today.
	expect(() => licences(bundling("fine", "textless", "copyleft", "silent", "standardwebhooks"), dir)).toThrow(/copyleft 1\.0\.0: licence "GPL-3\.0-only"[^]*silent 1\.0\.0: licence not given[^]*standardwebhooks 1\.0\.0: no licence text[^]*textless 1\.0\.0: no licence text/);
	expect(["MIT", "MIT OR GPL-3.0-only", "(MIT OR GPL-3.0-only) AND ISC"].map(allowed)).toEqual([true, true, true]);
	expect(["GPL-3.0-only", "MIT AND GPL-3.0-only", "(GPL-3.0-only OR MPL-2.0) AND MIT", "SEE LICENSE IN x", ""].map(allowed)).toEqual([false, false, false, false, false]);
});
