/**
 * Bundles the cloud workspace's shell (src/workspace/shell-worker.ts with just-bash) into one module, kept as text in
 * src/workspace/shell-bundle.js: the Worker hands it to the isolate the shell runs in. Built, not committed: before
 * each `wrangler dev`, `wrangler deploy` (scripts/build.ts) and test run (vitest.config.ts).
 */
import { createHash } from "node:crypto";
import { builtinModules } from "node:module";
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";

const root = fileURLToPath(new URL("..", import.meta.url).href);
const OUT = `${root}src/workspace/shell-bundle.js`;

export async function buildShell(): Promise<void> {
	const result = await esbuild.build({
		absWorkingDir: root,
		entryPoints: ["src/workspace/shell-worker.ts"],
		bundle: true,
		write: false,
		format: "esm",
		platform: "neutral",
		target: "es2022",
		// just-bash's full build, not its browser one, which has no tar or yq: workerd has the Node modules it uses.
		conditions: ["node", "import"],
		mainFields: ["module", "main"],
		// It finds its worker files by its own address; the isolate has none, and starts none of them.
		define: { "import.meta.url": '"file:///shell.js"' },
		// Its build for Node asks for crypto by `require`, which an isolate has not; the other uses the platform's.
		alias: { "isomorphic-git": `${root}node_modules/isomorphic-git/index.js` },
		// Native add-ons (zstd, xz) can't load in an isolate. They are optional packages of just-bash, which npm may leave
		// out: named here, the bundle is the same with and without them, and builds either way.
		external: ["cloudflare:*", "node:*", "*.node", "node-liblzma", "@mongodb-js/zstd", ...builtinModules],
		banner: { js: 'import { Buffer } from "node:buffer";' },
		minify: true,
		// Command names and error classes are read at run time.
		keepNames: true,
		legalComments: "none",
		logLevel: "warning",
	});
	const code = result.outputFiles[0]!.text;
	const id = createHash("sha256").update(code).digest("hex").slice(0, 16);
	const text = `export const SHELL_ID = ${JSON.stringify(id)};\nexport default ${JSON.stringify(code)};\n`;
	let before: string | undefined;
	try {
		before = readFileSync(OUT, "utf8");
	} catch {}
	// Unchanged, it is left alone: a dev server watching it would restart.
	if (before !== text) writeFileSync(OUT, text);
}

if (import.meta.main) await buildShell();
