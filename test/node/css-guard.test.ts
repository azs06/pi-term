import { expect, it } from "vitest";
import { checkCss, debts, definedProperties, injectedCss } from "../../scripts/css-guard.ts";

// What the design system's guard (scripts/css-guard.ts) catches, with the reason it gives: every way the reviews found
// to slip past it, and what it is meant to allow.
const why = (css: string, defined?: Set<string>) => checkCss(css, { defined }).map((p) => p.why);

it.each([
	[".a { color: red; }", "named colour"],
	[".A { COLOR: Red; }", "named colour"],
	[".a {\n\tcolor: #ff0000;\n}", "colour outside tokens"],
	["/* x */ .a { color: #ff0000; }", "colour outside tokens"],
	[".a { background: oklch(0.6 0.1 240); }", "colour outside tokens"],
	[".a { color: color(srgb 1 0 0); }", "colour outside tokens"],
	[".a { border-color: rgb(0 0 0 / 0.1); }", "colour outside tokens"],
	[".a { color: var(--text, red); }", "named colour"],
	[".a { background-image: url(\"data:image/svg+xml,<svg stroke='%23888888'/>\"); }", "colour in a data URI"],
	[".a { background-image: url(\"data:image/svg+xml;charset=utf-8,<svg fill='%23ff0000'/>\"); }", "colour in a data URI"],
	[".a { background-image: url(\"data:image/svg+xml;utf8,<svg stroke='red'/>\"); }", "colour in a data URI"],
	[".a { background-image: url(\"data:image/svg+xml,<svg fill='rgb(1,2,3)'/>\"); }", "colour in a data URI"],
])("catches %s as a %s", (css, reason) => {
	expect(why(css)).toContain(reason);
});

it.each([
	[".a { font: 500 15px/1 Arial; }", "raw font size"],
	[".a { font-size: 0.9375rem; }", "raw font size"],
	[".a { font-size: calc(15px); }", "raw font size"],
	[".a { --trees-font-size-override: 12px; }", "raw font size"],
	[".a { font-weight: 700; }", "font weight outside 400/500/600"],
	[".a { font: 700 1em/1 var(--font-sans); }", "font weight outside 400/500/600"],
	[".a { line-height: 20px; }", "raw line height"],
	[".a { border-radius: 7px; }", "raw corner"],
	[".a { border-radius: calc(99px); }", "raw corner"],
	[".a { z-index: 9999; }", "raw z-index"],
	[".a { z-index: calc(var(--z-sticky) + 9999); }", "raw z-index"],
	[".a { padding: 13px 9px; }", "raw spacing"],
	[".a { padding: 13px!important; }", "raw spacing"],
	[".a { padding: 99px max(1px, 2px); }", "raw spacing"],
	[".a { padding: calc(17px + 2px); }", "raw spacing"],
	[".a { margin: 0 max(12px, 2rem); }", "raw spacing"],
	[".a { gap: clamp(4px, 1vw, 12px); }", "raw spacing"],
	[".a { gap: 1.25rem; }", "raw spacing"],
	[".a { gap: 10px; }", "raw spacing"],
	[".a { width: 13px; }", "raw size"],
	[".a { max-width: min(460px, 100%); }", "raw size"],
	[".a { width: calc(100% - 56px); }", "raw size"],
	[".a { width: min(var(--x, 560px), 100vw); }", "raw size"],
	[".a { flex: 1 1 220px; }", "raw size"],
	[".a { min-height: 2.75rem; }", "raw size"],
	[".a { letter-spacing: 0.02em; }", "raw letter-spacing"],
	[".a { letter-spacing: -0.5px; }", "raw letter-spacing"],
	[".a { transition: color 140ms var(--ease-standard); }", "raw duration"],
	[".a { animation: spin var(--duration-spin) ease-in-out infinite; }", "raw easing"],
	[".a { transition: opacity var(--duration-fast) ease; }", "raw easing"],
	[".a { transition-timing-function: cubic-bezier(0.2, 0, 0, 1); }", "raw easing"],
	[".a { animation: dot var(--face-dot) linear calc(var(--face-phase, 0s) + 0.3s) infinite; }", "raw duration"],
	// Gemini's holes: negative values, linear(), a leading dot, var() fallbacks, nesting, a custom property's motion.
	[".a { animation-delay: -0.3s; }", "raw duration"],
	[".a { animation: spin var(--duration-spin) linear -0.5s infinite; }", "raw duration"],
	[".a { width: calc(-10px + 100%); }", "raw size"],
	[".a { width: var(--x, -20px); }", "raw size"],
	[".a { transition: transform var(--duration-base) linear(0, 0.25, 1); }", "raw easing"],
	[".a { font-size: .9375rem; }", "raw font size"],
	[".a { border-radius: .5rem; }", "raw corner"],
	[".a { gap: .5rem; }", "raw spacing"],
	[".a { font-size: var(--x, 13px); }", "raw font size"],
	[".a { line-height: var(--x, 20px); }", "raw line height"],
	[".a { border-radius: var(--radius-lg, 8px); }", "raw corner"],
	[".a { padding: var(--x, 12px); }", "raw spacing"],
	[".a { padding: max(var(--space-2), calc(17px + 2px)); }", "raw spacing"],
	[".a { --slide: 0.22s cubic-bezier(0.22, 1, 0.36, 1); }", "raw duration"],
	[".a { --slide: var(--duration-slow) ease-out; }", "raw easing"],
	[".a { height: var(--space-4); }", "size from the spacing scale"],
	// The tiers, families, border widths, shadows and custom properties.
	[".a { color: var(--gray-11); }", "reads a scale step, not a role"],
	[".a { background: var(--blue-d9); }", "reads a scale step, not a role"],
	[".a { border-color: var(--sand-l6, var(--color-border)); }", "reads a scale step, not a role"],
	[".a { --color-text: var(--color-danger); }", "redefines a colour role outside tokens.css"],
	[".a { --code-token-keyword: var(--color-accent); }", "redefines a colour role outside tokens.css"],
	[".a { --my-pad: 13px; }", "raw length in a custom property"],
	[".a { --inset: calc(var(--space-2) + 3px); }", "raw length in a custom property"],
	[".a { font-family: Arial, sans-serif; }", "raw font family"],
	[".a { border: 5px solid var(--color-border); }", "border width outside 1, 1.5, 2, 3px"],
	[".a { outline-width: 4px; }", "border width outside 1, 1.5, 2, 3px"],
	[".a { border-top-width: 0.5px; }", "border width outside 1, 1.5, 2, 3px"],
	[".a { box-shadow: 0 7px 19px var(--color-scrim); }", "raw shadow"],
	[".a { box-shadow: var(--shadow-1), 0 2px 0 var(--color-border); }", "raw shadow"],
	[".a { box-shadow: 0 0 0 5px var(--color-bg); }", "raw shadow"],
	// The reviews' holes in those: units, keywords and tokens in a width, calc() in a shadow, the font shorthand.
	[".a { border: 2rem solid var(--color-border); }", "border width outside 1, 1.5, 2, 3px"],
	[".a { border: 3pt solid var(--color-border); }", "border width outside 1, 1.5, 2, 3px"],
	[".a { border: 0.25em solid var(--color-border); }", "border width outside 1, 1.5, 2, 3px"],
	[".a { border-width: thick; }", "border width outside 1, 1.5, 2, 3px"],
	[".a { border: var(--space-2) solid var(--color-border); }", "border width outside 1, 1.5, 2, 3px"],
	[".a { column-rule: 4px solid var(--color-border); }", "border width outside 1, 1.5, 2, 3px"],
	[".a { box-shadow: 0 0 0 5rem var(--color-border); }", "raw shadow"],
	[".a { box-shadow: 0 0 0 7pt var(--color-border); }", "raw shadow"],
	[".a { box-shadow: 0 1px calc(20px) 0 var(--color-scrim); }", "raw shadow"],
	[".a { box-shadow: 0 1px 0 var(--space-4) var(--color-scrim); }", "raw shadow"],
	[".a { -webkit-box-shadow: 0 7px 19px var(--color-scrim); }", "raw shadow"],
	[".a { font: 400 1em/1 Arial, sans-serif; }", "raw font family"],
	[".a { font: 500 var(--font-size-14)/1.4 Georgia, serif; }", "raw font family"],
	[".a { font: 400 0.92em/1 var(--font-mono), monospace; }", "raw font family"],
	[".a { font-family: var(--font-size-12); }", "raw font family"],
	// A name is checked wherever a colour can go, not only in the usual properties.
	[".a { border-image: linear-gradient(red, blue) 1; }", "named colour"],
	[".a { -webkit-text-stroke: 1px red; }", "named colour"],
	[".a { backdrop-filter: drop-shadow(0 0 0 red); }", "named colour"],
	[".a { list-style-image: linear-gradient(red, blue); }", "named colour"],
])("catches %s as a %s", (css, reason) => {
	expect(why(css)).toContain(reason);
});

it("catches a variable declared nowhere, with or without a fallback, and not one a script writes", () => {
	const defined = definedProperties([":root { --radius-md: 8px; } /* --ghost: 1px; */"], ['el.style.setProperty("--drawer-progress", "1"); const g = el.getPropertyValue("--gutter");']);
	expect(why(".a { border-radius: var(--radius); }", defined)).toEqual(["--radius is defined nowhere"]);
	expect(why(".a { border-radius: var( --radius ); }", defined)).toEqual(["--radius is defined nowhere"]);
	expect(why(".a { width: var(--ghost); }", defined), "a commented-out declaration defines nothing").toEqual(["--ghost is defined nowhere"]);
	expect(why(".a { width: var(--gutter); }", defined), "a script that only reads one defines nothing").toEqual(["--gutter is defined nowhere"]);
	expect(why(".a { border-radius: var(--radius, var(--radius-md)); }", defined), "a fallback that always wins is a retired name").toEqual(["--radius is defined nowhere"]);
	expect(why(".a { opacity: var(--drawer-progress); border-radius: var(--radius-md); }", defined)).toEqual([]);
});

it("allows tokens, hairlines, safe-area arithmetic, masks, em sizes and system colours", () => {
	expect(
		why(`.a {
	color: var(--color-text);
	font: var(--type-label);
	font: 400 var(--glyph-size-22)/1 var(--font-emoji);
	line-height: 1;
	font-size: 0.92em;
	border-radius: calc(var(--radius-lg) - 1px) var(--radius-full) 0 50%;
	z-index: calc(var(--z-dialog) - 1);
	padding: calc(8px + env(safe-area-inset-top)) var(--space-2) 1px max(var(--space-2), env(safe-area-inset-left));
	margin-top: -3px;
	mask-image: linear-gradient(to bottom, transparent, #000 6px);
	background: var(--avatar-orange);
}
@media (forced-colors: active) { .b { outline: 2px solid CanvasText; } }`),
	).toEqual([]);
});

it("allows raw px in arithmetic only when it adjusts a token or the safe area", () => {
	expect(why(".a { padding: calc(17px + env(safe-area-inset-top)) max(var(--space-2), 12px) env(safe-area-inset-bottom, 8px); }")).toEqual([]);
	expect(why(".a { margin: calc(var(--space-3) - 1px) min(2px, calc(4px + 1px)); }")).toEqual(["raw spacing"]);
});

it("allows a named colour only inside @media (forced-colors: active), at any depth", () => {
	expect(why("@media not (forced-colors: active) { .a { color: black; } }"), "not forced colours").toEqual(["named colour"]);
	expect(why("@media (forced-colors: active) { .a .b { color: black; } }")).toEqual([]);
	expect(why("@media (forced-colors: active) { @supports (display: grid) { .a { border-color: white; } } }")).toEqual([]);
	expect(why("@media (prefers-contrast: more) { .a { color: black; } }")).toEqual(["named colour"]);
	expect(why(".forced-colors-off { color: black; }"), "a class name that mentions it isn't the context").toEqual(["named colour"]);
});

it("allows sizes, tracking and motion that read tokens, relative units, a 1px hairline, 0s and linear", () => {
	expect(
		why(`.a {
	width: var(--icon-size-md);
	height: 1px;
	min-height: var(--touch-target);
	max-width: min(var(--size-480), calc(100vw - 2 * var(--gutter)));
	max-height: 70dvh;
	width: 100%;
	min-width: 12ch;
	height: 1.15em;
	flex: 1 1 auto;
	flex-basis: 0;
	letter-spacing: var(--tracking-title);
	letter-spacing: 0;
	transition: background-color var(--duration-fast) var(--ease-standard), opacity 0s linear;
	animation: turn var(--duration-spin) linear infinite;
	animation: blink var(--duration-blink) steps(1) infinite;
	animation-delay: calc(var(--face-phase, 0s) + var(--face-dot-stagger));
	top: 3px;
	grid-template-columns: var(--size-72) 1fr;
	--sidebar-w: 268px;
}`),
	).toEqual([]);
});

it("allows the shapes it should: layout tokens, the three families, hairline and ring shadows, names that aren't colours", () => {
	expect(
		why(`.a {
	--gutter: 16px;
	--page-x: 24px;
	--sidebar-w: 268px;
	--diffs-font-size-override: var(--font-size-12);
	--x: var(--space-2);
	--doc-pad: 0px;
	font-family: var(--font-mono);
	font-family: inherit;
	border: 1px solid var(--color-border);
	border-left: 1.5px solid var(--color-border);
	outline: var(--focus-ring-width) solid var(--color-focus);
	outline: 2px solid var(--color-focus);
	border-width: 0 0 3px;
	box-shadow: var(--shadow-2), var(--shadow-highlight);
	box-shadow: inset 0 0 0 1px var(--color-border);
	box-shadow: 0 0 0 2px var(--color-success-halo);
	box-shadow: 0 0 0 200vmax var(--color-scrim);
	box-shadow: 0 -1px 0 var(--color-border-subtle), var(--shadow-edge-up);
	box-shadow: -1px 0 0 var(--color-border-subtle);
	box-shadow: none;
	animation: pulse-red var(--duration-pulse) linear infinite;
	grid-area: red;
	grid-template-areas: "green teal";
	transition-property: color;
}`),
	).toEqual([]);
});

it("allows a token's ring, the CSS-wide keywords, a family's own @font-face, and a var() in a string", () => {
	expect(
		why(`.a {
	box-shadow: 0 0 0 var(--focus-ring-width) var(--color-focus);
	box-shadow: var( --shadow-1 );
	box-shadow: unset;
	box-shadow: revert;
	outline: var(--focus-ring-width) solid var(--color-focus);
	border: 1.5px solid var(--dot-idle, var(--color-text-muted));
	font: semi-condensed 400 0.92em/1 var(--font-mono);
	font: 400 var(--glyph-size-22)/1 var(--font-emoji);
	font: var(--type-label);
	font: inherit;
	font-family: initial;
}
@font-face { font-family: "Geist"; }`),
	).toEqual([]);
	expect(why('.a { content: "var(--foo)"; }', new Set())).toEqual([]);
});

it("fails a token redefined outside tokens.css, given what tokens.css declares", () => {
	const tokens = new Set(["--duration-fast", "--space-2", "--color-text"]);
	const out = (css: string) => checkCss(css, { tokens }).map((p) => p.why);
	expect(out(":root { --duration-fast: var(--duration-slow); }"), "it would undo reduced motion").toEqual(["redefines a token outside tokens.css"]);
	expect(out(".a { --space-2: var(--space-3); }")).toEqual(["redefines a token outside tokens.css"]);
	expect(out(".a { --color-text: var(--color-danger); }")).toEqual(["redefines a colour role outside tokens.css"]);
	expect(out(".a { --mine: var(--space-2); }")).toEqual([]);
});

it("fails a mix, a dim, a raw position or track, and a fallback that never draws", () => {
	const tokens = new Set(["--color-primary", "--space-2"]);
	const out = (css: string) => checkCss(css, { tokens }).map((p) => p.why);
	expect(out(".a { color: color-mix(in srgb, var(--color-text) 5%, transparent); background: COLOR-MIX(in srgb, var(--a), var(--b)); }")).toEqual(["color-mix() outside the roles", "color-mix() outside the roles"]);
	const dims = ".a { opacity: 0.5; } .b { opacity: 50%; } .c { opacity: calc(1 - .5); } .d { opacity: .3 !IMPORTANT; } .e { opacity: 0.0; } .f { opacity: 1; } .g { opacity: 100%; } .h { opacity: var(--progress); } @keyframes k { 50% { opacity: 0.4; } }";
	expect(out(dims), "0.5, 50%, calc(), .3; not 0.0, 1, 100%, a script's var() or a keyframe").toEqual(Array(4).fill("dimmed by opacity"));
	expect(out(".a { top: 9px; right: -12px; inset: 0 16px auto; transform: translateY(8px); outline-offset: 4px; scroll-padding-bottom: 24px; }")).toEqual(Array(6).fill("raw position"));
	expect(out(".a { top: -1px; left: 0.5px; transform: translate(1.5px, -3px) scale(1.1); bottom: calc(100% + var(--space-2)); top: calc(var(--space-4) - 1px); right: calc(env(safe-area-inset-right) + 3px); }"), "nudges and adjusted tokens").toEqual([]);
	expect(out(".a { grid-template-columns: 76px minmax(0, 1fr); grid-auto-rows: minmax(30px, auto); }")).toEqual(["raw grid track", "raw grid track"]);
	expect(out(".a { grid-template-columns: var(--size-72) minmax(0, 1fr) 1px; }")).toEqual([]);
	expect(out(".a { background: var(--color-primary, var(--color-text)); margin: var(--space-2, var(--space-3)); }")).toEqual(["a fallback for --color-primary, which is always defined", "a fallback for --space-2, which is always defined"]);
	expect(out(".a { width: var(--drawer-w, 300px); }"), "a script's property may be unset").not.toContain("a fallback for --drawer-w, which is always defined");
	// Every unit is weighed in px: a rem is 16px, so 3rem is no nudge and 1rem no hairline.
	expect(out(".a { top: 3rem; transform: translateY(0.25rem); }")).toEqual(["raw position", "raw position"]);
	expect(out(".a { grid-template-columns: 1rem 1fr; }")).toEqual(["raw grid track"]);
	// Arithmetic: a nudge of 3px adjusts a token; more is raw, beside a token too.
	expect(out(".a { top: calc(100% + 2px); left: calc(var(--space-1) + 400px); }")).toEqual(["raw position"]);
	expect(out(".a { transform: perspective(var(--size-600)) rotate(45deg) scale(1.1); }"), "a depth, an angle, a factor").toEqual([]);
	// The shorthands' tracks, and a spacing token as one.
	expect(out(".a { grid-template: auto / 76px 1fr; grid: auto / 76px 1fr; grid-template-columns: var(--space-8) 1fr; }")).toEqual(Array(3).fill("raw grid track"));
	// Every way to dim, and what a script sets.
	const dim = ".a { opacity: var(--x, .5); } .b { opacity: min(.5, 1); } .c { opacity: clamp(.2, .5, 1); } .d { opacity: 5e-1; } .e { opacity: +.5; } .f { fill-opacity: 0.4; } .g { stroke-opacity: 40%; } .h { filter: opacity(0.5); }";
	expect(out(dim)).toEqual(Array(8).fill("dimmed by opacity"));
	expect(out(".a { opacity: calc(1 - var(--drawer-progress)); } .b { filter: opacity(1); }")).toEqual([]);
	// Words in a string are words.
	expect(out('.a { content: "color-mix(in srgb, red, blue)"; } .b { content: "var(--color-primary, red)"; }')).toEqual([]);
});

it("counts the debt: every definition after a selector's first, in its context", () => {
	const repeated = `.a {} .a {} .a {} .b {}
@media (min-width: 1px) { .a {} .b {} .b {} }
@media (min-width: 1px) { .b {} }
@supports (display: grid) { .a {} }
@keyframes k { 0% {} 0% {} }
.c { & .d {} & .d {} }`;
	// .a 3x top level (2 more), .b 3x in the one @media context (2 more), .d 2x nested in .c (1 more); .a in @media
	// and in @supports are other contexts; keyframe steps aren't selectors.
	expect(debts(repeated).repeatedSelectors).toBe(5);
});

it("knows the scales the generator makes", async () => {
	const { SCALES } = await import("../../scripts/css-guard.ts");
	const { generate } = await import("../../scripts/design-tokens.ts");
	expect(SCALES).toEqual(generate().scales.map((s) => s.name));
});

it("reads a base64 data URI, and doesn't take a keyframes' name for a curve", () => {
	const svg = Buffer.from("<svg fill='#ff0000'/>").toString("base64");
	expect(why(`.a { background-image: url("data:image/svg+xml;base64,${svg}"); }`)).toEqual(["colour in a data URI"]);
	expect(why(".a { animation: ease-in-slide var(--duration-base) var(--ease-standard); }")).toEqual([]);
	expect(why(".a { animation: slide-ease var(--duration-base) var(--ease-standard); }")).toEqual([]);
	expect(why(".a { padding-inline: max(var(--gutter), calc(var(--gutter) - 8px + (100% - 760px) / 2)); }")).toEqual([]);
	expect(why(".a { --sidebar-w: 268px; --slide: var(--duration-slow) var(--ease-emphasized); width: calc(100% - var(--space-4)); }")).toEqual([]);
});

it("allows exactly the declaration it is told to, in exactly that rule", () => {
	const allow = [{ selector: ".video", declaration: "background: #000" }];
	expect(checkCss(".video { background: #000; }", { allow })).toEqual([]);
	expect(checkCss(".video { background: #000; font-size: 13px; }", { allow }).map((p) => p.why)).toEqual(["raw font size"]);
	expect(checkCss(".other .video { background: #000; }", { allow }).map((p) => p.why)).toEqual(["colour outside tokens"]);
});

it("reads the CSS a script injects, and not its other templates", () => {
	const src = 'const label = `a ${x} b`;\nconst DIFF_CSS = `:host { --diffs-font-size: 12px; }\n[x] { border-radius: var(--radius); }`;\nconst other = `#fff`;\nopts = { unsafeCSS: `.a { gap: ${n}px; }` };';
	const blocks = injectedCss(src);
	expect(blocks.map((b) => b.line)).toEqual([2, 5]);
	expect(why(blocks[0]!.text, new Set())).toEqual(["raw font size", "--radius is defined nowhere"]);
});
