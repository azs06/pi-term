import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { expect, it } from "vitest";
import { SHELL_SCRIPT_HASHES } from "../../src/app-shell.ts";

// The page paints the chosen style before the first frame (public/index.html's inline script) by the same rule as the
// app (public/app/store/app.ts storedStyle), read here from the two files' text: the app's store needs the browser's
// types, which this suite's type check doesn't have (test/node/app-style.test.ts tests the rule itself).
// Paths from the repository's root, where the suite runs (as test/node/web-build.test.ts reads the page).
const read = (path: string) => readFile(path, "utf8");

it("paints the default style, or a stored preset, before the first frame", async () => {
	const page = await read("public/index.html");
	const store = await read("public/app/store/app.ts");
	const styles: string[] = JSON.parse(/export const STYLES = (\[[^\]]*\]) as const;/.exec(store)?.[1] ?? "[]");
	const fallback = /export const DEFAULT_STYLE: Style = "([^"]+)";/.exec(store)?.[1];
	expect(styles).toContain("cursor");
	expect(fallback).toBe("cursor");
	const scripts = [...page.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((match) => match[1] ?? "");
	expect(scripts).toHaveLength(1);
	const script = scripts[0] ?? "";
	expect(script).toContain(`document.documentElement.dataset.palette = "${fallback}";`);
	const listed = JSON.parse(/if \((\[[^\]]*\])\.includes\(style\)\)/.exec(script)?.[1] ?? "[]");
	expect(listed).toEqual(styles.filter((style) => style !== fallback));
	// The old default's key isn't listed, so a device that stored it paints the default, as the app reads it.
	expect(listed).not.toContain("shadcn");
	// The page's policy allows the script by its hash (scripts/build.ts refuses a page whose hash isn't listed).
	expect(SHELL_SCRIPT_HASHES).toContain(`sha256-${createHash("sha256").update(script).digest("base64")}`);
});

it("names the default style's page colour for the browser's bar", async () => {
	const page = await read("public/index.html");
	const persist = await read("public/app/store/persist.ts");
	const colors = /\tcursor: \{ dark: "(#[0-9a-f]+)", light: "(#[0-9a-f]+)" \},/.exec(persist);
	expect(colors).not.toBeNull();
	expect(page).toContain(`content="${colors?.[1]}" media="(prefers-color-scheme: dark)"`);
	expect(page).toContain(`content="${colors?.[2]}" media="(prefers-color-scheme: light)"`);
});
