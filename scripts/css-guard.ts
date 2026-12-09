/**
 * The design system's guard (docs/design-system.md §7): CSS draws only with the tokens of public/app/tokens.css.
 * checkCss() returns every declaration that bypasses them, with why. runGuard() runs it over style.css's parts
 * and the CSS the app injects from TypeScript (injectedCss()); scripts/design-audit.ts --check prints its result,
 * test/node/design-tokens.test.ts runs it in CI, and test/node/css-guard.test.ts shows what it catches and allows.
 *
 * Declarations are read with a tokenizer that respects strings, url()s and brackets, so a ";" inside a data URI, a
 * rule on one line or a comment before a declaration changes nothing. Each value is checked part by part:
 *   colour     hex, rgb()/hsl()/hwb()/lab()/lch()/oklab()/oklch()/color(), a named colour (a var() fallback too),
 *              any of these inside a data URI (decoded, base64 too)
 *   type       a px/rem/pt font size (font-size, the font shorthand, a custom property named …font-size…); a weight
 *              other than 400, 500, 600 (font-weight, or the font shorthand's); a px or rem line height
 *   corners    a raw length in border-radius, unless it adjusts a --radius-* token (calc(var(--radius-lg) - 1px))
 *   layers     a raw z-index, unless it is 0, -1, auto, a --z-* token, or one adjusted by 1 or 2
 *   space      a raw px or rem gap, padding or margin other than 1px and 3px (hairline nudges); raw px inside
 *              calc(), env(), max(), min() or clamp() only when the innermost of them reads env() or var() itself
 *              (the safe area, or a token adjusted): calc(8px + env(safe-area-inset-top)) passes, calc(17px + 2px)
 *              fails, also inside max(var(--space-2), …)
 *   sizes      a px or rem width, height, min/max of either, inline/block size or flex basis, anywhere in the
 *              value (calc(100% - 56px) and a var() fallback too), other than 0 and 1px; a spacing token as a size
 *   tracking   a letter-spacing other than 0, normal or a --tracking-* token
 *   motion     a duration or delay other than 0s (negative too), or a curve (ease…, cubic-bezier(), linear()), in
 *              transition or animation or their -duration, -delay and -timing-function, or in a custom property
 *              that holds one; the linear keyword and steps() are allowed
 *   tiers      a read of a scale step (var(--gray-5)); a --color-* or --code-token-* declared outside tokens.css
 *   custom     a raw length in a custom property, unless it is a layout token (LAYOUT_TOKENS)
 *   families   a font-family other than a --font-* token
 *   borders    a border or outline width other than 1, 1.5, 2, 3px
 *   shadows    a box-shadow other than a --shadow-* token, a ring (0 0 0 Npx) or a 1px rule on one axis
 *   variables  var(--x), with or without a fallback, where --x is declared nowhere (in CSS, or written by a script)
 *   lengths    each check above reads every length in the value: signed, with or without a leading digit, nested in
 *              a function, in a var() fallback
 *   positions  a px or rem offset (top, inset…), scroll margin or padding, ring or underline offset, or translation
 *              over 3px (a nudge of 3px or less is optical alignment), unless it adjusts a token inside arithmetic
 *   tracks     a px or rem grid track other than 1px: a --size-* or a layout token, as a box's width is
 *   mixes      a color-mix(): a tint or blend is a colour role (tokens.css), so it is checked where words sit on it
 *   dims       an opacity between 0 and 1 outside keyframes: a dimmed control or word is a colour role instead
 *   fallbacks  var(--x, …) where tokens.css always defines --x: the fallback never draws, and hides a retired name
 * debts() counts what isn't failed yet: a selector defined again in its context.
 * Allowed: mask images (their #000 sets alpha), em and % sizes (relative to the text they sit in), unitless line
 * heights, named colours inside @media (forced-colors: active) and in properties that don't take a colour (a
 * keyframes' or grid area's name), an opacity set by a script's var() (a drawer's progress), and the declarations a
 * caller allows by selector.
 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

export type Problem = { line: number; text: string; why: string };
export type Allow = { selector: string; declaration: string };

const NAMED = new Set(
	"aliceblue antiquewhite aqua aquamarine azure beige bisque black blanchedalmond blue blueviolet brown burlywood cadetblue chartreuse chocolate coral cornflowerblue cornsilk crimson cyan darkblue darkcyan darkgoldenrod darkgray darkgreen darkgrey darkkhaki darkmagenta darkolivegreen darkorange darkorchid darkred darksalmon darkseagreen darkslateblue darkslategray darkslategrey darkturquoise darkviolet deeppink deepskyblue dimgray dimgrey dodgerblue firebrick floralwhite forestgreen fuchsia gainsboro ghostwhite gold goldenrod gray green greenyellow grey honeydew hotpink indianred indigo ivory khaki lavender lavenderblush lawngreen lemonchiffon lightblue lightcoral lightcyan lightgoldenrodyellow lightgray lightgreen lightgrey lightpink lightsalmon lightseagreen lightskyblue lightslategray lightslategrey lightsteelblue lightyellow lime limegreen linen magenta maroon mediumaquamarine mediumblue mediumorchid mediumpurple mediumseagreen mediumslateblue mediumspringgreen mediumturquoise mediumvioletred midnightblue mintcream mistyrose moccasin navajowhite navy oldlace olive olivedrab orange orangered orchid palegoldenrod palegreen paleturquoise palevioletred papayawhip peachpuff peru pink plum powderblue purple rebeccapurple red rosybrown royalblue saddlebrown salmon sandybrown seagreen seashell sienna silver skyblue slateblue slategray slategrey snow springgreen steelblue tan teal thistle tomato turquoise violet wheat white whitesmoke yellow yellowgreen".split(
		" ",
	),
);
const COLOR_FN = /\b(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color)\(/i;
const HEX = /#[0-9a-f]{3,8}\b/i;
const SPACE_PROPS = /^(?:gap|row-gap|column-gap|padding(?:-[a-z-]+)?|margin(?:-[a-z-]+)?)$/;
const ARITHMETIC = /^(?:calc|env|max|min|clamp)$/i;
const SIZE_PROPS = /^(?:(?:min-|max-)?(?:width|height|inline-size|block-size)|flex-basis|flex)$/;
/** Where a thing sits or how far it moves: an offset, a scroll margin, a ring's offset, a translation. */
const POSITION_PROPS = /^(?:top|right|bottom|left|inset(?:-[a-z-]+)?|scroll-(?:margin|padding)(?:-[a-z-]+)?|outline-offset|text-underline-offset|translate|transform)$/;
/** A grid's tracks, in the longhands and the two shorthands. */
const TRACK_PROPS = /^grid(?:-template)?$|^grid-(?:template|auto)-(?:columns|rows)$/;
/** The properties that dim. */
const OPACITY_PROPS = /^(?:opacity|fill-opacity|stroke-opacity)$/;
const MOTION_PROPS = /^(?:transition|animation)(?:-duration|-delay|-timing-function)?$/;
/** A time other than 0s, signed or not (a negative delay starts a loop part-way). */
const RAW_TIME = /(?<![\w.])-?(?!0+(?:\.0+)?m?s\b)(?:\d+\.?\d*|\.\d+)m?s\b/i;
/** A curve: CSS's ease keywords (not part of a longer name, such as a keyframes' ease-in-slide), cubic-bezier() and linear(). */
const RAW_EASE = /(?<![\w-])(?:ease|ease-in|ease-out|ease-in-out)(?![\w-])|(?<![\w-])(?:cubic-bezier|linear)\(/i;

/** The colour scales (scripts/design-tokens.ts FAMILIES): a rule reads their roles, never a step (--gray-5, --blue-d9). */
export const SCALES = ["gray", "sand", "blue", "green", "red", "amber", "violet"];
const SCALE_READ = new RegExp(`var\\(\\s*--(?:${SCALES.join("|")})-[ld]?\\d+\\s*[,)]`);
/**
 * The layout tokens: custom properties that hold a raw length on purpose, set per width or per page (a gutter, a
 * column, a measure). Any other custom property holds a token, not a px value.
 */
export const LAYOUT_TOKENS = new Set(
	"gutter modal-height changes-w action-inset code-fade sidebar-w sidebar-rail-w preview-h measure doc-pad page-x page-top page-lead page-gap page-max page-rail card-pad-y card-pad-x section-gap sg-measure sg-nav sg-card tile-min"
		.split(" ")
		.map((n) => `--${n}`),
);
/** Properties whose value is a name, where a colour's name is a name (animation: pulse-red, grid-area: red). */
const NAME_PROP =
	/^(?:animation(?:-name)?|grid-area|grid-template-areas|grid-(?:row|column)(?:-start|-end)?|transition-property|will-change|view-transition-name|container(?:-name)?|counter-(?:reset|increment|set)|font-family|anchor-name|position-anchor|timeline-scope|(?:scroll|view)-timeline(?:-name)?)$/;
/** Border and outline widths: the hairline, the mark's edge, the focus ring's and selection's, and a thick rule. */
const BORDER_WIDTHS = new Set([1, 1.5, 2, 3]);
const BORDER_WIDTH_PROP = /^(?:border|outline|column-rule)(?:-(?:top|right|bottom|left|block|inline)(?:-(?:start|end))?)?(?:-width)?$/;
/** A ring's spread (0 0 0 Npx): the same widths. */
const RING_WIDTHS = new Set([1, 1.5, 2, 3]);
/** Tokens that hold a length: in a border's width or a shadow's, only --focus-ring-width is one. */
const LENGTH_TOKEN = /^--(?:space|size|radius|icon-size|control-h|glyph-size|font-size|touch-target)\b/;
/** The three families. */
const FAMILY = /^var\(--font-(?:sans|mono|emoji)\)$/;
const CSS_WIDE = /^(?:inherit|initial|unset|revert|revert-layer)$/;
/** A value's parts at the top level, split at spaces, brackets respected (a comma stays on its word). */
function splitTop(value: string): string[] {
	const out: string[] = [""];
	let depth = 0;
	for (const c of value) {
		if (c === "(") depth++;
		else if (c === ")") depth--;
		if (depth === 0 && /\s/.test(c)) out.push("");
		else out[out.length - 1] += c;
	}
	return out.filter(Boolean);
}

/** A declaration; `selector` is its rule's, `context` every enclosing prelude (@media and rules), outermost first. */
type Decl = { prop: string; value: string; selector: string; context: string; at: number };

/** Comments become spaces, so offsets and line numbers stay where they were. Strings are left alone. */
function stripComments(css: string): string {
	let out = "";
	for (let i = 0; i < css.length; i++) {
		const c = css[i]!;
		if (c === '"' || c === "'") {
			const end = endOfString(css, i);
			out += css.slice(i, end);
			i = end - 1;
		} else if (c === "/" && css[i + 1] === "*") {
			const end = css.indexOf("*/", i + 2);
			const stop = end < 0 ? css.length : end + 2;
			out += css.slice(i, stop).replace(/[^\n]/g, " ");
			i = stop - 1;
		} else out += c;
	}
	return out;
}
function endOfString(css: string, i: number): number {
	const q = css[i];
	for (let j = i + 1; j < css.length; j++) {
		if (css[j] === "\\") j++;
		else if (css[j] === q) return j + 1;
	}
	return css.length;
}

/** Every declaration, with the selector of the rule it is in. */
export function declarations(css: string): Decl[] {
	const text = stripComments(css);
	const out: Decl[] = [];
	const selectors: string[] = [];
	let start = 0;
	let depth = 0; // brackets: ( and [
	const flush = (end: number) => {
		const chunk = text.slice(start, end);
		const colon = topLevelColon(chunk);
		if (colon > 0) {
			const prop = chunk.slice(0, colon).trim().toLowerCase();
			const value = chunk.slice(colon + 1).trim();
			if (/^(?:--[\w-]+|-?[a-z][a-z-]*)$/.test(prop) && value) {
				const lead = chunk.length - chunk.trimStart().length;
				out.push({ prop, value, selector: selectors.at(-1) ?? "", context: selectors.join(" "), at: start + lead });
			}
		}
	};
	for (let i = 0; i < text.length; i++) {
		const c = text[i]!;
		if (c === '"' || c === "'") {
			i = endOfString(text, i) - 1;
		} else if (c === "(" || c === "[") depth++;
		else if (c === ")" || c === "]") depth = Math.max(0, depth - 1);
		else if (depth === 0 && c === ";") {
			flush(i);
			start = i + 1;
		} else if (depth === 0 && c === "{") {
			selectors.push(text.slice(start, i).trim().replace(/\s+/g, " "));
			start = i + 1;
		} else if (depth === 0 && c === "}") {
			flush(i);
			selectors.pop();
			start = i + 1;
		}
	}
	return out;
}
function topLevelColon(chunk: string): number {
	let depth = 0;
	for (let i = 0; i < chunk.length; i++) {
		const c = chunk[i];
		if (c === '"' || c === "'") i = endOfString(chunk, i) - 1;
		else if (c === "(" || c === "[") depth++;
		else if (c === ")" || c === "]") depth--;
		else if (c === ":" && depth === 0) return i;
	}
	return -1;
}

/** A value's top-level parts: words, and functions with their arguments (`calc(…)`). */
function parts(value: string): string[] {
	const out: string[] = [];
	let cur = "";
	let depth = 0;
	for (let i = 0; i < value.length; i++) {
		const c = value[i]!;
		if (c === '"' || c === "'") {
			const end = endOfString(value, i);
			cur += value.slice(i, end);
			i = end - 1;
			continue;
		}
		if (c === "(") depth++;
		if (c === ")") depth--;
		if (depth === 0 && /[\s,/]/.test(c)) {
			if (cur) out.push(cur);
			cur = "";
			continue;
		}
		cur += c;
	}
	if (cur) out.push(cur);
	return out;
}
const fnName = (part: string) => /^([a-z-]+)\(/i.exec(part)?.[1]?.toLowerCase();

/**
 * Every px, rem or pt literal in a value, signed (calc(-10px + 100%)), with or without a leading digit (.5rem), and
 * the innermost function it sits in (an unnamed bracket is transparent): `fn` its name, `inner` its text. A var()
 * fallback is a literal inside var. Custom property names, url()s and strings are skipped.
 */
type Length = { text: string; n: number; fn?: string; inner?: string };
function lengths(value: string): Length[] {
	const v = value.replace(/--[\w-]+/g, (m) => " ".repeat(m.length));
	const out: Length[] = [];
	const stack: { fn: string; open: number }[] = [];
	const close = (open: number) => {
		let depth = 0;
		for (let j = open; j < v.length; j++) {
			if (v[j] === "(") depth++;
			else if (v[j] === ")" && --depth === 0) return j + 1;
		}
		return v.length;
	};
	for (let i = 0; i < v.length; i++) {
		const c = v[i]!;
		if (c === '"' || c === "'") {
			i = endOfString(v, i) - 1;
		} else if (c === "(") {
			const fn = /([a-z-]*)$/i.exec(v.slice(0, i))![1]!.toLowerCase();
			if (fn === "url") i = close(i) - 1;
			else stack.push({ fn, open: i });
		} else if (c === ")") stack.pop();
		else if (!/[\w.]/.test(v[i - 1] ?? "")) {
			const m = /^-?(?:\d+\.?\d*|\.\d+)(?:px|rem|pt)\b/i.exec(v.slice(i));
			if (m) {
				const at = [...stack].reverse().find((f) => f.fn);
				// n is in px, whatever the unit (a rem is 16px, a pt 4/3px), so an allowance in px holds for every unit.
				const unit = /[a-z]+$/i.exec(m[0])![0].toLowerCase();
				const n = parseFloat(m[0]) * (unit === "rem" ? 16 : unit === "pt" ? 4 / 3 : 1);
				out.push({ text: m[0], n, fn: at?.fn, inner: at ? value.slice(at.open - at.fn.length, close(at.open)) : undefined });
				i += m[0].length - 1;
			}
		}
	}
	return out;
}

/** What a data URI draws, decoded; other url()s and strings blanked (a path or a name isn't a colour). */
function colourText(value: string): { plain: string; data: string } {
	let data = "";
	const plain = value
		.replace(/url\(\s*(?:"(data:[^"]*)"|'(data:[^']*)'|(data:[^)]*))\s*\)/gi, (_, a?: string, b?: string, c?: string) => {
			const uri = a ?? b ?? c ?? "";
			try {
				const body = uri.replace(/^data:[^,]*,/, "");
				data += " " + (/^data:[^,]*;base64,/i.test(uri) ? Buffer.from(body, "base64").toString("utf8") : decodeURIComponent(body));
			} catch {
				data += " " + uri;
			}
			return "url()";
		})
		.replace(/url\([^)]*\)/gi, "url()")
		.replace(/"[^"]*"|'[^']*'/g, '""');
	return { plain, data };
}
/** The words a value names, its custom-property names removed (var(--avatar-orange) names no colour). */
const words = (v: string) => v.replace(/--[\w-]+/g, " ").split(/[^a-z]+/i).filter(Boolean).map((w) => w.toLowerCase());

export function checkCss(css: string, opts: { defined?: Set<string>; allow?: Allow[]; tokens?: Set<string> } = {}): Problem[] {
	const problems: Problem[] = [];
	const text = stripComments(css);
	const lineOf = (at: number) => text.slice(0, at).split("\n").length;
	for (const { prop, value: raw, selector, context, at } of declarations(css)) {
		const value = raw.replace(/\s*!important\s*$/i, "");
		const shown = `${prop}: ${raw}`.replace(/\s+/g, " ");
		if (opts.allow?.some((a) => a.selector === selector && a.declaration === `${prop}: ${value}`)) continue;
		const say = (why: string) => problems.push({ line: lineOf(at), text: shown, why });
		const top = parts(value);

		// Colour.
		if (!/^(?:-webkit-)?mask(?:-image)?$/.test(prop)) {
			const { plain, data } = colourText(value);
			const inForced = /(?<!\bnot\s*)\(\s*forced-colors\s*:\s*active\s*\)/i.test(context);
			if (HEX.test(plain) || COLOR_FN.test(plain)) say("colour outside tokens");
			else if (!inForced && !NAME_PROP.test(prop) && words(plain).some((w) => NAMED.has(w))) say("named colour");
			if (data && (HEX.test(data) || COLOR_FN.test(data) || words(data.replace(/<\/?[a-z]+|[a-z-]+=/gi, " ")).some((w) => NAMED.has(w))))
				say("colour in a data URI");
		}
		// Lengths: every literal, wherever it sits (a var() fallback, a nested calc()); 0 is never raw.
		const lens = lengths(value).filter((l) => l.n !== 0);
		// Type.
		if ((prop === "font-size" || prop === "font" || (prop.startsWith("--") && prop.includes("font-size"))) && lens.length) say("raw font size");
		if (prop === "font" && !/^var\(--type-[\w-]+\)$/.test(value) && !CSS_WIDE.test(value)) {
			// The family: what follows the size (and its line height), each a --font-* family.
			const tokens = splitTop(value);
			const size = tokens.findLastIndex((t) => t.includes("/") || /\d(?:px|rem|em|pt|%)|var\(--(?:font|glyph)-size/.test(t));
			const family = tokens.slice(size + 1).join(" ").split(",").map((f) => f.trim());
			if (size < 0 || !family.every((f) => FAMILY.test(f))) say("raw font family");
		}
		if (prop === "font") {
			const weight = top.find((p) => /^\d{3}$|^(?:bold|bolder|lighter)$/i.test(p));
			if (weight && !/^(?:400|500|600)$/.test(weight)) say("font weight outside 400/500/600");
		}
		if (prop === "font-weight" && !/^(?:400|500|600|inherit|normal|var\(--[\w-]+\))$/.test(value)) say("font weight outside 400/500/600");
		if (prop === "line-height" && lens.length) say("raw line height");
		// Corners: a literal only as calc()'s adjustment of a --radius-* token (calc(var(--radius-lg) - 1px)).
		if (/^border(?:-[a-z]+)*-radius$/.test(prop) || (prop.startsWith("--") && prop.endsWith("radius-override"))) {
			if (lens.some((l) => !(l.fn === "calc" && /var\(\s*--radius-/.test(l.inner ?? "")))) say("raw corner");
		}
		// Layers.
		if (prop === "z-index" && !/^(?:0|-1|auto|inherit|var\(--z-[\w-]+\)|calc\(var\(--z-[\w-]+\) [+-] [12]\))$/.test(value)) say("raw z-index");
		// Space: a literal is allowed as a 1px or 3px nudge on its own, or inside arithmetic whose innermost function
		// itself reads env() or var(): the safe area, or a token adjusted (calc(8px + env(safe-area-inset-top)),
		// max(var(--space-2), 12px)). calc(17px + 2px) is raw wherever it is nested, and so is a var() fallback.
		if (SPACE_PROPS.test(prop)) {
			const ok = (l: Length) =>
				l.fn === undefined ? Math.abs(l.n) === 1 || Math.abs(l.n) === 3 : ARITHMETIC.test(l.fn) && /\b(?:env|var)\(/.test(l.inner ?? "");
			if (lens.some((l) => !ok(l))) say("raw spacing");
		}
		// Sizes: every px or rem in a width, height or flex basis, inside arithmetic and a var() fallback too, is a
		// --size-* or a semantic size (--icon-size-*, --control-h-*, --touch-target, a layout token); a 1px hairline is
		// a literal. %, viewport units, ch and em are relative. A spacing token is not a size.
		if (SIZE_PROPS.test(prop)) {
			if (lens.some((l) => Math.abs(l.n) !== 1)) say("raw size");
			if (/var\(\s*--space-/.test(value) && !/\b(?:calc|max|min|clamp)\(/.test(value)) say("size from the spacing scale");
		}
		// Positions: an offset or a move is a token (a --space-* step, or a size where it follows a box's size); a
		// literal is a nudge of 3px or less, alone (optical alignment) or adjusting a token or the safe area inside
		// arithmetic. (perspective() is a depth, not a move.)
		if (POSITION_PROPS.test(prop) && lens.some((l) => l.fn !== "perspective" && Math.abs(l.n) > 3)) say("raw position");
		// Tracks: a column's or row's width is a --size-* (or a semantic size or layout token), as a box's is; a
		// spacing token is not a track.
		if (TRACK_PROPS.test(prop)) {
			if (lens.some((l) => Math.abs(l.n) !== 1 && !(l.fn && ARITHMETIC.test(l.fn) && /\bvar\(/.test(l.inner ?? "") && Math.abs(l.n) <= 3))) say("raw grid track");
			if (/var\(\s*--space-/.test(value)) say("raw grid track");
		}
		// Colour: a mix is a role (tokens.css), checked where text sits on it; an opacity between 0 and 1 dims a
		// control or a word past what any contrast check sees. Keyframes fade; a script's var() is a progress, so
		// arithmetic that reads one passes, but a literal fallback beside it (var(--x, 0.5)) is a dim.
		const unquoted = value.replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g, '""');
		if (/\bcolor-mix\(/i.test(unquoted)) say("color-mix() outside the roles");
		const dims = (v: string) => {
			const fallback = /var\(\s*--[\w-]+\s*,\s*([^()]+?)\s*\)/.exec(v);
			if (fallback && dims(fallback[1]!)) return true;
			if (/\bvar\(/.test(v)) return false;
			if (/^(?:calc|min|max|clamp)\(/i.test(v)) return true;
			const m = /^\+?((?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)(%?)$/i.exec(v);
			if (!m) return false;
			const n = Number(m[1]) / (m[2] ? 100 : 1);
			return n > 0 && n < 1;
		};
		if (OPACITY_PROPS.test(prop) && !/@(?:-webkit-)?keyframes/.test(context) && dims(value)) say("dimmed by opacity");
		if (prop === "filter" && [...value.matchAll(/\bopacity\(\s*([^)]*)\)/gi)].some((m) => dims(m[1]!.trim()))) say("dimmed by opacity");
		// A fallback for a token tokens.css always defines never draws: it hides a typo, or a retired name's value.
		if (opts.tokens) for (const v of unquoted.matchAll(/var\(\s*(--[\w-]+)\s*,/g)) if (opts.tokens.has(v[1]!)) say(`a fallback for ${v[1]}, which is always defined`);
		// Tracking: a --tracking-* token, or none.
		if (prop === "letter-spacing" && !/^(?:0|normal|inherit|var\(--tracking-[\w-]+\))$/.test(value)) say("raw letter-spacing");
		// Motion: durations and delays are --duration-* / --delay-* (or a face's --face-*); curves are --ease-*.
		// linear and steps() are mechanical and allowed; so is 0s. Custom property names are not read as words.
		if (MOTION_PROPS.test(prop) || (prop.startsWith("--") && (RAW_EASE.test(value.replace(/--[\w-]+/g, " ")) || /^-?(?:\d+\.?\d*|\.\d+)m?s\b/.test(value)))) {
			const bare = value.replace(/--[\w-]+/g, " ");
			if (RAW_TIME.test(bare)) say("raw duration");
			if (RAW_EASE.test(bare)) say("raw easing");
		}
		// Tiers: a rule reads a role, never a scale step; a token is declared in tokens.css, not redefined here (a
		// --duration-* redefined after tokens.css would undo reduced motion).
		if (SCALE_READ.test(value)) say("reads a scale step, not a role");
		if (/^--(?:color|code-token)-/.test(prop)) say("redefines a colour role outside tokens.css");
		else if (opts.tokens?.has(prop)) say("redefines a token outside tokens.css");
		// A custom property's length: a token, unless the property is a layout token.
		if (prop.startsWith("--") && !LAYOUT_TOKENS.has(prop) && !prop.includes("font-size") && !prop.endsWith("radius-override") && lens.length)
			say("raw length in a custom property");
		// Families: one of the three (an @font-face names the family it declares).
		if (prop === "font-family" && !/@font-face/.test(context) && !CSS_WIDE.test(value) && !FAMILY.test(value)) say("raw font family");
		// Border and outline widths: a px literal of the four, 0, or --focus-ring-width; no keyword (thin, thick), no
		// other unit, no other length token.
		if (BORDER_WIDTH_PROP.test(prop)) {
			const bad = splitTop(value).some((t) => {
				if (/^(?:thin|medium|thick)$/i.test(t)) return true;
				const len = /^-?(?:\d+\.?\d*|\.\d+)([a-z%]*)$/i.exec(t);
				if (len) return parseFloat(t) !== 0 && !(len[1]!.toLowerCase() === "px" && BORDER_WIDTHS.has(Math.abs(parseFloat(t))));
				const v = /^var\(\s*(--[\w-]+)/.exec(t);
				if (v) return v[1] !== "--focus-ring-width" && LENGTH_TOKEN.test(v[1]!);
				return /^calc\(|^(?:min|max|clamp)\(/i.test(t);
			});
			if (bad) say("border width outside 1, 1.5, 2, 3px");
		}
		// Shadows: a --shadow-* token, or the two literal shapes: a ring (0 0 0 Npx) and a 1px rule on one axis.
		if ((prop === "box-shadow" || prop === "-webkit-box-shadow") && value !== "none" && !CSS_WIDE.test(value)) {
			const layers: string[] = [""];
			let depth = 0;
			for (const c of value) {
				if (c === "(") depth++;
				else if (c === ")") depth--;
				if (c === "," && depth === 0) layers.push("");
				else layers[layers.length - 1] += c;
			}
			layers.forEach((l, i) => (layers[i] = l.trim()));
			// Each layer, read in order: inset, then its lengths, then its colour. A length is a literal, or
			// --focus-ring-width as a ring's spread; a calc() or another token in a length's place is raw.
			const ok = (layer: string) => {
				if (/^var\(\s*--shadow-[\w-]+\s*\)$/.test(layer)) return true;
				const tokens = splitTop(layer).filter((t) => t !== "inset");
				const isLen = (t: string) => /^-?(?:\d+\.?\d*|\.\d+)[a-z]*$/i.test(t) || /^var\(\s*--focus-ring-width\s*\)$/.test(t) || /^calc\(/i.test(t) || (/^var\(\s*(--[\w-]+)/.exec(t)?.[1] ?? "").match(LENGTH_TOKEN) !== null;
				const lens = tokens.filter(isLen);
				const n = lens.map((t) => (/^-?(?:\d+\.?\d*|\.\d+)(?:px)?$/i.test(t) ? parseFloat(t) : NaN));
				if (lens.length === 4 && n[0] === 0 && n[1] === 0 && n[2] === 0)
					return RING_WIDTHS.has(n[3]!) || /^var\(\s*--focus-ring-width\s*\)$/.test(lens[3]!) || /^\d+(?:\.\d+)?(?:vmax|vmin|vw|vh)$/i.test(lens[3]!);
				if (lens.length === 3 && n[2] === 0) return (n[0] === 0 && Math.abs(n[1]!) === 1) || (n[1] === 0 && Math.abs(n[0]!) === 1);
				return false;
			};
			if (!layers.every(ok)) say("raw shadow");
		}
		// Variables: every var() names something declared, with or without a fallback (a fallback that always wins is
		// a retired name).
		if (opts.defined) {
			const unquoted = value.replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g, '""');
			for (const v of unquoted.matchAll(/var\(\s*(--[\w-]+)\s*[,)]/g)) if (!opts.defined.has(v[1]!)) say(`${v[1]} is defined nowhere`);
		}
	}
	return problems;
}

/**
 * The debt the guard doesn't fail yet, counted so it can only fall (test/node/design-tokens.test.ts pins it): selectors
 * defined more than once in the same context (a later rule overriding an earlier one, so a rule's place in the file
 * decides what wins), counting every definition after the first. (color-mix() tints and opacities were debts too,
 * until #341 made each a role and the guard failed them.)
 */
export function debts(css: string): { repeatedSelectors: number } {
	const text = stripComments(css);
	const seen = new Map<string, number>();
	const stack: string[] = [];
	let start = 0;
	let depth = 0;
	for (let i = 0; i < text.length; i++) {
		const c = text[i]!;
		if (c === '"' || c === "'") i = endOfString(text, i) - 1;
		else if (c === "(" || c === "[") depth++;
		else if (c === ")" || c === "]") depth = Math.max(0, depth - 1);
		else if (depth === 0 && c === ";") start = i + 1;
		else if (depth === 0 && c === "{") {
			const prelude = text.slice(start, i).trim().replace(/\s+/g, " ");
			if (!prelude.startsWith("@") && !stack.some((p) => p.startsWith("@keyframes"))) {
				const key = [...stack, prelude].join(" ⟩ ");
				seen.set(key, (seen.get(key) ?? 0) + 1);
			}
			stack.push(prelude);
			start = i + 1;
		} else if (depth === 0 && c === "}") {
			stack.pop();
			start = i + 1;
		}
	}
	// Every definition after a selector's first in its context: a fifth .composer counts, as the second did.
	return { repeatedSelectors: [...seen.values()].reduce((sum, n) => sum + n - 1, 0) };
}

/**
 * Every custom property something declares: a CSS declaration (comments stripped), or a script's write of one:
 * setProperty("--x", …), a style object's "--x": key. A script that only reads one (getPropertyValue) defines nothing.
 */
export function definedProperties(stylesheets: string[], scripts: string[] = []): Set<string> {
	const out = new Set<string>();
	for (const css of stylesheets) for (const d of declarations(css)) if (d.prop.startsWith("--")) out.add(d.prop);
	for (const src of scripts) {
		const code = src.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/(^|[^:])\/\/[^\n]*/g, "$1");
		for (const m of code.matchAll(/setProperty\(\s*["'`](--[\w-]+)["'`]/g)) out.add(m[1]!);
		for (const m of code.matchAll(/["'`](--[\w-]+)["'`]\s*:/g)) out.add(m[1]!);
		for (const m of code.matchAll(/\[\s*["'`](--[\w-]+)["'`]\s*\]\s*:/g)) out.add(m[1]!);
		// CSS a script holds (injectedCss) declares what it declares.
		for (const css of injectedCss(src)) for (const d of declarations(css.text)) if (d.prop.startsWith("--")) out.add(d.prop);
	}
	return out;
}

/**
 * The CSS a script injects: a template literal assigned to a *_CSS constant or given as unsafeCSS. Read with the
 * template's own rules (escapes, ${…} with nested braces), so a stray backtick elsewhere can't misalign it.
 */
export function injectedCss(src: string): { text: string; line: number }[] {
	const out: { text: string; line: number }[] = [];
	for (const m of src.matchAll(/(?:\b[A-Z][A-Z0-9_]*_CSS\s*=|\bunsafeCSS\s*:)\s*`/g)) {
		const start = m.index! + m[0].length;
		let i = start;
		let text = "";
		while (i < src.length && src[i] !== "`") {
			if (src[i] === "\\") {
				text += src.slice(i, i + 2);
				i += 2;
			} else if (src[i] === "$" && src[i + 1] === "{") {
				let depth = 1;
				i += 2;
				while (i < src.length && depth > 0) {
					if (src[i] === "{") depth++;
					else if (src[i] === "}") depth--;
					i++;
				}
				text += "0";
			} else text += src[i++];
		}
		out.push({ text, line: src.slice(0, start).split("\n").length });
	}
	return out;
}

/**
 * The app's stylesheet as the build bundles it: style.css with each `@import "./…"` of its own parts (style/*.css)
 * inlined in order, tokens.css left out (it is generated and read on its own). `parts` names each part with its
 * text, for problems reported by file and line; `text` is them joined, for what reads the stylesheet whole.
 */
export function stylesheet(publicDir = join(dirname(fileURLToPath(import.meta.url)), "../public")): { parts: { file: string; text: string }[]; text: string } {
	const parts: { file: string; text: string }[] = [];
	const read = (rel: string) => {
		const src = readFileSync(join(publicDir, "app", rel), "utf8");
		let own = src;
		// An import's line is blanked, not cut, so the part's own rules keep their line numbers.
		for (const m of src.matchAll(/^@import\s+"\.\/([^"]+)";[ \t]*$/gm)) {
			own = own.replace(m[0], "");
			const path = join(dirname(rel), m[1]!);
			if (path !== "tokens.css") read(path);
		}
		if (own.replace(/\/\*[\s\S]*?\*\//g, "").trim()) parts.push({ file: rel, text: own });
	};
	read("style.css");
	return { parts, text: parts.map((p) => p.text).join("\n") };
}

/**
 * The guard over the app: public/app/style.css and the CSS any script under public/ injects (the diff viewer, the
 * file trees, any *_CSS or unsafeCSS) draw only with tokens. Variables count as defined when tokens.css, style.css,
 * index.html's boot <style> or a script declares them. Returns one line per problem, `file:line why: declaration`.
 * scripts/design-audit.ts --check prints these; test/node/design-tokens.test.ts expects none.
 */
export async function runGuard(publicDir = join(dirname(fileURLToPath(import.meta.url)), "../public")): Promise<string[]> {
	const files: string[] = [];
	(function walk(dir: string) {
		for (const name of readdirSync(dir)) {
			const p = join(dir, name);
			if (statSync(p).isDirectory()) walk(p);
			else if (/\.(tsx?|js)$/.test(name)) files.push(p);
		}
	})(publicDir);
	const { parts, text: css } = stylesheet(publicDir);
	const tokensCss = readFileSync(join(publicDir, "app/tokens.css"), "utf8");
	const index = readFileSync(join(publicDir, "index.html"), "utf8");
	const boot = [...index.matchAll(/<style>([\s\S]*?)<\/style>/g)].map((m) => m[1]!);
	const scripts = files.map((f) => [relative(publicDir, f), readFileSync(f, "utf8")] as const);
	const defined = definedProperties([css, tokensCss, ...boot], scripts.map(([, src]) => src));
	// Content that isn't interface: a video's letterbox is black, a hosted page's own ground white.
	const allow = [
		{ selector: ".files-media-video", declaration: "background: #000" },
		{ selector: ".viewer-body iframe", declaration: "background: #fff" },
		// Roles redefined in place, each for what sits inside it: the changes tree on the canvas, a selected @ row's
		// muted words and marks on the selection, a checked switch's track and knob in the accent.
		{ selector: ".repo-changes-box .changed-tree", declaration: "--color-surface: var(--color-canvas)" },
		{ selector: '.mention-row[aria-selected="true"]', declaration: "--color-text-muted: var(--color-on-selected)" },
		{ selector: '.mention-row[aria-selected="true"]', declaration: "--color-mark-edge: var(--color-mark-edge-selected)" },
		{ selector: ".switch:checked", declaration: "--color-primary: var(--color-accent-solid)" },
		{ selector: ".switch:checked", declaration: "--color-on-primary: var(--color-on-accent)" },
	];
	const tokens = new Set(declarations(tokensCss).map((d) => d.prop).filter((p) => p.startsWith("--")));
	const problems = parts.flatMap((part) => checkCss(part.text, { defined, allow, tokens }).map((p) => `${part.file}:${p.line} ${p.why}: ${p.text}`));
	for (const [name, src] of scripts)
		for (const block of injectedCss(src))
			for (const p of checkCss(block.text, { defined, tokens })) problems.push(`${name}:${block.line + p.line - 1} ${p.why}: ${p.text}`);
	return problems;
}

