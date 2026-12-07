/**
 * Folds a selector's later definitions into its first, in the same context, where that can't change what wins: a
 * declaration moves up only if no rule between the two (in any context) could tie with it: one of the same
 * specificity and importance that declares its shorthand family (or the same custom property, or `all`). A rule of
 * another specificity wins or loses whatever the order, so it doesn't block. What can't move stays where it is.
 * Comments: a declaration's own (inside the rule) move with it. One above a rule that goes, folded or wholly dead,
 * stays where it is, since a section's banner sits there too: the run lists them, for a person to move or delete.
 * Run once by hand, then checked by screenshots (scripts/visual.ts and visual-routes.ts):
 *
 *   node scripts/css-merge.ts <file.css>...    rewrites the files, as one stylesheet in the order given (the parts:
 *                                              public/app/style/*.css), each keeping its own rules; prints what it
 *                                              moved and what it left
 *
 * Not for nested CSS: a rule inside another rule (not an at-rule) stops it. @keyframes are left alone (a later block of
 * the same name replaces the earlier whole). It trusts every value to be one the browser reads: a later declaration
 * the browser drops (a typo) still counts as overriding the earlier.
 */
import { readFileSync, writeFileSync } from "node:fs";

type Rule = { prelude: string; context: string; open: number; close: number; start: number; selStart: number };
type Decl = { text: string; prop: string };

/**
 * A property's family: the declarations that can set the same thing (padding and padding-left, font and line-height,
 * width and inline-size).
 */
export function family(prop: string): string {
	if (prop.startsWith("--")) return prop;
	if (/^(?:top|right|bottom|left|inset(?:-.*)?)$/.test(prop)) return "inset";
	if (/^(?:row-gap|column-gap|gap|grid-gap|grid-row-gap|grid-column-gap)$/.test(prop)) return "gap";
	if (/^(?:align|justify|place)-/.test(prop)) return "place";
	if (/^(?:line-height|letter-spacing|font(?:-.*)?)$/.test(prop)) return "font";
	const size = /^(min-|max-)?(width|height|inline-size|block-size)$/.exec(prop);
	if (size) return `${size[1] ?? ""}${size[2] === "width" || size[2] === "inline-size" ? "inline" : "block"}`;
	if (prop === "aspect-ratio") return prop;
	if (prop === "white-space" || prop.startsWith("text-wrap") || prop === "white-space-collapse") return "white-space";
	if (prop === "overflow-wrap" || prop === "word-wrap") return "overflow-wrap";
	return prop.replace(/^-webkit-|^-moz-/, "").split("-")[0]!;
}

/** The text with its comments blanked to spaces, and (when `strings`) its strings to x's: offsets stay the same. */
function mask(css: string, strings = true): string {
	return css.replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\/\*[\s\S]*?\*\//g, (m) => (m.startsWith("/*") ? m.replace(/[^\n]/g, " ") : strings ? m.replace(/[^\n]/g, "x") : m));
}

function leafRules(css: string): Rule[] {
	const m = mask(css);
	// Preludes from the text with its comments blanked but its strings kept: [data-tone="working"] and
	// [data-tone="stopped"] mask to the same length and must stay apart.
	const text = mask(css, false);
	const out: Rule[] = [];
	const stack: { prelude: string; open: number; start: number }[] = [];
	let start = 0;
	let depth = 0;
	for (let i = 0; i < m.length; i++) {
		const c = m[i];
		if (c === "(") depth++;
		else if (c === ")") depth--;
		else if (depth === 0 && c === "{") {
			stack.push({ prelude: text.slice(start, i).trim().replace(/\s+/g, " "), open: i, start });
			start = i + 1;
		} else if (depth === 0 && c === "}") {
			const r = stack.pop()!;
			const body = m.slice(r.open + 1, i);
			if (!r.prelude.startsWith("@") && !stack.some((s) => /^@(?:-webkit-)?keyframes\b/.test(s.prelude))) {
				if (body.includes("{")) throw new Error(`css-merge: nested rules are not supported (${r.prelude})`);
				const lead = /^\s*/.exec(m.slice(r.start, r.open))![0].length;
				out.push({ prelude: r.prelude, context: stack.map((s) => s.prelude).join(" ⟩ "), open: r.open, close: i, start: r.start, selStart: r.start + lead });
			}
			start = i + 1;
		} else if (depth === 0 && c === ";") start = i + 1;
	}
	return out;
}

/** A selector list split at its top-level commas. */
function splitList(sel: string): string[] {
	const out = [""];
	let depth = 0;
	for (const c of sel) {
		if (c === "(") depth++;
		else if (c === ")") depth--;
		if (c === "," && depth === 0) out.push("");
		else out[out.length - 1] += c;
	}
	return out.map((x) => x.trim()).filter(Boolean);
}
/** One complex selector's specificity, [ids, classes, types], as a number (ids*1e6 + classes*1e3 + types). */
export function specificity(sel: string): number {
	let ids = 0;
	let cls = 0;
	let types = 0;
	const add = (n: number) => {
		ids += Math.floor(n / 1e6);
		cls += Math.floor((n % 1e6) / 1e3);
		types += n % 1e3;
	};
	let rest = sel;
	// :where() counts nothing; :is(), :not(), :has() count their most specific argument; :nth-child(An+B of S) is a
	// class plus S's.
	rest = rest.replace(/:(where|is|not|has|matches|nth-child|nth-last-child)\(((?:[^()]|\((?:[^()]|\([^()]*\))*\))*)\)/g, (_, fn: string, args: string) => {
		if (fn.startsWith("nth-")) {
			cls++;
			const of = /\bof\s+([\s\S]+)$/.exec(args);
			if (of) add(Math.max(...splitList(of[1]!).map(specificity)));
		} else if (fn !== "where") add(Math.max(...splitList(args).map(specificity)));
		return " ";
	});
	rest = rest.replace(/\[[^\]]*\]/g, () => (cls++, " "));
	rest = rest.replace(/::[\w-]+(\([^)]*\))?/g, () => (types++, " "));
	// CSS2's pseudo-elements with one colon are still pseudo-elements.
	rest = rest.replace(/:(?:before|after|first-line|first-letter)\b/g, () => (types++, " "));
	rest = rest.replace(/:[\w-]+(\([^)]*\))?/g, () => (cls++, " "));
	rest = rest.replace(/#[\w-]+/g, () => (ids++, " "));
	rest = rest.replace(/\.[\w-]+/g, () => (cls++, " "));
	for (const t of rest.split(/[\s>+~]+/)) if (/^[a-zA-Z][\w-]*$/.test(t)) types++;
	return ids * 1e6 + cls * 1e3 + types;
}
const specs = (prelude: string) => new Set(splitList(prelude).map(specificity));

/** A rule body's declarations, each its whole text (comments before it kept with it) and its property. */
function decls(body: string): Decl[] {
	const out: Decl[] = [];
	const m = mask(body);
	let start = 0;
	let depth = 0;
	for (let i = 0; i <= m.length; i++) {
		const c = m[i];
		if (c === "(") depth++;
		else if (c === ")") depth--;
		else if (i === m.length || (depth === 0 && c === ";")) {
			// A comment after the ; on the same line is this declaration's, not the next one's.
			const after = c === ";" ? (/^[ \t]*\/\*[^\n]*?\*\//.exec(body.slice(i + 1))?.[0].length ?? 0) : 0;
			const text = body.slice(start, i + (c === ";" ? 1 : 0) + after);
			i += after;
			const p = /^\s*(?:\/\*[\s\S]*?\*\/\s*)*(-?-?[a-zA-Z][\w-]*)\s*:/.exec(text);
			if (p) out.push({ text, prop: p[1]!.toLowerCase() });
			else if (text.trim()) out.push({ text, prop: "" });
			start = i + 1;
		}
	}
	return out;
}

/** A declaration's text, trimmed, ending with its ; (a rule's last may have none). */
function ended(d: Decl): string {
	const t = d.text.trim();
	if (!d.prop) return t;
	const code = mask(t).trimEnd();
	return code.endsWith(";") ? t : `${t.slice(0, code.length)};${t.slice(code.length)}`;
}

/** Whether a declaration is !important (its comments aside). */
export const important = (t: string) => /!\s*important\s*;?\s*$/i.test(mask(t).trimEnd());
/** A declaration's value, comments aside. */
const value = (t: string) => mask(t, false).replace(/^[^:]*:/, "").replace(/;\s*$/, "").trim();
/**
 * A value an older browser may not read (dynamic viewport units, light-dark(), color-mix(), oklch()...): the earlier
 * declaration it overrides may be its fallback, so it stays.
 */
const NEWER = /\b\d*\.?\d+(?:dvh|svh|lvh|dvw|svw|lvw|dvi|svi|lvi|dvb|svb|lvb|cqw|cqh|cqi|cqb)\b|\b(?:light-dark|color-mix|oklch|oklab|lch|lab|round|mod|rem)\(|\b(?:anchor|anchor-size)\(/i;
const mayBeFallback = (earlier: string, later: string) => NEWER.test(value(later)) && !NEWER.test(value(earlier));

/** The longhands a shorthand resets (a declaration of one, earlier, is overridden by the shorthand later). */
const RESETS: Record<string, RegExp> = {
	margin: /^margin-(?:top|right|bottom|left|block|inline|block-start|block-end|inline-start|inline-end)$/,
	padding: /^padding-(?:top|right|bottom|left|block|inline|block-start|block-end|inline-start|inline-end)$/,
	inset: /^(?:top|right|bottom|left)$/,
	background: /^background-(?:color|image|position|position-x|position-y|size|repeat|attachment|origin|clip)$/,
	overflow: /^overflow-[xy]$/,
	gap: /^(?:row|column)-gap$/,
	transition: /^transition-(?:property|duration|timing-function|delay|behavior)$/,
	animation: /^animation-(?:name|duration|timing-function|delay|iteration-count|direction|fill-mode|play-state|timeline)$/,
	"border-radius": /^border-(?:top|bottom)-(?:left|right)-radius$/,
};
/** Whether a later declaration of `later` takes the place of an earlier one of `earlier` (`all` takes every one's). */
const overrides = (later: string, earlier: string) => later === earlier || (later === "all" && !earlier.startsWith("--")) || (RESETS[later]?.test(earlier) ?? false);
/** Whether a later declaration `e` wins over an earlier `d` of the same selector and context, so `d` is dead. */
const beats = (e: Decl, d: Decl) => !!e.prop && !!d.prop && overrides(e.prop, d.prop) && (important(e.text) || !important(d.text)) && !mayBeFallback(d.text, e.text);

/**
 * A selector's earlier definition loses every property its later one sets, in the same context: the same selector
 * matches the same elements with the same specificity, so the later always wins (unless only the earlier is
 * !important, or the earlier may be the later's fallback). Those earlier declarations are dead, and go; a rule left
 * with none goes too, its comments staying where they were.
 */
function dropDead(css: string): string {
	for (let pass = 0; pass < 2000; pass++) {
		const rules = leafRules(css);
		const byKey = new Map<string, Rule[]>();
		for (const r of rules) {
			const key = `${r.context} ⟩ ${r.prelude}`;
			byKey.set(key, [...(byKey.get(key) ?? []), r]);
		}
		let changed = false;
		for (const list of byKey.values()) {
			if (list.length < 2) continue;
			for (let i = 0; i < list.length - 1 && !changed; i++) {
				const a = list[i]!;
				const later = list.slice(i + 1).flatMap((r) => decls(css.slice(r.open + 1, r.close)));
				const aDecls = decls(css.slice(a.open + 1, a.close));
				const dead = aDecls.filter((d) => later.some((e) => beats(e, d)));
				if (!dead.length) continue;
				const keep = aDecls.filter((d) => !dead.includes(d));
				const body = css.slice(a.open + 1, a.close);
				const indent = /\n(\t+)\S/.exec(body)?.[1] ?? "\t";
				if (!keep.some((d) => d.prop)) {
					note(css, a);
					css = cut(css, a.selStart, a.close);
				}
				else css = css.slice(0, a.open + 1) + keep.map((d) => `\n${indent}${ended(d)}`).join("") + `\n${indent.slice(1)}` + css.slice(a.close);
				changed = true;
			}
			if (changed) break;
		}
		if (!changed) break;
	}
	return css;
}

/** The comments left above rules that went: [the rule's selector, the comment's first line]. */
export const orphans: [string, string][] = [];
function note(css: string, r: Rule) {
	const above = css.slice(r.start, r.selStart).trim();
	if (above.startsWith("/*")) orphans.push([r.prelude, above.split("\n")[0]!.slice(0, 100)]);
}

/** Cuts a rule from its selector to its closing brace, and the line it leaves empty; what is before it stays. */
function cut(css: string, from: number, close: number): string {
	let s = from;
	while (s > 0 && /[ \t]/.test(css[s - 1]!)) s--;
	return css.slice(0, s) + css.slice(close + 1).replace(/^[ \t]*\n/, "");
}

/** An at-rule (@media, @supports, @container) left with nothing in it goes. */
function dropEmptyBlocks(css: string): string {
	for (;;) {
		const m = mask(css);
		const hit = /^[ \t]*@(?:media|supports|container|layer)\b[^{};]*\{\s*\}[ \t]*\n?/m.exec(m);
		if (!hit) return css;
		css = css.slice(0, hit.index) + css.slice(hit.index + hit[0].length);
	}
}

export function merge(css: string): { css: string; moved: number; left: number } {
	let moved = 0;
	let left = 0;
	orphans.length = 0;
	css = dropDead(css);
	for (let guard = 0; guard < 2000; guard++) {
		const rules = leafRules(css);
		const first = new Map<string, number>();
		let done = true;
		for (let i = 0; i < rules.length; i++) {
			const key = `${rules[i]!.context} ⟩ ${rules[i]!.prelude}`;
			if (!first.has(key)) {
				first.set(key, i);
				continue;
			}
			const a = rules[first.get(key)!]!;
			const b = rules[i]!;
			const between = rules.slice(first.get(key)! + 1, i);
			// A rule between blocks a family only if it could tie with B: the same specificity (a different one wins or
			// loses whatever the order) and the same importance. `all` there blocks every family.
			const bSpecs = specs(b.prelude);
			const tying = between.filter((r) => [...specs(r.prelude)].some((x) => bSpecs.has(x))).flatMap((r) => decls(css.slice(r.open + 1, r.close)));
			const blocked = new Set(tying.map((d) => `${family(d.prop)}${important(d.text) ? "!" : ""}`));
			const blocks = (d: Decl) => blocked.has(`${family(d.prop)}${important(d.text) ? "!" : ""}`) || (!d.prop.startsWith("--") && blocked.has(`all${important(d.text) ? "!" : ""}`)) || (d.prop === "all" && tying.some((t) => t.prop && !t.prop.startsWith("--")));
			const bDecls = decls(css.slice(b.open + 1, b.close));
			const aDecls = decls(css.slice(a.open + 1, a.close));
			// A declaration of B that A's !important one beats is dead: it goes rather than moves.
			const deadInB = bDecls.filter((d) => d.prop && aDecls.some((x) => x.prop === d.prop && important(x.text) && !important(d.text)));
			const movable = bDecls.filter((d) => d.prop && !deadInB.includes(d) && !blocks(d));
			if (!movable.length && !deadInB.length) {
				// Nothing can move: keep B, and treat it as the selector's first from here, so a third can fold into it.
				first.set(key, i);
				continue;
			}
			const stay = bDecls.filter((d) => d.prop && !movable.includes(d) && !deadInB.includes(d));
			// A's own declarations a moved one beats go (it came later and won); a fallback stays before it.
			const kept = aDecls.filter((d) => !movable.some((e) => beats(e, d)));
			const aBody = css.slice(a.open + 1, a.close);
			const indent = /\n(\t+)\S/.exec(aBody)?.[1] ?? "\t";
			const tidy = (d: Decl) => `\n${indent}${ended(d)}`;
			// B's trailing comments travel with what moved, unless B stays; one above B stays put (listed).
			const trailing = stay.length ? [] : bDecls.filter((d) => !d.prop);
			const newA = [...kept, ...movable, ...trailing].map(tidy).join("") + `\n${indent.slice(1)}`;
			moved += movable.length;
			if (!stay.length) note(css, b);
			// Rewrite B first (it is later in the file), then A.
			if (!stay.length) css = cut(css, b.selStart, b.close);
			else css = css.slice(0, b.open + 1) + [...stay, ...bDecls.filter((d) => !d.prop)].map(tidy).join("") + `\n${indent.slice(1)}` + css.slice(b.close);
			css = css.slice(0, a.open + 1) + newA + css.slice(a.close);
			done = false;
			break;
		}
		if (done) break;
	}
	css = dropEmptyBlocks(css);
	// What is left repeated: counted for the report.
	const rules = leafRules(css);
	const seen = new Map<string, number>();
	for (const r of rules) seen.set(`${r.context} ⟩ ${r.prelude}`, (seen.get(`${r.context} ⟩ ${r.prelude}`) ?? 0) + 1);
	left = [...seen.values()].reduce((s, n) => s + n - 1, 0);
	return { css, moved, left };
}

/**
 * Folds every definition of a selector into its last, in the same context, without asking what lies between: each
 * earlier definition's live declarations (those no later one overrides) move, in order, to the top of the last, and
 * its comments with them. Unlike merge(), this can change what wins: a declaration moved past a rule of the same
 * specificity that sets the same property on the same element now beats it. So it is for a refactor checked by the
 * computed styles of every page (scripts/visual-styles.ts): `skip` names the selectors (context ⟩ prelude) that check
 * showed must stay where they are.
 */
export function foldIntoLast(css: string, skip: Set<string> = new Set()): { css: string; folded: string[] } {
	const folded: string[] = [];
	for (let guard = 0; guard < 2000; guard++) {
		const rules = leafRules(css);
		const byKey = new Map<string, Rule[]>();
		for (const r of rules) {
			const key = `${r.context} ⟩ ${r.prelude}`;
			byKey.set(key, [...(byKey.get(key) ?? []), r]);
		}
		const hit = [...byKey].find(([k, list]) => list.length > 1 && !skip.has(k));
		if (!hit) break;
		const [key, list] = hit;
		const last = list.at(-1)!;
		const lastDecls = decls(css.slice(last.open + 1, last.close));
		const earlier = list.slice(0, -1);
		// Each earlier rule's declarations a later definition doesn't override, and its comments (inside and above).
		const carried: string[] = [];
		earlier.forEach((r, i) => {
			const later = [...list.slice(i + 1, -1).flatMap((x) => decls(css.slice(x.open + 1, x.close))), ...lastDecls];
			const above = css.slice(r.start, r.selStart).trim();
			if (above.startsWith("/*")) carried.push(above);
			for (const d of decls(css.slice(r.open + 1, r.close))) if (!d.prop || !later.some((e) => beats(e, d))) carried.push(ended(d));
		});
		const body = css.slice(last.open + 1, last.close);
		const indent = /\n(\t+)\S/.exec(body)?.[1] ?? "\t";
		const newLast = [...carried, ...lastDecls.map(ended)].map((t) => `\n${indent}${t.trim()}`).join("") + `\n${indent.slice(1)}`;
		css = css.slice(0, last.open + 1) + newLast + css.slice(last.close);
		// Then cut the earlier ones, last first, each with the comments above it (carried).
		for (const r of [...earlier].reverse()) {
			const above = css.slice(r.start, r.selStart);
			css = cut(css, above.trim().startsWith("/*") ? r.start + (above.length - above.trimStart().length) : r.selStart, r.close);
		}
		folded.push(key);
	}
	return { css: dropEmptyBlocks(css), folded };
}

/** Files joined as one stylesheet, each after a marker comment (a comment above a rule is never cut), and split back. */
const MARK = (i: number) => `/*css-merge:part ${i}*/\n`;
export function mergeFiles(texts: string[]): { texts: string[]; moved: number; left: number } {
	const { css, moved, left } = merge(texts.map((t, i) => MARK(i) + t).join(""));
	return { texts: splitParts(css, texts.length), moved, left };
}
function splitParts(css: string, n: number): string[] {
	const out = css.split(/\/\*css-merge:part \d+\*\/\n/).slice(1);
	if (out.length !== n) throw new Error("css-merge: a part's marker was lost");
	return out;
}
export function foldFiles(texts: string[], skip?: Set<string>): { texts: string[]; folded: string[] } {
	const { css, folded } = foldIntoLast(texts.map((t, i) => MARK(i) + t).join(""), skip);
	return { texts: splitParts(css, texts.length), folded };
}

if (process.argv[1]?.endsWith("css-merge.ts") && process.argv[2] === "--into-last") {
	// node scripts/css-merge.ts --into-last [--skip <file of keys, one a line>] <file.css>...
	const args = process.argv.slice(3);
	const skipAt = args.indexOf("--skip");
	const skip = new Set(skipAt >= 0 ? readFileSync(args.splice(skipAt, 2)[1]!, "utf8").split("\n").filter(Boolean) : []);
	const { texts, folded } = foldFiles(args.map((f) => readFileSync(f, "utf8")), skip);
	args.forEach((f, i) => writeFileSync(f, texts[i]!.replace(/^(\t*)\}(?=\S)/gm, "$1}\n")));
	for (const k of folded) console.log(`folded into its last: ${k}`);
	console.log(`${folded.length} selectors folded into their last definition; check them with scripts/visual-styles.ts`);
} else if (process.argv[1]?.endsWith("css-merge.ts")) {
	const files = process.argv.slice(2);
	const { texts, moved, left } = mergeFiles(files.map((f) => readFileSync(f, "utf8")));
	// A rule cut out takes the line break before the next one with it: put it back.
	files.forEach((f, i) => writeFileSync(f, texts[i]!.replace(/^(\t*)\}(?=\S)/gm, "$1}\n")));
	console.log(`${moved} declarations folded into their selector's first rule; ${left} later definitions left (something between them sets the same thing)`);
	for (const [sel, comment] of orphans) console.log(`a comment above ${sel}, which went, stays where it was: ${comment}`);
}
