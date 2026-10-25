import { execFileSync } from "node:child_process";
import { access, mkdtemp, readFile, rm } from "node:fs/promises";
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
		// The page names the script and the stylesheet by their hashed names, and both are there.
		const page = await readFile(join(outdir, "index.html"), "utf8");
		const script = /<script type="module" src="\/(app\/main-[A-Z0-9]+\.js)">/.exec(page)?.[1];
		const style = /<link rel="stylesheet" href="\/(app\/style-[A-Z0-9]+\.css)" \/>/.exec(page)?.[1];
		expect(script).toBeDefined();
		expect(style).toBeDefined();
		await access(join(outdir, script ?? ""));
		await access(join(outdir, style ?? ""));
		for (const [, preload] of page.matchAll(/<link rel="modulepreload" href="\/([^"]+)"/g)) await access(join(outdir, preload ?? ""));
	} finally {
		await rm(outdir, { recursive: true, force: true });
	}
}, 60_000);

// The service worker is copied, not built, so it is only parsed.
it("the service worker parses", () => {
	expect(() => execFileSync(process.execPath, ["--check", "public/sw.js"], { stdio: "pipe" })).not.toThrow();
});
