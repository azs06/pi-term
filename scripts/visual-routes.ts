/**
 * The app's routes, as they render, with one checkout's stylesheet: the proof a CSS refactor (one rule per selector,
 * files by area) changes nothing on screen. It drives a running local app (`npm run dev`, its test data) and serves
 * the CSS from `root`, bundled with esbuild as the build does, in place of the app's own; the page, its scripts and its
 * data are the same for both runs, so a difference is the stylesheet's. The clock is fixed, so "5m ago" draws the same,
 * and the fonts come from the styleguide's local copy (scripts/visual.ts), so two runs draw with the same bytes.
 *
 *   node scripts/visual-routes.ts <out> [root]    each route of ROUTES, light and dark, at 1280×800 and at 390×844 on
 *                                                 touch; VISUAL_URL is the app (default http://localhost:8787),
 *                                                 VISUAL_TOKEN its access token (default dev), VISUAL_PROJECT the
 *                                                 project page's hash (default: the app's first project; none, no shot)
 *   node scripts/visual.ts diff <a> <b> <out>     compares two runs (the same diff as the styleguide's)
 *
 * Besides each page at rest, a few states the rest can't show (STATES): the composer while you type in it, the bar's
 * model picker focused from the keyboard. Every page is one device (a fixed id), so the runs don't add devices to the
 * data they draw. A run fails if the stylesheet was never swapped in, a font didn't load, or the project page didn't
 * draw.
 *
 * Local only: CI has no seeded app to draw (docs/design-migration.md).
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";
import { chromium, type Browser, type Page } from "playwright";
import { FACES, withLocalFonts } from "./visual.ts";

const SELF_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
/** The routes the migration's screenshots covered (docs/design-migration.md); a project page is added per app. */
export const ROUTES: Record<string, string> = {
	chat: "",
	today: "#today",
	settings: "#settings",
	memory: "#memory",
	usage: "#usage",
	files: "#files",
	artifacts: "#artifacts",
	agent: "#a/new",
};

/** States drawn on top of a route: its name, the route, and what to do before the shot. */
export const STATES: Record<string, { hash: string; act: (p: Page) => Promise<void> }> = {
	"chat-composer-focused": { hash: "", act: (p) => p.click(".composer textarea") },
	"chat-model-focused": {
		hash: "",
		act: async (p) => {
			await p.click(".composer textarea");
			for (let i = 0; i < 12 && !(await p.evaluate(() => document.activeElement?.matches(".model select"))); i++) await p.keyboard.press("Tab");
		},
	},
};
/** The device every shot's page is (store/device.ts keeps its id under this key). */
const DEVICE = ["pi-term-device", "visual-routes-0001"];

/** The project page to draw: VISUAL_PROJECT, or the app's first project; none (an app without one) draws no page. */
export async function projectRoute(url: string, token: string): Promise<string | undefined> {
	if (process.env.VISUAL_PROJECT) return process.env.VISUAL_PROJECT;
	const res = await fetch(`${url}/projects`, { headers: { authorization: `Bearer ${token}` } });
	if (!res.ok) throw new Error(`${url}/projects: ${res.status}`);
	const id = ((await res.json()) as { projects?: { id: string }[] }).projects?.[0]?.id;
	if (!id) console.warn("No project in the app: no project page drawn.");
	return id ? `#p/${id}` : undefined;
}
const SIZES = { desk: { width: 1280, height: 800, touch: false }, phone: { width: 390, height: 844, touch: true } };
const CLOCK = new Date("2026-12-06T12:00:00Z");

/** root's stylesheet, bundled (its @imports inlined) as scripts/build.ts does, not minified. */
export async function bundledCss(root: string): Promise<string> {
	const r = await esbuild.build({ entryPoints: [join(root, "public/app/style.css")], bundle: true, write: false, logLevel: "silent" });
	return r.outputFiles[0]!.text;
}

export async function routes(out: string, root = SELF_ROOT): Promise<string[]> {
	mkdirSync(out, { recursive: true });
	const url = process.env.VISUAL_URL ?? "http://localhost:8787";
	const token = process.env.VISUAL_TOKEN ?? "dev";
	const css = await bundledCss(root);
	const project = await projectRoute(url, token);
	const routes: [string, string, ((p: Page) => Promise<void>) | undefined][] = [
		...Object.entries(project ? { ...ROUTES, project } : ROUTES).map(([n, h]) => [n, h, undefined] as [string, string, undefined]),
		...Object.entries(STATES).map(([n, s]) => [n, s.hash, s.act] as [string, string, (p: Page) => Promise<void>]),
	];
	const browser = await chromium.launch();
	const written: string[] = [];
	try {
		for (const [name, hash, act] of routes)
			for (const theme of ["light", "dark"])
				for (const size of Object.keys(SIZES) as (keyof typeof SIZES)[]) {
					const p = await openRoute(browser, { url, token, css, name, hash, theme, size });
					if (act) await act(p);
					await p.waitForTimeout(400);
					const file = `${name}--${theme}-${size}.png`;
					writeFileSync(join(out, file), await p.screenshot({ animations: "disabled", caret: "hide", scale: "css" }));
					written.push(file);
					await p.close();
				}
	} finally {
		await browser.close();
	}
	return written;
}

/**
 * A route of the running app, drawn with `css` in place of its own stylesheet, at rest: fonts loaded, the page done
 * growing, every scroller at its rest. Fails as routes() describes.
 */
export async function openRoute(
	browser: Browser,
	{ url, token, css, name, hash, theme, size, reducedMotion = "reduce" }: { url: string; token: string; css: string; name: string; hash: string; theme: string; size: keyof typeof SIZES; reducedMotion?: "reduce" | "no-preference" },
): Promise<Page> {
	const { width, height, touch } = SIZES[size];
	const p = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: 1, hasTouch: touch, isMobile: touch, reducedMotion });
	await p.clock.setFixedTime(CLOCK);
	await withLocalFonts(p);
	let swapped = 0;
	await p.route(/\/app\/style(?:-[A-Z0-9]+)?\.css(?:\?.*)?$/, (route) => (swapped++, route.fulfill({ body: css, contentType: "text/css" })));
	await p.addInitScript(([t, th, dk, dv]) => {
		localStorage.setItem("pi-term.token", t!);
		localStorage.setItem("pi-term.theme", th!);
		localStorage.setItem(dk!, dv!);
	}, [token, theme, ...DEVICE]);
	await p.goto(`${url}/${hash}`, { waitUntil: "load" });
	await p.waitForLoadState("networkidle").catch(() => {});
	// A shot with a fallback font would differ from one with the font: wait for them, and fail without.
	const missing = await p.evaluate(async (faces) => {
		await document.fonts.ready;
		await Promise.all(faces.map((f) => document.fonts.load(f)));
		return faces.filter((f) => !document.fonts.check(f));
	}, FACES);
	if (missing.length) throw new Error(`${name}: fonts not loaded: ${missing.join(", ")}`);
	// Both runs drawing the app's own stylesheet would compare equal: the swap must have happened.
	if (!swapped) throw new Error(`${name}: the stylesheet was not swapped in (its URL no longer matches?)`);
	if (name === "project")
		await p.waitForSelector(".project-page", { timeout: 10000 }).catch(() => {
			throw new Error(`${hash}: no project page drew`);
		});
	// Wait for the page to stop growing (a chat's rows arrive over the socket), then put every scroller at its rest: a
	// chat at its newest row, a page at its top.
	await p.evaluate(async () => {
		let last = -1;
		for (let i = 0; i < 40; i++) {
			const h = document.documentElement.scrollHeight + (document.querySelector("#scroller")?.scrollHeight ?? 0);
			if (h === last) break;
			last = h;
			await new Promise((r) => setTimeout(r, 250));
		}
		const chat = document.querySelector<HTMLElement>("#scroller");
		if (chat) chat.scrollTop = chat.scrollHeight;
	});
	return p;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	const [out, root] = process.argv.slice(2);
	const files = await routes(resolve(out ?? "/tmp/visual/routes"), root ? resolve(root) : SELF_ROOT);
	console.log(`${files.length} route shots`);
}
