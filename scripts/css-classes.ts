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
	named: (c: string) => boolean;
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

/** Whether a className expression only evaluates to static string literals (or empty/falsy): templates with `${`, helpers, and variables are dynamic. */
function isStaticClassExpr(expr: string): boolean {
	let s = expr.trim();
	if (s.startsWith("{") && balanced(s, 0) === s) s = s.slice(1, -1).trim();
	while (s.startsWith("(") && balanced(s, 0) === s) s = s.slice(1, -1).trim();
	if (!s || s === "undefined" || s === "null" || s === "false") return true;
	if ((s[0] === '"' || s[0] === "'" || s[0] === "`") && skipString(s, 0) === s.length) {
		return s[0] !== "`" || !s.includes("${");
	}
	let depth = 0;
	let qAt = -1;
	let qDepth = 0;
	let lastOr = -1;
	let lastAnd = -1;
	for (let i = 0; i < s.length; i++) {
		const c = s[i]!;
		if (c === "/" && s[i + 1] === "/") {
			const nl = s.indexOf("\n", i + 2);
			if (nl === -1) break;
			i = nl;
			continue;
		}
		if (c === "/" && s[i + 1] === "*") {
			const cl = s.indexOf("*/", i + 2);
			if (cl === -1) break;
			i = cl + 1;
			continue;
		}
		if (c === '"' || c === "'" || c === "`") {
			i = skipString(s, i) - 1;
			continue;
		}
		if (c === "(" || c === "[" || c === "{") depth++;
		else if (c === ")" || c === "]" || c === "}") depth--;
		else if (depth === 0) {
			if ((c === "|" && s[i + 1] === "|") || (c === "?" && s[i + 1] === "?")) {
				if (qAt === -1) lastOr = i;
				i++;
			} else if (c === "&" && s[i + 1] === "&") {
				if (qAt === -1) lastAnd = i;
				i++;
			} else if (c === "?" && s[i + 1] !== ".") {
				if (qAt === -1) qAt = i;
				else qDepth++;
			} else if (c === ":" && qAt !== -1) {
				if (qDepth === 0) {
					return isStaticClassExpr(s.slice(qAt + 1, i)) && isStaticClassExpr(s.slice(i + 1));
				}
				qDepth--;
			}
		}
	}
	if (lastOr !== -1) return isStaticClassExpr(s.slice(0, lastOr)) && isStaticClassExpr(s.slice(lastOr + 2));
	if (lastAnd !== -1) return isStaticClassExpr(s.slice(lastAnd + 2));
	return false;
}

/**
 * Scans JSX (.tsx) or HTML (.html) element nesting to record which classes sit on direct children of each parent
 * class. Any parent that directly contains an uppercase component, a non-JSX child `{expr}`, `dangerouslySetInnerHTML`,
 * a `ref`, a child with a dynamic/spread className, or any malformed tag/nesting goes into `wildChildren` so the check stays sound.
 */
function scanChildren(src: string, isHtml: boolean, children: Map<string, Set<string>>, wildChildren: Set<string>): void {
	type Frame = { tag: string; classes: string[] };
	const skipGap = (at: number, limit: number): number => {
		let i = at;
		while (i < limit) {
			if (/\s/.test(src[i]!)) {
				i++;
				continue;
			}
			if (!isHtml && src[i] === "/" && src[i + 1] === "/") {
				const nl = src.indexOf("\n", i + 2);
				i = nl === -1 ? limit : Math.min(nl + 1, limit);
				continue;
			}
			if (!isHtml && src[i] === "/" && src[i + 1] === "*") {
				const cl = src.indexOf("*/", i + 2);
				i = cl === -1 ? limit : Math.min(cl + 2, limit);
				continue;
			}
			break;
		}
		return i;
	};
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
	const parseOpenTag = (at: number, recordFail = true): { end: number; tag: string; selfClose: boolean; classes: string[]; dynamic: boolean; wildOwn: boolean } | undefined => {
		if (src[at + 1] === ">") return { end: at + 2, tag: "", selfClose: false, classes: [], dynamic: false, wildOwn: false };
		const m = /^<([A-Za-z][\w.-]*)(?=[\s/>])/.exec(src.slice(at, at + 80));
		if (!m) return undefined;
		const tag = m[1]!;
		let i = at + 1 + tag.length;
		const classes: string[] = [];
		let dynamic = false;
		let wildOwn = false;
		const fail = () => {
			if (recordFail) for (const c of classes) wildChildren.add(c);
			return undefined;
		};
		while (i < src.length) {
			i = skipGap(i, src.length);
			if (i >= src.length) return fail();
			if (src[i] === "/" && src[i + 1] === ">") return { end: i + 2, tag, selfClose: true, classes, dynamic, wildOwn };
			if (src[i] === ">") return { end: i + 1, tag, selfClose: isHtml && HTML_VOID.has(tag.toLowerCase()), classes, dynamic, wildOwn };
			if (!isHtml && src[i] === "{") {
				const expr = balanced(src, i);
				if (/^\{\s*\.\.\./.test(expr)) {
					dynamic = true;
					wildOwn = true;
				}
				i += expr.length;
				continue;
			}
			const am = /^([A-Za-z_:][\w:.-]*)/.exec(src.slice(i, i + 64));
			if (!am) return fail();
			const attr = am[1]!;
			i += attr.length;
			i = skipGap(i, src.length);
			if (src[i] !== "=") continue;
			i++;
			i = skipGap(i, src.length);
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
			} else return fail();
			if (!isHtml && (attr === "dangerouslySetInnerHTML" || attr === "ref")) wildOwn = true;
			if ((isHtml && attr === "class") || (!isHtml && attr === "className")) {
				const ws = words(val);
				classes.push(...ws);
				if (!isHtml && !isStaticClassExpr(val)) dynamic = true;
			}
		}
		return fail();
	};
	/** Purely skips a JSX element from `<` to past its closing tag, without recording children. */
	const skipJsx = (at: number, limit: number): number | undefined => {
		const open = parseOpenTag(at, false);
		if (!open || open.end > limit) return undefined;
		if (open.selfClose || (!isHtml && HTML_VOID.has(open.tag.toLowerCase()))) return open.end;
		let i = open.end;
		while (i < limit) {
			const c = src[i]!;
			if (!isHtml && c === "{") {
				i += balanced(src, i).length;
				continue;
			}
			if (c === "<") {
				const cm = /^<\/([A-Za-z][\w.-]*)?\s*>/.exec(src.slice(i, Math.min(limit, i + 80)));
				if (cm) return (cm[1] ?? "") === open.tag ? i + cm[0].length : undefined;
				const nested = skipJsx(i, limit);
				if (nested !== undefined) {
					i = nested;
					continue;
				}
			}
			i++;
		}
		return undefined;
	};
	const handleElement = (open: NonNullable<ReturnType<typeof parseOpenTag>>, end: number, stack: Frame[]): number => {
		if (/^[A-Z]/.test(open.tag)) {
			markParentWild(stack);
			for (const c of open.classes) wildChildren.add(c);
		} else if (open.tag) {
			recordChild(stack, open.classes, open.dynamic);
			if (open.wildOwn) for (const c of open.classes) wildChildren.add(c);
			else for (const c of open.classes) if (!children.has(c)) children.set(c, new Set());
		}
		if (open.selfClose || (!isHtml && HTML_VOID.has(open.tag.toLowerCase()))) return open.end;
		return scanChildrenMode(open.end, end, { tag: open.tag, classes: open.classes }, stack);
	};
	/** Scans all non-nested `return` statements in a `.map` callback block; returns true only if every return yields pure JSX/inert values. */
	const scanBlockReturns = (start: number, end: number, stack: Frame[]): boolean => {
		let sawReturn = false;
		let allOk = true;
		let i = start;
		let prev = "";
		let prevWord = "";
		while (i < end) {
			const next = skipGap(i, end);
			if (next !== i) {
				i = next;
				continue;
			}
			const c = src[i]!;
			if (c === '"' || c === "'" || c === "`") {
				i = skipString(src, i);
				prev = '"';
				prevWord = "";
				continue;
			}
			// Skip nested arrow/function bodies so their returns don't count as the .map callback's returns.
			if (c === "=" && src[i + 1] === ">") {
				i = skipGap(i + 2, end);
				if (i < end && src[i] === "{") {
					const body = balanced(src, i);
					scanCode(i + 1, Math.min(end, i + body.length - 1), []);
					i += body.length;
				}
				prev = ">";
				prevWord = "";
				continue;
			}
			if (c === "(" || c === "[") {
				const grp = balanced(src, i);
				scanCode(i + 1, Math.min(end, i + grp.length - 1), []);
				i += grp.length;
				prev = c === "(" ? ")" : "]";
				prevWord = "";
				continue;
			}
			if (c === "<" && (!prev || /[^a-zA-Z0-9_$)\]]/.test(prev) || JSX_PREV_KW.has(prevWord))) {
				const open = parseOpenTag(i);
				if (open) {
					i = handleElement(open, end, []);
					prev = ">";
					prevWord = "";
					continue;
				}
			}
			if (/[A-Za-z_$]/.test(c)) {
				let j = i + 1;
				while (j < end && /[\w$]/.test(src[j]!)) j++;
				const word = src.slice(i, j);
				if (word === "function" && prev !== ".") {
					let k = skipGap(j, end);
					if (k < end && /[A-Za-z_$]/.test(src[k]!)) {
						while (k < end && /[\w$]/.test(src[k]!)) k++;
						k = skipGap(k, end);
					}
					if (k < end && src[k] === "(") k = skipGap(k + balanced(src, k).length, end);
					if (k < end && src[k] === "{") {
						const body = balanced(src, k);
						scanCode(k + 1, Math.min(end, k + body.length - 1), []);
						i = k + body.length;
						prev = "}";
						prevWord = "";
						continue;
					}
				}
				if (word === "return" && prev !== ".") {
					sawReturn = true;
					const exprStart = skipGap(j, end);
					if (exprStart >= end || src[exprStart] === ";" || src[exprStart] === "}") {
						i = exprStart + (src[exprStart] === ";" ? 1 : 0);
						prev = ";";
						prevWord = "";
						continue;
					}
					// Find the end of the returned expression at depth 0.
					let k = exprStart;
					let kPrev = "";
					let kWord = "";
					while (k < end) {
						const nk = skipGap(k, end);
						if (nk !== k) {
							k = nk;
							continue;
						}
						const ch = src[k]!;
						if (ch === ";" || ch === "}") break;
						if (ch === '"' || ch === "'" || ch === "`") {
							k = skipString(src, k);
							kPrev = '"';
							kWord = "";
							continue;
						}
						if (ch === "(" || ch === "[" || ch === "{") {
							k += balanced(src, k).length;
							kPrev = ")";
							kWord = "";
							continue;
						}
						if (ch === "<" && (!kPrev || /[^a-zA-Z0-9_$)\]]/.test(kPrev) || JSX_PREV_KW.has(kWord))) {
							const jsxEnd = skipJsx(k, end);
							if (jsxEnd !== undefined) {
								k = jsxEnd;
								kPrev = ">";
								kWord = "";
								continue;
							}
						}
						if (/[A-Za-z_$]/.test(ch)) {
							let m = k + 1;
							while (m < end && /[\w$]/.test(src[m]!)) m++;
							kWord = src.slice(k, m);
							kPrev = src[m - 1]!;
							k = m;
							continue;
						}
						kPrev = ch;
						kWord = "";
						k++;
					}
					const ok = scanChildExpr(exprStart, k, stack);
					allOk = allOk && ok;
					i = k < end && src[k] === ";" ? k + 1 : k;
					prev = ";";
					prevWord = "";
					continue;
				}
				prevWord = word;
				prev = src[j - 1]!;
				i = j;
				continue;
			}
			prev = c;
			prevWord = "";
			i++;
		}
		return sawReturn && allOk;
	};
	/**
	 * Scans a JSX child expression `{expr}` and returns true only when every value it can render is static JSX,
	 * fragments, or inert primitives (`null`, `undefined`, booleans, strings, numbers). Anything else (e.g. `{cond ? <b/> : icon}`,
	 * `{children}`, `{fn()}`) returns false so the enclosing parent goes into `wildChildren`.
	 */
	const scanChildExpr = (start: number, end: number, stack: Frame[]): boolean => {
		let a = skipGap(start, end);
		let b = end;
		while (b > a && /\s/.test(src[b - 1]!)) b--;
		while (a < b && src[a] === "(") {
			const grp = balanced(src, a);
			if (a + grp.length <= b && skipGap(a + grp.length, b) === b) {
				b = a + grp.length - 1;
				a = skipGap(a + 1, b);
				while (b > a && /\s/.test(src[b - 1]!)) b--;
				continue;
			}
			break;
		}
		if (a >= b) return true;
		// String/template literal (always renders text, never an element).
		if (src[a] === '"' || src[a] === "'" || src[a] === "`") {
			const next = skipString(src, a);
			if (next <= b && skipGap(next, b) === b) return true;
		}
		// Null, undefined, boolean, or number literal (renders nothing or text).
		const prim = /^(?:null|undefined|false|true|\d+(?:\.\d+)?|\.\d+)\b/.exec(src.slice(a, Math.min(b, a + 32)));
		if (prim && skipGap(a + prim[0].length, b) === b) return true;
		// Single JSX element or fragment spanning the entire expression.
		if (src[a] === "<") {
			const open = parseOpenTag(a);
			if (open) {
				const after = handleElement(open, b, stack);
				if (skipGap(after, b) === b) return true;
				scanCode(after, b, []);
				return false;
			}
		}
		// Array literal of child expressions.
		if (src[a] === "[") {
			const grp = balanced(src, a);
			if (a + grp.length <= b && skipGap(a + grp.length, b) === b) {
				const items: [number, number][] = [];
				let itemStart = a + 1;
				const innerEnd = a + grp.length - 1;
				let i = itemStart;
				let prev = "";
				let prevWord = "";
				while (i < innerEnd) {
					const ni = skipGap(i, innerEnd);
					if (ni !== i) {
						i = ni;
						continue;
					}
					const c = src[i]!;
					if (c === '"' || c === "'" || c === "`") {
						i = skipString(src, i);
						prev = '"';
						prevWord = "";
					} else if (c === "(" || c === "[" || c === "{") {
						i += balanced(src, i).length;
						prev = ")";
						prevWord = "";
					} else if (c === "<" && (!prev || /[^a-zA-Z0-9_$)\]]/.test(prev) || JSX_PREV_KW.has(prevWord))) {
						const jsxEnd = skipJsx(i, innerEnd);
						if (jsxEnd !== undefined) {
							i = jsxEnd;
							prev = ">";
							prevWord = "";
						} else {
							prev = c;
							prevWord = "";
							i++;
						}
					} else if (c === ",") {
						items.push([itemStart, i]);
						itemStart = i + 1;
						prev = c;
						prevWord = "";
						i++;
					} else if (/[A-Za-z_$]/.test(c)) {
						let j = i + 1;
						while (j < innerEnd && /[\w$]/.test(src[j]!)) j++;
						prevWord = src.slice(i, j);
						prev = src[j - 1]!;
						i = j;
					} else {
						prev = c;
						prevWord = "";
						i++;
					}
				}
				items.push([itemStart, innerEnd]);
				let allOk = true;
				for (const [s0, e0] of items) {
					if (skipGap(s0, e0) < e0) allOk = scanChildExpr(s0, e0, stack) && allOk;
				}
				return allOk;
			}
		}
		// Scan for top-level ternary (`? :`), logical (`||`, `??`, `&&`), or trailing `.map(...)`.
		let qAt = -1;
		let qDepth = 0;
		let colonAt = -1;
		let lastOr = -1;
		let lastAnd = -1;
		let mapParenAt = -1;
		let i = a;
		let prev = "";
		let prevWord = "";
		while (i < b) {
			const ni = skipGap(i, b);
			if (ni !== i) {
				i = ni;
				continue;
			}
			const c = src[i]!;
			if (c === '"' || c === "'" || c === "`") {
				i = skipString(src, i);
				prev = '"';
				prevWord = "";
				continue;
			}
			if (c === "(" || c === "[" || c === "{") {
				const grp = balanced(src, i);
				if (c === "(" && qAt === -1 && prevWord === "map" && i + grp.length <= b && skipGap(i + grp.length, b) === b) {
					// Confirm `.map(` (not a bare `map(` or `flatMap(`).
					let p = i - 1;
					while (p >= a && /\s/.test(src[p]!)) p--;
					if (p >= a + 3 && src.slice(p - 3, p + 1) === ".map") mapParenAt = i;
				}
				i += grp.length;
				prev = c === "(" ? ")" : c === "[" ? "]" : "}";
				prevWord = "";
				continue;
			}
			if (c === "<" && (!prev || /[^a-zA-Z0-9_$)\]]/.test(prev) || JSX_PREV_KW.has(prevWord))) {
				const jsxEnd = skipJsx(i, b);
				if (jsxEnd !== undefined) {
					i = jsxEnd;
					prev = ">";
					prevWord = "";
					continue;
				}
			}
			if ((c === "|" && src[i + 1] === "|") || (c === "?" && src[i + 1] === "?")) {
				if (qAt === -1) lastOr = i;
				prev = c;
				prevWord = "";
				i += 2;
				continue;
			}
			if (c === "&" && src[i + 1] === "&") {
				if (qAt === -1) lastAnd = i;
				prev = c;
				prevWord = "";
				i += 2;
				continue;
			}
			if (c === "?" && src[i + 1] !== ".") {
				if (qAt === -1) qAt = i;
				else qDepth++;
				prev = c;
				prevWord = "";
				i++;
				continue;
			}
			if (c === ":" && qAt !== -1) {
				if (qDepth === 0 && colonAt === -1) {
					colonAt = i;
					break;
				}
				if (qDepth > 0) qDepth--;
				prev = c;
				prevWord = "";
				i++;
				continue;
			}
			if (/[A-Za-z_$]/.test(c)) {
				let j = i + 1;
				while (j < b && /[\w$]/.test(src[j]!)) j++;
				prevWord = src.slice(i, j);
				prev = src[j - 1]!;
				i = j;
				continue;
			}
			prev = c;
			prevWord = "";
			i++;
		}
		if (qAt !== -1 && colonAt !== -1) {
			scanCode(a, qAt, []);
			const ok1 = scanChildExpr(qAt + 1, colonAt, stack);
			const ok2 = scanChildExpr(colonAt + 1, b, stack);
			return ok1 && ok2;
		}
		if (lastOr !== -1) {
			const ok1 = scanChildExpr(a, lastOr, stack);
			const ok2 = scanChildExpr(lastOr + 2, b, stack);
			return ok1 && ok2;
		}
		if (lastAnd !== -1) {
			scanCode(a, lastAnd, []);
			return scanChildExpr(lastAnd + 2, b, stack);
		}
		if (mapParenAt !== -1) {
			const grp = balanced(src, mapParenAt);
			const argStart = skipGap(mapParenAt + 1, mapParenAt + grp.length - 1);
			// Find the end of the first argument to `.map(cb, thisArg?)`.
			let argEnd = mapParenAt + grp.length - 1;
			let k = argStart;
			let kPrev = "";
			let kWord = "";
			while (k < argEnd) {
				const nk = skipGap(k, argEnd);
				if (nk !== k) {
					k = nk;
					continue;
				}
				const ch = src[k]!;
				if (ch === ",") {
					argEnd = k;
					break;
				}
				if (ch === '"' || ch === "'" || ch === "`") {
					k = skipString(src, k);
					kPrev = '"';
					kWord = "";
				} else if (ch === "(" || ch === "[" || ch === "{") {
					k += balanced(src, k).length;
					kPrev = ")";
					kWord = "";
				} else if (ch === "<" && (!kPrev || /[^a-zA-Z0-9_$)\]]/.test(kPrev) || JSX_PREV_KW.has(kWord))) {
					const jsxEnd = skipJsx(k, argEnd);
					if (jsxEnd !== undefined) {
						k = jsxEnd;
						kPrev = ">";
						kWord = "";
					} else {
						kPrev = ch;
						kWord = "";
						k++;
					}
				} else if (/[A-Za-z_$]/.test(ch)) {
					let m = k + 1;
					while (m < argEnd && /[\w$]/.test(src[m]!)) m++;
					kWord = src.slice(k, m);
					kPrev = src[m - 1]!;
					k = m;
				} else {
					kPrev = ch;
					kWord = "";
					k++;
				}
			}
			// Check for arrow callback `(...) => ...` or `function(...) { ... }`.
			let arrowAt = -1;
			for (let m = argStart; m < argEnd; ) {
				const nm = skipGap(m, argEnd);
				if (nm !== m) {
					m = nm;
					continue;
				}
				const ch = src[m]!;
				if (ch === "=" && src[m + 1] === ">") {
					arrowAt = m;
					break;
				}
				if (ch === '"' || ch === "'" || ch === "`") m = skipString(src, m);
				else if (ch === "(" || ch === "[" || ch === "{") m += balanced(src, m).length;
				else m++;
			}
			if (arrowAt !== -1) {
				const bodyStart = skipGap(arrowAt + 2, argEnd);
				if (bodyStart < argEnd && src[bodyStart] === "{") {
					const body = balanced(src, bodyStart);
					if (bodyStart + body.length <= argEnd && skipGap(bodyStart + body.length, argEnd) === argEnd) {
						return scanBlockReturns(bodyStart + 1, bodyStart + body.length - 1, stack);
					}
				} else {
					return scanChildExpr(bodyStart, argEnd, stack);
				}
			} else if (/^(?:async\s+)?function\b/.test(src.slice(argStart, argEnd))) {
				let m = argStart;
				while (m < argEnd && src[m] !== "{") {
					if (src[m] === "(") m += balanced(src, m).length;
					else m++;
				}
				if (m < argEnd && src[m] === "{") {
					const body = balanced(src, m);
					if (m + body.length <= argEnd && skipGap(m + body.length, argEnd) === argEnd) {
						return scanBlockReturns(m + 1, m + body.length - 1, stack);
					}
				}
			}
		}
		scanCode(a, b, []);
		return false;
	};
	const scanChildrenMode = (start: number, end: number, frame: Frame, stack: Frame[]): number => {
		stack.push(frame);
		let i = start;
		while (i < end) {
			const c = src[i]!;
			if (!isHtml && c === "{") {
				const expr = balanced(src, i);
				if (!scanChildExpr(i + 1, i + expr.length - 1, stack)) markParentWild(stack);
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
					i = handleElement(open, end, stack);
					continue;
				}
				if (!isHtml) markParentWild(stack);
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
					i = handleElement(open, end, stack);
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

/** The balanced text from an opening bracket at `at` to its match, skipping strings and JS/CSS comments. */
function balanced(src: string, at: number): string {
	const open = src[at]!;
	const close = open === "{" ? "}" : open === "(" ? ")" : "]";
	let depth = 0;
	for (let i = at; i < src.length; i++) {
		const c = src[i]!;
		if (c === "/" && src[i + 1] === "/") {
			const nl = src.indexOf("\n", i + 2);
			if (nl === -1) return src.slice(at);
			i = nl;
		} else if (c === "/" && src[i + 1] === "*") {
			const cl = src.indexOf("*/", i + 2);
			if (cl === -1) return src.slice(at);
			i = cl + 1;
		} else if (c === '"' || c === "'" || c === "`") {
			i = skipString(src, i) - 1;
		} else if (c === open) depth++;
		else if (c === close && --depth === 0) return src.slice(at, i + 1);
	}
	return src.slice(at);
}

/** The words of every string literal in an expression (a template's fixed parts and interpolations too). */
function words(expr: string): string[] {
	const out: string[] = [];
	for (let i = 0; i < expr.length; i++) {
		const c = expr[i]!;
		if (c === "/" && expr[i + 1] === "/") {
			const nl = expr.indexOf("\n", i + 2);
			if (nl === -1) break;
			i = nl;
		} else if (c === "/" && expr[i + 1] === "*") {
			const cl = expr.indexOf("*/", i + 2);
			if (cl === -1) break;
			i = cl + 1;
		} else if (c === '"' || c === "'" || c === "`") {
			const end = skipString(expr, i);
			const raw = expr.slice(i + 1, end - (expr[end - 1] === c ? 1 : 0));
			if (c === "`") {
				let fixed = "";
				for (let j = 0; j < raw.length; j++) {
					if (raw[j] === "\\") {
						fixed += raw[j]! + (raw[j + 1] ?? "");
						j++;
					} else if (raw[j] === "$" && raw[j + 1] === "{") {
						const inner = balanced(raw, j + 1);
						out.push(...words(inner.slice(1, -1)));
						fixed += " ";
						j += inner.length;
					} else fixed += raw[j]!;
				}
				out.push(...fixed.split(/\s+/).filter((w) => /^-?[a-z_][\w-]*$/i.test(w)));
			} else {
				out.push(...raw.split(/\s+/).filter((w) => /^-?[a-z_][\w-]*$/i.test(w)));
			}
			i = end - 1;
		}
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
	// "device-" + id) is mentioned, but not where it lands, so it meets everything. A class no source names may still
	// come from a library (e.g. .hljs) or generated string, so it also meets everything.
	const mentioned = new Set<string>();
	const rawPrefixes = new Set<string>();
	for (const file of walk(root)) {
		const src = readFileSync(file, "utf8");
		const staticMarkup = file.endsWith(".tsx") || file.endsWith(".html");
		if (staticMarkup) scanChildren(src, file.endsWith(".html"), children, wildChildren);
		// A string that could be a class list: one to three lowercase class names (prose is longer, or capitalised).
		for (const m of src.matchAll(/"([^"\n]*)"|'([^'\n]*)'|`([^`]*)`/g)) {
			const text = (m[1] ?? m[2] ?? m[3] ?? "").replace(/\$\{[^}]*\}/g, " ").trim();
			if (/^[a-z][a-z0-9-]*(?: +[a-z][a-z0-9-]*){0,2} *-?$/.test(text)) {
				for (const w of text.split(/\s+/)) {
					if (w.endsWith("-")) rawPrefixes.add(w);
					mentioned.add(w.replace(/-$/, ""));
				}
			}
		}
		for (const m of src.matchAll(/\bclass:\s*("[^"]*"|`[^`]*`)/g)) {
			const ws = words(m[1]!);
			groups.push(ws);
			onTag(undefined, ws);
			if (!isStaticClassExpr(m[1]!)) for (const w of ws) wild.add(w);
			for (const w of ws) wildChildren.add(w);
		}
		// JSX and DOM: className="…", className={…}, el.className = …;
		for (const m of src.matchAll(/\bclassName\s*(=)\s*/g)) {
			const at = m.index! + m[0].length;
			const c = src[at];
			const expr = c === "{" ? balanced(src, at) : c === '"' || c === "'" || c === "`" ? src.slice(at, skipString(src, at)) : src.slice(at, src.indexOf(";", at));
			const ws = words(expr);
			// The element: the JSX tag this className sits in (a component's name is no element: any).
			const open = src.lastIndexOf("<", m.index!);
			const tag = /^<([a-z][\w-]*)\b/.exec(src.slice(open, m.index!))?.[1];
			const inElement = Boolean(tag && !/[<>]/.test(src.slice(open + 1, m.index!).replace(/\{[^{}]*\}/g, "")));
			onTag(inElement ? tag : undefined, ws);
			if (!staticMarkup || !inElement) for (const w of ws) wildChildren.add(w);
			// A className built from a template with ${...}, a helper (cx(...)), or a variable can meet any class.
			if (!isStaticClassExpr(expr)) for (const w of ws) wild.add(w);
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
			if (!isStaticClassExpr(m[2]!)) for (const w of ws) wild.add(w);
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
	const prefixSet = new Set<string>(rawPrefixes);
	for (const w of mentioned) {
		if (w.endsWith("-")) prefixSet.add(w);
		else if ([...mentioned].some((x) => x !== w && x.startsWith(`${w}-`))) prefixSet.add(`${w}-`);
	}
	const prefixes = [...prefixSet];
	const named = (c: string) => mentioned.has(c) || prefixes.some((p) => c.startsWith(p));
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
	return { meet, named, wild, known, mentioned, tags, children, wildChildren, classList };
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

/** Expands top-level `:is(...)` and `:where(...)` (not inside `:not()`/`:has()`) into equivalent selector branches when sound. */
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
			// Inline only when concatenation preserves CSS syntax and combinator meaning:
			// - never join a type/universal selector onto a preceding compound (`.foo:is(button, a)` -> `.foobutton`);
			// - never inline an argument with a combinator after any preceding compound/combinator (`div > :is(.a .b)`);
			// - never truncate branches past `cap` (leave unexpanded so the check answers may-meet).
			const onlyAtStart = !before.trim();
			const atCompoundStart = onlyAtStart || /[\s>+~]$/.test(before);
			const hasComb = args.some((a) => Boolean(splitLast(a).comb));
			const safeBefore = atCompoundStart || args.every((a) => /^[.#\[:]/.test(a));
			const safeAfter = !after || !/^[a-zA-Z_*]/.test(after);
			const safe = args.length > 0 && args.length <= cap && safeBefore && safeAfter && (!hasComb || onlyAtStart);
			if (safe) {
				const expanded: string[] = [];
				let overflow = false;
				for (const arg of args) {
					const subs = expandIs(`${before}${arg}${after}`, cap - expanded.length);
					if (expanded.length + subs.length > cap) {
						overflow = true;
						break;
					}
					expanded.push(...subs);
				}
				if (!overflow) return expanded;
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
	// When a selector matches direct children of a known parent class (`P > ...`), a statically-placed subject class
	// on the other selector can only match if the markup puts that class on a direct child of `P`. Any child class that
	// is unknown, unnamed, wild, or toggled via classList could land anywhere, and a parent class never seen by
	// scanChildren has unknown children (wild), not none.
	const childFits = (parentSel: string, childClasses: string[]) => {
		if (!childClasses.length) return true;
		for (const p of subject(parentSel).classes) {
			if (!meets.known.has(p) || meets.wildChildren.has(p)) continue;
			const allowed = meets.children.get(p);
			if (!allowed) continue;
			for (const c of childClasses) {
				if (!meets.named(c) || !meets.known.has(c) || meets.wild.has(c) || meets.classList.has(c)) continue;
				if (!allowed.has(c)) return false;
			}
		}
		return true;
	};
	if (pa.comb === ">" && !childFits(pa.prefix, sb.classes)) return false;
	if (pb.comb === ">" && !childFits(pb.prefix, sa.classes)) return false;
	return true;
}

/** Whether one element (or pseudo-element) could match both complex selectors. */
export function mayMeet(meets: Meets, a: string, b: string): boolean {
	const as = expandIs(a);
	const bs = expandIs(b);
	return as.some((x) => bs.some((y) => mayMeetOne(meets, x, y)));
}
