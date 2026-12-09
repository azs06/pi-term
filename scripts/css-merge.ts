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

export function leafRules(css: string): Rule[] {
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
export const specs = (prelude: string) => new Set(splitList(prelude).map(specificity));
/**
 * Whether a rule could tie with another: one of its selectors has the same specificity as one of the other's, and
 * (given `meet`, from scripts/css-classes.ts) the two could match one element. Without `meet`, any equal weight ties.
 */
export function canTie(a: string, b: string, meet?: (x: string, y: string) => boolean): boolean {
	const sa = splitList(a);
	const sb = splitList(b);
	return sa.some((x) => sb.some((y) => specificity(x) === specificity(y) && (!meet || meet(x, y))));
}

/** A rule body's declarations, each its whole text (comments before it kept with it) and its property. */
export function decls(body: string): Decl[] {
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
export const beats = (e: Decl, d: Decl) => !!e.prop && !!d.prop && overrides(e.prop, d.prop) && (important(e.text) || !important(d.text)) && !mayBeFallback(d.text, e.text);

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

export function merge(css: string, meet?: (a: string, b: string) => boolean): { css: string; moved: number; left: number } {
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
			const tying = between.filter((r) => canTie(b.prelude, r.prelude, meet)).flatMap((r) => decls(css.slice(r.open + 1, r.close)));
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
 * Folds each definition of a selector into the next one, in the same context, where that can't change what wins: an
 * earlier definition's live declarations (those no later definition overrides) move to the top of the next one,
 * unless a rule between the two could tie with them (the same specificity and importance, setting the same property
 * family, or `all`): moved past it, a declaration that lost to it would win. What can't move stays, and its rule
 * with it. Repeated until nothing moves, so a selector defined four times ends in its last definition if nothing ties.
 * The mirror of merge(), which folds into the first; between the two, a declaration goes whichever way is clear.
 * `skip` names selectors (context ⟩ prelude) to leave alone. A comment directly above a rule that goes (no blank
 * line between) goes with its declarations; a banner set off by a blank line stays where it is.
 */
export function foldIntoLast(css: string, skip: Set<string> = new Set(), meet?: (a: string, b: string) => boolean): { css: string; folded: string[]; moved: number } {
	const folded = new Set<string>();
	let moved = 0;
	for (let guard = 0; guard < 5000; guard++) {
		const rules = leafRules(css);
		const byKey = new Map<string, number[]>();
		rules.forEach((r, i) => {
			const key = `${r.context} ⟩ ${r.prelude}`;
			byKey.set(key, [...(byKey.get(key) ?? []), i]);
		});
		let changed = false;
		for (const [key, idx] of byKey) {
			if (idx.length < 2 || skip.has(key)) continue;
			for (let k = 0; k < idx.length - 1 && !changed; k++) {
				const e = rules[idx[k]!]!;
				const n = rules[idx[k + 1]!]!;
				const eDecls = decls(css.slice(e.open + 1, e.close));
				const laterDecls = idx.slice(k + 1).flatMap((j) => decls(css.slice(rules[j]!.open + 1, rules[j]!.close)));
				const live = eDecls.filter((d) => d.prop && !laterDecls.some((x) => beats(x, d)));
				const notes = eDecls.filter((d) => !d.prop);
				// What could tie with E's declarations once they sit at N: a rule between of the same specificity, that
				// could match one of E's elements.
				const tying = rules.slice(idx[k]! + 1, idx[k + 1]!).filter((r) => canTie(e.prelude, r.prelude, meet)).flatMap((r) => decls(css.slice(r.open + 1, r.close)));
				const blocked = new Set(tying.map((d) => `${family(d.prop)}${important(d.text) ? "!" : ""}`));
				const blocks = (d: Decl) => blocked.has(`${family(d.prop)}${important(d.text) ? "!" : ""}`) || (!d.prop.startsWith("--") && blocked.has(`all${important(d.text) ? "!" : ""}`)) || (d.prop === "all" && tying.some((t) => t.prop && !t.prop.startsWith("--")));
				const movable = live.filter((d) => !blocks(d));
				const stay = live.filter((d) => blocks(d));
				const dead = eDecls.filter((d) => d.prop && !live.includes(d));
				if (!movable.length && !dead.length) continue;
				// The comment directly above E travels with it when E goes; a banner (a blank line before E) stays.
				const above = css.slice(e.start, e.selStart);
				const open = above.lastIndexOf("/*");
				const own = open >= 0 && /\*\/[ \t]*\n[ \t]*$/.test(above) && !above.slice(open).includes("css-merge:part") && !/^\/\*[\s\S]*?\*\/[\s\S]*\/\*/.test(above.slice(open)) ? above.slice(open) : "";
				const attached = !stay.length && own ? own.trim() : "";
				const nBody = css.slice(n.open + 1, n.close);
				const indent = /\n(\t+)\S/.exec(nBody)?.[1] ?? "\t";
				const block = (t: string) => t.trim().split("\n").map((l, i) => (i ? l.replace(/^\s*/, (w) => (l.trimStart().startsWith("*") ? `${indent} ` : indent)) : `${indent}${l}`)).join("\n");
				const carried = [...(attached ? [attached] : []), ...movable.map(ended), ...(stay.length ? [] : notes.map((d) => d.text))];
				const newN = carried.length ? [...carried, ...decls(nBody).map(ended)].map((t) => `\n${block(t)}`).join("") + `\n${indent.slice(1)}` : null;
				if (newN) css = css.slice(0, n.open + 1) + newN + css.slice(n.close);
				// E keeps what can't move; with nothing left, it goes (from its comment, when that went with it).
				if (stay.length) {
					const eIndent = /\n(\t+)\S/.exec(css.slice(e.open + 1, e.close))?.[1] ?? "\t";
					css = css.slice(0, e.open + 1) + [...stay, ...notes].map((d) => `\n${eIndent}${ended(d)}`).join("") + `\n${eIndent.slice(1)}` + css.slice(e.close);
				} else {
					const from = attached ? e.start + open : e.selStart;
					css = cut(css, from, e.close);
					folded.add(key);
				}
				moved += movable.length;
				changed = true;
			}
			if (changed) break;
		}
		if (!changed) break;
	}
	return { css: dropEmptyBlocks(css), folded: [...folded], moved };
}

/** Files joined as one stylesheet, each after a marker comment (a comment above a rule is never cut), and split back. */
const MARK = (i: number) => `/*css-merge:part ${i}*/\n`;
export function mergeFiles(texts: string[], meet?: (a: string, b: string) => boolean): { texts: string[]; moved: number; left: number } {
	const { css, moved, left } = merge(texts.map((t, i) => MARK(i) + t).join(""), meet);
	return { texts: splitParts(css, texts.length), moved, left };
}
function splitParts(css: string, n: number): string[] {
	const out = css.split(/\/\*css-merge:part \d+\*\/\n/).slice(1);
	if (out.length !== n) throw new Error("css-merge: a part's marker was lost");
	return out;
}
export function foldFiles(texts: string[], skip?: Set<string>, meet?: (a: string, b: string) => boolean): { texts: string[]; folded: string[]; moved: number } {
	const { css, folded, moved } = foldIntoLast(texts.map((t, i) => MARK(i) + t).join(""), skip, meet);
	return { texts: splitParts(css, texts.length), folded, moved };
}

/** --markup <dir>: tell real ties by the classes the app's markup puts on one element (scripts/css-classes.ts). */
async function markup(args: string[]): Promise<((a: string, b: string) => boolean) | undefined> {
	const at = args.indexOf("--markup");
	if (at < 0) return undefined;
	const dir = args.splice(at, 2)[1];
	if (!dir) throw new Error("--markup needs the app's folder (public)");
	const { classMeets, mayMeet } = await import("./css-classes.ts");
	const meets = classMeets(dir);
	return (a, b) => mayMeet(meets, a, b);
}

if (process.argv[1]?.endsWith("css-merge.ts") && process.argv.includes("--into-last")) {
	// node scripts/css-merge.ts --into-last [--markup public] [--skip <file of keys, one a line>] <file.css>...
	const args = process.argv.slice(2).filter((a) => a !== "--into-last");
	const meet = await markup(args);
	const skipAt = args.indexOf("--skip");
	if (skipAt >= 0 && !args[skipAt + 1]) throw new Error("--skip needs a file: one selector (context ⟩ prelude) a line");
	const skip = new Set(skipAt >= 0 ? readFileSync(args.splice(skipAt, 2)[1]!, "utf8").split(/\r?\n/).map((l) => l.trim()).filter(Boolean) : []);
	const { texts, folded, moved } = foldFiles(args.map((f) => readFileSync(f, "utf8")), skip, meet);
	const all = new Set(leafRules(args.map((f) => readFileSync(f, "utf8")).join("\n")).map((r) => `${r.context} ⟩ ${r.prelude}`));
	for (const k of skip) if (!all.has(k)) console.warn(`--skip: no selector "${k}" in these files`);
	args.forEach((f, i) => writeFileSync(f, texts[i]!.replace(/^(\t*)\}(?=\S)/gm, "$1}\n")));
	for (const k of folded) console.log(`folded into a later definition: ${k}`);
	console.log(`${moved} declarations moved; ${folded.length} selectors lost a definition`);
} else if (process.argv[1]?.endsWith("css-merge.ts")) {
	const files = process.argv.slice(2);
	const meet = await markup(files);
	const { texts, moved, left } = mergeFiles(files.map((f) => readFileSync(f, "utf8")), meet);
	// A rule cut out takes the line break before the next one with it: put it back.
	files.forEach((f, i) => writeFileSync(f, texts[i]!.replace(/^(\t*)\}(?=\S)/gm, "$1}\n")));
	console.log(`${moved} declarations folded into their selector's first rule; ${left} later definitions left (something between them sets the same thing)`);
	for (const [sel, comment] of orphans) console.log(`a comment above ${sel}, which went, stays where it was: ${comment}`);
}
