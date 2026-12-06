/**
 * The design system's guard (docs/design-system.md §7): CSS draws only with the tokens of public/app/tokens.css.
 * checkCss() returns every declaration that bypasses them. scripts/design-audit.ts --check runs it over
 * public/app/style.css and the CSS the app injects from TypeScript; test/node/design-tokens.test.ts runs that in CI,
 * and test/node/css-guard.test.ts shows what it catches.
 *
 * Caught, in any declaration (one per line or several on one):
 *   colour     hex, rgb()/hsl()/hwb()/lab()/lch()/oklab()/oklch()/color(), a named colour, a %23 hex in a data URI
 *   type       a px/rem/pt font size (font-size, the font shorthand, a custom property named …font-size…);
 *              a font-weight other than 400, 500, 600; a px or rem line-height
 *   corners    a raw length in border-radius
 *   layers     a raw z-index other than 0, -1 or auto
 *   space      a raw px gap, padding or margin other than 1px and 3px (hairline nudges), outside calc()/env()/
 *              max()/min()/clamp() (the safe-area arithmetic)
 *   variables  var(--x) without a fallback, where --x is defined nowhere
 * Allowed: mask images (their #000 sets alpha, not colour), em and % sizes (relative to the text they sit in),
 * unitless line heights, system colours (forced-colors), and the exceptions a caller passes.
 */

export type Problem = { line: number; text: string; why: string };

const NAMED = new Set(
	"aliceblue antiquewhite aqua aquamarine azure beige bisque black blanchedalmond blue blueviolet brown burlywood cadetblue chartreuse chocolate coral cornflowerblue cornsilk crimson cyan darkblue darkcyan darkgoldenrod darkgray darkgreen darkgrey darkkhaki darkmagenta darkolivegreen darkorange darkorchid darkred darksalmon darkseagreen darkslateblue darkslategray darkslategrey darkturquoise darkviolet deeppink deepskyblue dimgray dimgrey dodgerblue firebrick floralwhite forestgreen fuchsia gainsboro ghostwhite gold goldenrod gray green greenyellow grey honeydew hotpink indianred indigo ivory khaki lavender lavenderblush lawngreen lemonchiffon lightblue lightcoral lightcyan lightgoldenrodyellow lightgray lightgreen lightgrey lightpink lightsalmon lightseagreen lightskyblue lightslategray lightslategrey lightsteelblue lightyellow lime limegreen linen magenta maroon mediumaquamarine mediumblue mediumorchid mediumpurple mediumseagreen mediumslateblue mediumspringgreen mediumturquoise mediumvioletred midnightblue mintcream mistyrose moccasin navajowhite navy oldlace olive olivedrab orange orangered orchid palegoldenrod palegreen paleturquoise palevioletred papayawhip peachpuff peru pink plum powderblue purple rebeccapurple red rosybrown royalblue saddlebrown salmon sandybrown seagreen seashell sienna silver skyblue slateblue slategray slategrey snow springgreen steelblue tan teal thistle tomato turquoise violet wheat white whitesmoke yellow yellowgreen".split(
		" ",
	),
);
const COLOR_FN = /\b(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color)\(/i;
const HEX = /#[0-9a-f]{3,8}\b/i;
const SPACE_PROPS = /^(?:gap|row-gap|column-gap|padding(?:-[a-z-]+)?|margin(?:-[a-z-]+)?)$/;
const ARITHMETIC = /\b(?:calc|env|max|min|clamp)\(/;

/** Comments become spaces, so offsets and line numbers stay where they were. */
const stripComments = (css: string) => css.replace(/\/\*[\s\S]*?\*\//g, (c) => c.replace(/[^\n]/g, " "));
/** A value with its url()s and strings blanked (a selector-like or path-like text isn't a colour). */
const withoutUrls = (v: string) => v.replace(/url\([^)]*\)/g, "url()").replace(/"[^"]*"|'[^']*'/g, '""');

export function checkCss(css: string, opts: { defined?: Set<string>; allow?: RegExp[]; name?: string } = {}): Problem[] {
	const text = stripComments(css);
	const problems: Problem[] = [];
	const allowed: [number, number][] = [];
	for (const re of opts.allow ?? []) {
		for (const m of text.matchAll(new RegExp(re.source, re.flags.includes("g") ? re.flags : re.flags + "g"))) allowed.push([m.index!, m.index! + m[0].length]);
	}
	const lineOf = (at: number) => text.slice(0, at).split("\n").length;
	const decl = /(--[\w-]+|[a-z-]+)\s*:\s*([^;{}]+?)\s*(?=;|\})/g;
	for (const m of text.matchAll(decl)) {
		const at = m.index!;
		const prop = m[1]!.toLowerCase();
		const value = m[2]!;
		// A selector's pseudo-class (a:hover {) never reaches here: its "value" runs into the "{".
		if (allowed.some(([a, b]) => at >= a && at < b)) continue;
		const say = (why: string) => problems.push({ line: lineOf(at), text: `${prop}: ${value}`.replace(/\s+/g, " ").trim(), why });
		const bare = withoutUrls(value);
		const isMask = /^(?:-webkit-)?mask(?:-image)?$/.test(prop);

		// Colour.
		if (!isMask) {
			if (HEX.test(bare) || COLOR_FN.test(bare)) say("colour outside tokens");
			else if (bare.replace(/var\([^)]*\)/g, "").split(/[^a-z-]+/i).some((w) => NAMED.has(w.toLowerCase()))) say("named colour");
			if (/%23[0-9a-f]{3,8}/i.test(value)) say("colour in a data URI");
		}
		// Type.
		const sizeish = prop === "font-size" || (prop.startsWith("--") && prop.includes("font-size"));
		if (sizeish && /(?<![\w-])\d+(?:\.\d+)?(?:px|rem|pt)\b/.test(bare) && !/^max\(var\(--font-size-16\), 1em\)/.test(bare.replace(/\s*!important/, "")))
			say("raw font size");
		if (prop === "font" && /(?<![\w-])\d+(?:\.\d+)?(?:px|rem|pt)\b/.test(bare)) say("raw font size");
		if (prop === "font-weight" && !/^(?:400|500|600|inherit|normal|var\(.+\))$/.test(bare.trim())) say("font weight outside 400/500/600");
		if (prop === "line-height" && /\d(?:px|rem)\b/.test(bare)) say("raw line height");
		// Corners.
		if (/^border(?:-[a-z]+)*-radius$/.test(prop) || (prop.startsWith("--") && prop.endsWith("radius-override"))) {
			// A token adjusted by a hairline (calc(var(--radius-lg) - 1px), an inner corner) is the token.
			const outside = bare.replace(/var\([^)]*\)/g, "T").replace(/calc\([^()]*\)/g, "T");
			if (/(?<![\w-])[1-9]\d*(?:\.\d+)?(?:px|rem|em)\b/.test(outside)) say("raw corner");
		}
		// Layers.
		if (prop === "z-index" && !/^(?:0|-1|auto|inherit|var\(.+\)|calc\(var\(.+\))$/.test(bare.trim())) say("raw z-index");
		// Space.
		if (SPACE_PROPS.test(prop) && !ARITHMETIC.test(bare)) {
			const raw = bare.split(/\s+/).filter((t) => /^-?\d+(?:\.\d+)?px$/.test(t) && !/^-?[13]px$/.test(t));
			if (raw.length) say("raw spacing");
		}
		// Variables.
		if (opts.defined) {
			for (const v of value.matchAll(/var\((--[\w-]+)\s*\)/g)) if (!opts.defined.has(v[1]!)) say(`${v[1]} is defined nowhere`);
		}
	}
	return problems;
}

/** Every custom property a stylesheet or a script defines (declared in CSS, or named as a string in TS). */
export function definedProperties(sources: string[]): Set<string> {
	const out = new Set<string>();
	for (const src of sources) {
		for (const m of src.matchAll(/(--[\w-]+)\s*:/g)) out.add(m[1]!);
		// Set from a script: style={{ "--x": … }}, setProperty("--x", …), or a template that builds the name.
		for (const m of src.matchAll(/["'`](--[\w-]+)["'`]/g)) out.add(m[1]!);
		for (const m of src.matchAll(/["'`](--[\w-]+)-\$\{/g)) out.add(`${m[1]}-*`);
	}
	return out;
}
