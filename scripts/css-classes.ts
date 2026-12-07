/**
 * Which classes can sit on one element, read from the app's markup: every `className` (a string, or an expression's
 * string parts), every `.className =`, `class="…"` in HTML, and usage.js's html(tag, classes) helper. Two classes
 * meet when one of these names them together. A class that reaches an element any other way (classList.add or
 * toggle, a `className` prop handed on to a child, which can add its own) meets every class: the check stays sound
 * where the markup can't be read, and so does a class no markup names (a library's, or one built from parts).
 *
 * scripts/css-merge.ts uses it to tell a real tie from a rule that only looks like one: `.reaction` and
 * `.approval-tile` weigh the same, but if no element carries both, moving one past the other changes nothing.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

export type Meets = { meet: (a: string, b: string) => boolean; wild: Set<string>; known: Set<string>; mentioned: Set<string>; tags: Map<string, Set<string>> };

function walk(dir: string): string[] {
	return readdirSync(dir).flatMap((n) => {
		const p = join(dir, n);
		return statSync(p).isDirectory() ? (n === "node_modules" ? [] : walk(p)) : /\.(?:tsx?|js|html)$/.test(n) ? [p] : [];
	});
}

/** The balanced text from an opening bracket at `at` to its match. */
function balanced(src: string, at: number): string {
	const open = src[at]!;
	const close = open === "{" ? "}" : open === "(" ? ")" : "]";
	let depth = 0;
	for (let i = at; i < src.length; i++) {
		const c = src[i]!;
		if (c === '"' || c === "'" || c === "`") {
			const q = c;
			for (i++; i < src.length && src[i] !== q; i++) if (src[i] === "\\") i++;
		} else if (c === open) depth++;
		else if (c === close && --depth === 0) return src.slice(at, i + 1);
	}
	return src.slice(at);
}

/** The words of every string literal in an expression (a template's fixed parts too). */
function words(expr: string): string[] {
	const out: string[] = [];
	for (const m of expr.matchAll(/"((?:\\.|[^"\\])*)"|'((?:\\.|[^'\\])*)'|`((?:\\.|[^`\\])*)`/g)) {
		const text = (m[1] ?? m[2] ?? m[3] ?? "").replace(/\$\{[^}]*\}/g, " ");
		out.push(...text.split(/\s+/).filter((w) => /^-?[a-z_][\w-]*$/i.test(w)));
	}
	return out;
}

export function classMeets(root = "public"): Meets {
	const groups: string[][] = [];
	const wild = new Set<string>();
	// The elements each class is put on, where the markup says (<span className="…">): a class only ever on spans
	// can't be on a button.
	const tags = new Map<string, Set<string>>();
	const onTag = (tag: string | undefined, ws: string[]) => {
		for (const w of ws) tags.set(w, (tags.get(w) ?? new Set()).add(tag ?? "*"));
	};
	// Every word of every string that could be a class list: a class built elsewhere (["project-open", "in chat"],
	// "device-" + id) is mentioned, but not where it lands, so it meets everything. A class no source names can't
	// be on any element.
	const mentioned = new Set<string>();
	for (const file of walk(root)) {
		const src = readFileSync(file, "utf8");
		// A string that could be a class list: one to three lowercase class names (prose is longer, or capitalised).
		for (const m of src.matchAll(/"([^"\n]*)"|'([^'\n]*)'|`([^`]*)`/g)) {
			const text = (m[1] ?? m[2] ?? m[3] ?? "").replace(/\$\{[^}]*\}/g, " ").trim();
			if (/^[a-z][a-z0-9-]*(?: +[a-z][a-z0-9-]*){0,2} *-?$/.test(text)) for (const w of text.split(/\s+/)) mentioned.add(w.replace(/-$/, ""));
		}
		for (const m of src.matchAll(/\bclass:\s*("[^"]*"|`[^`]*`)/g)) groups.push(words(m[1]!));
		// JSX and DOM: className="…", className={…}, el.className = …;
		for (const m of src.matchAll(/\bclassName\s*(=)\s*/g)) {
			const at = m.index! + m[0].length;
			const c = src[at];
			const expr = c === "{" ? balanced(src, at) : c === '"' || c === "'" || c === "`" ? src.slice(at, src.indexOf(c, at + 1) + 1) : src.slice(at, src.indexOf(";", at));
			const ws = words(expr);
			// The element: the JSX tag this className sits in (a component's name is no element: any).
			const open = src.lastIndexOf("<", m.index!);
			const tag = /^<([a-z][\w-]*)\b/.exec(src.slice(open, m.index!))?.[1];
			onTag(tag && !/[<>]/.test(src.slice(open + 1, m.index!).replace(/\{[^{}]*\}/g, "")) ? tag : undefined, ws);
			// A className that hands on a prop (className={cx("row", className)}) meets whatever the caller passes.
			if (c === "{" && /\bclassName\b|props\.|\.\.\./.test(expr.slice(1, -1).replace(/"[^"]*"|'[^']*'|`[^`]*`/g, ""))) for (const w of ws) wild.add(w);
			groups.push(ws);
		}
		for (const m of src.matchAll(/<([a-z][\w-]*)\b[^<>]*?\bclass="([^"]*)"/g)) {
			groups.push(m[2]!.split(/\s+/).filter(Boolean));
			onTag(m[1], m[2]!.split(/\s+/).filter(Boolean));
		}
		for (const m of src.matchAll(/\bhtml\(\s*"([\w-]+)"\s*,\s*("[^"]*"|`[^`]*`)/g)) {
			groups.push(words(m[2]!));
			onTag(m[1], words(m[2]!));
		}
		for (const m of src.matchAll(/classList\.(?:add|toggle|replace)\(([^)]*)\)/g)) for (const w of words(m[1]!)) wild.add(w);
	}
	const pairs = new Set<string>();
	const known = new Set<string>();
	for (const g of groups)
		for (const a of g) {
			known.add(a);
			mentioned.add(a);
			for (const b of g) pairs.add(`${a} ${b}`);
		}
	// A prefix built on ("device-" + id): every class it starts counts as mentioned.
	const prefixes = [...mentioned].filter((w) => [...mentioned].some((x) => x !== w && x.startsWith(`${w}-`)) || w.endsWith("-"));
	const named = (c: string) => mentioned.has(c) || prefixes.some((p) => c.startsWith(`${p}-`));
	for (const c of mentioned) if (!known.has(c)) wild.add(c);
	const meet = (a: string, b: string) => {
		if (a === b) return true;
		// A class no markup names may still come from a library or a generated string: it meets everything.
		if (!named(a) || !named(b) || !known.has(a) || !known.has(b)) return true;
		return wild.has(a) || wild.has(b) || pairs.has(`${a} ${b}`);
	};
	return { meet, wild, known, mentioned, tags };
}

/** A complex selector's subject: its last compound, the classes it requires, its element (or none), and its pseudo-element. */
export function subject(sel: string): { classes: string[]; pseudo: string; tag?: string } {
	let depth = 0;
	let last = 0;
	for (let i = 0; i < sel.length; i++) {
		const c = sel[i]!;
		if (c === "(" || c === "[") depth++;
		else if (c === ")" || c === "]") depth--;
		else if (depth === 0 && /[\s>+~]/.test(c)) last = i + 1;
	}
	const compound = sel.slice(last).trim();
	// Classes inside :is(), :where(), :not() or :has() don't each have to be there: only the bare ones are required.
	let bare = "";
	depth = 0;
	for (const c of compound) {
		if (c === "(" || c === "[") depth++;
		if (!depth) bare += c;
		if (c === ")" || c === "]") depth--;
	}
	return { classes: [...bare.matchAll(/\.([\w-]+)/g)].map((m) => m[1]!), pseudo: /::?(before|after|placeholder|marker|selection|backdrop|-webkit-[\w-]+)\b/.exec(bare)?.[1] ?? "", tag: /^([a-z][\w-]*)/i.exec(bare)?.[1]?.toLowerCase() };
}

/** Whether one element (or pseudo-element) could match both complex selectors' subjects. */
export function mayMeet(meets: Meets, a: string, b: string): boolean {
	const sa = subject(a);
	const sb = subject(b);
	if (sa.pseudo !== sb.pseudo) return false;
	if (sa.tag && sb.tag && sa.tag !== sb.tag) return false;
	// A class the markup only puts on other elements can't be on this one.
	const fits = (classes: string[], tag?: string) => !tag || classes.every((c) => !meets.known.has(c) || meets.wild.has(c) || [...(meets.tags.get(c) ?? ["*"])].some((t) => t === "*" || t === tag));
	if (!fits(sa.classes, sb.tag) || !fits(sb.classes, sa.tag)) return false;
	return sa.classes.every((x) => sb.classes.every((y) => meets.meet(x, y)));
}
