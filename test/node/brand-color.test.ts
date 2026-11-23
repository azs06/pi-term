import { readFile } from "node:fs/promises";
import { expect, it } from "vitest";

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

function token(block: string, name: string): string {
	const m = new RegExp(`--${name}:\\s*(#[0-9a-f]{6})\\s*;`, "i").exec(block);
	expect(m, `missing --${name}`).not.toBeNull();
	return m![1]!.toLowerCase();
}

function extractBlock(css: string, headerRe: RegExp): string {
	const match = headerRe.exec(css);
	expect(match, `missing block ${headerRe}`).not.toBeNull();
	let depth = 1;
	let i = match!.index + match![0].length;
	const start = i;
	while (i < css.length && depth > 0) {
		if (css[i] === "{") depth++;
		else if (css[i] === "}") depth--;
		i++;
	}
	return css.slice(start, i - 1);
}

it("defines WCAG AA ultramarine cobalt brand tokens in light and both dark theme blocks", async () => {
	const css = await readCss();
	const light = extractBlock(css, /^:root\s*\{/m);
	const darkMedia = extractBlock(css, /:root:not\(\[data-theme="light"\]\)\s*\{/);
	const darkAttr = extractBlock(css, /^:root\[data-theme="dark"\]\s*\{/m);

	// Both dark theme blocks stay in lockstep.
	expect(token(darkMedia, "brand")).toBe(token(darkAttr, "brand"));
	expect(token(darkMedia, "on-brand")).toBe(token(darkAttr, "on-brand"));

	for (const [name, block] of [
		["light", light],
		["dark", darkAttr],
	] as const) {
		const brand = token(block, "brand");
		const onBrand = token(block, "on-brand");
		expect(contrast(brand, onBrand), `${name} brand/on-brand`).toBeGreaterThanOrEqual(4.5);
		expect(contrast(brand, token(block, "bg")), `${name} brand/bg`).toBeGreaterThanOrEqual(4.5);
		expect(contrast(brand, token(block, "surface-2")), `${name} brand/surface-2`).toBeGreaterThanOrEqual(4.5);
		expect(contrast(brand, token(block, "card-bg")), `${name} brand/card-bg`).toBeGreaterThanOrEqual(4.5);
	}
});

it("keeps brand winning on reply links, approval links, and checked switches without leaking to focus rings", async () => {
	const css = await readCss();

	// Last top-level `.body a` rule must set color: var(--brand).
	const bodyLinkBlocks = [...css.matchAll(/^\.body a\s*\{([^}]*)\}/gm)].map((m) => m[1] ?? "");
	expect(bodyLinkBlocks.length).toBeGreaterThan(0);
	expect(bodyLinkBlocks.at(-1)).toMatch(/\bcolor:\s*var\(--brand\)\s*;/);

	// Last approval link rule must set color: var(--brand).
	const approvalLinkBlocks = [
		...css.matchAll(/^(?:\.approval\s+)?:is\(\.approval-links a,\s*\.approval-quote-head a\)\s*\{([^}]*)\}/gm),
	].map((m) => m[1] ?? "");
	expect(approvalLinkBlocks.length).toBeGreaterThan(0);
	expect(approvalLinkBlocks.at(-1)).toMatch(/\bcolor:\s*var\(--brand\)\s*;/);

	// Checked switches map both track (--primary) and knob (--on-primary) to brand tokens.
	const switchBlocks = [...css.matchAll(/^\.switch:checked\s*\{([^}]*)\}/gm)].map((m) => m[1] ?? "").join("\n");
	expect(switchBlocks).toMatch(/--primary:\s*var\(--brand\)\s*;/);
	expect(switchBlocks).toMatch(/--on-primary:\s*var\(--on-brand\)\s*;/);

	// Dead theme-icon accent rule is removed, and file-table focus stays ink via --focus.
	expect(css).not.toContain(".theme-option:has(:checked) .icon");
	expect(css).toMatch(/\.file-table:focus-visible\s*\{[^}]*outline:\s*2px solid var\(--focus/);
});
