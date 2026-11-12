/*
 * What a reply's HTML may keep (lib/purify.ts applies it), and which requests the controls drawn into it may make
 * (lib/markdown.ts). No imports and no DOM, so the Worker's tests load it too (its patterns against the server's).
 *
 * A reply's Markdown is the model's, and the model writes what it read: a mail, a web page or a scout's post can make it
 * write raw HTML, which marked passes through. Sanitized with DOMPurify's defaults, that HTML kept buttons, forms,
 * `class` and `data-*`, so a reply could draw a fake share control (`<span class="file-share" data-file-id="…">` with a
 * `<button data-share-action>`) that the document-level handlers answered with the user's token. Now nothing the app's
 * controls key on survives: `enhance` builds them after sanitizing, with DOM calls, and the handlers check what they
 * send.
 */

/**
 * DOMPurify's settings for every reply, file and note: HTML only (no SVG or MathML, which marked never writes and where
 * most of DOMPurify's past bypasses lived), without:
 * - form controls, dialogs, templates and `<style>`: none is Markdown's, and each can pass for the app or restyle it
 *   (a task list's checkbox is let through by purify.ts's hook alone, as a disabled box);
 * - media and image maps: `enhance` makes its own players from images, and an `<area>` is a link nobody can see;
 * - `class`, `id` and `style` (the app's styles and handlers key on classes and ids; marked writes only a code block's
 *   `language-…`, which purify.ts's hook alone lets through, on `code`), `data-*`, and the attributes that act without a script (`popover…`,
 *   `command…`, form ones, `tabindex`, `autoplay`, `inert`);
 * - `srcset` and `sizes` (an image's other sources, which `enhance`'s rewriting of `src` would miss), `crossorigin`,
 *   `background`, and `role` and `aria-*` (a plain link announcing itself as one of the app's buttons).
 * marked writes none of these. Table alignment is marked's `align`, which stays.
 */
export const SANITIZE_CONFIG = {
	USE_PROFILES: { html: true },
	FORBID_TAGS: [
		"style",
		"form",
		"button",
		"textarea",
		"select",
		"option",
		"optgroup",
		"datalist",
		"fieldset",
		"legend",
		"label",
		"output",
		"meter",
		"progress",
		"dialog",
		"template",
		"slot",
		"shadow",
		"content",
		"element",
		"decorator",
		"canvas",
		"map",
		"area",
		"audio",
		"video",
		"source",
		"track",
		"marquee",
		"blink",
	],
	FORBID_ATTR: [
		"class",
		"id",
		"style",
		"name",
		"form",
		"action",
		"method",
		"enctype",
		"novalidate",
		"popover",
		"popovertarget",
		"popovertargetaction",
		"command",
		"commandfor",
		"tabindex",
		"autoplay",
		"usemap",
		"ismap",
		"slot",
		"part",
		"exportparts",
		"nonce",
		"inert",
		"srcset",
		"sizes",
		"crossorigin",
		"background",
		"role",
	],
	ALLOW_DATA_ATTR: false,
	ALLOW_ARIA_ATTR: false,
};

/** A shared file's id, as the server makes them (src/files/shares.ts FILE_ID). */
export const FILE_ID = /^[A-Za-z0-9_-]{22}$/;
/** An app's name, as the server takes them (src/apps/store.ts APP_NAME). */
export const APP_NAME = /^[a-z][a-z0-9-]{0,39}$/;

const SHARE_METHODS: Record<string, string> = { share: "POST", unshare: "DELETE" };
const APP_REQUESTS: Record<string, { method: string; path: string }> = {
	status: { method: "GET", path: "" },
	share: { method: "POST", path: "/public" },
	unshare: { method: "DELETE", path: "/public" },
};

export type ControlRequest = { url: string; method: string };

/**
 * What a shared file's control may send: `share` makes its public link, `unshare` removes it; any other action, or an id
 * that isn't one the server makes, sends nothing.
 */
export function shareRequest(fileId: string | undefined, action: string | undefined): ControlRequest | undefined {
	if (fileId === undefined || action === undefined || !FILE_ID.test(fileId) || !Object.hasOwn(SHARE_METHODS, action)) return undefined;
	return { url: `/share/${encodeURIComponent(fileId)}`, method: SHARE_METHODS[action] as string };
}

/** What an app's control may send: its public link's `status`, `share` (make or move it) or `unshare`; else nothing. */
export function appRequest(appName: string | undefined, action: string | undefined): ControlRequest | undefined {
	if (appName === undefined || action === undefined || !APP_NAME.test(appName) || !Object.hasOwn(APP_REQUESTS, action)) return undefined;
	const { method, path } = APP_REQUESTS[action] as { method: string; path: string };
	return { url: `/apps/${encodeURIComponent(appName)}${path}`, method };
}
