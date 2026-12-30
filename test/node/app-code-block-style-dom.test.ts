// @vitest-environment jsdom
import { expect, it, vi } from "vitest";
import { enhanceCodeBlocks } from "../../public/app/ui/transcript/codeBlocks.ts";

// Inline code's look once reached a reply's code blocks too, whose code sits in a scroll box, not directly in its pre:
// no padding, and larger text. This reads which rule wins on each, as a browser weighs them.
// The scripts are Node's, which these tests' browser types don't know: loaded with the types used here.
type Merge = {
	leafRules: (css: string) => { prelude: string; context: string; open: number; close: number }[];
	decls: (body: string) => { text: string; prop: string }[];
	specificity: (selector: string) => number;
	splitList: (selectors: string) => string[];
};
const { leafRules, decls, specificity, splitList } = await vi.importActual<Merge>("../../scripts/css-merge.ts");
const { stylesheet } = await vi.importActual<{ stylesheet: () => { text: string } }>("../../scripts/css-guard.ts");
const css = stylesheet().text;
// Only what applies at any width, on any device.
const rules = leafRules(css).filter((rule) => rule.context === "");

/** The value that wins on `el` for any of `props`: the highest specificity, then the last. */
function winner(el: Element, ...props: string[]): string | undefined {
	let best = -1;
	let value: string | undefined;
	for (const rule of rules) {
		for (const selector of splitList(rule.prelude)) {
			if (selector.includes("::") || !el.matches(selector)) continue;
			const weight = specificity(selector);
			if (weight < best) continue;
			for (const decl of decls(css.slice(rule.open + 1, rule.close))) {
				if (!decl.prop || !props.includes(decl.prop)) continue;
				best = weight;
				value = decl.text.replace(/^[^:]*:\s*|;\s*$/g, "").trim();
			}
		}
	}
	return value;
}

function reply(html: string): HTMLElement {
	document.body.innerHTML = `<ol><li class="item assistant"><div class="body">${html}</div></li></ol>`;
	const body = document.querySelector<HTMLElement>(".body")!;
	enhanceCodeBlocks(body);
	return body;
}

it.each(["<pre><code>a</code></pre>", "<ul><li><pre><code>a</code></pre></li></ul>", "<blockquote><pre><code>a</code></pre></blockquote>"])("pads a reply's code block and sets it in the code size: %s", (html) => {
	const code = reply(html).querySelector(".code-scroll > code")!;
	expect(winner(code, "padding")).toBe("var(--space-3) var(--space-4)");
	expect(winner(code, "font", "font-size")).toBe("var(--type-code)");
});

it("sizes a reply's inline code by the words around it", () => {
	const code = reply("<p>Run <code>npm test</code></p>").querySelector("code")!;
	expect(winner(code, "padding")).toBe("1px var(--space-1)");
	expect(winner(code, "font", "font-size")).toBe("0.875em");
});
