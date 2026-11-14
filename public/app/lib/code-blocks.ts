/*
 * A reply's code blocks, the parts with no page in them (ui/transcript/codeBlocks.ts draws them): the language a fence
 * names, the words its header shows, the text its copy button copies, and Shiki's tokens as runs of one kind each.
 */

/** The longest block that is coloured: past it, a block is left plain (the regex engine is slow on huge text). */
export const HIGHLIGHT_LIMIT = 20_000;

/**
 * The language a fenced block names, from its code element's class (marked draws ```ts as `class="language-ts"`),
 * lowercased; "" for none, or for a name that isn't one (the fence's word is the agent's, not ours).
 */
export function fenceLanguage(className: string): string {
	const name = /(?:^|\s)language-(\S+)/.exec(className)?.[1] ?? "";
	return /^[a-z0-9][a-z0-9_+#.-]{0,31}$/i.test(name) ? name.toLowerCase() : "";
}

/** The header's name for a block: its fence's word as written (typescript, bash), or "text" for a block with none. */
export function codeLabel(language: string): string {
	return language || "text";
}

/** What the copy button copies: the block's text without the newline that ends it, so a pasted command doesn't run. */
export function copyableText(text: string): string {
	return text.endsWith("\n") ? text.slice(0, -1) : text;
}

/** Whether a block is coloured: it names a language, and it isn't so long that colouring it would stall the page. */
export function highlightable(language: string, text: string): boolean {
	return language !== "" && language !== "text" && text.length > 0 && text.length <= HIGHLIGHT_LIMIT;
}

/**
 * A token's kind, from the colour Shiki's CSS-variables theme gives it (`var(--code-token-keyword)`): the class its
 * span takes. The plain foreground has none (it is the block's own colour), and a string's interpolated part is a string.
 */
export function tokenKind(color: string | undefined): string | undefined {
	const kind = /^var\(--code-(?:token-)?([a-z]+(?:-[a-z]+)*)/.exec(color ?? "")?.[1];
	if (kind === undefined || kind === "foreground" || kind === "background") return undefined;
	return kind === "string-expression" ? "string" : kind;
}

/**
 * Which side(s) a block wider than its box can still be scrolled to, for its edge fade: "end" at the start of the scroll,
 * "start" at its end, "both" between; undefined for a block that fits (a pixel of rounding is fitting).
 */
export function overflowSides(scrollLeft: number, scrollWidth: number, clientWidth: number): "start" | "end" | "both" | undefined {
	const max = scrollWidth - clientWidth;
	if (max <= 1) return undefined;
	const left = Math.abs(scrollLeft);
	return left <= 1 ? "end" : left >= max - 1 ? "start" : "both";
}

/** Where this device keeps whether code blocks wrap their long lines (every block's Wrap button sets it). */
export const CODE_WRAP_KEY = "pi-term.codeWrap";

/**
 * Whether code blocks wrap on this device. `storage` is asked for lazily: reading localStorage itself throws where site
 * data is blocked, and a private window may refuse it. Anything that fails reads as not wrapped (the default: sideways).
 */
export function readCodeWrap(storage: () => Pick<Storage, "getItem"> | undefined): boolean {
	try {
		return storage()?.getItem(CODE_WRAP_KEY) === "1";
	} catch {
		return false;
	}
}

/** Remember the choice on this device; a storage that refuses leaves it for this page only. */
export function writeCodeWrap(storage: () => Pick<Storage, "setItem" | "removeItem"> | undefined, wrap: boolean): void {
	try {
		const store = storage();
		if (wrap) store?.setItem(CODE_WRAP_KEY, "1");
		else store?.removeItem(CODE_WRAP_KEY);
	} catch {}
}

export type Token = { content: string; color?: string };
/** One line's text in runs, each with the kind it is coloured as (undefined: the plain foreground). */
export type Run = [text: string, kind: string | undefined];

/** Shiki's lines of tokens as lines of runs, neighbours of the same kind joined, so a block draws as few spans as it can. */
export function toRuns(lines: Token[][]): Run[][] {
	return lines.map((line) => {
		const runs: Run[] = [];
		for (const token of line) {
			if (token.content === "") continue;
			let kind = tokenKind(token.color);
			// The theme colours operators (=, =>, ===, &&) as keywords; drawn in the text's colour, a block reads calmer.
			if ((kind === "keyword" || kind === "punctuation") && !/[\p{L}\p{N}]/u.test(token.content)) kind = undefined;
			const last = runs.at(-1);
			// Spaces between two tokens of a kind take that kind: one span, not three.
			if (last !== undefined && (last[1] === kind || (kind === undefined && token.content.trim() === "" && last[1] !== undefined))) last[0] += token.content;
			else runs.push([token.content, kind]);
		}
		return runs;
	});
}

/** The text runs draw: their lines joined by newlines. A block's runs are used only when this is its text exactly. */
export function runsText(lines: Run[][]): string {
	return lines.map((line) => line.map(([text]) => text).join("")).join("\n");
}
