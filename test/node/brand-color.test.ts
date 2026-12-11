import { readFile } from "node:fs/promises";
import { expect, it } from "vitest";
import { generate } from "../../scripts/design-tokens.ts";
import { stylesheet } from "../../scripts/css-guard.ts";

const readCss = async () => stylesheet().text;

// The accent's contrast, in each theme and on each surface, is the generator's (design-tokens.test.ts); this pins its
// hue: ultramarine cobalt.
it("the accent is ultramarine cobalt", () => {
	const blue = generate().scales.find((s) => s.name === "blue")!;
	expect(blue.light[8]).toBe("#2456d6");
});

it("keeps brand winning on reply links, approval links, and checked switches without leaking to focus rings", async () => {
	const css = await readCss();
	const bodyLinkBlocks = [...css.matchAll(/^\.body a\s*\{([^}]*)\}/gm)].map((m) => m[1] ?? "");
	expect(bodyLinkBlocks.length).toBeGreaterThan(0);
	expect(bodyLinkBlocks.at(-1)).toMatch(/\bcolor:\s*var\(--color-accent\)\s*;/);

	const approvalLinkBlocks = [
		...css.matchAll(/^(?:\.approval\s+)?:is\(\.approval-links a,\s*\.approval-quote-head a\)\s*\{([^}]*)\}/gm),
	].map((m) => m[1] ?? "");
	expect(approvalLinkBlocks.length).toBeGreaterThan(0);
	expect(approvalLinkBlocks.at(-1)).toMatch(/\bcolor:\s*var\(--color-accent\)\s*;/);

	const switchBlocks = [...css.matchAll(/^\s*\.switch:checked\s*\{([^}]*)\}/gm)].map((m) => m[1] ?? "").join("\n");
	expect(switchBlocks).toMatch(/--color-primary:\s*var\(--color-accent-solid\)\s*;/);
	expect(switchBlocks).toMatch(/--color-on-primary:\s*var\(--color-on-accent\)\s*;/);

	// No accent rule for the theme icon, and file-table focus stays ink via --focus.
	expect(css).not.toContain(".theme-option:has(:checked) .icon");
	expect(css).toMatch(/\.file-table:focus-visible\s*\{[^}]*outline:\s*var\(--focus-ring-width\) solid var\(--color-focus/);
});
