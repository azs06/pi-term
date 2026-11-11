import { execFileSync } from "node:child_process";
import { access, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { blockedInlineCode, build } from "../../scripts/build.ts";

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
		// The page's policy runs scripts only from /app/ (src/app-shell.ts): every script and preload it names is there.
		const loaded = [...page.matchAll(/<(?:script|link rel="modulepreload")\s[^>]*?\b(?:src|href)="([^"]+)"/g)].map((match) => match[1]);
		expect(loaded.length).toBeGreaterThan(1);
		for (const url of loaded) expect(url).toMatch(/^\/app\//);
	} finally {
		await rm(outdir, { recursive: true, force: true });
	}
}, 60_000);

// The page runs under a Content-Security-Policy without 'unsafe-inline' for scripts (src/app-shell.ts): its inline
// script runs by its hash, and an inline handler not at all. The build stops on either, rather than ship a page whose
// theme or fonts the browser blocks.
it("the page's inline code is what its policy allows", async () => {
	expect(blockedInlineCode(await readFile("public/index.html", "utf8"))).toEqual([]);
	const blocked = blockedInlineCode(`<link href="x" media="print" onload="this.media='all'" /><script>alert(1)</script><script type="module" src="/app/main.js"></script>`);
	expect(blocked).toHaveLength(2);
	expect(blocked[0]).toContain("not in SHELL_SCRIPT_HASHES");
	expect(blocked[1]).toContain("onload");
});

// The service worker is copied, not built, so it is only parsed.
it("the service worker parses", () => {
	expect(() => execFileSync(process.execPath, ["--check", "public/sw.js"], { stdio: "pipe" })).not.toThrow();
});
