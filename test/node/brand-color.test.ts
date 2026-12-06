import { readFile } from "node:fs/promises";
import { expect, it } from "vitest";
import { generate } from "../../scripts/design-tokens.ts";

const readCss = () => readFile("public/app/style.css", "utf8");

function parseHex(hex: string): [number, number, number] {
	const m = /^#([0-9a-f]{6})$/i.exec(hex.trim());
	if (!m) throw new Error(`Expected 6-digit hex, got ${hex}`);
	const n = parseInt(m[1]!, 16);
	return [(n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff];
}

function luminance(hex: string): number {
	const [r, g, b] = parseHex(hex).map((v) => {
		const c = v / 255;
		return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
	});
	return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}

function contrast(a: string, b: string): number {
	const l1 = luminance(a);
	const l2 = luminance(b);
	return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}



it("defines WCAG AA ultramarine cobalt brand tokens in light and dark", () => {
	// The accent is the design system's (scripts/design-tokens.ts): its words on the page, a fill and a card, and the
	// words on its solid, in both themes. 
	const { scales } = generate();
	const blue = scales.find((s) => s.name === "blue")!;
	const gray = scales.find((s) => s.name === "gray")!;
	for (const theme of ["light", "dark"] as const) {
		const words = blue[theme][10];
		const page = theme === "light" ? "#ffffff" : gray.dark[1];
		expect(contrast(words, page), `${theme} accent/bg`).toBeGreaterThanOrEqual(4.5);
		expect(contrast(words, gray[theme][2]), `${theme} accent/fill`).toBeGreaterThanOrEqual(4.5);
		expect(contrast("#ffffff", blue[theme][8]), `${theme} on-accent/solid`).toBeGreaterThanOrEqual(4.5);
	}
	expect(blue.light[8]).toBe("#2456d6");
});

it("keeps brand winning on reply links, approval links, and checked switches without leaking to focus rings", async () => {
	const css = await readCss();

	// Last top-level `.body a` rule must set color: var(--color-accent).
	const bodyLinkBlocks = [...css.matchAll(/^\.body a\s*\{([^}]*)\}/gm)].map((m) => m[1] ?? "");
	expect(bodyLinkBlocks.length).toBeGreaterThan(0);
	expect(bodyLinkBlocks.at(-1)).toMatch(/\bcolor:\s*var\(--color-accent\)\s*;/);

	// Last approval link rule must set color: var(--color-accent).
	const approvalLinkBlocks = [
		...css.matchAll(/^(?:\.approval\s+)?:is\(\.approval-links a,\s*\.approval-quote-head a\)\s*\{([^}]*)\}/gm),
	].map((m) => m[1] ?? "");
	expect(approvalLinkBlocks.length).toBeGreaterThan(0);
	expect(approvalLinkBlocks.at(-1)).toMatch(/\bcolor:\s*var\(--color-accent\)\s*;/);

	// Checked switches map both track (primary) and knob (on-primary) to the accent.
	const switchBlocks = [...css.matchAll(/^\.switch:checked\s*\{([^}]*)\}/gm)].map((m) => m[1] ?? "").join("\n");
	expect(switchBlocks).toMatch(/--color-primary:\s*var\(--color-accent-solid\)\s*;/);
	expect(switchBlocks).toMatch(/--color-on-primary:\s*var\(--color-on-accent\)\s*;/);

	// Dead theme-icon accent rule is removed, and file-table focus stays ink via --focus.
	expect(css).not.toContain(".theme-option:has(:checked) .icon");
	expect(css).toMatch(/\.file-table:focus-visible\s*\{[^}]*outline:\s*var\(--focus-ring-width\) solid var\(--color-focus/);
});
