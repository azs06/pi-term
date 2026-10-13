/**
 * Builds the web app: public/ is the source, dist/ what the Worker serves (wrangler.jsonc `assets`). The app's script is
 * bundled with its npm libraries (Markdown, sanitizing, the diff view), the diff view split off and loaded on first use;
 * the stylesheet is bundled; the page, service worker, icon and manifest are copied as they are, at the same paths.
 *
 * Wrangler runs this before `wrangler dev` and `wrangler deploy` (its `build` block), so Workers Builds runs it too.
 */
import { cp, rm } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";

const root = fileURLToPath(new URL("..", import.meta.url).href);
const COPIED = ["index.html", "sw.js", "icon.svg", "manifest.webmanifest"];

export async function build(outdir = `${root}dist`): Promise<void> {
	await rm(outdir, { recursive: true, force: true });
	await esbuild.build({
		absWorkingDir: root,
		entryPoints: { "app/app": "public/app/app.js", "app/style": "public/app/style.css" },
		outdir,
		bundle: true,
		format: "esm",
		// The diff view (and the grammar of each language it highlights) loads only when it is opened.
		splitting: true,
		chunkNames: "app/chunks/[name]-[hash]",
		minify: true,
		sourcemap: true,
		target: "es2022",
		logLevel: "warning",
	});
	await Promise.all(COPIED.map((file) => cp(`${root}public/${file}`, `${outdir}/${file}`)));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await build();
