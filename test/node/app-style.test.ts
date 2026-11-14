import { expect, it } from "vitest";
import { BAR_COLORS, dropRetiredKeys, PAGE_COLORS, RETIRED_KEYS, storedTheme, themeColor } from "../../public/app/store/persist.ts";

// The boot script in index.html paints the theme before the first frame by the same rule: test/node/style-boot.test.ts.

it("removes the style a device picked before PiTerm had one look, whatever it named", () => {
	expect(RETIRED_KEYS).toContain("pi-term.style");
	// A device's storage with a style from each era: the old default's key, a preset's, and one never valid.
	for (const stored of ["shadcn", "chatgpt", "pi-term", "macos", "not-a-style"]) {
		const storage = new Map([
			["pi-term.style", stored],
			["pi-term.theme", "dark"],
			["pi-term.sidebar", "closed"],
		]);
		dropRetiredKeys((key) => storage.delete(key));
		expect(storage.has("pi-term.style")).toBe(false);
		// Only the retired key goes: the theme and the sidebar stay as chosen.
		expect(storage.get("pi-term.theme")).toBe("dark");
		expect(storage.get("pi-term.sidebar")).toBe("closed");
	}
});

it("keeps the theme a device chose, and reads anything else as System", () => {
	expect(storedTheme("light")).toBe("light");
	expect(storedTheme("dark")).toBe("dark");
	expect(storedTheme("system")).toBe("system");
	expect(storedTheme(undefined)).toBe("system");
	expect(storedTheme("shadcn")).toBe("system");
});

it("names one page colour per theme for the browser's bar", () => {
	expect(PAGE_COLORS).toEqual({ dark: "#121315", light: "#ffffff" });
});

it("gives the browser's bar the graphite of the top bar on a phone, the page's colour wider", () => {
	const phoneDark = "(max-width: 640px) and (prefers-color-scheme: dark)";
	const phoneLight = "(max-width: 640px) and (prefers-color-scheme: light)";
	// System: each meta says its own scheme.
	expect(themeColor("system", phoneDark)).toBe(BAR_COLORS.dark);
	expect(themeColor("system", phoneLight)).toBe(BAR_COLORS.light);
	expect(themeColor("system", "(prefers-color-scheme: dark)")).toBe(PAGE_COLORS.dark);
	expect(themeColor("system", "(prefers-color-scheme: light)")).toBe(PAGE_COLORS.light);
	// A theme chosen in Settings: every meta says it, whichever scheme its media names.
	expect(themeColor("light", phoneDark)).toBe(BAR_COLORS.light);
	expect(themeColor("dark", phoneLight)).toBe(BAR_COLORS.dark);
	expect(themeColor("dark", "(prefers-color-scheme: light)")).toBe(PAGE_COLORS.dark);
	expect(themeColor("light", "(prefers-color-scheme: dark)")).toBe(PAGE_COLORS.light);
});
