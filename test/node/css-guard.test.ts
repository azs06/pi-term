import { expect, it } from "vitest";
import { checkCss, definedProperties } from "../../scripts/css-guard.ts";

// What the design system's guard (scripts/css-guard.ts) catches: every way the reviews found to slip past the first one.
const caught = (css: string, defined?: Set<string>) => checkCss(css, { defined }).map((p) => p.why);

it("catches colours in every form, on one line or after a comment", () => {
	for (const css of [
		".a { color: red; }",
		".a {\n\tcolor: #ff0000;\n}",
		"/* x */ .a { color: #ff0000; }",
		".a { background: oklch(0.6 0.1 240); }",
		".a { color: color(srgb 1 0 0); }",
		".a { border-color: rgb(0 0 0 / 0.1); }",
		".a { background-image: url(\"data:image/svg+xml,<svg stroke='%23888888'/>\"); }",
	])
		expect(caught(css), css).not.toEqual([]);
});

it("catches raw type, corners, layers and spacing", () => {
	for (const css of [
		".a { font: 500 15px/1 Arial; }",
		".a { font-size: 0.9375rem; }",
		".a { font-size: calc(15px); }",
		".a { --trees-font-size-override: 12px; }",
		".a { font-weight: 700; }",
		".a { line-height: 20px; }",
		".a { border-radius: 7px; }",
		".a { z-index: 9999; }",
		".a { padding: 13px 9px; }",
		".a { gap: 10px; }",
	])
		expect(caught(css), css).not.toEqual([]);
});

it("catches a variable defined nowhere, and not one with a fallback or one a script sets", () => {
	const defined = definedProperties([":root { --radius-md: 8px; }", 'el.style.setProperty("--drawer-progress", "1")']);
	expect(caught(".a { border-radius: var(--radius); }", defined)).toEqual(["--radius is defined nowhere"]);
	expect(caught(".a { border-radius: var(--radius, 8px); }", defined)).not.toContain("--radius is defined nowhere");
	expect(caught(".a { opacity: var(--drawer-progress); border-radius: var(--radius-md); }", defined)).toEqual([]);
});

it("allows tokens, hairlines, safe-area arithmetic, masks, em sizes and system colours", () => {
	expect(
		caught(`.a {
	color: var(--color-text);
	font: var(--type-label);
	line-height: 1;
	font-size: 0.92em;
	border-radius: calc(var(--radius-lg) - 1px) var(--radius-full) 0 50%;
	z-index: calc(var(--z-dialog) - 1);
	padding: calc(8px + env(safe-area-inset-top)) var(--space-2) 1px;
	margin-top: -3px;
	mask-image: linear-gradient(to bottom, transparent, #000 6px);
	background: var(--avatar-orange);
}
@media (forced-colors: active) { .b { outline: 2px solid CanvasText; } }`),
	).toEqual([]);
});
