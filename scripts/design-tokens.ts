/**
 * Generates public/app/tokens.css: PiTerm's colour scales and the design system's tokens (docs/design-system.md).
 *
 * Each colour family is a 12-step scale (Radix Colors' model: 1–2 backgrounds, 3–5 component fills, 6–8 borders,
 * 9–10 solid fills, 11–12 text). A scale starts from a Radix reference scale's lightness/chroma curve in OKLCH, takes
 * PiTerm's hue, and is bent through "pins": the colours PiTerm already uses (ink #101214, brand #2456d6, …), so the
 * system keeps the app's look. Between pins the offset is interpolated; at an unpinned end it fades to the reference.
 *
 *   node scripts/design-tokens.ts          write public/app/tokens.css and print the contrast report
 *   node scripts/design-tokens.ts --check  fail if tokens.css is stale or a required contrast fails
 *
 * Reference curves: Radix Colors 3.0.0 (MIT License, Copyright (c) 2021 Radix), https://www.radix-ui.com/colors.
 */
import { readFileSync, writeFileSync } from "node:fs";

type Hex = string;
type Scale = Hex[]; // 12 steps, index 0 = step 1
type Pins = Partial<Record<number, Hex>>;

// ---------------------------------------------------------------- colour maths (sRGB <-> OKLCH)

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
function contrast(a: Hex, b: Hex): number {
	const lum = (hex: Hex) => {
		const [r, g, b2] = hexToRgb(hex).map(toLinear);
		return 0.2126 * r + 0.7152 * g + 0.0722 * b2;
	};
	const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p);
	return (x + 0.05) / (y + 0.05);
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
 * The pins are the colours PiTerm has shipped (style.css before the design system), at the step whose job they do.
 * Gray: the page canvas, a control fill, ink, muted text and the 3:1 control edge. Blue: brand. Green: live. Red:
 * danger. Amber: your turn. Violet: a merged PR. Sand: the warm sidebar.
 */
const FAMILIES: { name: string; ref: keyof typeof RADIX; light: Pins; dark: Pins }[] = [
	{
		name: "gray",
		ref: "slate",
		light: { 2: "#f5f6f8", 4: "#e9ebee", 6: "#d5dae2", 9: "#868d96", 11: "#5c626b", 12: "#101214" },
		dark: { 1: "#0d0e10", 2: "#121315", 3: "#1c1e21", 4: "#26292d", 9: "#6f7680", 10: "#7f8691", 11: "#a0a6af", 12: "#f1f2f3" },
	},
	{
		name: "sand",
		ref: "sand",
		light: { 2: "#faf9f7", 5: "#ebe8e0", 9: "#9b978e", 11: "#67645e", 12: "#1e1d1b" },
		dark: { 12: "#eeeeec" },
	},
	{ name: "blue", ref: "indigo", light: { 9: "#2456d6" }, dark: { 9: "#2456d6", 11: "#7fa8ff" } },
	{ name: "green", ref: "grass", light: { 9: "#17a34a", 11: "#0e7a3a" }, dark: { 9: "#17a34a", 11: "#3ddc84" } },
	{ name: "red", ref: "red", light: { 9: "#c4281c", 10: "#a82216" }, dark: { 9: "#c4281c", 11: "#ff6b5e" } },
	{ name: "amber", ref: "amber", light: { 9: "#f5a524", 11: "#b45309" }, dark: { 9: "#f5a524" } },
	{ name: "violet", ref: "violet", light: { 9: "#6e48c4", 11: "#5b37b7" }, dark: { 9: "#6e48c4", 11: "#c4a2f5" } },
];

const hueDiff = (a: number, b: number) => ((a - b + 540) % 360) - 180;

/** One scale: the reference curve bent through the pins. */
function build(ref: Scale, pins: Pins): Scale {
	const refL = ref.map(oklch);
	const pinned = Object.entries(pins).map(([k, v]) => ({ i: Number(k) - 1, c: oklch(v!) }));
	// A global hue turn and chroma ratio, from the pin nearest the solid step 9.
	const main = [...pinned].sort((a, b) => Math.abs(a.i - 8) - Math.abs(b.i - 8))[0];
	const chromatic = refL[main.i][1] > 0.03;
	const turn = chromatic ? hueDiff(main.c[2], refL[main.i][2]) : 0;
	const ratio = chromatic ? main.c[1] / refL[main.i][1] : 1;
	const base = refL.map(([L, C, H]) => [L, C * ratio, (H + turn + 360) % 360]);
	// Residual offsets at each pin; zero at an unpinned end; linear between.
	const anchors = pinned.map(({ i, c }) => ({
		i,
		dL: c[0] - base[i][0],
		dC: c[1] - base[i][1],
		dH: chromatic ? hueDiff(c[2], base[i][2]) : 0,
	}));
	if (!anchors.some((a) => a.i === 0)) anchors.push({ i: 0, dL: 0, dC: 0, dH: 0 });
	if (!anchors.some((a) => a.i === 11)) anchors.push({ i: 11, dL: 0, dC: 0, dH: 0 });
	anchors.sort((a, b) => a.i - b.i);
	return base.map(([L, C, H], i) => {
		const hi = anchors.findIndex((a) => a.i >= i);
		const b = anchors[hi];
		const a = anchors[Math.max(0, hi - 1)];
		const t = b.i === a.i ? 0 : (i - a.i) / (b.i - a.i);
		const mix = (k: "dL" | "dC" | "dH") => a[k] + (b[k] - a[k]) * t;
		const exact = pins[i + 1];
		if (exact) return exact.toLowerCase();
		const C2 = Math.max(0, C + mix("dC"));
		// For a near-grey, keep the reference hue (the sign of a tiny chroma's hue is noise).
		const H2 = chromatic || C2 > 0.02 ? H + mix("dH") : H;
		return oklchToHex([L + mix("dL"), C2, H2]);
	});
}

const scales = FAMILIES.map((f) => ({
	name: f.name,
	light: build(RADIX[f.ref].light, f.light),
	dark: build(RADIX[f.ref].dark, f.dark),
}));
const S = Object.fromEntries(scales.map((s) => [s.name, s]));

// ---------------------------------------------------------------- contrast checks (WCAG 2)

type Check = { what: string; fg: Hex; bg: Hex; min: number };
const checks: Check[] = [];
for (const theme of ["light", "dark"] as const) {
	const g = S.gray[theme];
	const page = theme === "light" ? "#ffffff" : g[1];
	checks.push(
		{ what: `${theme} text (gray-12) on page`, fg: g[11], bg: page, min: 7 },
		{ what: `${theme} muted (gray-11) on page`, fg: g[10], bg: page, min: 4.5 },
		{ what: `${theme} muted (gray-11) on fill (gray-3)`, fg: g[10], bg: g[2], min: 4.5 },
		{ what: `${theme} muted (gray-11) on canvas (gray-${theme === "light" ? 2 : 1})`, fg: g[10], bg: theme === "light" ? g[1] : g[0], min: 4.5 },
		{ what: `${theme} control edge (gray-9) on page`, fg: g[8], bg: page, min: 3 },
	);
	for (const hue of ["blue", "green", "red", "violet"]) {
		const s = S[hue][theme];
		checks.push(
			{ what: `${theme} ${hue}-11 text on page`, fg: s[10], bg: page, min: 4.5 },
			{ what: `${theme} ${hue}-11 text on ${hue}-3`, fg: s[10], bg: s[2], min: 4.5 },
			{ what: `${theme} white on ${hue}-9`, fg: "#ffffff", bg: s[8], min: hue === "green" ? 3 : 4.5 },
		);
	}
	checks.push({ what: `${theme} on-warning on amber-9`, fg: theme === "light" ? S.amber.light[11] : S.amber.dark[0], bg: S.amber[theme][8], min: 4.5 });
	checks.push({ what: `${theme} amber-11 text on page`, fg: S.amber[theme][10], bg: page, min: 4.5 });
	checks.push({ what: `${theme} amber-9 mark on graphite`, fg: S.amber[theme][8], bg: theme === "light" ? "#17181a" : g[0], min: 3 });
}
const sl = S.sand.light;
checks.push(
	{ what: "sidebar text (sand-12) on sand-2", fg: sl[11], bg: sl[1], min: 7 },
	{ what: "sidebar muted (sand-11) on sand-2", fg: sl[10], bg: sl[1], min: 4.5 },
	{ what: "sidebar muted (sand-11) on sand-5 (picked row)", fg: sl[10], bg: sl[4], min: 4.5 },
);

// ---------------------------------------------------------------- tokens.css

const pair = (name: string, step: number) => `light-dark(var(--${name}-l${step}), var(--${name}-d${step}))`;
const lines: string[] = [];
const out = (s = "") => lines.push(s);

out(`/*
 * PiTerm design system tokens. GENERATED by scripts/design-tokens.ts: edit the script, then run
 * \`node scripts/design-tokens.ts\`. What each token is for: docs/design-system.md.
 *
 * Three tiers. Components read tier 2 (and tier 3 where one exists), never a scale step or a raw value.
 *   1. Scales: --gray-1 … --gray-12 and the hues, each step following the page's color-scheme via light-dark().
 *   2. Semantic: --color-*, --type-*, --space-*, --radius-*, --shadow-*, --duration-*, --ease-*.
 *   3. Component: --nav-* (the sidebar), --graphite-* (a surface that re-themes what sits on it).
 * The theme is the root's color-scheme: "light dark" follows the system; [data-theme] picks one.
 */`);
out(":root {");
out("\t/* Tier 1: scales. -lN / -dN are the light and dark values; -N is the one the color-scheme picks. */");
for (const s of scales) {
	for (let i = 0; i < 12; i++) out(`\t--${s.name}-l${i + 1}: ${s.light[i]};`);
	for (let i = 0; i < 12; i++) out(`\t--${s.name}-d${i + 1}: ${s.dark[i]};`);
	for (let i = 0; i < 12; i++) out(`\t--${s.name}-${i + 1}: ${pair(s.name, i + 1)};`);
}
out(`
	/* Tier 2: colour roles. */
	/* Grounds: the chat's page, the pages' canvas (cards sit on it), a card, what floats (menus, dialogs). */
	--color-bg: light-dark(#ffffff, var(--gray-d2));
	--color-canvas: light-dark(var(--gray-l2), var(--gray-d1));
	--color-surface: light-dark(#ffffff, var(--gray-d2));
	--color-raised: light-dark(#ffffff, var(--gray-d3));
	/* A component's own fill (a pill, the user's bubble, code, tool output), hovered, pressed or picked. */
	--color-fill: var(--gray-3);
	--color-fill-hover: var(--gray-4);
	--color-fill-active: var(--gray-5);
	/* Ink-tinted overlays for hover and press on any ground, including the sidebar's (they mix the local text). */
	--color-tint-hover: color-mix(in srgb, currentColor 7%, transparent);
	--color-tint-active: color-mix(in srgb, currentColor 12%, transparent);

	/* Words: the content, what explains it, and what is disabled or decorative (not for text that must be read). */
	--color-text: var(--gray-12);
	--color-text-muted: var(--gray-11);
	--color-text-faint: var(--gray-9);

	/* Lines: a divider or a card's edge; a pill's or tab track's; a control's edge (3:1 on the page); hovered. */
	--color-border-subtle: var(--gray-5);
	--color-border: var(--gray-6);
	--color-border-strong: var(--gray-9);
	--color-border-hover: var(--gray-10);

	/* Ink actions: the primary button, focus ring, the picked segment/row/chip. */
	--color-primary: var(--gray-12);
	--color-primary-hover: color-mix(in oklab, var(--gray-12) 86%, var(--color-bg));
	--color-on-primary: light-dark(#ffffff, var(--gray-d1));
	--color-focus: var(--gray-12);
	--color-selected: light-dark(var(--gray-l12), var(--gray-d8));
	--color-on-selected: light-dark(#ffffff, #ffffff);
	--color-scrim: light-dark(rgb(0 0 0 / 0.45), rgb(0 0 0 / 0.7));

	/*
	 * Meaning. Each hue is one job, nothing else (style.css' header): accent = Send, links, checked switches;
	 * success = working / live / passed / added; danger = failed / destructive / removed; warning = your turn;
	 * merged = a merged pull request. Each has: words/icons, a solid fill and its hover, what sits on the fill, a
	 * tinted background and its border.
	 */`);
const roles: [string, string, string][] = [
	["accent", "blue", "#ffffff"],
	["success", "green", "#ffffff"],
	["danger", "red", "#ffffff"],
	["warning", "amber", "on-amber"],
	["merged", "violet", "#ffffff"],
];
for (const [role, hue, on] of roles) {
	out(`\t--color-${role}: var(--${hue}-11);`);
	out(`\t--color-${role}-solid: var(--${hue}-9);`);
	out(`\t--color-${role}-solid-hover: var(--${hue}-10);`);
	out(`\t--color-on-${role}: ${on.startsWith("#") ? on : "light-dark(var(--amber-l12), var(--amber-d1))"};`);
	out(`\t--color-${role}-bg: var(--${hue}-3);`);
	out(`\t--color-${role}-border: var(--${hue}-6);`);
}
out(`	/* A thin mark that must reach 3:1 (a check's waiting ring, a status dot): the solid, darker for amber on white. */
	--color-warning-mark: light-dark(var(--amber-l11), var(--amber-d9));
	--color-success-mark: var(--green-9);

	/* Tier 2: type. One family for the interface, one for what the machine produced. */
	--font-sans: Geist, ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif;
	--font-mono: "Martian Mono", ui-monospace, "SF Mono", Menlo, monospace;
	--font-emoji: "Apple Color Emoji", "Segoe UI Emoji", "Noto Color Emoji", sans-serif;
	/*
	 * Seven sizes (11 12 13 14 16 20 28) on a 4px line grid. Roles, largest first:
	 *   display   a hero figure or an empty chat's greeting; once per screen at most
	 *   title-1   a page's or dialog's title
	 *   title-2   a section's heading
	 *   title-3   a card's or small group's heading; a heading in a dense column
	 *   label     an item's name: a row, a setting, a nav entry (one line)
	 *   label-sm  an item's name in a dense list: the sidebar, menus, tabs
	 *   body      a paragraph (several lines)
	 *   reading   the chat's messages, notes and documents
	 *   small     a secondary line: a hint, a description, metadata
	 *   caption   tertiary: times, counts, badges, chart axes
	 *   overline  a group label in a rail where no heading fits (uppercase; use .overline)
	 *   code      inline code, paths and ids beside 14px text;  code-sm beside 12–13px text
	 *   button    a button's or a toggle's words
	 */
	--type-display: 600 28px/36px var(--font-sans);
	--type-title-1: 600 20px/28px var(--font-sans);
	--type-title-2: 600 16px/24px var(--font-sans);
	--type-title-3: 600 14px/20px var(--font-sans);
	--type-label: 500 14px/20px var(--font-sans);
	--type-label-sm: 500 13px/18px var(--font-sans);
	--type-body: 400 14px/22px var(--font-sans);
	--type-reading: 400 16px/26px var(--font-sans);
	--type-small: 400 13px/18px var(--font-sans);
	--type-caption: 400 12px/16px var(--font-sans);
	--type-overline: 600 11px/16px var(--font-sans);
	--type-code: semi-condensed 400 13px/20px var(--font-mono);
	--type-code-sm: semi-condensed 400 12px/16px var(--font-mono);
	--type-button: 500 14px/20px var(--font-sans);
	--tracking-display: -0.02em;
	--tracking-title: -0.01em;
	--tracking-overline: 0.06em;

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
	/* A control's height: 36px with a mouse, a finger's 44px on a touch screen (set below). */
	--control-h-sm: 28px;
	--control-h-md: 36px;
	--control-h-lg: 44px;

	/* Tier 2: corners. Controls and rows take md, the surfaces they sit on lg, sheets xl; pills and dots full. */
	--radius-xs: 4px;
	--radius-sm: 6px;
	--radius-md: 8px;
	--radius-lg: 12px;
	--radius-xl: 16px;
	--radius-full: 999px;

	/* Tier 2: elevation. 1 a card; 2 a raised control or a hovered card; 3 a menu or popover; 4 a dialog. */
	--shadow-1: 0 1px 2px light-dark(rgb(16 18 20 / 0.05), rgb(0 0 0 / 0.3));
	--shadow-2: 0 1px 2px light-dark(rgb(16 18 20 / 0.06), rgb(0 0 0 / 0.3)), 0 3px 8px light-dark(rgb(16 18 20 / 0.08), rgb(0 0 0 / 0.4));
	--shadow-3: 0 4px 16px light-dark(rgb(16 18 20 / 0.1), rgb(0 0 0 / 0.5)), 0 1px 3px light-dark(rgb(16 18 20 / 0.06), rgb(0 0 0 / 0.4));
	--shadow-4: 0 18px 40px light-dark(rgb(16 18 20 / 0.16), rgb(0 0 0 / 0.7)), 0 2px 8px light-dark(rgb(16 18 20 / 0.08), rgb(0 0 0 / 0.55));

	/* Tier 2: motion. Material 3's standard curve, which style.css already uses most. */
	--ease-standard: cubic-bezier(0.2, 0, 0, 1);
	--ease-emphasized: cubic-bezier(0.16, 1, 0.3, 1);
	--duration-fast: 120ms;
	--duration-base: 150ms;
	--duration-slow: 240ms;

	/* Tier 3: graphite, the dark block on a page (Today's running block, an approval card's header). */
	--graphite-bg: light-dark(#17181a, var(--gray-d4));
	--graphite-text: light-dark(#eceded, var(--gray-d12));
	--graphite-muted: light-dark(#a3a9b2, var(--gray-d11));
	--graphite-edge: light-dark(transparent, var(--gray-d7));

	/* Tier 3: the sidebar, warm alabaster in light and the darkest graphite in dark. */
	--nav-bg: light-dark(var(--sand-l2), var(--gray-d1));
	--nav-text: light-dark(var(--sand-l12), var(--gray-d12));
	--nav-text-muted: light-dark(var(--sand-l11), var(--gray-d11));
	--nav-border: light-dark(var(--sand-l4), var(--gray-d4));
	--nav-hover: light-dark(var(--sand-l3), var(--gray-d3));
	--nav-selected: light-dark(var(--sand-l5), var(--gray-d4));
	--nav-icon: light-dark(var(--sand-l11), var(--gray-d11));
}
@media (pointer: coarse) {
	:root {
		/* A finger's targets, and a step up for the words a thumb reads at arm's length. */
		--control-h-md: 44px;
		--type-label: 500 15px/22px var(--font-sans);
		--type-body: 400 15px/24px var(--font-sans);
	}
}
/* A group label in a rail (Files' folders, the sidebar's groups): the one uppercase style. */
.overline {
	font: var(--type-overline);
	letter-spacing: var(--tracking-overline);
	text-transform: uppercase;
	color: var(--color-text-muted);
}`);
const css = lines.join("\n") + "\n";

// ---------------------------------------------------------------- report

const failed = checks.filter((c) => contrast(c.fg, c.bg) < c.min);
const report = checks.map((c) => {
	const r = contrast(c.fg, c.bg);
	return `${r >= c.min ? "ok  " : "FAIL"} ${r.toFixed(2).padStart(5)}:1 (min ${c.min})  ${c.what}  ${c.fg} on ${c.bg}`;
});
const target = new URL("../public/app/tokens.css", import.meta.url);
if (process.argv.includes("--check")) {
	let current = "";
	try {
		current = readFileSync(target, "utf8");
	} catch {}
	if (current !== css) {
		console.error("public/app/tokens.css is stale: run node scripts/design-tokens.ts");
		process.exit(1);
	}
} else {
	writeFileSync(target, css);
	for (const s of scales) console.log(`${s.name.padEnd(7)} light ${s.light.join(" ")}\n${"".padEnd(7)} dark  ${s.dark.join(" ")}`);
	console.log("\n" + report.join("\n"));
	if (process.argv.includes("--json")) console.log(JSON.stringify(Object.fromEntries(scales.map((s) => [s.name, { light: s.light, dark: s.dark }]))));
}
if (failed.length) {
	console.error(`\n${failed.length} contrast check(s) failed`);
	process.exit(1);
}
