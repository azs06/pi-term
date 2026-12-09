/**
 * Generates public/app/tokens.css: PiTerm's colour scales and the design system's tokens (docs/design-system.md).
 *
 * Each colour family is a 12-step scale (Radix Colors' model: 1–2 backgrounds, 3–5 component fills, 6–8 borders,
 * 9–10 solid fills, 11–12 text). A scale starts from a Radix reference scale's lightness/chroma curve in OKLCH, takes
 * PiTerm's hue, and is bent through "pins": the colours PiTerm already uses (ink #101214, brand #2456d6, …), so the
 * system keeps the app's look. Between pins the offset is interpolated; at an unpinned end it fades to the reference.
 * Step 10 (a solid's hover) is derived from step 9 by a fixed lightness step unless pinned, so a hover always shows.
 *
 * The colour roles (tier 2) are data (ROLES below), written for four surfaces: the page (:root and .surface-page),
 * the sidebar (.surface-nav), the graphite blocks (.surface-graphite) and what floats (.surface-raised). Each surface
 * re-declares every role, so a component inside reads the same names and gets that surface's colours, however the
 * surfaces nest. The contrast checks are generated from the same roles, for every surface in both themes, so a pair
 * the app draws is a pair the build checks; a value the checker can't resolve is an error, not a skipped check.
 *
 *   node scripts/design-tokens.ts            write public/app/tokens.css; print the scales and any failed check
 *   node scripts/design-tokens.ts --verbose  print every check
 *   node scripts/design-tokens.ts --check    fail if tokens.css is stale or a check fails (test/node runs this)
 *
 * Reference curves: Radix Colors 3.0.0 (MIT License, Copyright (c) 2021 Radix), https://www.radix-ui.com/colors.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

type Hex = string;
type Scale = Hex[]; // 12 steps, index 0 = step 1
type Pins = Partial<Record<number, Hex>>;
type Theme = "light" | "dark";

// ---------------------------------------------------------------- colour maths (sRGB <-> OKLCH, WCAG 2)

const toLinear = (c: number) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
const toGamma = (c: number) => (c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055);

function hexToRgb(hex: Hex): [number, number, number] {
	const h = hex.replace("#", "");
	return [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16) / 255) as [number, number, number];
}
function rgbToHex(rgb: number[]): Hex {
	return "#" + rgb.map((c) => Math.round(Math.min(1, Math.max(0, c)) * 255).toString(16).padStart(2, "0")).join("");
}
function rgbToOklch([r, g, b]: number[]): [number, number, number] {
	const [lr, lg, lb] = [r, g, b].map(toLinear);
	const l = Math.cbrt(0.4122214708 * lr + 0.5363325363 * lg + 0.0514459929 * lb);
	const m = Math.cbrt(0.2119034982 * lr + 0.6806995451 * lg + 0.1073969566 * lb);
	const s = Math.cbrt(0.0883024619 * lr + 0.2817188376 * lg + 0.6299787005 * lb);
	const L = 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s;
	const A = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s;
	const B = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s;
	return [L, Math.hypot(A, B), ((Math.atan2(B, A) * 180) / Math.PI + 360) % 360];
}
function oklchToRgbRaw([L, C, H]: number[]): number[] {
	const a = C * Math.cos((H * Math.PI) / 180);
	const b = C * Math.sin((H * Math.PI) / 180);
	const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
	const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
	const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
	return [
		4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
		-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
		-0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
	].map(toGamma);
}
/** OKLCH to hex, lowering chroma until the colour fits sRGB. */
function oklchToHex([L, C, H]: number[]): Hex {
	for (let c = C; c >= 0; c -= 0.002) {
		const rgb = oklchToRgbRaw([L, c, H]);
		if (rgb.every((v) => v >= -0.0005 && v <= 1.0005)) return rgbToHex(rgb);
	}
	return rgbToHex(oklchToRgbRaw([L, 0, H]));
}
const oklch = (hex: Hex) => rgbToOklch(hexToRgb(hex));

/** WCAG 2 contrast ratio. */
export function contrast(a: Hex, b: Hex): number {
	const lum = (hex: Hex) => {
		const [r, g, b2] = hexToRgb(hex).map(toLinear);
		return 0.2126 * r + 0.7152 * g + 0.0722 * b2;
	};
	const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p);
	return (x + 0.05) / (y + 0.05);
}
/** color-mix(in srgb, a p%, b): CSS mixes sRGB's gamma-encoded components. */
function mixHex(a: Hex, p: number, b: Hex): Hex {
	const [x, y] = [hexToRgb(a), hexToRgb(b)];
	return rgbToHex(x.map((v, i) => v * p + y[i] * (1 - p)));
}

// ---------------------------------------------------------------- the reference curves (Radix Colors 3.0.0)

const RADIX: Record<string, { light: Scale; dark: Scale }> = {
	slate: {
		light: ["#fcfcfd", "#f9f9fb", "#f0f0f3", "#e8e8ec", "#e0e1e6", "#d9d9e0", "#cdced6", "#b9bbc6", "#8b8d98", "#80838d", "#60646c", "#1c2024"],
		dark: ["#111113", "#18191b", "#212225", "#272a2d", "#2e3135", "#363a3f", "#43484e", "#5a6169", "#696e77", "#777b84", "#b0b4ba", "#edeef0"],
	},
	sand: {
		light: ["#fdfdfc", "#f9f9f8", "#f1f0ef", "#e9e8e6", "#e2e1de", "#dad9d6", "#cfceca", "#bcbbb5", "#8d8d86", "#82827c", "#63635e", "#21201c"],
		dark: ["#111110", "#191918", "#222221", "#2a2a28", "#31312e", "#3b3a37", "#494844", "#62605b", "#6f6d66", "#7c7b74", "#b5b3ad", "#eeeeec"],
	},
	indigo: {
		light: ["#fdfdfe", "#f7f9ff", "#edf2fe", "#e1e9ff", "#d2deff", "#c1d0ff", "#abbdf9", "#8da4ef", "#3e63dd", "#3358d4", "#3a5bc7", "#1f2d5c"],
		dark: ["#11131f", "#141726", "#182449", "#1d2e62", "#253974", "#304384", "#3a4f97", "#435db1", "#3e63dd", "#5472e4", "#9eb1ff", "#d6e1ff"],
	},
	grass: {
		light: ["#fbfefb", "#f5fbf5", "#e9f6e9", "#daf1db", "#c9e8ca", "#b2ddb5", "#94ce9a", "#65ba74", "#46a758", "#3e9b4f", "#2a7e3b", "#203c25"],
		dark: ["#0e1511", "#141a15", "#1b2a1e", "#1d3a24", "#25482d", "#2d5736", "#366740", "#3e7949", "#46a758", "#53b365", "#71d083", "#c2f0c2"],
	},
	red: {
		light: ["#fffcfc", "#fff7f7", "#feebec", "#ffdbdc", "#ffcdce", "#fdbdbe", "#f4a9aa", "#eb8e90", "#e5484d", "#dc3e42", "#ce2c31", "#641723"],
		dark: ["#191111", "#201314", "#3b1219", "#500f1c", "#611623", "#72232d", "#8c333a", "#b54548", "#e5484d", "#ec5d5e", "#ff9592", "#ffd1d9"],
	},
	amber: {
		light: ["#fefdfb", "#fefbe9", "#fff7c2", "#ffee9c", "#fbe577", "#f3d673", "#e9c162", "#e2a336", "#ffc53d", "#ffba18", "#ab6400", "#4f3422"],
		dark: ["#16120c", "#1d180f", "#302008", "#3f2700", "#4d3000", "#5c3d05", "#714f19", "#8f6424", "#ffc53d", "#ffd60a", "#ffca16", "#ffe7b3"],
	},
	violet: {
		light: ["#fdfcfe", "#faf8ff", "#f4f0fe", "#ebe4ff", "#e1d9ff", "#d4cafe", "#c2b5f5", "#aa99ec", "#6e56cf", "#654dc4", "#6550b9", "#2f265f"],
		dark: ["#14121f", "#1b1525", "#291f43", "#33255b", "#3c2e69", "#473876", "#56468b", "#6958ad", "#6e56cf", "#7d66d9", "#baa7ff", "#e2ddfe"],
	},
};

// ---------------------------------------------------------------- PiTerm's families: reference + pins

/**
 * The pins are the colours PiTerm has shipped (style.css before the design system), at the step whose job they do:
 *   gray light  2 page canvas · 3 pill/fill · 4 fill hover · 5 pressed · 6 card edge and rule · 7 pill edge
 *               8 pill edge hover · 9 the 3:1 control edge · 11 muted text · 12 ink
 *   gray dark   1 canvas · 2 page · 3 fill · 4 fill hover · 5 pressed · 6 approval edge · 7 pill edge · 8 picked fill / dialog edge
 *               9 control edge · 11 muted · 12 ink
 *   sand        the light sidebar: 2 its ground · 3–5 a row's fill, hover and pick · 9 its control edge · 12 its ink
 *   hues        9 the solid each meaning has used; 11 its text where the app had one.
 * Fills 3→4→5 are spread to differ by 6% or more (CI checks it), which darkens light card and pill edges a step.
 * Moved to pass contrast: light green-11 (#12813f, 4.37:1 on its tint), sand-11 (#706d67, 4.21:1 on a picked row),
 * light amber-11 (#b45309, 4.37:1 on its tint), light red-11 (under 4.5:1 on its hover tint), sand-9 (#9b978e, 2.77:1:
 * under the 3:1 a control's edge needs); dark blue and red 9 and 10 (#2456d6 and #c4281c were under 3:1 against a
 * dialog, and white on a lighter hover under 4.5:1: the two sit in that window).
 */
const FAMILIES: { name: string; ref: keyof typeof RADIX; light: Pins; dark: Pins }[] = [
	{
		name: "gray",
		ref: "slate",
		light: { 2: "#f5f6f8", 3: "#f1f3f6", 4: "#e7eaee", 5: "#dee2e7", 6: "#d9dde3", 7: "#cfd4dc", 8: "#b6bec9", 9: "#868d96", 11: "#5c626b", 12: "#101214" },
		dark: { 1: "#0d0e10", 2: "#121315", 3: "#1c1e21", 4: "#26292d", 5: "#2b2e34", 6: "#2d3138", 7: "#363b44", 8: "#5d626a", 9: "#6f7680", 11: "#a0a6af", 12: "#f1f2f3" },
	},
	{ name: "sand", ref: "sand", light: { 2: "#faf9f7", 3: "#f5f3ef", 4: "#efece6", 5: "#e8e4db", 6: "#e2ded5", 9: "#8b877e", 11: "#625f59", 12: "#1e1d1b" }, dark: {} },
	{ name: "blue", ref: "indigo", light: { 9: "#2456d6" }, dark: { 9: "#3562d4", 10: "#456fde", 11: "#7fa8ff" } },
	{ name: "green", ref: "grass", light: { 9: "#17a34a", 11: "#0b6e33" }, dark: { 9: "#17a34a", 11: "#3ddc84" } },
	{ name: "red", ref: "red", light: { 9: "#c4281c", 11: "#b21f06" }, dark: { 9: "#c23528", 10: "#d73e30", 11: "#ff6b5e" } },
	{ name: "amber", ref: "amber", light: { 9: "#f5a524", 11: "#9a4a07" }, dark: { 9: "#f5a524" } },
	{ name: "violet", ref: "violet", light: { 9: "#6e48c4", 11: "#5b37b7" }, dark: { 9: "#6e48c4", 11: "#c4a2f5" } },
];
/** How far step 10 sits from step 9 in OKLCH lightness: darker in light, lighter in dark. */
const HOVER_STEP = { light: -0.06, dark: 0.04 };

const hueDiff = (a: number, b: number) => ((a - b + 540) % 360) - 180;

/** One scale: the reference curve bent through the pins, then step 10 derived from step 9. */
function build(ref: Scale, pins: Pins, theme: Theme): Scale {
	const refL = ref.map(oklch);
	const pinned = Object.entries(pins).map(([k, v]) => ({ i: Number(k) - 1, c: oklch(v!) }));
	if (!pinned.length) return withHover([...ref], pins, theme);
	// A global hue turn and chroma ratio, from the pin nearest the solid step 9.
	const main = [...pinned].sort((a, b) => Math.abs(a.i - 8) - Math.abs(b.i - 8))[0];
	const chromatic = refL[main.i][1] > 0.03;
	const turn = chromatic ? hueDiff(main.c[2], refL[main.i][2]) : 0;
	const ratio = chromatic ? main.c[1] / refL[main.i][1] : 1;
	const base = refL.map(([L, C, H]) => [L, C * ratio, (H + turn + 360) % 360]);
	// Residual offsets at each pin; zero at an unpinned end; linear between. Hue too, so a grey's unpinned steps sit
	// on its pins' hue rather than the reference's.
	const anchors = pinned.map(({ i, c }) => ({ i, dL: c[0] - base[i][0], dC: c[1] - base[i][1], dH: hueDiff(c[2], base[i][2]) }));
	if (!anchors.some((a) => a.i === 0)) anchors.push({ i: 0, dL: 0, dC: 0, dH: 0 });
	if (!anchors.some((a) => a.i === 11)) anchors.push({ i: 11, dL: 0, dC: 0, dH: 0 });
	anchors.sort((a, b) => a.i - b.i);
	const out = base.map(([L, C, H], i) => {
		const exact = pins[i + 1];
		if (exact) return exact.toLowerCase();
		const hi = anchors.findIndex((a) => a.i >= i);
		const b = anchors[hi];
		const a = anchors[Math.max(0, hi - 1)];
		const t = b.i === a.i ? 0 : (i - a.i) / (b.i - a.i);
		const mix = (k: "dL" | "dC" | "dH") => a[k] + (b[k] - a[k]) * t;
		return oklchToHex([L + mix("dL"), Math.max(0, C + mix("dC")), H + mix("dH")]);
	});
	return withHover(out, pins, theme);
}
/** Step 10 from step 9 by a fixed lightness step, unless pinned. */
function withHover(out: Scale, pins: Pins, theme: Theme): Scale {
	if (!pins[10]) {
		const [L, C, H] = oklch(out[8]);
		out[9] = oklchToHex([L + HOVER_STEP[theme], C, H]);
	}
	return out;
}

const scales = FAMILIES.map((f) => ({ name: f.name, light: build(RADIX[f.ref].light, f.light, "light"), dark: build(RADIX[f.ref].dark, f.dark, "dark") }));
const S = Object.fromEntries(scales.map((s) => [s.name, s]));
const FAMILY_RE = new RegExp(`^(${FAMILIES.map((f) => f.name).join("|")})-([ld])?(\\d+)$`);

// ---------------------------------------------------------------- colour roles (tier 2), as data

/**
 * A value: a scale step ("gray-12" follows the theme; "gray-d6" is fixed), a literal ("#ffffff", "transparent",
 * "rgb(…)"), or a mix: { mix: value, pct, with: value } (color-mix in srgb; with "transparent" it is a tint).
 */
type Value = string | { mix: string; pct: number; with: string };
type Surface = "page" | "nav" | "graphite" | "raised";
type Override = { light?: Value; dark?: Value };
/** A role: its page value in each theme, and what a surface draws instead (nav, graphite, raised). */
type Role = { name: string; light: Value; dark: Value } & Partial<Record<Exclude<Surface, "page">, Override>>;

const tint = (step: string, pct: number): Value => ({ mix: step, pct, with: "transparent" });
const both = (v: Value): Override => ({ light: v, dark: v });
const role = (name: string, light: Value, dark: Value = light, rest: Partial<Role> = {}): Role => ({ name, light, dark, ...rest });
/** The custom property a role is written to: --color-* for colour roles; Shiki's --code-token-* for syntax colours. */
const prop = (r: Role) => (r.name.startsWith("code-") ? `--code-token-${r.name.slice(5)}` : `--color-${r.name}`);

const MEANINGS: { role: string; hue: string; words: boolean; on: [Value, Value] }[] = [
	{ role: "accent", hue: "blue", words: true, on: ["#ffffff", "#ffffff"] },
	{ role: "success", hue: "green", words: false, on: ["#ffffff", "#ffffff"] },
	{ role: "danger", hue: "red", words: true, on: ["#ffffff", "#ffffff"] },
	{ role: "warning", hue: "amber", words: true, on: ["amber-l12", "amber-d1"] },
	{ role: "merged", hue: "violet", words: true, on: ["#ffffff", "#ffffff"] },
];

/** Graphite: #17181a on the light page, gray-5 on the dark one (lighter than the page, so it reads as raised). */
const GRAPHITE_BG: Override = { light: "#17181a", dark: "gray-d5" };
/** Graphite is lighter than the dark page, so its muted words and hues sit a little nearer white. */
const GRAPHITE_MUTED: Value = { mix: "gray-d11", pct: 0.7, with: "gray-d12" };
const GRAPHITE_HUE: Record<string, Value> = {
	accent: { mix: "blue-d11", pct: 0.75, with: "blue-d12" },
	danger: { mix: "red-d11", pct: 0.55, with: "red-d12" },
	warning: { mix: "amber-d11", pct: 0.7, with: "amber-d12" },
	merged: { mix: "violet-d11", pct: 0.75, with: "violet-d12" },
};
/** A dialog or menu in dark: one step up from the page, and its fills one step up from that. */
const RAISED_BG: Override = { dark: "gray-d3" };

const ROLES: Role[] = [
	// Grounds: the chat's page, the pages' canvas, a card, what floats; a component's fill and its states; the face
	// of a control raised on a fill (a segmented thumb); a switch's knob.
	role("bg", "#ffffff", "gray-2", { nav: { light: "sand-2", dark: "gray-d1" }, graphite: GRAPHITE_BG, raised: RAISED_BG }),
	role("canvas", "gray-2", "gray-1", { nav: { light: "sand-2", dark: "gray-d1" }, graphite: GRAPHITE_BG, raised: { light: "#ffffff", dark: "gray-d3" } }),
	role("surface", "#ffffff", "gray-2", { nav: { light: "sand-2", dark: "gray-d1" }, graphite: GRAPHITE_BG, raised: RAISED_BG }),
	role("raised", "#ffffff", "gray-3", { nav: { light: "#ffffff", dark: "gray-d3" }, graphite: { light: "#202226", dark: "gray-d7" }, raised: { dark: "gray-d4" } }),
	role("fill", "gray-3", "gray-3", { graphite: { light: tint("gray-d12", 0.08), dark: tint("gray-d12", 0.06) }, raised: { dark: "gray-d4" } }),
	role("fill-hover", "gray-4", "gray-4", { graphite: { light: tint("gray-d12", 0.12), dark: tint("gray-d12", 0.09) }, raised: { dark: "gray-d5" } }),
	role("fill-active", "gray-5", "gray-5", { graphite: { light: tint("gray-d12", 0.16), dark: tint("gray-d12", 0.12) }, raised: { dark: "gray-d6" } }),
	role("control", "#ffffff", "gray-6", { nav: { light: "#ffffff", dark: "gray-d6" }, graphite: { light: "gray-d6", dark: "gray-d8" }, raised: { dark: "gray-d7" } }),
	role("knob", "#ffffff", "gray-2", { nav: { light: "#ffffff", dark: "gray-d2" }, graphite: both("gray-d2") }),
	// Tints: the surface's words, faint, over whatever a transparent control sits on: a quiet ground (an empty state,
	// a code span), a hover, and what is current or pressed (a picked segment, an open menu's button).
	role("tint-subtle", tint("gray-12", 0.05)),
	role("tint-hover", tint("gray-12", 0.07)),
	role("tint-active", tint("gray-12", 0.1)),
	// Words.
	role("text", "gray-12"),
	role("text-muted", "gray-11", "gray-11", { graphite: { light: "gray-d11", dark: GRAPHITE_MUTED } }),
	role("text-faint", "gray-9", "gray-9", { graphite: { dark: "gray-d10" } }),
	// Lines: a divider or card's edge; a pill's or tab track's; hovered; a control's 3:1 edge and its hover; a dialog's.
	role("border-subtle", "gray-6", "gray-6", { graphite: both(tint("gray-d12", 0.12)), raised: { dark: "gray-d7" } }),
	role("border", "gray-7", "gray-7", { graphite: both(tint("gray-d12", 0.18)), raised: { dark: "gray-d7" } }),
	role("border-hover", "gray-8", "gray-8", { graphite: both(tint("gray-d12", 0.28)) }),
	role("border-strong", "gray-9", "gray-9", { graphite: { light: "gray-d9", dark: "gray-d11" } }),
	role("border-strong-hover", "gray-10", "gray-10", { graphite: { light: "gray-d10", dark: "gray-d12" } }),
	role("border-overlay", "gray-6", "gray-8"),
	// Ink actions: the primary button and its hover; focus; what is picked (a segment, chip, menu row, the open file).
	role("primary", "gray-12"),
	role("primary-hover", { mix: "gray-12", pct: 0.86, with: "#ffffff" }, { mix: "gray-12", pct: 0.86, with: "gray-2" }, {
		nav: { light: { mix: "sand-12", pct: 0.86, with: "sand-2" }, dark: { mix: "gray-d12", pct: 0.86, with: "gray-d1" } },
		graphite: { light: { mix: "gray-d12", pct: 0.86, with: "#17181a" }, dark: { mix: "gray-d12", pct: 0.86, with: "gray-d5" } },
		raised: { dark: { mix: "gray-d12", pct: 0.86, with: "gray-d3" } },
	}),
	role("on-primary", "#ffffff", "gray-1", { nav: { light: "sand-2" }, graphite: { light: "#17181a", dark: "gray-d1" } }),
	role("focus", "gray-12"),
	role("selected", "gray-12", "gray-8", { graphite: { light: "gray-d8", dark: "gray-d9" } }),
	role("on-selected", "#ffffff", "#ffffff", { nav: { light: "sand-2" } }),
	role("selected-edge", "gray-12", "gray-12"),
	// A mark's edge: an ink ring that lets a light mark (amber, bright green) reach 3:1 on a light ground; on a
	// selected fill, where ink would vanish, the ring is the selected fill's words colour.
	role("mark-edge", "gray-12", "transparent"),
	role("mark-edge-selected", "#ffffff", "#ffffff", { nav: { light: "sand-2" } }),
	// Forms.
	role("input", "#ffffff", "gray-2", { nav: { light: "#ffffff" }, graphite: { light: tint("gray-d12", 0.06), dark: tint("gray-d12", 0.05) }, raised: RAISED_BG }),
	role("placeholder", "gray-11", "gray-11", { graphite: { light: "gray-d11", dark: GRAPHITE_MUTED } }),
	role("disabled-fill", "gray-3", "gray-3", { raised: { dark: "gray-d4" } }),
	role("disabled-text", "gray-9", "gray-9", { graphite: { light: "gray-d9", dark: "gray-d10" } }),
	role("disabled-border", "gray-6", "gray-6", { graphite: both(tint("gray-d12", 0.12)), raised: { dark: "gray-d7" } }),
	role("text-selection", "blue-5", "blue-6"),
	// A tooltip: ink on light; on dark a lighter grey than any surface, with light words (an inverted near-white
	// tooltip glared).
	role("tooltip", "gray-12", "gray-7", { nav: { light: "sand-12", dark: "gray-d7" }, graphite: { light: "gray-d7", dark: "gray-d8" } }),
	role("on-tooltip", "#ffffff", "gray-12", { nav: { light: "sand-2" } }),
	role("scrim", "rgb(0 0 0 / 0.45)", "rgb(0 0 0 / 0.7)"),
];
for (const m of MEANINGS) {
	const h = m.hue;
	const onGraphite = GRAPHITE_HUE[m.role];
	ROLES.push(role(m.role, `${h}-11`, `${h}-11`, onGraphite ? { graphite: both(onGraphite) } : {}));
	ROLES.push(role(`${m.role}-solid`, `${h}-9`));
	if (m.words) {
		ROLES.push(role(`${m.role}-solid-hover`, `${h}-10`));
		ROLES.push(role(`on-${m.role}`, m.on[0], m.on[1]));
	}
	ROLES.push(role(`${m.role}-bg`, `${h}-3`, `${h}-3`, { graphite: { light: tint(`${h}-d9`, 0.2), dark: tint(`${h}-d9`, 0.24) } }));
	ROLES.push(role(`${m.role}-bg-hover`, `${h}-4`, `${h}-4`, { graphite: { light: tint(`${h}-d9`, 0.28), dark: tint(`${h}-d9`, 0.32) } }));
	ROLES.push(role(`${m.role}-border`, `${h}-6`, `${h}-6`, { graphite: both(tint(`${h}-d11`, 0.4)) }));
	ROLES.push(role(`${m.role}-border-hover`, `${h}-8`));
}
/** Overrides one meaning's role on one surface. */
function override(name: string, surface: Exclude<Surface, "page">, o: Override) {
	const r = ROLES.find((x) => x.name === name);
	if (!r) throw new Error(`no role ${name}`);
	r[surface] = { ...r[surface], ...o };
}
// The sidebar's accent is ink, as today (style.css .sidebar sets --brand to its ink): links, a checked switch.
override("accent", "nav", { light: "sand-12", dark: "gray-d12" });
override("accent-solid", "nav", { light: "sand-12", dark: "gray-d12" });
override("accent-solid-hover", "nav", { light: { mix: "sand-12", pct: 0.86, with: "sand-2" }, dark: { mix: "gray-d12", pct: 0.86, with: "gray-d1" } });
override("on-accent", "nav", { light: "sand-2", dark: "gray-d1" });
override("accent-bg", "nav", { light: "sand-3", dark: "gray-d3" });
override("accent-bg-hover", "nav", { light: "sand-4", dark: "gray-d4" });
override("accent-border", "nav", { light: "sand-7", dark: "gray-d7" });
override("accent-border-hover", "nav", { light: "sand-8", dark: "gray-d8" });
// On graphite a filled button is the light hue with dark words: a mid-tone solid can't clear 3:1 against graphite
// and 4.5:1 under white words at once.
for (const [r, hue] of [["accent", "blue"], ["danger", "red"]] as const) {
	override(`${r}-solid`, "graphite", both(`${hue}-d11`));
	override(`${r}-solid-hover`, "graphite", both({ mix: `${hue}-d11`, pct: 0.7, with: `${hue}-d12` }));
	override(`on-${r}`, "graphite", both("gray-d1"));
}
override("merged-solid", "graphite", both("violet-d11"));
override("on-merged", "graphite", both("gray-d1"));
override("merged-solid-hover", "graphite", both({ mix: "violet-d11", pct: 0.7, with: "violet-d12" }));
// Marks: a status dot, a check's ring, the block cursor. They reach 3:1 alone, or with --color-mark-edge round them.
ROLES.push(
	role("success-mark", "green-9", "green-11"),
	role("warning-mark", "amber-11", "amber-9"),
	role("danger-mark", "red-9", "red-11", { graphite: both(GRAPHITE_HUE.danger) }),
);
// Charts are ink: a series, a second series, a third (Memory's word-for-word share), the grid.
ROLES.push(role("chart-1", "gray-12"), role("chart-2", "gray-11"), role("chart-3", "gray-9", "gray-9", { graphite: both("gray-d10") }), role("chart-grid", "gray-6"));
// What the app drew with color-mix() in its rules, as roles (each mix moved to its nearest step):
// a scrollbar's thumb; the shade at a scroller's edge with more beyond it; a divider fainter than a card's edge (inside
// a tile or a list's rows); a link's underline, and a quieter one (a report's long text); the halo round a pressed
// chip and a live dot's.
ROLES.push(
	role("scrollbar", tint("gray-12", 0.28)),
	role("scroll-shade", tint("gray-12", 0.18)),
	role("border-faint", tint("gray-6", 0.6), tint("gray-6", 0.6), { graphite: both(tint("gray-d12", 0.08)), raised: { dark: tint("gray-d7", 0.6) } }),
	role("underline", tint("currentColor", 0.7)),
	role("underline-faint", tint("currentColor", 0.4)),
	role("halo", tint("gray-12", 0.18)),
	role("success-halo", tint("green-9", 0.22), tint("green-11", 0.22)),
	role("warning-halo", tint("amber-9", 0.22)),
);
// Tier 3: syntax colours (Shiki's CSS-variables theme), kept from style.css; outside the meaning hues, code only.
// Graphite takes their dark halves (it is dark in both themes); the comment is the surface's muted words.
ROLES.push(
	role("code-keyword", "#b42371", "#f47fae"),
	role("code-string", "#2f7a3e", "#7cc78d"),
	role("code-function", "#6e48c4", "#c4a2f5"),
	role("code-constant", "#0b5cad", "#7cb4f2"),
	role("code-comment", "gray-11", "gray-11", { graphite: { light: "gray-d11", dark: GRAPHITE_MUTED } }),
);

/** A role's value on a surface in a theme. The sidebar's light side is the gray role on sand; graphite is dark. */
function valueOf(r: Role, surface: Surface, theme: Theme): Value {
	const own = surface === "page" ? undefined : r[surface]?.[theme];
	if (own !== undefined) return own;
	if (surface === "graphite") return fixed(r.dark, "dark");
	if (surface === "nav" && theme === "light") return sandify(r.light);
	return r[theme];
}
/** gray-N → sand-N, for the sidebar's light side. */
function sandify(v: Value): Value {
	if (typeof v !== "string") return { ...v, mix: sandify(v.mix) as string, with: sandify(v.with) as string };
	return v.replace(/^gray-(\d+)$/, "sand-$1");
}
/** A theme-following step made fixed to one theme ("gray-12" → "gray-d12"), for graphite, which is dark in both. */
function fixed(v: Value, theme: Theme): Value {
	if (typeof v !== "string") return { ...v, mix: fixed(v.mix, theme) as string, with: fixed(v.with, theme) as string };
	return v.replace(/^([a-z]+)-(\d+)$/, (all, f, n) => (FAMILY_RE.test(all) ? `${f}-${theme[0]}${n}` : all));
}

/** CSS for a value inside a theme's half of light-dark(). */
function css(v: Value, theme: Theme): string {
	if (typeof v !== "string") return `color-mix(in srgb, ${css(v.mix, theme)} ${Math.round(v.pct * 1000) / 10}%, ${css(v.with, theme)})`;
	const m = FAMILY_RE.exec(v);
	if (!m) return v;
	return `var(--${m[1]}-${m[2] ?? theme[0]}${m[3]})`;
}
/** The hex a value draws, over `ground` for a tint. Throws on a value it can't resolve, so no check is lost. */
function hex(v: Value, theme: Theme, ground: Hex): Hex {
	if (typeof v !== "string") {
		const a = hex(v.mix, theme, ground);
		const b = v.with === "transparent" ? ground : hex(v.with, theme, ground);
		return mixHex(a, v.pct, b);
	}
	if (/^#[0-9a-f]{6}$/i.test(v)) return v.toLowerCase();
	const m = FAMILY_RE.exec(v);
	if (!m) throw new Error(`can't resolve ${v} for a contrast check`);
	return S[m[1]][m[2] === "l" ? "light" : m[2] === "d" ? "dark" : theme][Number(m[3]) - 1];
}
const pairCss = (light: Value, dark: Value) => {
	const [l, d] = [css(light, "light"), css(dark, "dark")];
	return l === d ? l : `light-dark(${l}, ${d})`;
};

// ---------------------------------------------------------------- contrast checks, generated from the roles

type Check = { what: string; fg: Hex; bg: Hex; min: number };
const SURFACES: Surface[] = ["page", "nav", "graphite", "raised"];
const ROLE = Object.fromEntries(ROLES.map((r) => [r.name, r]));
const GROUNDS = ["bg", "canvas", "surface", "raised", "fill", "fill-hover", "fill-active"];

function checksFor(surface: Surface, theme: Theme): Check[] {
	const out: Check[] = [];
	const bg = hex(valueOf(ROLE.bg, surface, theme), theme, "#000000");
	const at = (name: string, ground = bg) => {
		if (!ROLE[name]) throw new Error(`no role ${name}`);
		return hex(valueOf(ROLE[name], surface, theme), theme, ground);
	};
	const add = (fgRole: string, bgRole: string, min: number) => {
		const ground = at(bgRole);
		out.push({ what: `${theme} ${surface}: ${fgRole} on ${bgRole}`, fg: at(fgRole, ground), bg: ground, min });
	};
	add("text", "bg", 7);
	for (const g of [...GROUNDS, "input"]) add("text", g, 4.5), add("text-muted", g, 4.5);
	for (const g of ["bg", "surface", "raised", "fill"]) add("border-strong", g, 3), add("focus", g, 3);
	add("placeholder", "input", 4.5);
	add("on-primary", "primary", 4.5);
	add("on-primary", "primary-hover", 4.5);
	add("on-selected", "selected", 4.5);
	add("selected-edge", "bg", 3);
	add("mark-edge-selected", "selected", 3);
	add("text", "text-selection", 4.5);
	add("on-tooltip", "tooltip", 4.5);
	// Words on a tint, over each ground a transparent control sits on.
	for (const tintRole of ["tint-subtle", "tint-hover", "tint-active"])
		for (const g of ["bg", "canvas", "surface"]) {
			const ground = at(g);
			const over = at(tintRole, ground);
			out.push({ what: `${theme} ${surface}: text on ${tintRole} over ${g}`, fg: at("text", over), bg: over, min: 4.5 });
			out.push({ what: `${theme} ${surface}: text-muted on ${tintRole} over ${g}`, fg: at("text-muted", over), bg: over, min: 4.5 });
		}
	// A disabled control (DISABLED below): its words on its fill and on the page. WCAG
	// asks nothing of a disabled control; 3:1 keeps it legible as what it is.
	add("disabled-text", "disabled-fill", 3);
	for (const g of ["bg", "canvas", "surface"]) add("disabled-text", g, 3);
	// A switch: its knob against the off track (a control's edge) and the checked one (the accent solid).
	add("knob", "border-strong", 3);
	add("knob", "accent-solid", 3);
	// Marks reach 3:1 alone where there is no mark edge, or the edge does.
	const edged = valueOf(ROLE["mark-edge"], surface, theme) !== "transparent";
	for (const g of GROUNDS) {
		if (edged) add("mark-edge", g, 3);
		else for (const mark of ["success-mark", "warning-mark", "danger-mark"]) add(mark, g, 3);
	}
	for (const m of MEANINGS) {
		const r = m.role;
		for (const g of [...GROUNDS, `${r}-bg`, `${r}-bg-hover`]) add(r, g, 4.5);
		if (m.words) add(`on-${r}`, `${r}-solid`, 4.5), add(`on-${r}`, `${r}-solid-hover`, 4.5);
	}
	// A filled button stands off its ground (WCAG 1.4.11): the surface's, and a menu's on it where one can open.
	for (const r of ["accent", "danger"]) {
		add(`${r}-solid`, "bg", 3);
		if (surface === "page" || surface === "nav") add(`${r}-solid`, "raised", 3);
	}
	// A chart's third series is a graphic (Memory's meter on its fill, and its key): 3:1 on the page, a card and a
	// fill. No chart sits on graphite.
	if (surface !== "graphite") for (const g of ["bg", "surface", "fill"]) add("chart-3", g, 3);
	// Faint words and icons (a row's chevron until pointed at, an arrow out, a resting sync bar): 3:1 on the page, a
	// graphic's minimum; words that must be read are --color-text-muted.
	add("text-faint", "bg", 3);
	// Code is read on a fill and on a card.
	for (const c of ["code-keyword", "code-string", "code-function", "code-constant", "code-comment"])
		for (const g of ["fill", "surface"]) add(c, g, 4.5);
	return out;
}

function allChecks(): Check[] {
	const out: Check[] = [];
	for (const surface of SURFACES) for (const theme of ["light", "dark"] as const) out.push(...checksFor(surface, theme));
	for (const s of scales)
		for (const theme of ["light", "dark"] as const) {
			// A solid's hover that shows: step 10 against step 9.
			out.push({ what: `${theme} ${s.name}: step 10 (hover) against step 9`, fg: s[theme][9], bg: s[theme][8], min: 1.15 });
			// A fill's hover and pressed states that show, for the neutrals the app fills with.
			const used = s.name === "gray" || (s.name === "sand" && theme === "light");
			if (used)
				for (const [a, b] of [[2, 3], [3, 4]])
					out.push({ what: `${theme} ${s.name}: step ${b + 1} against step ${a + 1} (fill states)`, fg: s[theme][b], bg: s[theme][a], min: 1.06 });
		}
	return out;
}

// ---------------------------------------------------------------- tokens.css

/** An agent tile's ground and letter, by the colour name the server stores (state.js AGENT_COLOR_NAMES). */
const AVATARS: Record<string, [Hex, Hex]> = {
	orange: ["#4a2036", "#ff9ec7"],
	blue: ["#232a4d", "#9db4ff"],
	green: ["#14334a", "#7cc8ff"],
	purple: ["#2c2147", "#c9a7ff"],
	red: ["#3a3526", "#efe6cc"],
	teal: ["#123a36", "#6fd6c4"],
	slate: ["#1e2738", "#8fa3c7"],
};

/** The fields a touch screen sets at 16px. */
const TOUCH_FIELDS = ':is(input:not([type="checkbox"], [type="radio"], [type="range"], [type="color"]), textarea, select)';
/** What a disabled control's roles become (render's disabled block). */
export const DISABLED: [string, string][] = [
	...["text", "text-muted", "placeholder", "on-primary", "on-accent", "on-danger", "on-selected", "accent", "danger", "success-solid"].map((r): [string, string] => [r, "disabled-text"]),
	...["primary", "primary-hover", "accent-solid", "accent-solid-hover", "danger-solid", "danger-solid-hover", "danger-bg", "selected", "input", "fill", "fill-hover", "fill-active", "control"].map((r): [string, string] => [r, "disabled-fill"]),
	...["border-subtle", "border", "border-hover", "border-strong", "border-strong-hover", "danger-border", "selected-edge"].map((r): [string, string] => [r, "disabled-border"]),
];
/** The size scale (px): 2px steps to 40, 4px steps to 56, then the few larger boxes and the layout widths in use. */
const SIZES = [2, 4, 6, 8, 10, 12, 14, 16, 18, 20, 22, 24, 26, 28, 30, 32, 34, 36, 38, 40, 44, 48, 52, 56, 64, 68, 72, 96, 120, 160, 200, 240, 280, 320, 360, 400, 420, 480, 520, 560, 600, 640, 680, 720, 760];
/** The faces' loops and their one gesture: a dot's bounce (and the stagger between three), a glow, a spark, a perk,
 * a blink (every 7.2s; every 6.4s on a face whose turn it is), a drift, a breath, and the wince when a run fails. */
const FACE_MOTION: [string, string][] = [["dot", "1.8s"], ["dot-stagger", "0.3s"], ["glow", "2.2s"], ["spark", "2.6s"], ["perk", "5.4s"], ["blink", "7.2s"], ["blink-fast", "6.4s"], ["drift", "3.8s"], ["breathe", "4s"], ["wince", "0.52s"]];
/** The durations a transition reads: under reduced motion, all but zero. The loops (blink, spin, pulse) are animations, turned off. */
export const REDUCED_DURATIONS = ["fast", "base", "moderate", "slow"];
/** What a touch screen changes: a finger's targets, and 16px fields so iOS doesn't zoom in on focus. Text stays. */
const TOUCH = ["--control-h-sm: 44px;", "--control-h-md: 44px;", "--control-h-lg: 48px;", "--type-input: 400 16px/24px var(--font-sans);"];

function render(): string {
	const lines: string[] = [];
	const out = (s = "") => lines.push(s);
	const rolesFor = (surface: Surface) => {
		for (const r of ROLES) out(`\t${prop(r)}: ${pairCss(valueOf(r, surface, "light"), valueOf(r, surface, "dark"))};`);
	};
	out(`/*
 * PiTerm design system tokens. GENERATED by scripts/design-tokens.ts: edit the script, then run
 * \`node scripts/design-tokens.ts\`. What each token is for: docs/design-system.md.
 *
 * Three tiers. Components read tier 2 (and tier 3 where one exists), never a scale step or a raw value.
 *   1. Scales: --gray-1 … --gray-12 and the hues, each step following the used color-scheme via light-dark().
 *   2. Semantic: --color-*, --font-*, --type-*, --tracking-*, --space-*, --size-*, --icon-size-*, --control-h-*,
 *      --radius-*, --shadow-*, --duration-*, --delay-*, --ease-*, --z-*.
 *   3. Component: --code-token-* (Shiki's syntax colours), --avatar-* (the faces' palette), --face-* (their motion).
 * Surfaces re-declare every --color-* role: .surface-page (the page, again, inside another surface), .surface-nav
 * (the sidebar), .surface-graphite (the dark blocks) and .surface-raised (what floats: menus, dialogs, toasts).
 * The theme is the root's color-scheme. Needs light-dark(): Safari 17.5, Chrome 123, Firefox 120.
 */`);
	out(":root {");
	out("\t/* Tier 1: scales. -lN / -dN are the light and dark values; -N is the one the color-scheme picks. */");
	for (const s of scales) {
		for (let i = 0; i < 12; i++) out(`\t--${s.name}-l${i + 1}: ${s.light[i]};`);
		for (let i = 0; i < 12; i++) out(`\t--${s.name}-d${i + 1}: ${s.dark[i]};`);
		for (let i = 0; i < 12; i++) out(`\t--${s.name}-${i + 1}: light-dark(var(--${s.name}-l${i + 1}), var(--${s.name}-d${i + 1}));`);
	}
	out("\t/* Tier 3: an agent's tile, the faces' palette (ui/common/faces.ts): illustration, the same in both themes. */");
	for (const [name, [tile, ink]] of Object.entries(AVATARS)) out(`\t--avatar-${name}: ${tile};\n\t--avatar-${name}-ink: ${ink};`);
	out("\t/* Tier 3: the faces' motion (style.css .agent-face): an illustration's choreography, not the interface's. */");
	for (const [name, time] of FACE_MOTION) out(`\t--face-${name}: ${time};`);
	out(`
	/* Tier 2: type. Geist for the interface; Martian Mono for what the machine produced (times, amounts, paths,
	   commands, ids, models, code). Weights 400, 500, 600. Line heights on a 2px grid. */
	--font-sans: Geist, ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif;
	--font-mono: "Martian Mono", ui-monospace, "SF Mono", Menlo, monospace;
	--font-emoji: "Apple Color Emoji", "Segoe UI Emoji", "Noto Color Emoji", sans-serif;
	/*
	 * Seven sizes: 11 12 13 14 16 20 28. Roles, largest first (docs/design-system.md §4):
	 *   display   a hero figure or an empty chat's greeting; once per screen at most
	 *   title-1   a page's or dialog's title (the bar's, on every width)
	 *   title-2   a section's heading; the chat bar's agent name
	 *   title-3   a card's or a group's heading inside a section
	 *   label     an item's name: a row, a setting, a field (one line)
	 *   label-sm  an item's name in a dense list: the sidebar, menus, tabs
	 *   label-xs  a pill's, a badge's, a small button's or a table head's words
	 *   body      a paragraph (several lines)
	 *   reading   the chat's messages, notes and documents
	 *   small     a secondary line: a hint, a description
	 *   caption   tertiary: counts, badges, chart axes
	 *   overline  a group label in a rail (with .overline: uppercase, tracked)
	 *   code      code, paths, ids, times and amounts beside 14px text; code-sm beside 12–13px text
	 *   button    a button's or toggle's words
	 *   input     a field's words: 16px on a touch screen, which keeps iOS from zooming in on focus
	 *   figure    a figure the page is about, in mono (Usage's total); figure-sm a figure in a row or card
	 *   badge     a count or state in a pill (unread, a tab's count); with .tabular
	 */
	--type-display: 600 28px/36px var(--font-sans);
	--type-title-1: 600 20px/28px var(--font-sans);
	--type-title-2: 600 16px/24px var(--font-sans);
	--type-title-3: 600 14px/20px var(--font-sans);
	--type-label: 500 14px/20px var(--font-sans);
	--type-label-sm: 500 13px/18px var(--font-sans);
	--type-label-xs: 500 12px/16px var(--font-sans);
	--type-body: 400 14px/22px var(--font-sans);
	--type-reading: 400 16px/26px var(--font-sans);
	--type-small: 400 13px/18px var(--font-sans);
	--type-caption: 400 12px/16px var(--font-sans);
	--type-overline: 600 11px/16px var(--font-sans);
	--type-code: semi-condensed 400 13px/20px var(--font-mono);
	--type-code-sm: semi-condensed 400 12px/16px var(--font-mono);
	--type-button: 500 14px/20px var(--font-sans);
	--type-input: 400 14px/20px var(--font-sans);
	--type-figure: semi-condensed 500 28px/36px var(--font-mono);
	--type-figure-sm: semi-condensed 500 16px/24px var(--font-mono);
	--type-badge: 600 11px/16px var(--font-sans);
	/* The seven sizes alone, for text that inherits the rest of its font (a size on a span inside a label). */
	--font-size-11: 11px;
	--font-size-12: 12px;
	--font-size-13: 13px;
	--font-size-14: 14px;
	--font-size-16: 16px;
	--font-size-20: 20px;
	--font-size-28: 28px;
	/* Glyphs aren't text: an emoji or a letter sized to its tile, a symbol in a control, a miniature preview. */
	--glyph-size-10: 10px;
	--glyph-size-15: 15px;
	--glyph-size-18: 18px;
	--glyph-size-22: 22px;
	--glyph-size-24: 24px;
	--glyph-size-26: 26px;
	--glyph-size-30: 30px;
	--glyph-size-38: 38px;
	--tracking-display: -0.02em;
	--tracking-title: -0.01em;
	--tracking-overline: 0.06em;
	/* A code read out and typed on another device (the pairing code): its characters spaced apart. */
	--tracking-code: 0.08em;

	/* Tier 2: space, on a 4px grid (2 and 6 for the tight gaps between an icon and its words). */
	--space-0-5: 2px;
	--space-1: 4px;
	--space-1-5: 6px;
	--space-2: 8px;
	--space-3: 12px;
	--space-4: 16px;
	--space-5: 20px;
	--space-6: 24px;
	--space-8: 32px;
	--space-10: 40px;
	--space-12: 48px;
	--space-16: 64px;
	/* Control heights: a button in a row, a field or button, a large one. A finger's 44px on a touch screen. */
	--control-h-sm: 32px;
	--control-h-md: 36px;
	--control-h-lg: 44px;
	/* A finger's target, whatever the control: Apple's 44pt. Read where the device is touch (pointer: coarse) or the
	   width is a phone's (640 and 719px rules). It doesn't grow on touch; it is the touch size. */
	--touch-target: 44px;
	--focus-ring-width: 2px;

	/* Tier 2: size, for widths and heights. Named by its px value, as --font-size-* are and as Primer's base sizes
	   are: the scale fixes which sizes exist (2px steps to 40, then 4px to 56, then a few boxes and the layout
	   widths); what a size is for is the rule's. Icons have their own steps. */
${SIZES.map((n) => `\t--size-${n}: ${n}px;`).join("\n")}
	--icon-size-xs: 12px;
	--icon-size-sm: 14px;
	--icon-size-md: 16px;
	--icon-size-lg: 18px;
	--icon-size-xl: 20px;
	--icon-size-2xl: 24px;
	--focus-ring-offset: 2px;

	/* Tier 2: corners. Controls and rows md, the surfaces they sit on lg, sheets xl; pills and dots full. */
	--radius-xs: 4px;
	--radius-sm: 6px;
	--radius-md: 8px;
	--radius-lg: 12px;
	--radius-xl: 16px;
	--radius-full: 999px;

	/* Tier 2: elevation. 1 a card · 2 a hovered control · 3 a menu, popover or approval card · 4 a dialog;
	   control: a raised control on a fill (a thumb, a knob) · up: a bar docked at the foot · highlight: a solid's top. */
	--shadow-1: 0 1px 2px light-dark(rgb(16 18 20 / 0.05), rgb(0 0 0 / 0.3));
	--shadow-2: 0 1px 2px light-dark(rgb(16 18 20 / 0.05), rgb(0 0 0 / 0.3)), 0 3px 8px light-dark(rgb(16 18 20 / 0.09), rgb(0 0 0 / 0.42));
	--shadow-3: 0 4px 16px light-dark(rgb(16 18 20 / 0.08), rgb(0 0 0 / 0.5)), 0 1px 2px light-dark(rgb(16 18 20 / 0.04), rgb(0 0 0 / 0.4));
	--shadow-4: 0 18px 40px light-dark(rgb(16 18 20 / 0.14), rgb(0 0 0 / 0.7)), 0 2px 8px light-dark(rgb(16 18 20 / 0.08), rgb(0 0 0 / 0.55));
	--shadow-control: 0 0 0 1px light-dark(rgb(16 18 20 / 0.08), rgb(255 255 255 / 0.1)), 0 1px 3px light-dark(rgb(16 18 20 / 0.1), rgb(0 0 0 / 0.45));
	--shadow-up: 0 -4px 16px light-dark(rgb(16 18 20 / 0.06), rgb(0 0 0 / 0.32));
	/* A menu that opens upward (the composer's + menu, the @ picker): level 3, cast up. */
	--shadow-3-up: 0 -8px 28px light-dark(rgb(16 18 20 / 0.16), rgb(0 0 0 / 0.5));
	/* A scroll edge: content passes under a bar (the chat's bar, a card's foot). */
	--shadow-edge-down: 0 6px 14px -8px light-dark(rgb(16 18 20 / 0.22), rgb(0 0 0 / 0.5));
	--shadow-edge-up: 0 -6px 10px -6px light-dark(rgb(16 18 20 / 0.18), rgb(0 0 0 / 0.45));
	--shadow-highlight: inset 0 1px 0 rgb(255 255 255 / 0.16);

	/* Tier 2: motion. Material 3's standard curve for what changes in place; decelerate for what arrives (CSS's
	   ease-out); loop for what goes and comes back, a pulse or a blink (CSS's ease-in-out). linear and steps() are
	   mechanical, not a choice of feel, and stay keywords. */
	--ease-standard: cubic-bezier(0.2, 0, 0, 1);
	--ease-emphasized: cubic-bezier(0.16, 1, 0.3, 1);
	--ease-decelerate: cubic-bezier(0, 0, 0.58, 1);
	--ease-loop: cubic-bezier(0.42, 0, 0.58, 1);
	/* A hover or press · a state change · something moving or arriving · a sheet or a drawer. */
	--duration-fast: 120ms;
	--duration-base: 150ms;
	--duration-moderate: 200ms;
	--duration-slow: 240ms;
	/* Loops: a caret's blink, a spinner's turn, a live dot's pulse. */
	--duration-blink: 1.1s;
	--duration-spin: 1.2s;
	--duration-pulse: 1.6s;
	/* How long a wait goes unremarked before the interface says what it is waiting for. */
	--delay-notice: 2s;

	/* Tier 2: layers. */
	--z-raised: 1;
	--z-sticky: 10;
	--z-drawer: 20;
	--z-popover: 30;
	--z-dialog: 40;
	--z-toast: 50;
}
@media (pointer: coarse) {
	:root {
${TOUCH.map((d) => `\t\t${d}`).join("\n")}
	}
}
/*
 * A touch screen: every field is 16px, which keeps iOS Safari from zooming in when it takes focus (!important: it
 * outranks each field's own type token, whatever its size). A one-line field's line grows with it; a textarea keeps
 * its own. A field that should be larger than 16px on a phone has to say so with !important too.
 */
@media (pointer: coarse) {
	${TOUCH_FIELDS} {
		font-size: var(--font-size-16) !important;
	}
	:is(input:not([type="checkbox"], [type="radio"], [type="range"], [type="color"]), select) {
		line-height: 1.25 !important;
	}
}
/* Printing: the light theme, whatever this device chose (doubled :root, to outrank style.css' theme rules). */
@media print {
	:root:root,
	:root:root[data-theme] {
		color-scheme: light;
	}
}
/*
 * Reduced motion: nothing moves. Every transition reads a --duration-* step (the guard holds style.css to it), so the
 * four become all but zero (0.01ms, not 0, so a transitionend still fires); every animation, the loops too, and those
 * of ::before and ::after, is off. A rule that needs a resting state in place of its animation (a skeleton shown at
 * once) says so under its own prefers-reduced-motion block.
 */
@media (prefers-reduced-motion: reduce) {
	:root {
${REDUCED_DURATIONS.map((d) => `\t\t--duration-${d}: 0.01ms;`).join("\n")}
	}
	*,
	*::before,
	*::after {
		animation: none !important;
	}
}
/* The same, on demand: a preview or test of a touch screen on a computer (styleguide/mockup.html's phones). */
[data-pointer="coarse"] {
${TOUCH.map((d) => `\t${d}`).join("\n")}
}
[data-pointer="coarse"] ${TOUCH_FIELDS} {
	font-size: var(--font-size-16) !important;
}`);
	const surfaceBlock = (selector: string, surface: Surface, note: string) => {
		out(`\n/* ${note} */`);
		out(`${selector} {`);
		rolesFor(surface);
		out("\tbackground: var(--color-bg);\n\tcolor: var(--color-text);\n}");
	};
	out("\n/* Tier 2: colour roles (docs/design-system.md §3), and the surfaces that re-declare every one of them. */");
	out(":root {");
	rolesFor("page");
	out("}");
	surfaceBlock(".surface-page", "page", "Back to the page's roles inside another surface (a menu opened from the sidebar).");
	surfaceBlock(".surface-nav", "nav", "The sidebar: warm sand in light, the darkest gray in dark; its accent is ink.");
	surfaceBlock(".surface-graphite", "graphite", "Graphite: a dark block on the page (Today's running block), in both themes.");
	surfaceBlock(".surface-raised", "raised", "What floats: a menu, popover or dialog. In dark, one step up from the page, its fills one step up again.");
	out("\n/*\n * Disabled: a control that can't be used now re-themes its roles, as a surface does, so every kind of control (a button,\n * a field, a switch, a menu row) takes the same look through the roles it already reads: its words faint, its fill\n * and edge the disabled ones. Nothing is dimmed by opacity, so its contrast is the roles' (checked above). It goes on\n * a control, never on a row or a container that holds live controls or words to read. A button that is disabled\n * because it has nothing to open (a heading pinned open, a row with no detail, a state's label) is data-static and\n * keeps its look.\n */");
	out(":is(:disabled, [aria-disabled=\"true\"]):not([data-static]) {");
	for (const [from, to] of DISABLED) out(`\t--color-${from}: var(--color-${to});`);
	out("}");
	out("\n/* A sheet fills a phone's screen: there it is the page, not something floating on it (raised from 720px). */");
	out("@media (max-width: 719px) {");
	out("\t.sheet.surface-raised {");
	for (const r of ROLES) out(`\t\t${prop(r)}: ${pairCss(valueOf(r, "page", "light"), valueOf(r, "page", "dark"))};`);
	out("\t\tbackground: var(--color-bg);\n\t}\n}");
	out(`/* A group label in a rail (Files' folders, the sidebar's groups): the one uppercase style. */
.overline {
	font: var(--type-overline);
	letter-spacing: var(--tracking-overline);
	text-transform: uppercase;
	color: var(--color-text-muted);
}
/* Figures that line up (the font shorthand resets font-variant-numeric). */
.tabular {
	font-variant-numeric: tabular-nums;
}`);
	return lines.join("\n") + "\n";
}

export function generate() {
	const checks = allChecks().map((c) => ({ ...c, ratio: contrast(c.fg, c.bg) }));
	return { css: render(), scales, checks, failed: checks.filter((c) => c.ratio < c.min) };
}

// ---------------------------------------------------------------- command line

const SELF = fileURLToPath(import.meta.url);
const TARGET = resolve(dirname(SELF), "../public/app/tokens.css");
if (process.argv[1] && resolve(process.argv[1]) === SELF) {
	const { css: text, checks, failed } = generate();
	const line = (c: (typeof checks)[number]) =>
		`${c.ratio >= c.min ? "ok  " : "FAIL"} ${c.ratio.toFixed(2).padStart(5)}:1 (min ${c.min})  ${c.what}  ${c.fg} on ${c.bg}`;
	if (process.argv.includes("--check")) {
		let current = "";
		try {
			current = readFileSync(TARGET, "utf8");
		} catch {}
		if (current !== text) {
			console.error("public/app/tokens.css is stale: run node scripts/design-tokens.ts");
			process.exit(1);
		}
	} else {
		for (const s of scales) console.log(`${s.name.padEnd(7)} light ${s.light.join(" ")}\n${"".padEnd(7)} dark  ${s.dark.join(" ")}`);
		if (process.argv.includes("--verbose")) console.log("\n" + checks.map(line).join("\n"));
	}
	if (failed.length) {
		console.error(`\n${failed.map(line).join("\n")}\n${failed.length} of ${checks.length} contrast checks failed; tokens.css not written`);
		process.exit(1);
	}
	if (!process.argv.includes("--check")) {
		writeFileSync(TARGET, text);
		console.log(`\n${checks.length} contrast checks passed; wrote public/app/tokens.css`);
	}
}
