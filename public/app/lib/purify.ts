// Apart from markdown.ts so the tests build one over jsdom's window
import DOMPurify, { type WindowLike } from "dompurify";
import { SANITIZE_CONFIG } from "./sanitize.ts";

export function createSanitizer(window: WindowLike): (html: string) => string {
	const purifier = DOMPurify(window);
	purifier.setConfig(SANITIZE_CONFIG);
	purifier.addHook("uponSanitizeAttribute", fenceLanguage);
	purifier.addHook("afterSanitizeAttributes", taskBox);
	return (html) => purifier.sanitize(html);
}

const FENCE_LANGUAGE = /^language-[A-Za-z0-9_+#.-]{1,40}$/;

/**
 * The one class kept: a code element's `language-…`, which the transcript reads to label and colour the block. No style
 * or handler of the app keys on a `language-` class.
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
