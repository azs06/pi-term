import { expect, it } from "vitest";
import { dropRetiredKeys, PAGE_COLORS, RETIRED_KEYS, storedTheme } from "../../public/app/store/persist.ts";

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
