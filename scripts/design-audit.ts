// Design audit of public/: colours, font sizes, font families and type tokens; --check is the design system's guard.
// Run: node scripts/design-audit.ts [--json | --check]
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const root = new URL("../public/", import.meta.url).pathname;
const files: string[] = [];
(function walk(dir: string) {
	for (const name of readdirSync(dir)) {
		const p = join(dir, name);
		if (statSync(p).isDirectory()) walk(p);
		else if (/\.(css|tsx?|js|html)$/.test(name)) files.push(p);
	}
})(root);

const css = readFileSync(join(root, "app/style.css"), "utf8");
const lines = css.split("\n");

// Mark lines that sit inside a :root / theme token block, so token definitions are told apart from ad-hoc use.
const inToken = new Array(lines.length).fill(false);
{
	let depth = 0;
	let tokenDepth = -1;
	lines.forEach((line, i) => {
		const opens = (line.match(/{/g) || []).length;
		const closes = (line.match(/}/g) || []).length;
		if (tokenDepth < 0 && /^\s*:root[^{]*{/.test(line) && !/\s\.|\s[a-z]/.test(line.replace(/:root[^{]*/, ""))) {
			if (!/:root\[data-code-wrap\]/.test(line)) tokenDepth = depth;
		}
		if (tokenDepth >= 0) inToken[i] = true;
		depth += opens - closes;
		if (tokenDepth >= 0 && depth <= tokenDepth) tokenDepth = -1;
	});
}

const colorRe = /#[0-9a-fA-F]{3,8}\b|\b(?:rgba?|hsla?|oklch|oklab|lab|lch)\([^)]*\)/g;
const named = /(?<![-\w])(white|black|red|green|blue|gray|grey|orange|yellow|purple|pink|silver|navy|teal|crimson|gold)(?![-\w])/g;

const norm = (c: string) => {
	c = c.toLowerCase().replace(/\s+/g, " ").trim();
	const m = /^#([0-9a-f])([0-9a-f])([0-9a-f])$/.exec(c);
	return m ? `#${m[1]}${m[1]}${m[2]}${m[2]}${m[3]}${m[3]}` : c;
};

const tokenColors = new Map<string, number>();
const adhocColors = new Map<string, { n: number; at: number[] }>();
let colorMixCount = 0;
const colorMixForms = new Map<string, number>();
lines.forEach((line, i) => {
	if (/^\s*(\/\*|\*)/.test(line)) return;
	for (const m of line.match(colorRe) || []) {
		const c = norm(m);
		if (inToken[i]) tokenColors.set(c, (tokenColors.get(c) || 0) + 1);
		else {
			const e = adhocColors.get(c) || { n: 0, at: [] };
			e.n++;
			e.at.push(i + 1);
			adhocColors.set(c, e);
		}
	}
	for (const m of line.matchAll(/color-mix\([^;]*/g)) {
		colorMixCount++;
		const key = m[0].replace(/\d+(\.\d+)?%/g, "N%").replace(/\s+/g, " ").slice(0, 70);
		colorMixForms.set(key, (colorMixForms.get(key) || 0) + 1);
	}
});

// Named colours in property values (not in selectors/comments).
const namedColors = new Map<string, number>();
lines.forEach((line) => {
	if (!/:\s/.test(line) || /^\s*(\/\*|\*)/.test(line) || /{\s*$/.test(line)) return;
	const val = line.split(":").slice(1).join(":");
	for (const m of val.match(named) || []) namedColors.set(m, (namedColors.get(m) || 0) + 1);
});

// Variables: defined vs used.
const defined = new Set([...css.matchAll(/(--[\w-]+)\s*:/g)].map((m) => m[1]));
const used = new Map<string, number>();
for (const f of files) {
	const src = readFileSync(f, "utf8");
	for (const m of src.matchAll(/var\((--[\w-]+)/g)) used.set(m[1], (used.get(m[1]) || 0) + 1);
}
const undefinedUsed = [...used.keys()].filter((v) => !defined.has(v));
const definedUnused = [...defined].filter((v) => !used.has(v));

// Typography.
const sizes = new Map<string, number>();
const shorthand = new Map<string, number>();
const typeTokens = new Map<string, number>();
const weights = new Map<string, number>();
const lineHeights = new Map<string, number>();
const families = new Map<string, number>();
lines.forEach((line, i) => {
	if (/^\s*(\/\*|\*)/.test(line)) return;
	let m;
	if ((m = /^\s*font-size:\s*([^;]+);/.exec(line))) sizes.set(m[1].trim(), (sizes.get(m[1].trim()) || 0) + 1);
	if ((m = /^\s*font-weight:\s*([^;]+);/.exec(line))) weights.set(m[1].trim(), (weights.get(m[1].trim()) || 0) + 1);
	if ((m = /^\s*line-height:\s*([^;]+);/.exec(line))) lineHeights.set(m[1].trim(), (lineHeights.get(m[1].trim()) || 0) + 1);
	if ((m = /^\s*font-family:\s*([^;]+);/.exec(line))) families.set(m[1].trim(), (families.get(m[1].trim()) || 0) + 1);
	if ((m = /^\s*font:\s*([^;]+);/.exec(line))) {
		const v = m[1].trim();
		if (/^var\(--type-/.test(v)) typeTokens.set(v, (typeTokens.get(v) || 0) + 1);
		else if (/^inherit$/.test(v)) shorthand.set("inherit", (shorthand.get("inherit") || 0) + 1);
		else {
			const s = /(\d+(?:\.\d+)?(?:px|rem|em))(?:\/([\d.]+\w*))?/.exec(v);
			const w = /^(?:semi-condensed\s+|condensed\s+|italic\s+)*(\d{3}|normal|bold)\b/.exec(v);
			const fam = /var\((--body|--mono|--reading)\)|system-ui|monospace|inherit$/.exec(v);
			if (s) sizes.set(s[1], (sizes.get(s[1]) || 0) + 1);
			if (s?.[2]) lineHeights.set(s[2], (lineHeights.get(s[2]) || 0) + 1);
			if (w) weights.set(w[1], (weights.get(w[1]) || 0) + 1);
			if (fam) families.set(fam[0], (families.get(fam[0]) || 0) + 1);
			const key = `${w?.[1] ?? "?"} ${s?.[1] ?? "?"}${s?.[2] ? "/" + s[2] : ""} ${fam?.[0] ?? "?"}`;
			shorthand.set(key, (shorthand.get(key) || 0) + 1);
		}
	}
});

// Inline styles / colours in TSX/TS.
const tsxColors: { file: string; line: number; text: string }[] = [];
const tsxStyle: { file: string; line: number; text: string }[] = [];
for (const f of files) {
	if (f.endsWith(".css")) continue;
	const src = readFileSync(f, "utf8").split("\n");
	src.forEach((l, i) => {
		if (/^\s*(\/\/|\*|\/\*)/.test(l)) return;
		if (/#[0-9a-fA-F]{6}\b|#[0-9a-fA-F]{3}\b(?![\w-])|rgba?\(/.test(l) && !/href=|#[0-9]+\b(?!.*[a-f])/.test(l))
			tsxColors.push({ file: relative(root, f), line: i + 1, text: l.trim().slice(0, 140) });
		if (/style=\{\{/.test(l)) tsxStyle.push({ file: relative(root, f), line: i + 1, text: l.trim().slice(0, 140) });
	});
}

const sort = <T>(m: Map<string, T>, by: (v: T) => number) => [...m].sort((a, b) => by(b[1]) - by(a[1]));
const out = {
	tokenColors: sort(tokenColors, (n) => n),
	adhocColors: sort(adhocColors, (e) => e.n).map(([c, e]) => [c, e.n, e.at.slice(0, 6)]),
	namedColors: [...namedColors],
	colorMixCount,
	colorMixForms: sort(colorMixForms, (n) => n).slice(0, 25),
	vars: { defined: defined.size, used: used.size, undefinedUsed, definedUnused },
	sizes: sort(sizes, (n) => n),
	weights: sort(weights, (n) => n),
	lineHeights: sort(lineHeights, (n) => n),
	families: sort(families, (n) => n),
	typeTokens: sort(typeTokens, (n) => n),
	shorthand: sort(shorthand, (n) => n),
	tsxColors,
	tsxStyle,
};
if (process.argv.includes("--check")) {
	/*
	 * The design system's guard (docs/design-system.md §7): style.css draws only with tokens. A colour (hex, rgb(),
	 * hsl()) or a raw font size outside public/app/tokens.css fails, except a mask's alpha (#000 in a gradient that
	 * only sets how much shows) and what ALLOWED names: content that isn't interface. Illustrations in TS (faces.ts)
	 * are not checked.
	 */
	const ALLOWED = [
		/\.files-media-video \{[^}]*background: #000;/, // a video's letterbox: black, as every player's
		/\.viewer-body iframe \{[^}]*background: #fff;/, // a hosted page's own default ground
	];
	const allowed = new Set<number>();
	for (const re of ALLOWED) {
		const m = re.exec(css);
		if (m) {
			const at = css.slice(0, m.index + m[0].length).split("\n").length - 1;
			allowed.add(at);
		}
	}
	const problems: string[] = [];
	lines.forEach((line, i) => {
		if (/^\s*(\/\*|\*)/.test(line) || allowed.has(i)) return;
		if (/mask-image:/.test(line)) return;
		if (/#[0-9a-fA-F]{3,8}\b|\b(?:rgba?|hsla?)\(/.test(line)) problems.push(`style.css:${i + 1} colour outside tokens: ${line.trim()}`);
		// An em size is relative to the text it sits in (inline code, a heading in a reply): allowed.
		if (/^\s*font-size:\s*[\d.]+px/.test(line) || /^\s*font:\s*[^;]*\d+(?:\.\d+)?px/.test(line))
			problems.push(`style.css:${i + 1} raw font size: ${line.trim()}`);
	});
	if (problems.length) {
		console.error(problems.join("\n") + `\n${problems.length} value(s) bypass the design system's tokens`);
		process.exit(1);
	}
	console.log("style.css draws only with the design system's tokens");
} else if (process.argv.includes("--json")) console.log(JSON.stringify(out, null, 1));
else {
	console.log("token colours (distinct):", out.tokenColors.length);
	console.log("ad-hoc colours outside token blocks (distinct):", out.adhocColors.length,
		"uses:", out.adhocColors.reduce((a, c) => a + (c[1] as number), 0));
	console.log("color-mix() uses:", colorMixCount);
	console.log("vars defined:", defined.size, "used:", used.size);
	console.log("font-size values (distinct):", sizes.size);
	console.log("type token uses:", [...typeTokens.values()].reduce((a, b) => a + b, 0),
		"raw font shorthands:", [...shorthand.values()].reduce((a, b) => a + b, 0));
}
