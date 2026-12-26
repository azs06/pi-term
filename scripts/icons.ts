/**
 * Draws the app's PNG icons from their SVG sources, in headless Chromium: `node scripts/icons.ts`, by hand, after
 * changing a source. The PNGs are committed, as the build (scripts/build.ts) only copies them. Needs Chromium:
 * `npx playwright install chromium`.
 */
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const root = fileURLToPath(new URL("..", import.meta.url).href);
/** Each PNG in public/: its source and its size in pixels. */
const ICONS = [
	{ file: "icon-192.png", source: "scripts/icons/icon.svg", size: 192 },
	{ file: "icon-512.png", source: "scripts/icons/icon.svg", size: 512 },
	{ file: "icon-maskable-512.png", source: "scripts/icons/full-bleed.svg", size: 512 },
	// iOS rounds the corners itself, and fills anything transparent with black.
	{ file: "apple-touch-icon.png", source: "scripts/icons/full-bleed.svg", size: 180 },
	{ file: "badge-96.png", source: "scripts/icons/badge.svg", size: 96 },
];

const browser = await chromium.launch();
try {
	for (const { file, source, size } of ICONS) {
		const page = await browser.newPage({ viewport: { width: size, height: size } });
		const svg = (await readFile(`${root}${source}`)).toString("base64");
		await page.setContent(`<style>body { margin: 0 } img { display: block }</style><img width="${size}" height="${size}" src="data:image/svg+xml;base64,${svg}" />`);
		await page.screenshot({ path: `${root}public/${file}`, omitBackground: true });
		await page.close();
	}
} finally {
	await browser.close();
}
