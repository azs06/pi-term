import { expect, it } from "vitest";
import { DEFAULT_STYLE, STYLES, storedStyle } from "../../public/app/store/app.ts";
import { STYLE_COLORS } from "../../public/app/store/persist.ts";

// The boot script in index.html reads the same keys before the first paint: test/node/style-boot.test.ts.

it("starts a device with no stored style on PiTerm's own, the cursor style", () => {
	expect(DEFAULT_STYLE).toBe("cursor");
	expect(storedStyle(undefined)).toBe("cursor");
	expect(storedStyle("")).toBe("cursor");
});

it("reads the old default's key as the default, and every other style's key as itself", () => {
	// "shadcn" was the default's key (never stored) before the cursor style: only a device that picked it while it
	// was still a preset has it, and the owner wants every device on PiTerm's new look.
	expect(storedStyle("shadcn")).toBe("cursor");
	for (const style of STYLES) expect(storedStyle(style)).toBe(style);
	expect(storedStyle("neutral")).toBe("neutral");
	expect(storedStyle("pi-term")).toBe("pi-term");
	expect(storedStyle("not-a-style")).toBe("cursor");
});

it("knows each style's page colour for the browser's bar", () => {
	expect(Object.keys(STYLE_COLORS).sort()).toEqual([...STYLES].sort());
});
