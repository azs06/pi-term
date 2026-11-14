import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { expect, it } from "vitest";
import { SHELL_SCRIPT_HASHES } from "../../src/app-shell.ts";

// The page paints before the first frame by the app's rules (public/index.html's inline script), read here from the
// files' text: the app's store needs the browser's types, which this suite's type check doesn't have
// (test/node/app-style.test.ts tests the rules themselves). Paths from the repository's root, where the suite runs (as
// test/node/web-build.test.ts reads the page).
const read = (path: string) => readFile(path, "utf8");
/** store/persist.ts PAGE_COLORS, as its source has it. */
async function pageColors(): Promise<{ dark: string; light: string }> {
	const found = /export const PAGE_COLORS = \{ dark: "(#[0-9a-f]+)", light: "(#[0-9a-f]+)" \} as const;/.exec(await read("public/app/store/persist.ts"));
	expect(found).not.toBeNull();
	return { dark: found?.[1] ?? "", light: found?.[2] ?? "" };
}

it("paints the stored theme before the first frame, and no style: PiTerm has one look", async () => {
	const page = await read("public/index.html");
	const scripts = [...page.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((match) => match[1] ?? "");
	expect(scripts).toHaveLength(1);
	const script = scripts[0] ?? "";
	expect(script).toContain('localStorage.getItem("pi-term.theme")');
	expect(script).toContain('if (theme === "light" || theme === "dark") document.documentElement.dataset.theme = theme;');
	// No preset is read or set, so a stored one paints nothing different (the app then removes it: app-style.test.ts).
	expect(script).not.toContain("pi-term.style");
	expect(script).not.toContain("palette");
	// The page's policy allows the script by its hash (scripts/build.ts refuses a page whose hash isn't listed).
	expect(SHELL_SCRIPT_HASHES).toContain(`sha256-${createHash("sha256").update(script).digest("base64")}`);
});

it("gives the browser's bar and the installed app the page's own colours", async () => {
	const page = await read("public/index.html");
	const PAGE_COLORS = await pageColors();
	expect(page).toContain(`<meta name="theme-color" content="${PAGE_COLORS.dark}" media="(prefers-color-scheme: dark)" />`);
	expect(page).toContain(`<meta name="theme-color" content="${PAGE_COLORS.light}" media="(prefers-color-scheme: light)" />`);
	// On a phone the browser's bar is the top bar's graphite (persist.ts BAR_COLORS, style.css --side), first so it wins there.
	const bar = /export const BAR_COLORS = \{ dark: "(#[0-9a-f]+)", light: "(#[0-9a-f]+)" \} as const;/.exec(await read("public/app/store/persist.ts"));
	expect(bar).not.toBeNull();
	const phoneDark = `<meta name="theme-color" content="${bar?.[1]}" media="(max-width: 640px) and (prefers-color-scheme: dark)" />`;
	const phoneLight = `<meta name="theme-color" content="${bar?.[2]}" media="(max-width: 640px) and (prefers-color-scheme: light)" />`;
	expect(page).toContain(phoneDark);
	expect(page).toContain(phoneLight);
	expect(page.indexOf(phoneLight)).toBeLessThan(page.indexOf(`media="(prefers-color-scheme: dark)"`));
	const stylesheet = await read("public/app/style.css");
	expect(stylesheet).toContain(`--side: ${bar?.[2]};`);
	expect(stylesheet).toContain(`--side: ${bar?.[1]};`);
	const manifest = JSON.parse(await read("public/manifest.webmanifest"));
	expect(manifest.background_color).toBe(PAGE_COLORS.dark);
	expect(manifest.theme_color).toBe(PAGE_COLORS.dark);
	// The stylesheet's page colours are the same ones (style.css :root and its dark theme).
	const css = await read("public/app/style.css");
	expect(css).toMatch(new RegExp(`:root \\{\\n\\t--bg: ${PAGE_COLORS.light};`));
	expect(css).toMatch(new RegExp(`:root\\[data-theme="dark"\\] \\{\\n\\t--bg: ${PAGE_COLORS.dark};`));
	// No preset is left in the stylesheet.
	expect(css).not.toContain("data-palette");
});
