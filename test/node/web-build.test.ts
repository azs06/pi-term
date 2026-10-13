import { execFileSync } from "node:child_process";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { build } from "../../scripts/build.ts";

// No test runs the app in a browser, so a syntax error or a broken import (say, a name declared twice by two branches
// merging) would break the whole app with every test green. Building it catches both.
it("the web app builds", async () => {
	const outdir = await mkdtemp(join(tmpdir(), "pi-term-dist-"));
	try {
		await build(outdir);
		expect(await readdir(join(outdir, "app"))).toEqual(expect.arrayContaining(["app.js", "style.css"]));
	} finally {
		await rm(outdir, { recursive: true, force: true });
	}
}, 60_000);

// The service worker is copied, not built, so it is only parsed.
it("the service worker parses", () => {
	expect(() => execFileSync(process.execPath, ["--check", "public/sw.js"], { stdio: "pipe" })).not.toThrow();
});
