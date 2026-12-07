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

export type Meets = {
	meet: (a: string, b: string) => boolean;
	wild: Set<string>;
	known: Set<string>;
	mentioned: Set<string>;
	tags: Map<string, Set<string>>;
	/** Classes seen on direct children of an element carrying this class (sound unless in `wildChildren`). */
	children: Map<string, Set<string>>;
	/** Classes whose direct children can't be enumerated from static JSX/HTML (components, props, dynamic DOM). */
	wildChildren: Set<string>;
	/** Classes toggled dynamically via `classList.add/toggle/replace` (could land on any child at runtime). */
	classList: Set<string>;
};

const HTML_VOID = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr"]);
const JSX_PREV_KW = new Set(["return", "case", "yield", "await", "else", "default", "throw", "in", "of"]);

function skipString(src: string, i: number): number {
	const q = src[i]!;
	for (i++; i < src.length; i++) {
		const c = src[i]!;
		if (c === "\\") {
			i++;
			continue;
		}
		if (q === "`" && c === "$" && src[i + 1] === "{") {
			i += balanced(src, i + 1).length;
			continue;
		}
		if (c === q) return i + 1;
	}
	return src.length;
}

/**
 * Scans JSX (.tsx) or HTML (.html) element nesting to record which classes sit on direct children of each parent
 * class. Any parent that directly contains an uppercase component, a JSX-free `{expr}` (which could render children),
 * a child with a dynamic/spread className, or any malformed nesting goes into `wildChildren` so the check stays sound.
 */
function scanChildren(src: string, isHtml: boolean, children: Map<string, Set<string>>, wildChildren: Set<string>): void {
	type Frame = { tag: string; classes: string[] };
	const markParentWild = (stack: Frame[]) => {
		for (let k = stack.length - 1; k >= 0; k--) {
			if (!stack[k]!.tag) continue;
			for (const p of stack[k]!.classes) wildChildren.add(p);
			return;
		}
	};
	const recordChild = (stack: Frame[], childClasses: string[], dynamic: boolean) => {
		for (let k = stack.length - 1; k >= 0; k--) {
			if (!stack[k]!.tag) continue;
			for (const p of stack[k]!.classes) {
				if (dynamic) wildChildren.add(p);
				else {
					let set = children.get(p);
					if (!set) children.set(p, (set = new Set()));
					for (const c of childClasses) set.add(c);
				}
			}
			return;
		}
	};
	const parseOpenTag = (at: number): { end: number; tag: string; selfClose: boolean; classes: string[]; dynamic: boolean } | undefined => {
		if (src[at + 1] === ">") return { end: at + 2, tag: "", selfClose: false, classes: [], dynamic: false };
		const m = /^<([A-Za-z][\w.-]*)(?=[\s/>])/.exec(src.slice(at, at + 80));
		if (!m) return undefined;
		const tag = m[1]!;
		let i = at + 1 + tag.length;
		const classes: string[] = [];
		let dynamic = false;
		while (i < src.length) {
			while (i < src.length && /\s/.test(src[i]!)) i++;
			if (i >= src.length) return undefined;
			if (src[i] === "/" && src[i + 1] === ">") return { end: i + 2, tag, selfClose: true, classes, dynamic };
			if (src[i] === ">") return { end: i + 1, tag, selfClose: isHtml && HTML_VOID.has(tag.toLowerCase()), classes, dynamic };
			if (!isHtml && src[i] === "{") {
				const expr = balanced(src, i);
				if (/^\{\s*\.\.\./.test(expr)) dynamic = true;
				i += expr.length;
				continue;
			}
			const am = /^([A-Za-z_:][\w:.-]*)/.exec(src.slice(i, i + 64));
			if (!am) return undefined;
			const attr = am[1]!;
			i += attr.length;
			while (i < src.length && /\s/.test(src[i]!)) i++;
			if (src[i] !== "=") continue;
			i++;
			while (i < src.length && /\s/.test(src[i]!)) i++;
			const c = src[i];
			let val = "";
			if (c === '"' || c === "'") {
				const next = skipString(src, i);
				val = src.slice(i, next);
				i = next;
			} else if (!isHtml && c === "{") {
				val = balanced(src, i);
				i += val.length;
			} else if (isHtml) {
				const start = i;
				while (i < src.length && !/[\s>]/.test(src[i]!)) i++;
				val = `"${src.slice(start, i)}"`;
			} else return undefined;
			if ((isHtml && attr === "class") || (!isHtml && attr === "className")) {
				const ws = words(val);
				classes.push(...ws);
				if (val.startsWith("{") && (!ws.length || /\bclassName\b|props\.|\.\.\./.test(val.slice(1, -1).replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`/g, "")))) dynamic = true;
			}
		}
		return undefined;
	};
	const scanChildrenMode = (start: number, end: number, frame: Frame, stack: Frame[]): number => {
		stack.push(frame);
		let i = start;
		while (i < end) {
			const c = src[i]!;
			if (!isHtml && c === "{") {
				const expr = balanced(src, i);
				const inner = expr.slice(1, -1).trim();
				if (inner && !/^\/\*[\s\S]*\*\/$/.test(inner)) {
					const hasJsx = scanCode(i + 1, i + expr.length - 1, stack);
					if (!hasJsx || /\bchildren\b/.test(inner)) markParentWild(stack);
				}
				i += expr.length;
				continue;
			}
			if (c === "<") {
				if (src.startsWith("<!--", i)) {
					const close = src.indexOf("-->", i + 4);
					i = close === -1 ? end : close + 3;
					continue;
				}
				const cm = /^<\/([A-Za-z][\w.-]*)?\s*>/.exec(src.slice(i, i + 80));
				if (cm) {
					const closeTag = cm[1] ?? "";
					if (closeTag === frame.tag) {
						stack.pop();
						return i + cm[0].length;
					}
					// Unexpected closing tag: mark open parents wild so we stay sound.
					for (const f of stack) for (const p of f.classes) wildChildren.add(p);
					stack.pop();
					return i;
				}
				const open = parseOpenTag(i);
				if (open) {
					if (/^[A-Z]/.test(open.tag)) markParentWild(stack);
					else if (open.tag) recordChild(stack, open.classes, open.dynamic);
					if (open.selfClose || (!isHtml && HTML_VOID.has(open.tag.toLowerCase()))) i = open.end;
					else i = scanChildrenMode(open.end, end, { tag: open.tag, classes: open.classes }, stack);
					continue;
				}
			}
			i++;
		}
		stack.pop();
		return i;
	};
	const scanCode = (start: number, end: number, stack: Frame[]): boolean => {
		let foundJsx = false;
		let prev = "";
		let prevWord = "";
		let i = start;
		while (i < end) {
			const c = src[i]!;
			if (/\s/.test(c)) {
				i++;
				continue;
			}
			if (c === "/" && src[i + 1] === "/") {
				const nl = src.indexOf("\n", i + 2);
				i = nl === -1 ? end : nl + 1;
				continue;
			}
			if (c === "/" && src[i + 1] === "*") {
				const cl = src.indexOf("*/", i + 2);
				i = cl === -1 ? end : cl + 2;
				continue;
			}
			if (c === '"' || c === "'" || c === "`") {
				i = skipString(src, i);
				prev = '"';
				prevWord = "";
				continue;
			}
			if (c === "<" && (!prev || /[^a-zA-Z0-9_$)\]]/.test(prev) || JSX_PREV_KW.has(prevWord))) {
				const open = parseOpenTag(i);
				if (open) {
					foundJsx = true;
					if (/^[A-Z]/.test(open.tag)) markParentWild(stack);
					else if (open.tag) recordChild(stack, open.classes, open.dynamic);
					if (open.selfClose || HTML_VOID.has(open.tag.toLowerCase())) i = open.end;
					else i = scanChildrenMode(open.end, end, { tag: open.tag, classes: open.classes }, stack);
					prev = ">";
					prevWord = "";
					continue;
				}
			}
			if (/[A-Za-z_$]/.test(c)) {
				let j = i + 1;
				while (j < end && /[\w$]/.test(src[j]!)) j++;
				prevWord = src.slice(i, j);
				prev = src[j - 1]!;
				i = j;
				continue;
			}
			prev = c;
			prevWord = "";
			i++;
		}
		return foundJsx;
	};
	if (isHtml) scanChildrenMode(0, src.length, { tag: "__root__", classes: [] }, []);
	else scanCode(0, src.length, []);
}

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
	const children = new Map<string, Set<string>>();
	const wildChildren = new Set<string>();
	const classList = new Set<string>();
	// Every word of every string that could be a class list: a class built elsewhere (["project-open", "in chat"],
	// "device-" + id) is mentioned, but not where it lands, so it meets everything. A class no source names can't
	// be on any element.
	const mentioned = new Set<string>();
	for (const file of walk(root)) {
		const src = readFileSync(file, "utf8");
		const staticMarkup = file.endsWith(".tsx") || file.endsWith(".html");
		if (staticMarkup) scanChildren(src, file.endsWith(".html"), children, wildChildren);
		// A string that could be a class list: one to three lowercase class names (prose is longer, or capitalised).
		for (const m of src.matchAll(/"([^"\n]*)"|'([^'\n]*)'|`([^`]*)`/g)) {
			const text = (m[1] ?? m[2] ?? m[3] ?? "").replace(/\$\{[^}]*\}/g, " ").trim();
			if (/^[a-z][a-z0-9-]*(?: +[a-z][a-z0-9-]*){0,2} *-?$/.test(text)) for (const w of text.split(/\s+/)) mentioned.add(w.replace(/-$/, ""));
		}
		for (const m of src.matchAll(/\bclass:\s*("[^"]*"|`[^`]*`)/g)) {
			const ws = words(m[1]!);
			groups.push(ws);
			onTag(undefined, ws);
			for (const w of ws) wildChildren.add(w);
		}
		// JSX and DOM: className="…", className={…}, el.className = …;
		for (const m of src.matchAll(/\bclassName\s*(=)\s*/g)) {
			const at = m.index! + m[0].length;
			const c = src[at];
			const expr = c === "{" ? balanced(src, at) : c === '"' || c === "'" || c === "`" ? src.slice(at, src.indexOf(c, at + 1) + 1) : src.slice(at, src.indexOf(";", at));
			const ws = words(expr);
			// The element: the JSX tag this className sits in (a component's name is no element: any).
			const open = src.lastIndexOf("<", m.index!);
			const tag = /^<([a-z][\w-]*)\b/.exec(src.slice(open, m.index!))?.[1];
			const inElement = Boolean(tag && !/[<>]/.test(src.slice(open + 1, m.index!).replace(/\{[^{}]*\}/g, "")));
			onTag(inElement ? tag : undefined, ws);
			if (!staticMarkup || !inElement) for (const w of ws) wildChildren.add(w);
			// A className that hands on a prop (className={cx("row", className)}) meets whatever the caller passes.
			if (c === "{" && /\bclassName\b|props\.|\.\.\./.test(expr.slice(1, -1).replace(/"[^"]*"|'[^']*'|`[^`]*`/g, ""))) for (const w of ws) wild.add(w);
			groups.push(ws);
		}
		for (const m of src.matchAll(/<([a-z][\w-]*)\b[^<>]*?\bclass="([^"]*)"/g)) {
			const ws = m[2]!.split(/\s+/).filter(Boolean);
			groups.push(ws);
			onTag(m[1], ws);
			if (!staticMarkup) for (const w of ws) wildChildren.add(w);
		}
		for (const m of src.matchAll(/\bhtml\(\s*"([\w-]+)"\s*,\s*("[^"]*"|`[^`]*`)/g)) {
			const ws = words(m[2]!);
			groups.push(ws);
			onTag(m[1], ws);
			for (const w of ws) wildChildren.add(w);
		}
		for (const m of src.matchAll(/classList\.(?:add|toggle|replace)\(([^)]*)\)/g)) {
			const ws = words(m[1]!);
			onTag(undefined, ws);
			for (const w of ws) {
				wild.add(w);
				wildChildren.add(w);
				classList.add(w);
			}
		}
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
	for (const c of mentioned)
		if (!known.has(c)) {
			wild.add(c);
			wildChildren.add(c);
		}
	const meet = (a: string, b: string) => {
		if (a === b) return true;
		// A class no markup names may still come from a library or a generated string: it meets everything.
		if (!named(a) || !named(b) || !known.has(a) || !known.has(b)) return true;
		return wild.has(a) || wild.has(b) || pairs.has(`${a} ${b}`);
	};
	return { meet, wild, known, mentioned, tags, children, wildChildren, classList };
}

/** Splits a complex selector at its rightmost top-level combinator (`>`, `+`, `~`, or space). */
function splitLast(sel: string): { prefix: string; comb: string; last: string } {
	const s = sel.trim();
	let depth = 0;
	let lastStart = 0;
	let combAt = -1;
	for (let i = 0; i < s.length; i++) {
		const c = s[i]!;
		if (c === "(" || c === "[") depth++;
		else if (c === ")" || c === "]") depth--;
		else if (depth === 0 && /[\s>+~]/.test(c)) {
			if (combAt === -1) combAt = i;
			lastStart = i + 1;
		} else if (depth === 0) {
			combAt = -1;
		}
	}
	// Walk backward from lastStart to recover the combinator cleanly.
	if (lastStart === 0) return { prefix: "", comb: "", last: s };
	let p = lastStart - 1;
	while (p >= 0 && /\s/.test(s[p]!)) p--;
	let comb = " ";
	if (p >= 0 && /[>+~]/.test(s[p]!)) {
		comb = s[p]!;
		p--;
		while (p >= 0 && /\s/.test(s[p]!)) p--;
	}
	return { prefix: s.slice(0, p + 1).trim(), comb, last: s.slice(lastStart).trim() };
}

/** Splits a top-level comma-separated selector list (respecting nested parens/brackets). */
function splitArgs(sel: string): string[] {
	const out = [""];
	let depth = 0;
	for (const c of sel) {
		if (c === "(" || c === "[") depth++;
		else if (c === ")" || c === "]") depth--;
		if (c === "," && depth === 0) out.push("");
		else out[out.length - 1] += c;
	}
	return out.map((x) => x.trim()).filter(Boolean);
}

/** Expands top-level `:is(...)` and `:where(...)` (not inside `:not()`/`:has()`) into equivalent selector branches. */
function expandIs(sel: string, cap = 32): string[] {
	let depth = 0;
	for (let i = 0; i < sel.length; i++) {
		const c = sel[i]!;
		if (depth === 0 && c === ":" && /^(?::is|:where)\(/.test(sel.slice(i))) {
			const open = sel.indexOf("(", i);
			const group = balanced(sel, open);
			const args = splitArgs(group.slice(1, -1));
			const before = sel.slice(0, i);
			const after = sel.slice(open + group.length);
			// Inline only if each branch fits without rewriting combinators across compounds.
			const atStart = !before.trim() || /[\s>+~]$/.test(before);
			const safe = args.length > 0 && args.length <= cap && (atStart || args.every((a) => !splitLast(a).comb));
			if (safe) {
				const expanded: string[] = [];
				for (const arg of args) {
					for (const sub of expandIs(`${before}${arg}${after}`, Math.max(1, Math.floor(cap / args.length)))) {
						expanded.push(sub);
						if (expanded.length >= cap) return expanded;
					}
				}
				return expanded;
			}
			i = open + group.length - 1;
			continue;
		}
		if (c === "(" || c === "[") depth++;
		else if (c === ")" || c === "]") depth--;
	}
	return [sel];
}

/** A complex selector's subject: its last compound, the classes it requires, its element (or none), and its pseudo-element. */
export function subject(sel: string): { classes: string[]; pseudo: string; tag?: string } {
	const compound = splitLast(sel).last;
	// Classes inside :is(), :where(), :not() or :has() don't each have to be there: only the bare ones are required.
	let bare = "";
	let depth = 0;
	for (const c of compound) {
		if (c === "(" || c === "[") depth++;
		if (!depth) bare += c;
		if (c === ")" || c === "]") depth--;
	}
	return { classes: [...bare.matchAll(/\.([\w-]+)/g)].map((m) => m[1]!), pseudo: /::?(before|after|placeholder|marker|selection|backdrop|-webkit-[\w-]+)\b/.exec(bare)?.[1] ?? "", tag: /^([a-z][\w-]*)/i.exec(bare)?.[1]?.toLowerCase() };
}

/** The HTML element tags a compound can match from its explicit tag, `:root`, and its classes' markup tags (undefined = any). */
function tagsFor(meets: Meets, compound: string, s: { classes: string[]; tag?: string }): Set<string> | undefined {
	let bare = "";
	let depth = 0;
	for (const c of compound) {
		if (c === "(" || c === "[") depth++;
		if (!depth) bare += c;
		if (c === ")" || c === "]") depth--;
	}
	const explicit = s.tag ?? (/:root\b/.test(bare) ? "html" : undefined);
	let allowed = explicit ? new Set([explicit]) : undefined;
	for (const c of s.classes) {
		if (!meets.known.has(c)) continue;
		const ts = meets.tags.get(c);
		if (!ts || ts.has("*")) continue;
		if (!allowed) allowed = new Set(ts);
		else allowed = new Set([...allowed].filter((t) => ts.has(t)));
		if (allowed.size === 0) return allowed;
	}
	return allowed;
}

function mayMeetOne(meets: Meets, a: string, b: string): boolean {
	const pa = splitLast(a);
	const pb = splitLast(b);
	const sa = subject(pa.last);
	const sb = subject(pb.last);
	if (sa.pseudo !== sb.pseudo) return false;
	if (sa.tag && sb.tag && sa.tag !== sb.tag) return false;
	// A class the markup only puts on other elements can't meet one on this element.
	const ta = tagsFor(meets, pa.last, sa);
	const tb = tagsFor(meets, pb.last, sb);
	if (ta && ta.size === 0) return false;
	if (tb && tb.size === 0) return false;
	if (ta && tb && ![...ta].some((t) => tb.has(t))) return false;
	if (!sa.classes.every((x) => sb.classes.every((y) => meets.meet(x, y)))) return false;
	// For `>`, both parent compounds match the same parentElement, so they must meet too.
	if (pa.comb === ">" && pb.comb === ">" && !mayMeet(meets, pa.prefix, pb.prefix)) return false;
	// When a selector matches direct children of a known parent class (`P > ...`), a subject class on the other
	// selector can only match if the markup puts that class on a direct child of `P` (or classList toggles it).
	const childFits = (parentSel: string, childClasses: string[]) => {
		if (!childClasses.length) return true;
		for (const p of subject(parentSel).classes) {
			if (!meets.known.has(p) || meets.wildChildren.has(p)) continue;
			const allowed = meets.children.get(p);
			for (const c of childClasses) {
				if (meets.classList.has(c)) continue;
				if (!allowed?.has(c)) return false;
			}
		}
		return true;
	};
	if (pa.comb === ">" && !childFits(pa.prefix, sb.classes)) return false;
	if (pb.comb === ">" && !childFits(pb.prefix, sa.classes)) return false;
	// For a descendant combinator when the subject has no class, an ancestor class must at least be known to the markup
	// (an unused/dead ancestor selector can't wrap a live element).
	const ancestorKnown = (sel: string) => subject(sel).classes.every((c) => meets.mentioned.has(c));
	if (pa.comb === " " && !sa.classes.length && !ancestorKnown(pa.prefix)) return false;
	if (pb.comb === " " && !sb.classes.length && !ancestorKnown(pb.prefix)) return false;
	return true;
}

/** Whether one element (or pseudo-element) could match both complex selectors. */
export function mayMeet(meets: Meets, a: string, b: string): boolean {
	const as = expandIs(a);
	const bs = expandIs(b);
	return as.some((x) => bs.some((y) => mayMeetOne(meets, x, y)));
}
