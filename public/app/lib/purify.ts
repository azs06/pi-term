/*
 * The sanitizer every reply, file and note goes through (lib/markdown.ts): a DOMPurify instance of its own with
 * lib/sanitize.ts's settings and the task-list hook. Apart from markdown.ts so the tests build one over jsdom's window.
 */
import DOMPurify, { type WindowLike } from "dompurify";
import { SANITIZE_CONFIG } from "./sanitize.ts";

/** HTML as lib/sanitize.ts allows it, sanitized in `window`'s document. */
export function createSanitizer(window: WindowLike): (html: string) => string {
	const purifier = DOMPurify(window);
	purifier.setConfig(SANITIZE_CONFIG);
	purifier.addHook("afterSanitizeAttributes", taskBox);
	return (html) => purifier.sanitize(html);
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
