/*
 * A code block's colours: Shiki, through the highlighter @pierre/diffs already shares with the Changes panel, with a
 * theme whose colours are CSS variables (--code-token-*, style.css), so they follow the page's style and its light and
 * dark. Loaded on the first finished block that names a language (codeBlocks.ts). The build puts all of @pierre/diffs
 * in one chunk shared with the diff view (projects/patch.ts imports it whole), so the first coloured block fetches that
 * chunk, once, as opening a diff does; each language's grammar is a chunk more, fetched the first time a block names it.
 */
import { createCSSVariablesTheme, getSharedHighlighter, registerCustomTheme } from "@pierre/diffs";

const THEME = "pi-term-code";
// Once, as this module is evaluated: a second registration of the name would be refused (and logged).
registerCustomTheme(THEME, () => Promise.resolve(createCSSVariablesTheme({ name: THEME, variablePrefix: "--code-", fontStyle: false })));

/** `text` in `language` as lines of tokens, each coloured `var(--code-token-…)`; rejects for a language Shiki doesn't know. */
export async function tokenize(text: string, language: string): Promise<{ content: string; color?: string }[][]> {
	const highlighter = await getSharedHighlighter({ themes: [THEME], langs: [language] });
	return highlighter.codeToTokens(text, { lang: language, theme: THEME }).tokens;
}
