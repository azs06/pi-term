import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { expect, it } from "vitest";
import { SHELL_SCRIPT_HASHES } from "../../src/app-shell.ts";
import { stylesheet } from "../../scripts/css-guard.ts";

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
	// A phone's top bar is the page's header too (not graphite), so no phone-only colour for the browser's bar.
	expect(page).not.toContain(`media="(max-width: 640px)`);
	const manifest = JSON.parse(await read("public/manifest.webmanifest"));
	expect(manifest.background_color).toBe(PAGE_COLORS.dark);
	expect(manifest.theme_color).toBe(PAGE_COLORS.dark);
	// The stylesheet's page colours are the same ones: the design system's --color-bg (tokens.css), light and dark.
	const css = stylesheet().text;
	const tokens = await read("public/app/tokens.css");
	expect(tokens).toContain(`--color-bg: light-dark(${PAGE_COLORS.light}, var(--gray-d2));`);
	expect(tokens).toContain(`--gray-d2: ${PAGE_COLORS.dark};`);
	// No preset is left in the stylesheet.
	expect(css).not.toContain("data-palette");
});
