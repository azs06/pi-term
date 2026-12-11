import { describe, expect, it } from "vitest";
import { appRequest, SANITIZE_CONFIG, shareRequest } from "../../public/app/lib/sanitize.ts";

// A reply's raw HTML is the model's, and the model writes what a mail or a page told it to. With DOMPurify's defaults a
// reply could draw `<span class="file-share" data-file-id="../conversations/12"><button data-share-action="x">`, and one
// click sent DELETE /conversations/12 with the user's token. These pin the settings DOMPurify is given (lib/purify.ts)
// and the requests the controls may make; app-markdown-dom.test.ts runs the real pipeline over jsdom.

describe("what a reply's HTML keeps", () => {
	it("keeps nothing the app's controls or styles key on", () => {
		expect(SANITIZE_CONFIG.ALLOW_DATA_ATTR).toBe(false);
		expect(SANITIZE_CONFIG.ALLOW_ARIA_ATTR).toBe(false);
		for (const attribute of ["class", "id", "style", "name", "popover", "popovertarget", "commandfor", "form", "tabindex", "inert", "role", "srcset", "sizes", "crossorigin", "background"]) {
			expect(SANITIZE_CONFIG.FORBID_ATTR, attribute).toContain(attribute);
		}
	});

	it("draws no form controls, styles, dialogs or templates", () => {
		for (const tag of ["style", "form", "button", "textarea", "select", "option", "dialog", "template", "label", "fieldset"]) expect(SANITIZE_CONFIG.FORBID_TAGS, tag).toContain(tag);
		// The task list's checkbox is an input, let through by markdown.ts's hook as a disabled box; never forbidden outright.
		expect(SANITIZE_CONFIG.FORBID_TAGS).not.toContain("input");
	});

	it("is HTML only, without SVG or MathML", () => {
		expect(SANITIZE_CONFIG.USE_PROFILES).toEqual({ html: true });
	});

	it("keeps what Markdown draws", () => {
		for (const tag of ["a", "img", "pre", "code", "table", "th", "td", "ul", "ol", "li", "blockquote", "details", "summary", "del", "strong", "em", "h1", "hr", "br"]) {
			expect(SANITIZE_CONFIG.FORBID_TAGS, tag).not.toContain(tag);
		}
		for (const attribute of ["href", "src", "alt", "title", "align", "checked", "disabled", "type"]) expect(SANITIZE_CONFIG.FORBID_ATTR, attribute).not.toContain(attribute);
	});
});

describe("a shared file's control", () => {
	const id = "abcdefghijklmnopqrstuv";

	it("makes or removes the public link of a file the server could have made", () => {
		expect(shareRequest(id, "share")).toEqual({ url: `/share/${id}`, method: "POST" });
		expect(shareRequest(id, "unshare")).toEqual({ url: `/share/${id}`, method: "DELETE" });
	});

	it("sends nothing for an id that isn't one, or an action of its own", () => {
		for (const bad of ["../conversations/12", "..%2Fconversations%2F12", `${id}/x`, `${id}?x`, "abc", `${id}a`, "", undefined]) expect(shareRequest(bad, "share"), String(bad)).toBeUndefined();
		// Anything but share makes no request, never a DELETE.
		for (const bad of ["x", "delete", "constructor", "__proto__", "", undefined]) expect(shareRequest(id, bad), String(bad)).toBeUndefined();
	});
});

describe("an app's control", () => {
	it("asks for, makes or removes an app's public link", () => {
		expect(appRequest("tally", "status")).toEqual({ url: "/apps/tally", method: "GET" });
		expect(appRequest("tally", "share")).toEqual({ url: "/apps/tally/public", method: "POST" });
		expect(appRequest("tally", "unshare")).toEqual({ url: "/apps/tally/public", method: "DELETE" });
	});

	it("sends nothing for a name the server doesn't take, or an action of its own", () => {
		for (const bad of ["../conversations", "Tally", "1app", "a/b", "a?x", `a${"b".repeat(40)}`, "", undefined]) expect(appRequest(bad, "status"), String(bad)).toBeUndefined();
		for (const bad of ["x", "public", "toString", "", undefined]) expect(appRequest("tally", bad), String(bad)).toBeUndefined();
	});
});
