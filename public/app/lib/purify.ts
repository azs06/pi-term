/*
 * The sanitizer every reply, file and note goes through (lib/markdown.ts): a DOMPurify instance of its own with
 * lib/sanitize.ts's settings and the task-list and code-language hooks. Apart from markdown.ts so the tests build one over jsdom's window.
 */
import DOMPurify, { type WindowLike } from "dompurify";
import { SANITIZE_CONFIG } from "./sanitize.ts";

/** HTML as lib/sanitize.ts allows it, sanitized in `window`'s document. */
export function createSanitizer(window: WindowLike): (html: string) => string {
	const purifier = DOMPurify(window);
	purifier.setConfig(SANITIZE_CONFIG);
	purifier.addHook("uponSanitizeAttribute", fenceLanguage);
	purifier.addHook("afterSanitizeAttributes", taskBox);
	return (html) => purifier.sanitize(html);
}

/** A fenced block's language as marked writes it: one `language-…` class, of a name's characters, and nothing else. */
const FENCE_LANGUAGE = /^language-[A-Za-z0-9_+#.-]{1,40}$/;

/**
 * The one class kept: a code element's `language-…` (marked writes it for ```ts), which the transcript reads to label
 * and colour the block (lib/code-blocks.ts). No style or handler of the app keys on a `language-` class, and any other
 * class, or this one on any other element, still goes.
 */
function fenceLanguage(node: Element, data: { attrName: string; attrValue: string; forceKeepAttr?: boolean }): void {
	if (data.attrName === "class" && node.nodeName === "CODE" && FENCE_LANGUAGE.test(data.attrValue)) data.forceKeepAttr = true;
}

/**
 * A task list's box (`- [x] done`: marked writes `<input checked="" disabled="" type="checkbox">`) is the one input kept:
 * a disabled checkbox with nothing else on it. Any other input, the model's own, goes.
 */
function taskBox(node: Element): void {
	if (node.nodeName !== "INPUT") return;
	if (node.getAttribute("type")?.toLowerCase() !== "checkbox") {
		node.remove();
		return;
	}
	const checked = node.hasAttribute("checked");
	for (const name of node.getAttributeNames()) node.removeAttribute(name);
	node.setAttribute("type", "checkbox");
	node.setAttribute("disabled", "");
	if (checked) node.setAttribute("checked", "");
}
