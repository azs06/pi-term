/*
 * Markdown as the app draws it: marked (strikethrough only with double tildes), sanitized by DOMPurify (lib/purify.ts,
 * lib/sanitize.ts: no form controls, classes, ids, styles or data attributes from the model), then `enhance`d (machine images through
 * /file, media players, share controls, setup chips, links at current addresses).
 * The HTML is set with dangerouslySetInnerHTML; the controls `enhance` adds are answered by the document-level
 * handlers installContentHandlers sets up, wherever the HTML is (a reply, a file, a project's or an agent's notes).
 */
import { Marked, marked, type Token, type TokenizerExtension, type TokenizerObject, type TokensList } from "marked";
import { linkTo, setupChip } from "../state.js";
import { app } from "../store/app.ts";
import { authHeaders, refreshPublished } from "../store/queries.ts";
import { Lru } from "./lru.ts";
import { createSanitizer } from "./purify.ts";
import { appRequest, shareRequest } from "./sanitize.ts";

// Strikethrough only with double tildes: the agent writes paths like ~/workspace/a.gif, and single-tilde strikethrough would
// strike out everything between two of them. (A tokenizer returning undefined, not false, means no match.)
const doubleTildes: { tokenizer: TokenizerObject } = {
	tokenizer: {
		del(this: { lexer: { inlineTokens: (src: string) => unknown[] } }, src: string) {
			const cap = /^~~(?=[^\s~])([\s\S]*?[^\s~])~~(?=[^~]|$)/.exec(src);
			if (cap) return { type: "del", raw: cap[0], text: cap[1], tokens: this.lexer.inlineTokens(cap[1] ?? "") };
			return undefined;
		},
	} as unknown as TokenizerObject,
};
marked.use(doubleTildes as { tokenizer: TokenizerObject; extensions?: TokenizerExtension[] });

/**
 * Notes and briefs an agent keeps: Markdown, with any HTML in them shown as written. They name placeholders like `<id>`
 * and `subreddit=<s>&limit=100`, which as HTML would vanish or strike out everything after them.
 */
const notesMarked = new Marked(doubleTildes, {
	renderer: {
		html: ({ text }: { text: string }) => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;"),
	},
});

/** The hosts a quoted text's links may go to while quotedMarked draws it (quotedMarkdown sets them around each draw). */
let quotedHosts: readonly string[] = [];

const escapeHtml = (text: string) => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");

/**
 * Words the app quotes rather than trusts (an agent's report or message, a thought, a card's text): their Markdown's
 * formatting (bold, lists, headings, code) and nothing that reaches out. HTML shows as written, an image as its alt
 * text, and a link is live only to one of `quotedHosts` (state.js linkTo: an integration's own host); any other is its
 * words. A single line break stays one, as the plain text these were drawn as kept it.
 */
const quotedMarked = new Marked(doubleTildes, {
	breaks: true,
	renderer: {
		html: ({ text }: { text: string }) => escapeHtml(text),
		image: ({ text }: { text: string }) => escapeHtml(text),
		// The address linkTo checked, as it parsed it: never the spelling written, which a page resolves against its own
		// address (`https:host` is a path on this site), so what is checked is what is followed.
		link(this: { parser: { parseInline: (tokens: Token[]) => string } }, { href, tokens }: { href: string; tokens: Token[] }) {
			const to = linkTo(href, quotedHosts) as string | undefined;
			const words = this.parser.parseInline(tokens);
			return to === undefined ? words : `<a href="${escapeHtml(to)}">${words}</a>`;
		},
	},
} as Parameters<Marked["use"]>[0]);

/** lib/purify.ts's sanitizer, made on first use: it needs the page's window. */
let sanitizer: ((html: string) => string) | undefined;

/** HTML as lib/sanitize.ts allows it. */
function sanitize(html: string): string {
	sanitizer ??= createSanitizer(window);
	return sanitizer(html);
}

/** Finished messages by their text (the same words draw the same HTML): the most recent 500. */
const markdownCache = new Lru<string, string>(500);
const notesCache = new Lru<string, string>(50);
const instructionsCache = new Lru<string, string>(50);
const quotedCache = new Lru<string, string>(300);

/**
 * A streaming reply's finished blocks by their Markdown and the reference definitions in force (a `[docs]` drawn before
 * its `[docs]: …` line came is drawn again once it has), each drawn once while the reply grows.
 */
const blockCache = new Lru<string, string>(200);

/**
 * A reply's HTML. `live`: a reply still streaming, drawn afresh and not cached (its every prefix would fill the cache
 * and push finished messages out); once it settles it is cached like any other.
 */
export function markdown(text: string, { live = false } = {}): string {
	if (live) return liveBlocks(text).join("");
	let html = markdownCache.get(text);
	if (html === undefined) {
		html = enhance(sanitize(marked.parse(text) as string));
		markdownCache.set(text, html);
	}
	return html;
}

/**
 * A streaming reply's HTML, one string per top-level block (joined, markdown()'s). Words arrive at the end, so only the
 * last block can still change (a paragraph grows, a list takes an item, a fence closes); the ones before it are drawn
 * once, by their Markdown, and a row that keeps each block's nodes redraws only the last. The whole text is lexed each
 * time, which is cheap next to drawing it.
 *
 * From the first HTML block on, the rest is one block, drawn afresh each time: an element it opens (`<details>`, a
 * `<div>`) may close blocks later, and sanitized apart its contents would fall out of it. The reply as a whole draws it
 * that way.
 */
export function liveBlocks(text: string): string[] {
	const tokens = marked.lexer(text);
	const { links } = tokens;
	const linked = Object.keys(links).length > 0 ? `\0${JSON.stringify(links)}` : "";
	const html = tokens.findIndex((token) => token.type === "html");
	const blocks = html === -1 ? tokens : [...tokens.slice(0, html), tokens.slice(html)];
	let last = blocks.length - 1;
	while (last > 0 && isSpace(blocks[last])) last--;
	return blocks.map((block, i) => {
		if (i >= last || Array.isArray(block)) return drawBlocks(block, links);
		const key = block.raw + linked;
		let drawn = blockCache.get(key);
		if (drawn === undefined) {
			drawn = drawBlocks(block, links);
			blockCache.set(key, drawn);
		}
		return drawn;
	});
}

const isSpace = (block: Token | Token[] | undefined): boolean => !Array.isArray(block) && block?.type === "space";

function drawBlocks(blocks: Token | Token[], links: TokensList["links"]): string {
	return enhance(sanitize(marked.parser(Object.assign(Array.isArray(blocks) ? blocks : [blocks], { links }))));
}

/** A project's instructions: as notes, with a single line break kept, as the plain text they were shown as kept it. */
const instructionsMarked = new Marked(doubleTildes, {
	breaks: true,
	renderer: { html: ({ text }: { text: string }) => escapeHtml(text) },
});

export function instructionsMarkdown(text: string): string {
	let html = instructionsCache.get(text);
	if (html === undefined) {
		html = enhance(sanitize(instructionsMarked.parse(text) as string));
		instructionsCache.set(text, html);
	}
	return html;
}

/** Notes and briefs: as markdown(), with HTML shown as written. */
export function notesMarkdown(text: string): string {
	let html = notesCache.get(text);
	if (html === undefined) {
		html = enhance(sanitize(notesMarked.parse(text) as string));
		notesCache.set(text, html);
	}
	return html;
}

/**
 * Quoted words (quotedMarked): their formatting drawn, no raw HTML, no images, and links only to `hosts`. Cached by the
 * words and the hosts, unless `live` (still streaming).
 */
export function quotedMarkdown(text: string, hosts: readonly string[] = [], { live = false } = {}): string {
	const key = `${hosts.join(" ")}\0${text}`;
	// Words still streaming (a thought) are drawn afresh: each prefix cached would push finished ones out.
	let html = live ? undefined : quotedCache.get(key);
	if (html === undefined) {
		quotedHosts = hosts;
		try {
			html = enhance(sanitize(quotedMarked.parse(text) as string), { controls: false });
		} finally {
			quotedHosts = [];
		}
		if (!live) quotedCache.set(key, html);
	}
	return html;
}

// The addresses come from /whoami, before the socket's first frame; any HTML drawn before is drawn again with them.
app.subscribe(
	(s) => [s.session.appsUrl, s.session.formerUrls] as const,
	() => {
		markdownCache.clear();
		notesCache.clear();
		instructionsCache.clear();
		quotedCache.clear();
		blockCache.clear();
	},
	{ equalityFn: (a, b) => a[0] === b[0] && a[1] === b[1] },
);

/** A link to a former address, at the current one (relative, for this site); anything else as it was. */
export function atCurrentAddress(href: string): string {
	try {
		const url = new URL(href, location.href);
		const now = app.getState().session.formerUrls[url.origin];
		return now === undefined ? href : `${now}${url.pathname}${url.search}${url.hash}`;
	} catch {
		return href;
	}
}

/** An app's link (`<appsUrl>/<name>/`, or its public `/p/<name>/`), giving its name. */
function appName(href: string): string | undefined {
	const appsUrl = app.getState().session.appsUrl;
	if (!appsUrl) return undefined;
	try {
		const url = new URL(href, location.href);
		const base = new URL(appsUrl);
		return url.origin === base.origin ? /^\/(?:p\/)?([a-z][a-z0-9-]{0,39})\//.exec(url.pathname)?.[1] : undefined;
	} catch {
		return undefined;
	}
}

/** A shared file's link (`/files/<id>/<name>`, on this site), giving its id. */
const FILE_LINK = /^\/files\/([A-Za-z0-9_-]{22})\//;

function sharedFileId(href: string): string | undefined {
	try {
		const url = new URL(href, location.href);
		return url.origin === location.origin ? FILE_LINK.exec(url.pathname)?.[1] : undefined;
	} catch {
		return undefined;
	}
}

/** "video" or "audio" for a media file's path or link, by its extension. */
export function mediaKind(path: string | undefined | null): "video" | "audio" | undefined {
	const extension = /\.([a-z0-9]+)(?:[?#]|$)/i.exec(path ?? "")?.[1]?.toLowerCase() ?? "";
	if (["mp4", "m4v", "webm", "mov", "ogv"].includes(extension)) return "video";
	if (["mp3", "m4a", "aac", "wav", "ogg", "oga", "flac"].includes(extension)) return "audio";
	return undefined;
}

function shareButton(action: string, label: string): HTMLButtonElement {
	const button = document.createElement("button");
	button.type = "button";
	button.className = "share-button";
	button.dataset.shareAction = action;
	button.textContent = label;
	return button;
}

function appButton(action: string, label: string): HTMLButtonElement {
	const button = shareButton(action, label);
	delete button.dataset.shareAction;
	button.dataset.appAction = action;
	return button;
}

/**
 * A link in Markdown (`[docs](https://…)`) opens in a new tab, so the chat stays where it was: `target="_blank"`, with
 * `rel`, so the page it opens gets no handle on this one. The app's own addresses stay here: a fragment (`#today`,
 * `#c/<id>`: a view, a chat, a setup chip) is this page's route, and a path on this site or on the apps host
 * (`/files/<id>/<name>`, an app) stays in the tab's history. Anything else is another page.
 */
export function opensInNewTab(href: string): boolean {
	if (href.startsWith("#")) return false;
	let url: URL;
	try {
		url = new URL(href, location.href);
	} catch {
		return false;
	}
	// another site, or the same one at another address (http rather than https); never mailto:, tel: and the like.
	if (url.protocol !== "http:" && url.protocol !== "https:") return false;
	if (url.origin === location.origin) return false;
	try {
		const appsUrl = app.getState().session.appsUrl;
		if (appsUrl && url.origin === new URL(appsUrl).origin) return false;
	} catch {}
	return true;
}

/**
 * A readable, identity-preserving short label for a bare external URL: strips `www.`, preserves non-default ports, and
 * keeps enough path, query, or fragment detail so distinct links on the same host stay distinguishable.
 */
export function shortUrlLabel(href: string): string {
	let url: URL;
	try {
		url = new URL(href);
	} catch {
		return href;
	}
	const host = url.host.replace(/^www\./i, "");
	const segments = url.pathname.split("/").filter(Boolean);
	const extra = `${url.search}${url.hash}`;
	const path = segments.length > 0 ? `/${segments.join("/")}` : "";
	const full = `${host}${path}${extra}`;
	if (full.length <= 46) return full;
	if (extra) {
		const base = segments.length > 1 ? `${host}/…/${segments.at(-1)}` : `${host}${path}`;
		const combined = `${base}${extra}`;
		if (combined.length <= 46) return combined;
		const head = base.length > 26 ? `${base.slice(0, 25)}…` : base;
		const room = Math.max(10, 46 - head.length);
		return `${head}${extra.length > room ? `${extra.slice(0, room - 1)}…` : extra}`;
	}
	const last = segments.at(-1) ?? "";
	const prefix = segments.length > 1 ? `${host}/…/` : `${host}/`;
	const room = Math.max(12, 46 - prefix.length);
	const tail = last.length > room ? `${last.slice(0, room - 1)}…` : last;
	return `${prefix}${tail}`;
}

/** Whether an `<a>` is a bare autolink (no child markup, visible text matches its URL). */
function isBareUrlLink(link: Element, rawHref: string, href: string): boolean {
	if (link.children.length > 0) return false;
	const text = (link.textContent ?? "").trim();
	if (!text) return false;
	const stripSlash = (value: string) => value.replace(/\/+$/, "");
	return text === rawHref || text === href || stripSlash(text) === stripSlash(rawHref) || stripSlash(text) === stripSlash(href);
}

/**
 * After sanitizing, with DOM calls, so nothing here comes from the model's HTML (which keeps no classes or data
 * attributes): images the agent embeds by a path on its machine (`/Users/…/a.gif`, `~/workspace/a.gif`, `file://…`)
 * load through `/file`, which reads them from the machine (web images are left alone); links to files the agent
 * shared get a control to make a public link. Links to pi-term's or the apps host's former addresses point at the current ones,
 * and a link to another site opens in a new tab (opensInNewTab).
 */
export function enhance(html: string, { controls = true }: { controls?: boolean } = {}): string {
	const template = document.createElement("template");
	template.innerHTML = html;
	const images = template.content.querySelectorAll("img[src]");
	const links = template.content.querySelectorAll("a[href]");
	if (images.length === 0 && links.length === 0) return html;
	// Older messages point at pi-term's and the apps host's former addresses; draw them at the current ones.
	for (const img of images) img.setAttribute("src", atCurrentAddress(img.getAttribute("src") ?? ""));
	for (const link of links) {
		const rawHref = link.getAttribute("href") ?? "";
		// A quoted link is the address linkTo checked, left as it is: moved to a current address it could go elsewhere.
		const href = controls ? atCurrentAddress(rawHref) : rawHref;
		link.setAttribute("href", href);
		if (!opensInNewTab(href)) continue;
		link.setAttribute("target", "_blank");
		link.setAttribute("rel", "noopener noreferrer");
		if (isBareUrlLink(link, rawHref, href)) {
			link.className = "bare-link";
			link.setAttribute("title", href);
			link.textContent = shortUrlLabel(href);
		}
	}
	// Quoted words get no controls: no machine media, setup chips, app or share buttons (quotedMarkdown).
	if (!controls) return template.innerHTML;
	for (const img of images) {
		const src = img.getAttribute("src") ?? "";
		const local = src.startsWith("~/") || src.startsWith("file://") || (src.startsWith("/") && !src.startsWith("//") && !src.startsWith("/file?") && !src.startsWith("/files/"));
		if (!local) continue;
		let path = src;
		try {
			path = decodeURI(src);
		} catch {}
		img.setAttribute("src", `/file?path=${encodeURIComponent(path)}`);
		img.setAttribute("loading", "lazy");
		(img as HTMLElement).dataset.machinePath = path;
	}
	// Video and audio embedded like an image (by the machine path, or a shared file's link) get a player.
	for (const img of template.content.querySelectorAll<HTMLImageElement>("img[src]")) {
		const kind = mediaKind(img.dataset.machinePath ?? img.getAttribute("src"));
		if (kind === undefined) continue;
		const player = document.createElement(kind);
		player.src = img.getAttribute("src") ?? "";
		player.controls = true;
		player.preload = "metadata";
		if (player instanceof HTMLVideoElement) player.playsInline = true;
		if (img.alt) player.title = img.alt;
		if (img.dataset.machinePath) player.dataset.machinePath = img.dataset.machinePath;
		img.replaceWith(player);
	}
	for (const link of links) {
		const href = link.getAttribute("href") ?? "";
		// Main's link to an integration's setup ([Set up X](#settings/connectors/x)): a chip that opens it in Settings.
		const chip = setupChip(href) as { label: string } | undefined;
		if (chip !== undefined) {
			link.className = "setup-chip";
			link.textContent = chip.label;
			continue;
		}
		const name = appName(href);
		if (name !== undefined && name !== "p") {
			const box = document.createElement("span");
			box.className = "file-share";
			box.dataset.appName = name;
			box.append(appButton("status", "Public link…"));
			link.after(box);
			continue;
		}
		const id = sharedFileId(href);
		if (id === undefined) continue;
		const box = document.createElement("span");
		box.className = "file-share";
		box.dataset.fileId = id;
		box.append(shareButton("share", "Get public link"));
		link.after(box);
	}
	return template.innerHTML;
}

/**
 * The controls `enhance` draws, answered wherever they are (main.tsx, once): a shared file's public link, an app's
 * public link, and machine media that can't load saying so instead of showing a broken icon. The sanitizer leaves the
 * model no buttons, classes or data attributes to forge one with; the request is still checked (lib/sanitize.ts), so a
 * control that names something other than a file id or an app name, or an action of its own, sends nothing.
 */
export function installContentHandlers(): void {
	/** The share control: a public link is made (and copied) or removed only when the user asks. */
	document.addEventListener("click", async (event) => {
		const button = event.target instanceof Element ? event.target.closest<HTMLButtonElement>("button[data-share-action]") : null;
		const box = button?.closest<HTMLElement>(".file-share");
		const request = shareRequest(box?.dataset.fileId, button?.dataset.shareAction);
		if (!button || !box || request === undefined) return;
		button.disabled = true;
		try {
			const response = await fetch(request.url, { method: request.method, headers: authHeaders() });
			const state = (await response.json()) as { error?: string; public?: boolean; url?: string };
			if (!response.ok) throw new Error(state.error ?? `HTTP ${response.status}`);
			refreshPublished();
			box.replaceChildren();
			if (state.public && state.url) {
				const link = Object.assign(document.createElement("a"), { href: state.url, textContent: "Public link", target: "_blank", rel: "noopener" });
				const copied = await navigator.clipboard?.writeText(state.url).then(
					() => true,
					() => false,
				);
				box.append(link, copied ? " (copied) " : " ", shareButton("unshare", "Stop sharing"));
			} else {
				box.append(shareButton("share", "Get public link"));
			}
		} catch (error) {
			button.textContent = `Failed: ${error instanceof Error ? error.message : error}. Try again`;
			button.disabled = false;
		}
	});

	/**
	 * An app's public link: only the user makes one (the agent can't), and it serves the version they approved; when the
	 * agent publishes a newer one, "Update public link" moves it there.
	 */
	document.addEventListener("click", async (event) => {
		const button = event.target instanceof Element ? event.target.closest<HTMLButtonElement>("button[data-app-action]") : null;
		const box = button?.closest<HTMLElement>(".file-share");
		const action = button?.dataset.appAction;
		const request = appRequest(box?.dataset.appName, action);
		if (!button || !box || request === undefined) return;
		button.disabled = true;
		try {
			const response = await fetch(request.url, { method: request.method, headers: authHeaders() });
			const state = (await response.json()) as { error?: string; publicUrl?: string; publicVersion?: number; version?: number };
			if (!response.ok) throw new Error(state.error ?? `HTTP ${response.status}`);
			if (request.method !== "GET") refreshPublished();
			box.replaceChildren();
			if (state.publicUrl) {
				const link = Object.assign(document.createElement("a"), { href: state.publicUrl, textContent: `Public link (v${state.publicVersion})`, target: "_blank", rel: "noopener" });
				const url = state.publicUrl;
				const copied =
					action === "share" &&
					(await navigator.clipboard?.writeText(url).then(
						() => true,
						() => false,
					));
				box.append(link, copied ? " (copied) " : " ");
				if ((state.version ?? 0) > (state.publicVersion ?? 0)) box.append(appButton("share", `Update public link to v${state.version}`), " ");
				box.append(appButton("unshare", "Stop sharing"));
			} else {
				box.append("Private ", appButton("share", "Make public"));
			}
		} catch (error) {
			button.textContent = `Failed: ${error instanceof Error ? error.message : error}. Try again`;
			button.disabled = false;
		}
	});

	// Machine media that cannot load (the machine is asleep, the file is gone) says so instead of showing a broken icon.
	document.addEventListener(
		"error",
		(event) => {
			const media = event.target;
			if (!(media instanceof HTMLImageElement || media instanceof HTMLMediaElement) || media.dataset.machinePath === undefined) return;
			const note = document.createElement("span");
			note.className = "image-missing";
			const what = media instanceof HTMLVideoElement ? "Video" : media instanceof HTMLAudioElement ? "Audio" : "Image";
			note.textContent = `${what} not available: ${media.dataset.machinePath} (the machine may be asleep)`;
			media.replaceWith(note);
		},
		true,
	);
}
