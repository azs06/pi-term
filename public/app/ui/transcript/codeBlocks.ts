/*
 * A reply's code blocks, finished: a header over each (its language, a button that wraps long lines in every block and
 * one that copies it), and colours once
 * the block is complete. lib/markdown.ts draws a fenced block as a bare `<pre><code class="language-…">`; this adds
 * the rest to the drawn nodes, built here with DOM calls (nothing is added to the reply's HTML, which stays as
 * sanitized). The header, and the box the code scrolls in, go inside the `pre`: the transcript's live reply keeps and
 * removes its blocks by their top-level nodes (Rows.tsx LiveBody), and a wrapper around the `pre` would be left behind.
 */
import { Lru } from "../../lib/lru.ts";
import { codeLabel, copyableText, fenceLanguage, highlightable, overflowSides, readCodeWrap, type Run, runsText, toRuns, writeCodeWrap } from "../../lib/code-blocks.ts";
import { CHECK, COPY } from "./text.ts";

const SVG = "http://www.w3.org/2000/svg";
/** How long "Copied" shows before the button is itself again (a message's Copy too: Rows.tsx). */
export const COPIED_MS = 1600;

/**
 * Give each `pre > code` in `root` its header (once), and colour each that is complete (once). `pending`: the nodes of a
 * streaming reply's last block, whose code may still grow; a block among them keeps its header and stays plain until
 * a block comes after it or the reply settles. Safe to call on every frame: a block already done is left as it is.
 */
export function enhanceCodeBlocks(root: HTMLElement, pending: readonly Node[] = []): void {
	for (const pre of root.querySelectorAll<HTMLPreElement>("pre")) {
		const code = pre.querySelector<HTMLElement>(":scope > code, :scope > .code-scroll > code");
		if (!code) continue;
		if (pre.dataset.codeBlock === undefined) addHeader(pre, code);
		if (code.dataset.highlighted === undefined && !pending.some((node) => node === pre || node.contains(pre))) highlight(code);
	}
}

function icon(path: string): SVGSVGElement {
	const svg = document.createElementNS(SVG, "svg");
	svg.setAttribute("class", "icon");
	svg.setAttribute("viewBox", "0 0 20 20");
	svg.setAttribute("aria-hidden", "true");
	const shape = document.createElementNS(SVG, "path");
	shape.setAttribute("d", path);
	svg.append(shape);
	return svg;
}

function addHeader(pre: HTMLPreElement, code: HTMLElement): void {
	pre.dataset.codeBlock = "";
	const head = document.createElement("div");
	head.className = "code-head";
	const label = document.createElement("span");
	label.className = "code-lang";
	label.textContent = codeLabel(fenceLanguage(code.className));
	const button = document.createElement("button");
	button.type = "button";
	button.className = "code-copy";
	button.title = "Copy code";
	button.setAttribute("aria-label", "Copy code");
	// What happened, said beside the icon and read out: "Copied", or why not.
	const status = document.createElement("span");
	status.className = "code-copy-status";
	status.setAttribute("aria-live", "polite");
	button.append(icon(COPY), status);
	button.addEventListener("click", () => void copy(button, code));
	// Wrap: long lines wrap instead of scrolling sideways, in every block, remembered on this device (lib/code-blocks.ts).
	const wrap = document.createElement("button");
	wrap.type = "button";
	wrap.className = "code-copy code-wrap";
	wrap.title = "Wrap long lines";
	wrap.setAttribute("aria-label", "Wrap long lines");
	wrap.setAttribute("aria-pressed", String(codeWrap()));
	wrap.append(icon(WRAP));
	wrap.addEventListener("click", () => setCodeWrap(!codeWrap(), wrap));
	const tools = document.createElement("span");
	tools.className = "code-tools";
	tools.append(wrap, button);
	head.append(label, tools);
	pre.prepend(head);
	// The code scrolls sideways in a box of its own, so the header stays put and a long line keeps its right padding at
	// the end of the scroll (the code is an inline-block at least as wide as the box, style.css).
	const scroller = document.createElement("div");
	scroller.className = "code-scroll";
	code.replaceWith(scroller);
	scroller.append(code);
	watchOverflow(code);
}

/** Lines that wrap at the box's edge and turn back: the Wrap button's icon. */
const WRAP = "M3.5 5.5h13M3.5 10h10a2.75 2.75 0 0 1 0 5.5h-3M12 13.5l-2 2 2 2M3.5 15.5h3";

/** Whether blocks wrap, read from this device once and kept here (streamed blocks are drawn afresh on every delta). */
let wrapped: boolean | undefined;

function codeWrap(): boolean {
	if (wrapped === undefined) {
		wrapped = readCodeWrap(() => localStorage);
		document.documentElement.toggleAttribute("data-code-wrap", wrapped);
	}
	return wrapped;
}

/**
 * Every block wraps, or none does (style.css :root[data-code-wrap]); each Wrap button says which. Blocks above the one
 * tapped grow or shrink with it: the chat is scrolled by as much, so the tapped button stays under the finger.
 */
function setCodeWrap(wrap: boolean, tapped: HTMLElement): void {
	const scroller = tapped.closest<HTMLElement>(".scroller");
	const before = tapped.getBoundingClientRect().top;
	wrapped = wrap;
	writeCodeWrap(() => localStorage, wrap);
	document.documentElement.toggleAttribute("data-code-wrap", wrap);
	for (const button of document.querySelectorAll(".code-wrap")) button.setAttribute("aria-pressed", String(wrap));
	if (scroller) scroller.scrollTop += tapped.getBoundingClientRect().top - before;
}

/**
 * A block wider than its box fades at the side(s) it can still scroll to (style.css [data-overflow]). The code's size is
 * watched (it changes with the box, and when a web font arrives), so a block that fits costs one measurement and no
 * scroll listener.
 */
let sizes: ResizeObserver | undefined;

function watchOverflow(code: HTMLElement): void {
	if (typeof ResizeObserver === "undefined") return;
	sizes ??= new ResizeObserver((entries) => {
		for (const { target } of entries) {
			// Gone from the page (a streaming block redrawn, a chat closed): let it go.
			if (!target.isConnected) sizes?.unobserve(target);
			else if (target.parentElement) markOverflow(target.parentElement);
		}
	});
	sizes.observe(code);
}

function markOverflow(scroller: HTMLElement): void {
	const state = overflowSides(scroller.scrollLeft, scroller.scrollWidth, scroller.clientWidth);
	if (state === undefined) {
		if (scroller.dataset.overflow !== undefined) {
			delete scroller.dataset.overflow;
			scroller.removeEventListener("scroll", onScroll);
		}
		return;
	}
	if (scroller.dataset.overflow === undefined) scroller.addEventListener("scroll", onScroll, { passive: true });
	if (scroller.dataset.overflow !== state) scroller.dataset.overflow = state;
}

/** Scrolled boxes, measured once per frame however many scroll events came. */
const scrolled = new Set<HTMLElement>();
let scrollFrame = 0;

function onScroll(event: Event): void {
	scrolled.add(event.currentTarget as HTMLElement);
	scrollFrame ||= requestAnimationFrame(() => {
		scrollFrame = 0;
		for (const scroller of scrolled) markOverflow(scroller);
		scrolled.clear();
	});
}

const resets = new WeakMap<HTMLButtonElement, ReturnType<typeof setTimeout>>();

/**
 * Put `text` on the clipboard: the clipboard API, else the older way (a hidden field's text copied). False when neither
 * worked; the caller then selects what it copies, so the reader's own copy takes it. A code block's Copy and a message's.
 */
export async function copyToClipboard(text: string): Promise<boolean> {
	return (await writeClipboard(text)) || copyBySelection(text);
}

async function copy(button: HTMLButtonElement, code: HTMLElement): Promise<void> {
	const text = copyableText(code.textContent ?? "");
	const copied = await copyToClipboard(text);
	const status = button.querySelector(".code-copy-status");
	if (!status) return;
	clearTimeout(resets.get(button));
	button.dataset.state = copied ? "copied" : "failed";
	button.querySelector("svg")?.replaceWith(icon(copied ? CHECK : COPY));
	status.textContent = copied ? "Copied" : "Couldn't copy, text selected";
	// Not copied: the code is selected, so the reader's own copy (⌘C, or the phone's menu) takes it.
	if (!copied) {
		const range = document.createRange();
		range.selectNodeContents(code);
		getSelection()?.removeAllRanges();
		getSelection()?.addRange(range);
	}
	resets.set(
		button,
		setTimeout(() => {
			delete button.dataset.state;
			button.querySelector("svg")?.replaceWith(icon(COPY));
			status.textContent = "";
		}, COPIED_MS * (copied ? 1 : 2.5)),
	);
}

async function writeClipboard(text: string): Promise<boolean> {
	try {
		if (!navigator.clipboard) return false;
		await navigator.clipboard.writeText(text);
		return true;
	} catch {
		return false;
	}
}

/** The clipboard API refused (an http address, an old browser): the older way, a hidden field's text copied. */
function copyBySelection(text: string): boolean {
	const focused = document.activeElement instanceof HTMLElement ? document.activeElement : null;
	const field = document.createElement("textarea");
	field.value = text;
	field.setAttribute("readonly", "");
	field.style.cssText = "position:fixed;top:0;left:0;opacity:0;pointer-events:none";
	document.body.append(field);
	field.select();
	let copied = false;
	try {
		copied = document.execCommand("copy");
	} catch {}
	field.remove();
	focused?.focus({ preventScroll: true });
	return copied;
}

type Highlighter = typeof import("./highlight.ts");
/** The highlighter's chunk, loaded for the first finished block; dropped if it fails to load, so a later block tries again. */
let highlighter: Promise<Highlighter> | undefined;
/** Blocks coloured already, by language and text: drawn again (a row redrawn, a chat reopened) without waiting. */
const coloured = new Lru<string, Run[][]>(200);
/** Languages Shiki doesn't have: not asked again. */
const unknown = new Set<string>();

function highlight(code: HTMLElement): void {
	code.dataset.highlighted = "";
	const language = fenceLanguage(code.className);
	const text = code.textContent ?? "";
	if (!highlightable(language, text) || unknown.has(language)) return;
	const done = coloured.get(`${language}\0${text}`);
	if (done !== undefined) return paint(code, text, done);
	if (typeof IntersectionObserver === "undefined") return enqueue(code);
	nearView ??= new IntersectionObserver(
		(entries) => {
			for (const { target, isIntersecting } of entries) {
				if (!isIntersecting && target.isConnected) continue;
				nearView?.unobserve(target);
				if (isIntersecting) enqueue(target as HTMLElement);
			}
		},
		// The transcript scrolls in its own box, which clips a block before the viewport does: scrollMargin reaches past
		// that box's edge (where supported; elsewhere a block is coloured as it scrolls in).
		{ rootMargin: "600px 0px", scrollMargin: "600px 0px" } as IntersectionObserverInit,
	);
	nearView.observe(code);
}

/** Blocks are coloured as they come near the screen, not all of a long chat's at once. */
let nearView: IntersectionObserver | undefined;

function enqueue(code: HTMLElement): void {
	queue.push({ code, text: code.textContent ?? "", language: fenceLanguage(code.className) });
	if (queue.length === 1) whenIdle(colourNext);
}

/**
 * Blocks waiting for their colours, coloured one at a time when the page is idle: loading the highlighter and
 * colouring a long block each hold the main thread a while (on a phone, a few hundred ms the first time), and a reply's
 * words, scrolling and taps come first.
 */
const queue: { code: HTMLElement; text: string; language: string }[] = [];

function whenIdle(run: () => void): void {
	if (typeof requestIdleCallback === "function") requestIdleCallback(run, { timeout: 1500 });
	else setTimeout(run, 50);
}

async function colourNext(): Promise<void> {
	const job = queue[0];
	if (job === undefined) return;
	const { code, text, language } = job;
	// A block gone from the page (redrawn, its chat closed) is skipped; its new nodes asked again.
	if (code.isConnected && code.textContent === text && !unknown.has(language)) {
		const load = (highlighter ??= import("./highlight.ts"));
		try {
			const lines = toRuns(await (await load).tokenize(text, language));
			coloured.set(`${language}\0${text}`, lines);
			paint(code, text, lines);
		} catch (error) {
			// A name Shiki doesn't have is never asked again; anything else (a chunk that didn't load) may work next time.
			if (String(error).includes("not found")) unknown.add(language);
			else {
				console.warn("code colours:", error);
				if (highlighter === load) highlighter = undefined;
			}
		}
	}
	queue.shift();
	if (queue.length > 0) whenIdle(colourNext);
}

/** Colour `code` with `lines`, if it is still on the page with the text they were made from. */
function paint(code: HTMLElement, text: string, lines: Run[][]): void {
	if (!code.isConnected || code.textContent !== text || runsText(lines) !== text) return;
	// Text the reader has selected in it (or the copy button selected, not able to copy) would be lost: later.
	const selection = getSelection();
	if (selection && !selection.isCollapsed && selection.containsNode(code, true)) {
		setTimeout(() => paint(code, text, lines), 1000);
		return;
	}
	const drawn = document.createDocumentFragment();
	lines.forEach((line, i) => {
		if (i > 0) drawn.append("\n");
		for (const [part, kind] of line) {
			if (kind === undefined) {
				drawn.append(part);
				continue;
			}
			const span = document.createElement("span");
			span.className = `tok-${kind}`;
			span.textContent = part;
			drawn.append(span);
		}
	});
	code.replaceChildren(drawn);
}
