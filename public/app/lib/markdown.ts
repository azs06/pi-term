/*
 * marked, then DOMPurify (lib/purify.ts), then `enhance`. The HTML is set with dangerouslySetInnerHTML; the controls
 * `enhance` adds are answered by the document-level handlers installContentHandlers sets up.
 */
import { Marked, marked, type Token, type TokenizerExtension, type TokenizerObject, type TokensList } from "marked";
import { linkTo, machineLabel, setupChip } from "../state.js";
import { app } from "../store/app.ts";
import type { GalleryItem } from "../ui/pages/artifacts.ts";
import { authHeaders, qk, queryClient, refreshPublished } from "../store/queries.ts";
import { ARTIFACTS_ICON, CHECK_ICON, CHEVRON_DOWN_ICON, COPY_ICON, EXTERNAL_ICON, FILE_ICON, GLOBE_ICON, LOCK_ICON } from "../ui/common/icons.ts";
import { menuPosition } from "../ui/common/menuPlace.ts";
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
 * Words the app quotes rather than trusts (an agent's report, a thought, a card's text): formatting and nothing that
 * reaches out. A link is live only to one of `quotedHosts` (state.js linkTo: an integration's own host).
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

/** Made on first use: it needs the page's window. */
let sanitizer: ((html: string) => string) | undefined;

function sanitize(html: string): string {
	sanitizer ??= createSanitizer(window);
	return sanitizer(html);
}

// Bound retained source and rendered HTML together, even for very large replies.
function htmlCache(limit: number, max: number) {
	return new Lru<string, string>(limit, { max, weight: (source, html) => source.length + html.length });
}

const markdownCache = htmlCache(500, 2_000_000);
const notesCache = htmlCache(50, 256_000);
const instructionsCache = htmlCache(50, 256_000);
const quotedCache = htmlCache(300, 512_000);

/**
 * Keyed by a block's Markdown and the reference definitions in force: a `[docs]` drawn before its `[docs]: …` line came
 * is drawn again once it has.
 */
const blockCache = htmlCache(200, 512_000);

/** A `live` reply is not cached: its every prefix would fill the cache and push finished messages out. */
export function markdown(text: string, { live = false } = {}): string {
	if (live) return liveBlocks(text).join("");
	let html = markdownCache.get(text);
	if (html === undefined) {
		html = enhance(sanitize(marked.parse(text) as string));
		markdownCache.set(text, html);
	}
	return html;
}

/** One live reply's completed blocks. Only retain a prefix ending at a top-level blank
 * line before another block. A replacement, address change or reference definition can
 * affect earlier output, so those cases go back through the full lexer and sanitizer. */
export type LivePrefix = { text: string; offset: number; blocks: string[]; generation: number };
let generation = 0;

// All mounted replies share the address subscription. Ordinary word updates
// should never have to check every old reply's link destinations.
const listeners = new Set<() => void>();
export const markdownGeneration = () => generation;
export function subscribeMarkdown(listener: () => void) {
	listeners.add(listener);
	return () => listeners.delete(listener);
}

export function liveBlocks(text: string, cache?: { current?: LivePrefix }): string[] {
	const prior = cache?.current;
	const head = prior && prior.generation === generation && text.startsWith(prior.text) ? prior : undefined;
	const tail = head ? text.slice(head.offset) : text;
	const tokens = marked.lexer(tail);
	const { links } = tokens;
	const linked = Object.keys(links).length > 0 ? `\0${JSON.stringify(links)}` : "";
	if (cache && linked) {
		cache.current = undefined;
		if (head) return liveBlocks(text);
	}
	const html = tokens.findIndex((token) => token.type === "html");
	const blocks = html === -1 ? tokens : [...tokens.slice(0, html), tokens.slice(html)];
	let last = blocks.length - 1;
	while (last > 0 && isSpace(blocks[last])) last--;
	const rendered = blocks.map((block, i) => {
		if (i >= last || Array.isArray(block)) return drawBlocks(block, links);
		const key = block.raw + linked;
		let drawn = blockCache.get(key);
		if (drawn === undefined) {
			drawn = drawBlocks(block, links);
			blockCache.set(key, drawn);
		}
		return drawn;
	});
	const result = head ? head.blocks.concat(rendered) : rendered;
	if (cache && !linked) {
		cache.current = head && { ...head, text };
		// HTML can span blocks. Keep it and everything following it together. Token raw
		// strings can normalize line endings, so verify their exact bytes before cutting.
		for (let i = last - 1; i > 0; i--) {
			if (tokens[i]?.type !== "space" || !tokens[i]?.raw.includes("\n\n")) continue;
			if (tokens[i - 1]?.type === "list") continue;
			const source = tokens.slice(0, i + 1).map((token) => token.raw).join("");
			if (tail.startsWith(source)) {
				cache.current = { text, offset: (head?.offset ?? 0) + source.length, blocks: result.slice(0, (head?.blocks.length ?? 0) + i + 1), generation };
			}
			break;
		}
	}
	return result;
}

const isSpace = (block: Token | Token[] | undefined): boolean => !Array.isArray(block) && block?.type === "space";

function drawBlocks(blocks: Token | Token[], links: TokensList["links"]): string {
	// A single plain text token needs no HTML parsing. Exclude markup, entities,
	// escapes and line endings so the result is identical to the regular renderer.
	if (!Array.isArray(blocks) && blocks.type === "paragraph" && blocks.tokens?.length === 1 && blocks.tokens[0]?.type === "text" && /^[\p{L}\p{N} .,!?-]+$/u.test(blocks.text)) {
		return `<p>${escapeHtml(blocks.text)}</p>\n`;
	}
	return enhance(sanitize(marked.parser(Object.assign(Array.isArray(blocks) ? blocks : [blocks], { links }))));
}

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

export function notesMarkdown(text: string): string {
	let html = notesCache.get(text);
	if (html === undefined) {
		html = enhance(sanitize(notesMarked.parse(text) as string));
		notesCache.set(text, html);
	}
	return html;
}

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
		generation++;
		for (const listener of listeners) listener();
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

const FILE_LINK = /^\/(?:files|s)\/([A-Za-z0-9_-]{22})\//;

function sharedFileId(href: string): string | undefined {
	try {
		const url = new URL(href, location.href);
		return url.origin === location.origin ? FILE_LINK.exec(url.pathname)?.[1] : undefined;
	} catch {
		return undefined;
	}
}

export function mediaKind(path: string | undefined | null): "video" | "audio" | undefined {
	const extension = /\.([a-z0-9]+)(?:[?#]|$)/i.exec(path ?? "")?.[1]?.toLowerCase() ?? "";
	if (["mp4", "m4v", "webm", "mov", "ogv"].includes(extension)) return "video";
	if (["mp3", "m4a", "aac", "wav", "ogg", "oga", "flac"].includes(extension)) return "audio";
	return undefined;
}

const SVG_NS = "http://www.w3.org/2000/svg";
const sharePending = new WeakSet<HTMLElement>();

function ensureShareLiveRegion(): HTMLElement {
	let region = document.getElementById("share-live-region");
	if (!region) {
		region = document.createElement("span");
		region.id = "share-live-region";
		region.className = "share-live-region";
		region.setAttribute("role", "status");
		region.setAttribute("aria-live", "polite");
		region.setAttribute("aria-atomic", "true");
		document.body.append(region);
	}
	return region;
}

function announceShare(message: string): void {
	const region = ensureShareLiveRegion();
	region.textContent = "";
	const write = () => {
		region.textContent = message;
	};
	if (typeof requestAnimationFrame === "function") requestAnimationFrame(write);
	else setTimeout(write, 0);
}

function safePublicUrl(raw: string): string | undefined {
	try {
		const parsed = new URL(raw, location.href);
		if (parsed.protocol === "https:" || parsed.protocol === "http:") return parsed.href;
	} catch {}
	return undefined;
}

function setShareBusy(box: HTMLElement, busy: boolean): void {
	if (busy) sharePending.add(box);
	else sharePending.delete(box);
	for (const btn of box.querySelectorAll<HTMLButtonElement>("button[data-share-action], button[data-app-action]")) {
		if (busy) btn.setAttribute("aria-disabled", "true");
		else btn.removeAttribute("aria-disabled");
	}
	if (busy) box.setAttribute("aria-busy", "true");
	else box.removeAttribute("aria-busy");
}

function shareIcon(path: string, className = "share-icon"): SVGSVGElement {
	const svg = document.createElementNS(SVG_NS, "svg");
	svg.setAttribute("class", className);
	svg.setAttribute("viewBox", "0 0 20 20");
	svg.setAttribute("aria-hidden", "true");
	const stroke = document.createElementNS(SVG_NS, "path");
	stroke.setAttribute("d", path);
	svg.append(stroke);
	return svg;
}

function shareButton(action: string, label: string): HTMLButtonElement {
	const button = document.createElement("button");
	button.type = "button";
	button.className = "share-button";
	button.dataset.shareAction = action;
	button.dataset.shareLabel = label;
	const text = document.createElement("span");
	text.textContent = label;
	button.append(shareIcon(GLOBE_ICON), text);
	return button;
}

function appButton(action: string, label: string): HTMLButtonElement {
	const button = shareButton(action, label);
	delete button.dataset.shareAction;
	button.dataset.appAction = action;
	return button;
}

function capsuleAction(kind: "share" | "app", action: string, label: string, variant?: "primary" | "stop", title?: string, ariaLabel?: string): HTMLButtonElement {
	const button = document.createElement("button");
	button.type = "button";
	button.className = variant ? `share-seg share-act share-${variant}` : "share-seg share-act";
	if (kind === "share") button.dataset.shareAction = action;
	else button.dataset.appAction = action;
	button.dataset.shareLabel = label;
	button.textContent = label;
	if (title) button.title = title;
	if (ariaLabel) button.setAttribute("aria-label", ariaLabel);
	return button;
}

function copySegment(box: HTMLElement, url: string, initiallyCopied: boolean): HTMLButtonElement {
	const button = document.createElement("button");
	button.type = "button";
	button.className = "share-seg share-act";
	button.title = "Copy public link";
	let resetTimer: ReturnType<typeof setTimeout> | undefined;
	const draw = (mode: "idle" | "copied" | "failed") => {
		button.classList.toggle("share-copied", mode === "copied");
		button.classList.toggle("share-error", mode === "failed");
		const text = document.createElement("span");
		text.textContent = mode === "copied" ? "Copied" : mode === "failed" ? "Copy failed" : "Copy";
		button.title = mode === "failed" ? `Couldn't copy automatically: ${url}` : "Copy public link";
		button.replaceChildren(shareIcon(mode === "copied" ? CHECK_ICON : COPY_ICON), text);
	};
	const flash = (mode: "copied" | "failed", ms: number) => {
		draw(mode);
		clearTimeout(resetTimer);
		resetTimer = setTimeout(() => draw("idle"), ms);
	};
	if (initiallyCopied) flash("copied", 1800);
	else draw("idle");
	button.addEventListener("click", async () => {
		box.querySelector(".share-url-fallback")?.remove();
		const ok = Boolean(
			await navigator.clipboard?.writeText(url).then(
				() => true,
				() => false,
			),
		);
		if (ok) {
			flash("copied", 1800);
			announceShare("Public link copied to clipboard.");
		} else {
			flash("failed", 2600);
			const field = document.createElement("input");
			field.type = "text";
			field.readOnly = true;
			field.className = "share-url-fallback";
			field.value = url;
			field.setAttribute("aria-label", "Public link URL");
			box.append(field);
			field.focus({ preventScroll: true });
			field.select();
			announceShare("Could not copy public link automatically. URL selected for manual copy.");
		}
	});
	return button;
}

function renderPrivateCapsule(box: HTMLElement, { focus = false, announcement }: { focus?: boolean; announcement?: string } = {}): void {
	const capsule = document.createElement("span");
	capsule.className = "share-capsule";
	capsule.setAttribute("role", "group");
	capsule.setAttribute("aria-label", "Public link");
	const status = document.createElement("span");
	status.className = "share-seg share-status";
	const label = document.createElement("span");
	label.textContent = "Private";
	status.append(shareIcon(LOCK_ICON), label);
	const makePublic = capsuleAction("app", "share", "Make public", "primary");
	makePublic.prepend(shareIcon(GLOBE_ICON));
	capsule.append(status, makePublic);
	box.replaceChildren(capsule);
	cardAccess(box, null);
	if (focus) makePublic.focus({ preventScroll: true });
	if (announcement) announceShare(announcement);
}

function publicLink(safeUrl: string, version?: number): HTMLAnchorElement {
	const link = document.createElement("a");
	link.className = "share-seg share-live-link";
	link.href = safeUrl;
	link.target = "_blank";
	link.rel = "noopener noreferrer";
	link.title = version !== undefined ? `Open public link (v${version})` : "Open public link";

	const dot = document.createElement("span");
	dot.className = "share-live-dot";
	dot.setAttribute("aria-hidden", "true");
	const label = document.createElement("span");
	label.textContent = "Public";
	link.append(dot, label);
	if (version !== undefined) {
		const ver = document.createElement("span");
		ver.className = "share-ver";
		ver.textContent = `v${version}`;
		link.append(ver);
	}
	link.append(shareIcon(EXTERNAL_ICON, "share-icon share-out-icon"));
	return link;
}

function renderPublicCapsule(
	box: HTMLElement,
	{ kind, url, version, newerVersion, copied, focus = false, announcement }: { kind: "share" | "app"; url: string; version?: number; newerVersion?: number; copied: boolean; focus?: boolean; announcement?: string },
): void {
	const safeUrl = safePublicUrl(url);
	if (!safeUrl) throw new Error("Invalid public URL");
	const capsule = document.createElement("span");
	capsule.className = "share-capsule is-public";
	capsule.setAttribute("role", "group");
	capsule.setAttribute("aria-label", "Public link");

	const directCopy = box.parentElement?.querySelector<HTMLButtonElement>(".link-copy");
	const link = directCopy ? undefined : publicLink(safeUrl, version);
	if (link) capsule.append(link);
	let updateBtn: HTMLButtonElement | undefined;
	if (kind === "app" && newerVersion !== undefined) {
		updateBtn = capsuleAction("app", "share", `Update to v${newerVersion}`, "primary", `Update public link to v${newerVersion}`);
		updateBtn.prepend(shareIcon(GLOBE_ICON));
		capsule.append(updateBtn);
	}
	if (!directCopy) capsule.append(copySegment(box, safeUrl, copied));
	else if (copied) flashLinkCopy(directCopy);
	const stop = capsuleAction(kind, "unshare", "Stop sharing", "stop", undefined, "Stop sharing");
	stop.prepend(shareIcon(LOCK_ICON));
	capsule.append(stop);
	box.replaceChildren(capsule);
	box.dataset.version = String(version);
	box.dataset.newer = String(newerVersion);
	cardAccess(box, safeUrl, version, newerVersion);
	if (focus) (updateBtn ?? directCopy ?? link)?.focus({ preventScroll: true });
	if (announcement) announceShare(announcement);
}

function showShareError(box: HTMLElement, button: HTMLButtonElement, error: unknown): void {
	const message = error instanceof Error ? error.message : String(error);
	const origLabel = button.dataset.shareLabel ?? (button.textContent ?? "").trim();
	const retryText = origLabel ? `${origLabel} · retry` : "Retry";
	button.title = `Failed: ${message}`;
	button.classList.add("share-error");
	button.setAttribute("aria-label", `Retry: ${button.getAttribute("aria-label")?.replace(/^Retry:\s*/, "") || origLabel || "action"}`);
	button.textContent = retryText;
	box.querySelector(".share-error-note")?.remove();
	const note = document.createElement("span");
	note.className = "share-error-note";
	note.setAttribute("role", "alert");
	note.textContent = `Failed: ${message}`;
	box.append(note);
}

/**
 * The app's own addresses stay in this tab: a fragment is this page's route, and a path on this site or on the apps
 * host stays in the tab's history.
 */
export function opensInNewTab(href: string): boolean {
	if (href.startsWith("#")) return false;
	let url: URL;
	try {
		url = new URL(href, location.href);
	} catch {
		return false;
	}
	if (url.protocol !== "http:" && url.protocol !== "https:") return false;
	if (url.origin === location.origin) return false;
	try {
		const appsUrl = app.getState().session.appsUrl;
		if (appsUrl && url.origin === new URL(appsUrl).origin) return false;
	} catch {}
	return true;
}

/** Keeps non-default ports and enough path, query or fragment that distinct links on one host stay distinguishable. */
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

function isBareUrlLink(link: Element, rawHref: string, href: string): boolean {
	if (link.children.length > 0) return false;
	const text = (link.textContent ?? "").trim();
	if (!text) return false;
	const stripSlash = (value: string) => value.replace(/\/+$/, "");
	return text === rawHref || text === href || stripSlash(text) === stripSlash(rawHref) || stripSlash(text) === stripSlash(href);
}

/** The server tags a picture with the machine that has it (`/file?runner=<id>&path=<path>`); an untagged `/file?path=` is undefined. */
export function machineMedia(src: string): { runner: string; path: string } | undefined {
	if (!src.startsWith("/file?")) return undefined;
	const params = new URLSearchParams(src.slice("/file?".length));
	const runner = params.get("runner");
	const path = params.get("path");
	return runner && path ? { runner, path } : undefined;
}

function linkCopy(label: string, withLabel: boolean): HTMLButtonElement {
	const button = document.createElement("button");
	button.type = "button";
	button.className = "link-copy";
	if (!withLabel) button.title = "Copy link";
	button.setAttribute("aria-label", `Copy link to ${label}`);
	button.append(shareIcon(COPY_ICON));
	if (withLabel) {
		const text = document.createElement("span");
		text.textContent = "Copy link";
		button.append(text);
	}
	return button;
}

function decorateLink(link: Element, href: string, name: string | undefined, id: string | undefined): void {
	const destination = safePublicUrl(href);
	if (!destination || link.querySelector("img, video, audio")) return;
	const url = new URL(destination);
	const card = document.createElement("span");
	const label = link.textContent?.trim() || url.host;
	if (!name && !id) {
		if (!opensInNewTab(href)) return;
		card.className = "inline-destination";
		link.replaceWith(card);
		card.append(link, linkCopy(label, false));
		return;
	}

	card.className = "artifact-link";
	const box = document.createElement("span");
	box.className = "file-share";
	if (name) {
		box.dataset.appName = name;
		box.append(appButton("status", "Check sharing"));
	} else if (id) {
		box.dataset.fileId = id;
		box.append(shareButton("share", "Make public"));
	}
	let title = label;
	if (!link.textContent?.trim() || isBareUrlLink(link, href, href) || link.classList.contains("bare-link")) {
		title = name ?? url.pathname.split("/").pop() ?? "";
		try {
			title = decodeURIComponent(title);
		} catch {}
		title ||= "File";
	}
	link.className = "artifact-open";
	link.setAttribute("title", destination);
	link.setAttribute("target", "_blank");
	link.setAttribute("rel", "noopener noreferrer");
	const text = document.createElement("span");
	text.textContent = title;
	link.replaceChildren(shareIcon(name ? ARTIFACTS_ICON : FILE_ICON), text);
	const toggle = document.createElement("button");
	toggle.type = "button";
	toggle.className = "link-access";
	toggle.append(shareIcon(CHEVRON_DOWN_ICON));
	toggle.setAttribute("aria-expanded", "false");
	toggle.setAttribute("aria-label", `Actions for ${title}`);
	const menu = document.createElement("span");
	menu.className = "artifact-menu";
	menu.setAttribute("popover", "auto");
	menu.setAttribute("role", "group");
	menu.setAttribute("aria-label", `Actions for ${title}`);
	menu.append(linkCopy(title, true), box);
	link.replaceWith(card);
	card.append(link, toggle, menu);
}

/** Only the gallery or a sharing response can establish whether a destination is public. */
function cardAccess(box: HTMLElement, published: string | null | undefined, version?: number, newerVersion?: number): void {
	const card = box.closest<HTMLElement>(".artifact-link");
	if (!card) return;
	const toggle = card.querySelector<HTMLButtonElement>(".link-access")!;
	const copy = card.querySelector<HTMLButtonElement>(".link-copy")!;
	const original = card.querySelector<HTMLAnchorElement>(".artifact-open")!;
	const title = original.querySelector("span")?.textContent ?? original.host;
	const state = published ? (version ? `Public v${version}` : "Public") : "Private";
	if (published) {
		box.dataset.publicUrl = published;
		original.setAttribute("aria-label", `${title}, ${state}`);
	} else {
		delete box.dataset.publicUrl;
		original.removeAttribute("aria-label");
	}
	original.querySelector("path")?.setAttribute("d", published ? GLOBE_ICON : box.dataset.appName ? ARTIFACTS_ICON : FILE_ICON);
	box.toggleAttribute("data-known", published !== undefined);
	toggle.setAttribute("aria-label", `Actions for ${title}${published === undefined ? "" : `, ${state}`}${newerVersion ? `, latest is v${newerVersion}` : ""}`);
	const label = published === undefined ? "Copy link" : published ? "Copy public link" : "Copy private link";
	copy.querySelector("span")!.textContent = label;
	copy.setAttribute("aria-label", `${label} to ${title}`);
}

/** Hydrate new transcript cards from the already loaded sidebar gallery. No per-link requests. */
export function syncArtifactLinks(root: ParentNode): void {
	const items = queryClient.getQueryData<GalleryItem[]>(qk.gallery);
	if (!items) return;
	for (const box of root.querySelectorAll<HTMLElement>(".artifact-menu > .file-share")) {
		if (sharePending.has(box)) continue;
		const { fileId, appName } = box.dataset;
		const item = items.find((row) => row.kind === "file" ? row.id === fileId : row.name === appName);
		if (!item) {
			if (box.hasAttribute("data-known")) {
				box.replaceChildren(fileId ? shareButton("share", "Make public") : appButton("status", "Check sharing"));
				cardAccess(box, undefined);
			}
			continue;
		}
		const version = item.kind === "file" ? undefined : item.publicVersion ?? undefined;
		const newerVersion = item.kind !== "file" && item.version > (version ?? 0) ? item.version : undefined;
		const url = item.publicUrl && safePublicUrl(item.publicUrl);
		if (url) {
			if (box.dataset.publicUrl !== url || box.dataset.version !== String(version) || box.dataset.newer !== String(newerVersion)) {
				renderPublicCapsule(box, { kind: fileId ? "share" : "app", url, version, newerVersion, copied: false });
			}
		} else if (fileId) {
			if (!box.querySelector("[data-share-action=share]")) box.replaceChildren(shareButton("share", "Make public"));
			cardAccess(box, null);
		} else if (!box.querySelector(".share-status")) renderPrivateCapsule(box);
	}
}

function flashLinkCopy(button: HTMLButtonElement): void {
	button.querySelector("path")?.setAttribute("d", CHECK_ICON);
	setTimeout(() => button.querySelector("path")?.setAttribute("d", COPY_ICON), 1600);
}

function toggleArtifactMenu(button: HTMLButtonElement, menu: HTMLElement): void {
	// Associate the invoker at click time. Cached Markdown can appear more than once.
	button.popoverTargetElement = menu;
	if (menu.matches(":popover-open")) {
		menu.hidePopover();
		return;
	}
	menu.showPopover();
	button.setAttribute("aria-expanded", "true");
	const place = () => {
		const anchor = button.parentElement!.getBoundingClientRect();
		const align = anchor.right > innerWidth / 2 ? "end" : "start";
		const { left, top } = menuPosition(anchor, menu.getBoundingClientRect(), { width: innerWidth, height: innerHeight }, 12, { align });
		menu.style.left = `${left}px`;
		menu.style.top = `${top}px`;
	};
	place();
	const observer = new ResizeObserver(() => {
		// Removing a streaming row can dismiss a popover without firing beforetoggle.
		if (!menu.isConnected) cleanup();
		else place();
	});
	observer.observe(menu);
	const close = (event: Event) => {
		if (event.target !== menu) menu.hidePopover();
	};
	window.addEventListener("scroll", close, true);
	window.addEventListener("resize", close);
	const cleanup = () => {
		button.setAttribute("aria-expanded", "false");
		observer.disconnect();
		window.removeEventListener("scroll", close, true);
		window.removeEventListener("resize", close);
	};
	menu.addEventListener("beforetoggle", cleanup, { once: true });
	menu.querySelector<HTMLButtonElement>(".link-copy")?.focus({ preventScroll: true });
	menu.querySelector<HTMLButtonElement>("[data-app-action=status]")?.click();
}

function installLinkHandlers(): void {
	queryClient.getQueryCache().subscribe((event) => {
		if (event.type === "updated" && event.action.type === "success" && event.query.queryKey[0] === qk.gallery[0]) syncArtifactLinks(document);
	});
	document.addEventListener("click", async (event) => {
		const button = event.target instanceof Element ? event.target.closest<HTMLButtonElement>(".link-access, .link-copy") : null;
		const card = button?.closest<HTMLElement>(".artifact-link, .inline-destination");
		if (!button || !card) return;
		const box = card.querySelector<HTMLElement>(".file-share");
		const menu = card.querySelector<HTMLElement>(".artifact-menu");
		if (button.classList.contains("link-access") && menu) {
			event.preventDefault();
			toggleArtifactMenu(button, menu);
			return;
		}
		const href = box?.dataset.publicUrl ?? card.querySelector<HTMLAnchorElement>("a[href]")?.href;
		const url = href && safePublicUrl(href);
		if (!url) return;
		card.querySelector(".link-fallback")?.remove();
		try {
			await navigator.clipboard.writeText(url);
			if (menu) menu.hidePopover?.();
			else flashLinkCopy(button);
			announceShare("Link copied.");
		} catch {
			const field = document.createElement("input");
			field.className = "share-url-fallback link-fallback";
			field.readOnly = true;
			field.value = url;
			field.setAttribute("aria-label", "Link URL");
			(menu ?? card).append(field);
			field.select();
			announceShare("Link selected for manual copy.");
		}
	});
}

/** Runs after sanitizing, with DOM calls, so none of the controls it adds can come from the model's HTML. */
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
	if (!controls) return template.innerHTML;
	for (const img of images) {
		const src = img.getAttribute("src") ?? "";
		// Tagged with the machine that has it (a screenshot with several machines: src/agent-do.ts, `/file?runner=`): it
		// is read from that machine only, and says which one when it can't load.
		const tagged = machineMedia(src);
		if (tagged !== undefined) {
			img.setAttribute("loading", "lazy");
			(img as HTMLElement).dataset.machinePath = tagged.path;
			(img as HTMLElement).dataset.machine = tagged.runner;
			continue;
		}
		const local = src.startsWith("~/") || src.startsWith("file://") || (src.startsWith("/") && !src.startsWith("//") && !src.startsWith("/file?") && !src.startsWith("/files/"));
		if (!local) continue;
		let path = src;
		try {
			path = decodeURI(src);
		} catch {}
		// A chat in the cloud workspace shows its own files first: a machine can have a file at the same path.
		const first = app.getState().conv.machine?.machine === "workspace" ? "&first=workspace" : "";
		img.setAttribute("src", `/file?path=${encodeURIComponent(path)}${first}`);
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
		if (img.dataset.machine) player.dataset.machine = img.dataset.machine;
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
		decorateLink(link, href, name === "p" ? undefined : name, sharedFileId(href));
	}
	return template.innerHTML;
}

/**
 * The sanitizer leaves the model no buttons, classes or data attributes to forge a control with; the request is still
 * checked (lib/sanitize.ts).
 */
export function installContentHandlers(): void {
	installLinkHandlers();
	ensureShareLiveRegion();

	document.addEventListener("click", async (event) => {
		const button = event.target instanceof Element ? event.target.closest<HTMLButtonElement>("button[data-share-action]") : null;
		const box = button?.closest<HTMLElement>(".file-share");
		const request = shareRequest(box?.dataset.fileId, button?.dataset.shareAction);
		if (!button || !box || request === undefined || sharePending.has(box)) return;
		box.querySelector(".share-error-note")?.remove();
		box.querySelector(".share-url-fallback")?.remove();
		setShareBusy(box, true);
		try {
			const response = await fetch(request.url, { method: request.method, headers: authHeaders() });
			const state = (await response.json().catch(() => ({}))) as { error?: string; public?: boolean; url?: string };
			if (!response.ok) throw new Error(state.error ?? `HTTP ${response.status}`);
			refreshPublished();
			const keepFocus = box.contains(document.activeElement);
			if (state.public && state.url) {
				const copied = Boolean(
					await navigator.clipboard?.writeText(state.url).then(
						() => true,
						() => false,
					),
				);
				renderPublicCapsule(box, {
					kind: "share",
					url: state.url,
					copied,
					focus: keepFocus,
					announcement: copied ? "Public link created and copied to clipboard." : "Public link created.",
				});
			} else {
				const trigger = shareButton("share", "Make public");
				box.replaceChildren(trigger);
				cardAccess(box, null);
				if (keepFocus) trigger.focus({ preventScroll: true });
				announceShare("Stopped sharing public link.");
			}
		} catch (error) {
			showShareError(box, button, error);
		} finally {
			setShareBusy(box, false);
		}
	});

	/**
	 * An app's public link: only the user makes one (the agent can't), and it serves the version they approved; when the
	 * agent publishes a newer one, "Update to v…" moves it there.
	 */
	document.addEventListener("click", async (event) => {
		const button = event.target instanceof Element ? event.target.closest<HTMLButtonElement>("button[data-app-action]") : null;
		const box = button?.closest<HTMLElement>(".file-share");
		const action = button?.dataset.appAction;
		const request = appRequest(box?.dataset.appName, action);
		if (!button || !box || request === undefined || sharePending.has(box)) return;
		box.querySelector(".share-error-note")?.remove();
		box.querySelector(".share-url-fallback")?.remove();
		setShareBusy(box, true);
		try {
			const response = await fetch(request.url, { method: request.method, headers: authHeaders() });
			const state = (await response.json().catch(() => ({}))) as { error?: string; publicUrl?: string; publicVersion?: number; version?: number };
			if (!response.ok) throw new Error(state.error ?? `HTTP ${response.status}`);
			if (request.method !== "GET") refreshPublished();
			const keepFocus = box.contains(document.activeElement);
			if (state.publicUrl) {
				const url = state.publicUrl;
				const copied = Boolean(
					action === "share" &&
						(await navigator.clipboard?.writeText(url).then(
							() => true,
							() => false,
						)),
				);
				const newerVersion = (state.version ?? 0) > (state.publicVersion ?? 0) ? state.version : undefined;
				const versionLabel = state.publicVersion !== undefined ? ` v${state.publicVersion}` : "";
				renderPublicCapsule(box, {
					kind: "app",
					url,
					version: state.publicVersion,
					newerVersion,
					copied,
					focus: keepFocus,
					announcement: action === "share" ? (copied ? `Public link${versionLabel} ready and copied to clipboard.` : `Public link${versionLabel} ready.`) : `Public link${versionLabel} is active.`,
				});
			} else {
				renderPrivateCapsule(box, {
					focus: keepFocus,
					announcement: action === "unshare" ? "Stopped sharing. Artifact is now private." : "Artifact is private.",
				});
			}
		} catch (error) {
			showShareError(box, button, error);
		} finally {
			setShareBusy(box, false);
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
			const machine = media.dataset.machine;
			const who = machine === undefined ? "the machine" : machine === "cloud" ? "the cloud machine" : machineLabel(app.getState().conv.runners, machine);
			note.textContent = `${what} not available: ${media.dataset.machinePath} (${who} may be asleep)`;
			media.replaceWith(note);
		},
		true,
	);
}
