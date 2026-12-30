/**
 * Builds the web app: public/ is the source, dist/ what the Worker serves (wrangler.jsonc `assets`). The app
 * (public/app/main.tsx, React) is bundled with its npm libraries; the large parts a load rarely shows first
 * (public/app/ui/later.ts), the diff renderer and the file trees split off and loaded on first use or when idle; the
 * stylesheet is bundled. Both are named by their content's hash, written into dist/index.html, so a browser can keep
 * them; the service worker, icons and manifest are copied as they are, at the same paths. The page's inline script must
 * be one the Worker's Content-Security-Policy allows by its hash (src/app-shell.ts), or the build stops.
 *
 * The app before React was one imperative file, public/app/app.js, with its markup in public/index.html; it is gone
 * (last at beeb2b5), and the comments that cite "app.js" with a line number mean that version.
 *
 * Wrangler runs this before `wrangler dev` and `wrangler deploy` (its `build` block), so Workers Builds runs it too.
 */
import { createHash } from "node:crypto";
import { cp, readFile, rm, writeFile } from "node:fs/promises";
import { relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";
import { SHELL_SCRIPT_HASHES } from "../src/app-shell.ts";
import { buildCloudRunner } from "./cloud-runner-bundle.ts";
import { staleReason } from "./runner-image.ts";
import { buildShell } from "./shell-bundle.ts";

const root = fileURLToPath(new URL("..", import.meta.url).href);
/** The PNG icons are drawn from their SVG sources by hand (scripts/icons.ts) and committed. */
const COPIED = ["sw.js", "manifest.webmanifest", "icon.svg", "icon-192.png", "icon-512.png", "icon-maskable-512.png", "apple-touch-icon.png", "badge-96.png"];
/** The source page's references, each replaced with its built file's hashed path. */
const ENTRIES = { "public/app/main.tsx": 'src="/app/main.js"', "public/app/style.css": 'href="/app/style.css"' };

export async function build(outdir = `${root}dist`): Promise<void> {
	await rm(outdir, { recursive: true, force: true });
	const result = await esbuild.build({
		absWorkingDir: root,
		entryPoints: { "app/main": "public/app/main.tsx", "app/style": "public/app/style.css" },
		outdir,
		bundle: true,
		format: "esm",
		// later.ts's parts, the diff renderer (and the grammar of each language it highlights) and the file trees load only
		// when needed. What the entry shares with them is one chunk more, fetched with it.
		splitting: true,
		entryNames: "[dir]/[name]-[hash]",
		chunkNames: "app/chunks/[name]-[hash]",
		jsx: "automatic",
		// React's production build: no dev-only checks or warnings.
		define: { "process.env.NODE_ENV": '"production"' },
		minify: true,
		sourcemap: true,
		target: "es2022",
		metafile: true,
		logLevel: "warning",
	});
	let page = await readFile(`${root}public/index.html`, "utf8");
	const outputs = Object.entries(result.metafile.outputs);
	/** An output's path as the page asks for it: from the site's root. */
	const served = (file: string) => `/${relative(outdir, resolve(root, file)).split("\\").join("/")}`;
	for (const [source, reference] of Object.entries(ENTRIES)) {
		const [file, output] = outputs.find(([, out]) => out.entryPoint === source) ?? [];
		// A page edited to name its files another way must not ship pointing at files that aren't there.
		if (!file || !output || !page.includes(reference)) throw new Error(`build: index.html has no ${reference} for ${source}`);
		const path = served(file);
		page = page.replace(reference, reference.replace(/"[^"]*"/, `"${path}"`));
		// The chunks the app imports before it runs are fetched with it, not after it is parsed.
		if (source.endsWith(".tsx")) {
			const preloads = output.imports.filter((i) => i.kind === "import-statement").map((i) => `\t<link rel="modulepreload" href="${served(i.path)}" />\n`);
			page = page.replace(`\t<script type="module" src="${path}"></script>\n`, (tag) => preloads.join("") + tag);
		}
	}
	const blocked = blockedInlineCode(page);
	if (blocked.length > 0) throw new Error(`build: index.html has ${blocked.join(", ")}; the page's Content-Security-Policy would block it`);
	await writeFile(`${outdir}/index.html`, page);
	await Promise.all(COPIED.map((file) => cp(`${root}public/${file}`, `${outdir}/${file}`)));
	await buildCloudRunner(outdir);
}

/**
 * What in a page the Worker's policy (src/app-shell.ts) would block: an inline script whose hash isn't in
 * SHELL_SCRIPT_HASHES, and any inline handler (`onload="…"`), which no hash allows.
 */
export function blockedInlineCode(page: string): string[] {
	const blocked: string[] = [];
	for (const [, attributes, code] of page.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
		if (/\ssrc\s*=/i.test(attributes ?? "")) continue;
		const hash = `sha256-${createHash("sha256").update(code ?? "").digest("base64")}`;
		if (!SHELL_SCRIPT_HASHES.includes(hash)) blocked.push(`an inline script not in SHELL_SCRIPT_HASHES (${hash})`);
	}
	for (const [, handler] of page.matchAll(/<[a-z][^>]*?\s(on[a-z]+)\s*=/gi)) blocked.push(`an inline ${handler} handler`);
	return blocked;
}

/**
 * The cloud machine's image is pushed ahead of the deploy (scripts/runner-image.ts). Workers Builds won't deploy past a
 * stale one; elsewhere, where this also runs before `wrangler dev`, it only says so.
 */
export function checkImage(stale: string | undefined, deploying: boolean): void {
	if (stale === undefined) return;
	const message = `The cloud machine's image is out of date: ${stale}. Run \`npm run image\` and commit wrangler.jsonc and cloud/runner-image.json.`;
	if (deploying) throw new Error(message);
	console.warn(`warning: ${message}`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	checkImage(await staleReason(process.argv[2]), Boolean(process.env.WORKERS_CI));
	await Promise.all([build(), buildShell()]);
}
