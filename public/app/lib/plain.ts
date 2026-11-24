/*
 * Markdown as the words it shows, for a line that can't draw it (a preview, a folded card's first line, a row's summary,
 * a tooltip): parsed by marked, as a reply is, so `**bold**`, `- ` lists, `# ` headings, `[words](url)`, images, code
 * ticks and fences never show as written. A link keeps its words, an image its alt text, code its text.
 */
import { Marked, type Token, type TokenizerObject, type Tokens } from "marked";

// Strikethrough only with double tildes, as lib/markdown.ts draws it: a path like ~/workspace/a.gif keeps its tilde.
const plain = new Marked({
	tokenizer: {
		del(this: { lexer: { inlineTokens: (src: string) => unknown[] } }, src: string) {
			const cap = /^~~(?=[^\s~])([\s\S]*?[^\s~])~~(?=[^~]|$)/.exec(src);
			if (cap) return { type: "del", raw: cap[0], text: cap[1], tokens: this.lexer.inlineTokens(cap[1] ?? "") };
			return undefined;
		},
	} as unknown as TokenizerObject,
});

/** Each token's words, its blocks apart by `\n`. */
function words(tokens: readonly Token[] | undefined): string {
	if (!tokens) return "";
	let out = "";
	for (const token of tokens) {
		switch (token.type) {
			case "space":
			case "hr":
			case "def":
				continue;
			case "br":
				out += "\n";
				continue;
			case "code":
				out += `${(token as Tokens.Code).text}\n`;
				continue;
			case "codespan":
				out += (token as Tokens.Codespan).text;
				continue;
			case "image":
				out += (token as Tokens.Image).text;
				continue;
			case "html":
				// Raw HTML as written, as quoted text shows it (lib/markdown.ts quotedMarkdown): `<widget>` stays `<widget>`.
				out += (token as Tokens.HTML).text;
				continue;
			case "list":
				for (const item of (token as Tokens.List).items) out += `${words(item.tokens).trim()}\n`;
				continue;
			case "table": {
				const table = token as Tokens.Table;
				for (const row of [table.header, ...table.rows]) out += `${row.map((cell) => words(cell.tokens).trim()).join(" ")}\n`;
				continue;
			}
			case "escape":
				out += (token as Tokens.Escape).text;
				continue;
			case "text":
				// Words, where a character reference stands for its character; code (above) keeps its text as written.
				out += (token as Tokens.Text).tokens ? words((token as Tokens.Text).tokens) : decode((token as Tokens.Text).text);
				continue;
			default: {
				const nested = (token as { tokens?: Token[] }).tokens;
				const text = nested ? words(nested) : decode((token as { text?: string }).text ?? "");
				const block = token.type === "paragraph" || token.type === "heading" || token.type === "blockquote";
				out += block ? `${text.trim()}\n` : text;
			}
		}
	}
	return out;
}

/** Character references marked leaves in a text token as written (`&amp;`), as the characters they stand for. */
function decode(text: string): string {
	return text.replace(/&(amp|lt|gt|quot|#39|#x27);/g, (_, name: string) => ({ amp: "&", lt: "<", gt: ">", quot: '"', "#39": "'", "#x27": "'" })[name] ?? _);
}

/** The words of some Markdown, its blocks and lines kept apart by `\n`. */
export function plainLines(text: string): string[] {
	let tokens: Token[];
	try {
		tokens = plain.lexer(String(text ?? ""));
	} catch {
		return String(text ?? "").split("\n");
	}
	return words(tokens)
		.split("\n")
		.map((line) => line.replace(/\s+/g, " ").trim())
		.filter(Boolean);
}

/** The words of some Markdown on one line. */
export function plainWords(text: string): string {
	return plainLines(text).join(" ");
}

/** The first line of words (a folded card's peek). */
export function plainFirstLine(text: string): string {
	return plainLines(text)[0] ?? "";
}
