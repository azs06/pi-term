/**
 * Folds a selector's later definitions into its first, in the same context, where that can't change what wins: a
 * declaration moves up only if no rule between the two (in any context) could tie with it: one of the same
 * specificity and importance that declares its shorthand family (or the same custom property). A rule of another
 * specificity wins or loses whatever the order, so it doesn't block. What can't move stays where it is.
 * Run once by hand, then checked by screenshots (scripts/visual.ts and visual-routes.ts):
 *
 *   node scripts/css-merge.ts <file.css>    rewrites the file; prints what it moved and what it left
 */
import { readFileSync, writeFileSync } from "node:fs";

type Rule = { prelude: string; context: string; open: number; close: number; start: number };

/** A property's family: the declarations that can set the same thing (padding and padding-left, font and line-height). */
export function family(prop: string): string {
	if (prop.startsWith("--")) return prop;
	if (/^(?:top|right|bottom|left|inset(?:-.*)?)$/.test(prop)) return "inset";
	if (/^(?:row-gap|column-gap|gap|grid-gap|grid-row-gap|grid-column-gap)$/.test(prop)) return "gap";
	if (/^(?:align|justify|place)-/.test(prop)) return "place";
	if (/^(?:line-height|letter-spacing|font(?:-.*)?)$/.test(prop)) return "font";
	if (/^(?:width|height|min-width|min-height|max-width|max-height|inline-size|block-size|aspect-ratio)$/.test(prop)) return prop;
	return prop.replace(/^-webkit-|^-moz-/, "").split("-")[0]!;
}

function mask(css: string): string {
	return css.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " ")).replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g, (m) => m.replace(/[^\n]/g, "x"));
}

function leafRules(css: string): Rule[] {
	const m = mask(css);
	// Preludes from the text with its comments blanked but its strings kept: [data-tone="working"] and
	// [data-tone="stopped"] mask to the same length and must stay apart.
	const text = css.replace(/\/\*[\s\S]*?\*\//g, (c) => c.replace(/[^\n]/g, " "));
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
			if (!body.includes("{") && !r.prelude.startsWith("@")) out.push({ prelude: r.prelude, context: stack.map((s) => s.prelude).join(" ⟩ "), open: r.open, close: i, start: r.start });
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
	let rest = sel;
	// :where() counts nothing; :is(), :not(), :has() count their most specific argument.
	rest = rest.replace(/:(where|is|not|has|matches)\(((?:[^()]|\((?:[^()]|\([^()]*\))*\))*)\)/g, (_, fn: string, args: string) => {
		if (fn !== "where") {
			const best = Math.max(...splitList(args).map(specificity));
			ids += Math.floor(best / 1e6);
			cls += Math.floor((best % 1e6) / 1e3);
			types += best % 1e3;
		}
		return " ";
	});
	rest = rest.replace(/\[[^\]]*\]/g, () => (cls++, " "));
	rest = rest.replace(/::[\w-]+(\([^)]*\))?/g, () => (types++, " "));
	rest = rest.replace(/:[\w-]+(\([^)]*\))?/g, () => (cls++, " "));
	rest = rest.replace(/#[\w-]+/g, () => (ids++, " "));
	rest = rest.replace(/\.[\w-]+/g, () => (cls++, " "));
	for (const t of rest.split(/[\s>+~]+/)) if (/^[a-zA-Z][\w-]*$/.test(t)) types++;
	return ids * 1e6 + cls * 1e3 + types;
}
const specs = (prelude: string) => new Set(splitList(prelude).map(specificity));

/** A rule body's declarations, each its whole text (comments before it kept with it) and its property. */
function decls(body: string): { text: string; prop: string }[] {
	const out: { text: string; prop: string }[] = [];
	const m = mask(body);
	let start = 0;
	let depth = 0;
	for (let i = 0; i <= m.length; i++) {
		const c = m[i];
		if (c === "(") depth++;
		else if (c === ")") depth--;
		else if (i === m.length || (depth === 0 && c === ";")) {
			const text = body.slice(start, i + (c === ";" ? 1 : 0));
			const p = /^\s*(?:\/\*[\s\S]*?\*\/\s*)*(-?-?[a-zA-Z][\w-]*)\s*:/.exec(text);
			if (p) out.push({ text, prop: p[1]!.toLowerCase() });
			else if (text.trim()) out.push({ text, prop: "" });
			start = i + 1;
		}
	}
	return out;
}

/** The longhands a shorthand resets (a declaration of one, earlier, is overridden by the shorthand later). */
const RESETS: Record<string, RegExp> = {
	margin: /^margin-/,
	padding: /^padding-/,
	inset: /^(?:top|right|bottom|left)$/,
	background: /^background-(?:color|image|position|size|repeat|attachment|origin|clip)$/,
	overflow: /^overflow-[xy]$/,
	gap: /^(?:row|column)-gap$/,
	transition: /^transition-/,
	animation: /^animation-/,
	"border-radius": /^border-(?:top|bottom)-(?:left|right)-radius$/,
};
const overrides = (later: string, earlier: string) => later === earlier || (RESETS[later]?.test(earlier) ?? false);

/**
 * A selector's earlier definition loses every property its later one sets, in the same context: the same selector
 * matches the same elements with the same specificity, so the later always wins (unless only the earlier is
 * !important). Those earlier declarations are dead, and go; a rule left empty goes with them.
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
				const important = (t: string) => /!\s*important\s*;?\s*$/i.test(t);
				const aDecls = decls(css.slice(a.open + 1, a.close));
				const dead = aDecls.filter((d) => d.prop && later.some((e) => e.prop && overrides(e.prop, d.prop) && (important(e.text) || !important(d.text))));
				if (!dead.length) continue;
				const keep = aDecls.filter((d) => !dead.includes(d));
				const body = css.slice(a.open + 1, a.close);
				const indent = /\n(\t+)\S/.exec(body)?.[1] ?? "\t";
				if (!keep.some((d) => d.prop)) {
					let s = a.start;
					while (s > 0 && /[ \t]/.test(css[s - 1]!)) s--;
					css = css.slice(0, s) + css.slice(a.close + 1).replace(/^\n/, "");
				} else css = css.slice(0, a.open + 1) + keep.map((d) => `\n${indent}${d.text.trim()}`).join("") + `\n${indent.slice(1)}` + css.slice(a.close);
				changed = true;
			}
			if (changed) break;
		}
		if (!changed) break;
	}
	return css;
}

export function merge(css: string): { css: string; moved: number; left: number } {
	let moved = 0;
	let left = 0;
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
			// loses whatever the order) and the same importance.
			const bSpecs = specs(b.prelude);
			const important = (t: string) => /!\s*important\s*;?\s*$/i.test(t);
			const blocked = new Set(
				between
					.filter((r) => [...specs(r.prelude)].some((x) => bSpecs.has(x)))
					.flatMap((r) => decls(css.slice(r.open + 1, r.close)).map((d) => `${family(d.prop)}${important(d.text) ? "!" : ""}`)),
			);
			const bDecls = decls(css.slice(b.open + 1, b.close));
			const movable = bDecls.filter((d) => d.prop && !blocked.has(`${family(d.prop)}${important(d.text) ? "!" : ""}`));
			if (!movable.length) {
				// Nothing can move: keep B, and treat it as the selector's first from here, so a third can fold into it.
				first.set(key, i);
				continue;
			}
			const stay = bDecls.filter((d) => !movable.includes(d));
			const aBody = css.slice(a.open + 1, a.close);
			// A's own declarations of a moved property go: the moved one, later, won.
			const movedProps = new Set(movable.map((d) => d.prop));
			const kept = decls(aBody).filter((d) => !movedProps.has(d.prop));
			const indent = /\n(\t+)\S/.exec(aBody)?.[1] ?? "\t";
			const tidy = (t: string) => `\n${indent}${t.trim()}`;
			const newA = [...kept.map((d) => tidy(d.text)), ...movable.map((d) => tidy(d.text))].join("") + `\n${indent.slice(1)}`;
			const newB = stay.length ? stay.map((d) => tidy(d.text)).join("") + `\n${indent.slice(1)}` : null;
			moved += movable.length;
			// Rewrite B first (it is later in the file), then A.
			if (newB === null) {
				let s = b.start;
				while (s > 0 && /[ \t]/.test(css[s - 1]!)) s--;
				css = css.slice(0, s) + css.slice(b.close + 1).replace(/^\n/, "");
			} else css = css.slice(0, b.open + 1) + newB + css.slice(b.close);
			css = css.slice(0, a.open + 1) + newA + css.slice(a.close);
			done = false;
			break;
		}
		if (done) break;
	}
	// What is left repeated: counted for the report.
	const rules = leafRules(css);
	const seen = new Map<string, number>();
	for (const r of rules) seen.set(`${r.context} ⟩ ${r.prelude}`, (seen.get(`${r.context} ⟩ ${r.prelude}`) ?? 0) + 1);
	left = [...seen.values()].reduce((s, n) => s + n - 1, 0);
	return { css, moved, left };
}

if (process.argv[1]?.endsWith("css-merge.ts")) {
	const file = process.argv[2]!;
	const { css, moved, left } = merge(readFileSync(file, "utf8"));
	// A rule cut out takes the line break before the next one with it: put it back.
	writeFileSync(file, css.replace(/^(\t*)\}(?=\S)/gm, "$1}\n"));
	console.log(`${moved} declarations folded into their selector's first rule; ${left} later definitions left (something between them sets the same thing)`);
}
