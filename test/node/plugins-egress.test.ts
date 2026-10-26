import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";

// A plugin's code runs in the Durable Object itself (tier b), so nothing stops it calling the global fetch past
// `ctx.http`'s checks and approvals: review does, and this check of every plugin folder (src/plugins/<id>/) helps it.
// The host's own files (src/plugins/*.ts) are not plugins and may fetch.
const ROOT = "src/plugins";
/** What a plugin may import from outside its own folder: the plugin types, and typebox for its schemas. */
const IMPORTS_ALLOWED = new Set([resolve(ROOT, "types.ts"), "typebox"]);
const NETWORK = [/\bfetch\s*\(/, /globalThis\s*\.\s*fetch/, /cloudflare:sockets/, /\bnew\s+WebSocket\b/, /\bXMLHttpRequest\b/, /\bEventSource\b/, /\bimport\s*\(/];

function filesUnder(dir: string): string[] {
	return readdirSync(dir).flatMap((name) => {
		const path = join(dir, name);
		return statSync(path).isDirectory() ? filesUnder(path) : [path];
	});
}

describe("plugin code", () => {
	it("reaches the network only through ctx.http, importing nothing outside its folder but the plugin types and typebox", () => {
		const folders = readdirSync(ROOT).filter((name) => statSync(join(ROOT, name)).isDirectory());
		const found = folders
			.flatMap((folder) => filesUnder(join(ROOT, folder)))
			.flatMap((file) => {
				// `ctx.http(...)` is the way out; any `fetch(` (a dependency's too) is not.
				const source = readFileSync(file, "utf8").replace(/\bctx\.http\s*\(/g, "");
				// Nor a module that fetches for it: imports stay in its folder, but for the plugin types and typebox.
				const folder = resolve(ROOT, relative(ROOT, file).split("/")[0]!);
				const imports = [...source.matchAll(/\b(?:from|import)\s*["']([^"']+)["']/g)].map((match) => match[1]!);
				const outside = imports.filter((specifier) => {
					if (!specifier.startsWith(".")) return !IMPORTS_ALLOWED.has(specifier);
					const target = resolve(dirname(file), specifier);
					return !IMPORTS_ALLOWED.has(target) && relative(folder, target).startsWith("..");
				});
				return [...NETWORK.filter((pattern) => pattern.test(source)).map((pattern) => `${file}: ${pattern}`), ...outside.map((specifier) => `${file}: imports ${specifier}`)];
			});
		expect(found).toEqual([]);
	});
});
