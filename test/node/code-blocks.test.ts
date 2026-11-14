import { describe, expect, it } from "vitest";
import { CODE_WRAP_KEY, codeLabel, copyableText, fenceLanguage, HIGHLIGHT_LIMIT, highlightable, overflowSides, readCodeWrap, runsText, tokenKind, toRuns, writeCodeWrap } from "../../public/app/lib/code-blocks.ts";

// A reply's code blocks (ui/transcript/codeBlocks.ts): the header's language, the text the copy button copies, and
// Shiki's tokens (its CSS-variables theme, as ui/transcript/highlight.ts asks for them) as runs of one kind each.

describe("a fenced block's language", () => {
	it("is the word marked puts in the code element's class, lowercased", () => {
		expect(fenceLanguage("language-ts")).toBe("ts");
		expect(fenceLanguage("language-TypeScript")).toBe("typescript");
		expect(fenceLanguage("hljs language-bash")).toBe("bash");
		expect(fenceLanguage("language-c++")).toBe("c++");
		expect(fenceLanguage("language-objective-c")).toBe("objective-c");
	});

	it("is none for a block without one, or a word that isn't a language's name", () => {
		expect(fenceLanguage("")).toBe("");
		expect(fenceLanguage("highlighted")).toBe("");
		expect(fenceLanguage("language-")).toBe("");
		expect(fenceLanguage('language-"><img')).toBe("");
		expect(fenceLanguage(`language-${"x".repeat(40)}`)).toBe("");
	});

	it("labels the header as written, or text for none", () => {
		expect(codeLabel("typescript")).toBe("typescript");
		expect(codeLabel("")).toBe("text");
	});
});

describe("the copy button", () => {
	it("copies the block without the newline that ends it, so a pasted command doesn't run", () => {
		expect(copyableText("npm ci\n")).toBe("npm ci");
		expect(copyableText("a\nb\n\n")).toBe("a\nb\n");
		expect(copyableText("no newline")).toBe("no newline");
	});
});

describe("a block wider than its box", () => {
	it("fades the side it can still scroll to", () => {
		expect(overflowSides(0, 900, 600)).toBe("end");
		expect(overflowSides(150, 900, 600)).toBe("both");
		expect(overflowSides(300, 900, 600)).toBe("start");
		// Scroll positions land on fractions of a pixel.
		expect(overflowSides(299.5, 900, 600)).toBe("start");
		expect(overflowSides(0.5, 900, 600)).toBe("end");
	});

	it("doesn't fade a block that fits", () => {
		expect(overflowSides(0, 600, 600)).toBeUndefined();
		expect(overflowSides(0, 601, 600)).toBeUndefined();
	});
});

describe("colouring", () => {
	it("colours a block that names a language and isn't huge", () => {
		expect(highlightable("ts", "const a = 1;\n")).toBe(true);
		expect(highlightable("", "plain\n")).toBe(false);
		expect(highlightable("text", "plain\n")).toBe(false);
		expect(highlightable("ts", "")).toBe(false);
		expect(highlightable("ts", "x".repeat(HIGHLIGHT_LIMIT + 1))).toBe(false);
	});

	it("reads a token's kind from the theme's variable", () => {
		expect(tokenKind("var(--code-token-keyword)")).toBe("keyword");
		expect(tokenKind("var(--code-token-comment, #888)")).toBe("comment");
		expect(tokenKind("var(--code-token-string-expression)")).toBe("string");
		expect(tokenKind("var(--code-foreground)")).toBeUndefined();
		expect(tokenKind("#ff0000")).toBeUndefined();
		expect(tokenKind(undefined)).toBeUndefined();
	});

	it("joins neighbours of a kind (and the spaces between them) into one run", () => {
		const lines = [
			[
				{ content: "export", color: "var(--code-token-keyword)" },
				{ content: " ", color: "var(--code-foreground)" },
				{ content: "const", color: "var(--code-token-keyword)" },
				{ content: " ", color: "var(--code-foreground)" },
				{ content: "a", color: "var(--code-foreground)" },
				{ content: " = ", color: "var(--code-foreground)" },
				{ content: '"x"', color: "var(--code-token-string-expression)" },
				{ content: ";", color: "var(--code-foreground)" },
			],
			[],
		];
		const runs = toRuns(lines);
		expect(runs).toEqual([
			[
				["export const ", "keyword"],
				["a = ", undefined],
				['"x"', "string"],
				[";", undefined],
			],
			[],
		]);
		// The runs draw exactly the block's text, its last newline included.
		expect(runsText(runs)).toBe('export const a = "x";\n');
	});

	it("draws operators in the text's colour, though the theme calls them keywords", () => {
		const runs = toRuns([
			[
				{ content: "a", color: "var(--code-foreground)" },
				{ content: " ", color: "var(--code-foreground)" },
				{ content: "===", color: "var(--code-token-keyword)" },
				{ content: " b ", color: "var(--code-foreground)" },
				{ content: "&&", color: "var(--code-token-punctuation)" },
				{ content: " ", color: "var(--code-foreground)" },
				{ content: "typeof", color: "var(--code-token-keyword)" },
			],
		]);
		expect(runs).toEqual([
			[
				["a === b && ", undefined],
				["typeof", "keyword"],
			],
		]);
	});
});

describe("wrapping long lines, remembered on this device", () => {
	const memory = () => {
		const map = new Map<string, string>();
		return { getItem: (k: string) => map.get(k) ?? null, setItem: (k: string, v: string) => void map.set(k, v), removeItem: (k: string) => void map.delete(k), map };
	};

	it("is off until chosen, then kept, and cleared when turned off", () => {
		const store = memory();
		expect(readCodeWrap(() => store)).toBe(false);
		writeCodeWrap(() => store, true);
		expect(store.map.get(CODE_WRAP_KEY)).toBe("1");
		expect(readCodeWrap(() => store)).toBe(true);
		writeCodeWrap(() => store, false);
		expect(store.map.has(CODE_WRAP_KEY)).toBe(false);
		expect(readCodeWrap(() => store)).toBe(false);
	});

	it("reads as off, and writes nothing, where storage is blocked or refuses", () => {
		const blocked = () => {
			throw new DOMException("The operation is insecure.", "SecurityError");
		};
		expect(readCodeWrap(blocked)).toBe(false);
		expect(() => writeCodeWrap(blocked, true)).not.toThrow();
		const refuses = {
			getItem: () => {
				throw new Error("denied");
			},
			setItem: () => {
				throw new Error("QuotaExceededError");
			},
			removeItem: () => {
				throw new Error("denied");
			},
		};
		expect(readCodeWrap(() => refuses)).toBe(false);
		expect(() => writeCodeWrap(() => refuses, true)).not.toThrow();
		expect(() => writeCodeWrap(() => refuses, false)).not.toThrow();
		expect(readCodeWrap(() => undefined)).toBe(false);
	});
});
