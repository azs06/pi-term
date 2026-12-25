import { exports } from "cloudflare:workers";
import { expect, it } from "vitest";
import { APP_NAME as SERVER_APP_NAME } from "../src/apps/store.ts";
import { FILE_ID as SERVER_FILE_ID } from "../src/files/shares.ts";
import { SHELL_SCRIPT_HASHES, shellResponse } from "../src/app-shell.ts";
import { APP_NAME, FILE_ID } from "../public/app/lib/sanitize.ts";

// The app's page comes with a Content-Security-Policy (src/app-shell.ts): a reply's HTML that got past the sanitizer still
// can't run a script, frame the app or post a form elsewhere.

it("serves the app's page with its policy", async () => {
	const response = await exports.default.fetch("https://pi.example.com/");
	expect(response.status).toBe(200);
	expect(response.headers.get("content-type")).toMatch(/^text\/html/);
	const policy = response.headers.get("content-security-policy") ?? "";
	const directives = new Map(policy.split("; ").map((directive) => [directive.split(" ")[0], directive.split(" ").slice(1)]));
	expect(directives.get("default-src")).toEqual(["'self'"]);
	// No 'unsafe-inline' or 'unsafe-eval' for scripts, and not all of 'self' (/file and /files serve what the agent
	// wrote): only the bundle under /app/ and the page's own inline script, by its hash. The service worker is worker-src's.
	expect(directives.get("script-src")).toEqual(["https://pi.example.com/app/", ...SHELL_SCRIPT_HASHES.map((hash) => `'${hash}'`)]);
	expect(directives.get("worker-src")).toEqual(["'self'"]);
	expect(directives.get("connect-src")).toEqual(["'self'", "wss://pi.example.com", "blob:"]);
	expect(directives.get("img-src")).toContain("https:");
	expect(directives.get("font-src")).toContain("https://fonts.gstatic.com");
	expect(directives.get("style-src")).toContain("https://fonts.googleapis.com");
	expect(directives.get("frame-src")).toEqual(["'self'", "blob:"]);
	for (const [name, value] of [["object-src", "'none'"], ["base-uri", "'none'"], ["frame-ancestors", "'none'"], ["form-action", "'self'"]] as const) expect(directives.get(name), name).toEqual([value]);
});

it("names the socket by the page's own scheme", async () => {
	const policy = shellResponse(new Response("<!doctype html>", { headers: { "content-type": "text/html; charset=utf-8" } }), new URL("http://localhost:8787/")).headers.get("content-security-policy");
	expect(policy).toContain("connect-src 'self' ws://localhost:8787 blob:");
	expect(policy).toContain("script-src http://localhost:8787/app/ ");
});

it("leaves other files without a policy, and caches only the bundle's hashed files for good", async () => {
	const icon = await exports.default.fetch("https://pi.example.com/icon.svg");
	expect(icon.status).toBe(200);
	expect(icon.headers.get("content-security-policy")).toBeNull();
	expect(icon.headers.get("cache-control")).not.toContain("immutable");
	for (const path of ["/icon-192.png", "/icon-512.png", "/icon-maskable-512.png", "/apple-touch-icon.png", "/badge-96.png"]) {
		const png = await exports.default.fetch(`https://pi.example.com${path}`);
		expect(png.status, path).toBe(200);
		expect(png.headers.get("content-type"), path).toBe("image/png");
		expect(png.headers.get("cache-control"), path).not.toContain("immutable");
	}

	const js = (path: string, status = 200) => shellResponse(new Response("x", { status, headers: { "content-type": "text/javascript" } }), new URL(`https://pi.example.com${path}`));
	for (const path of ["/app/main-4K7JJKFR.js", "/app/chunks/chunk-URSRX2QO.js", "/app/chunks/abap-C7APACNP.js.map", "/app/style-2COCM3TE.css"]) {
		expect(js(path).headers.get("cache-control"), path).toBe("public, max-age=31536000, immutable");
	}
	for (const path of ["/app/main.js", "/app/main.tsx", "/sw.js", "/manifest.webmanifest", "/app/lib/markdown.ts"]) expect(js(path).headers.get("cache-control"), path).toBeNull();
	expect(js("/app/main-4K7JJKFR.js", 404).headers.get("cache-control")).toBeNull();
});

it("checks a control's file id and app name as the server does", () => {
	expect(FILE_ID.source).toBe(SERVER_FILE_ID.source);
	expect(APP_NAME.source).toBe(SERVER_APP_NAME.source);
});
