/*
 * The sidebar as a drawer on a phone and a panel docked beside the chat on a wide screen: what app.js setSidebar did to
 * the page beyond the state (store/persist.ts keeps that), Escape, the screen widening, and the swipe that slides it.
 * body[data-sidebar] and the inert covering on the bar, the panels and the composer are set here, in the store's own
 * call: the stylesheet slides the drawer by that attribute, and a swipe hands its position over to it on letting go.
 */
import { useDrag, type Handler } from "@use-gesture/react";
import { useEffect, useState } from "react";
import { MEDIA, mediaQuery } from "../../lib/media.ts";
import { app } from "../../store/app.ts";
import { closeDrawer, setSidebar, sidebarPref } from "../../store/persist.ts";
import { refreshSideLists } from "../../store/queries.ts";
import { isMenuOpen } from "../common/Menu.tsx";

/** The sidebar's own elements, set by the components that draw them (DOM refs, not the store's). */
export const drawerEls: { aside: HTMLElement | null; backdrop: HTMLElement | null; toggle: HTMLButtonElement | null; close: HTMLButtonElement | null; expand: HTMLButtonElement | null } = {
	aside: null,
	backdrop: null,
	toggle: null,
	close: null,
	expand: null,
};

/** The sidebar's panel button: in the bar while it is shut, in its own head while it is docked open. */
export { PANEL_ICON } from "../common/icons.ts";

const isOpen = (): boolean => app.getState().prefs.sidebarOpen;

/** What an open drawer covers, made inert by App while it is open. */
const COVERED = "body > .bar, body > .panels, #tickers, #approvals, #composer";

/** The toggle in the bar: open or close it; opening lists the background runs afresh. */
export function toggleSidebar(): void {
	const open = !isOpen();
	// Docked, the bar's button goes as the sidebar opens: focus moves to the one in the sidebar's head that shuts it.
	const moveFocus = open && document.activeElement === drawerEls.toggle && mediaQuery(MEDIA.wide).matches;
	setSidebar(open);
	if (moveFocus) requestAnimationFrame(() => drawerEls.close?.focus({ preventScroll: true }));
	// Background runs come and go between the agent's turns: opening the sidebar lists them afresh.
	if (open) refreshSideLists();
}

/**
 * body[data-sidebar], which the stylesheet slides the sidebar by, and an open drawer's covering: what it covers is inert
 * (neither focus nor a screen reader's cursor goes there; the notices stay live). A docked sidebar covers nothing.
 */
function applySidebar(): void {
	const open = isOpen();
	document.body.dataset.sidebar = open ? "open" : "closed";
	const covered = open && !mediaQuery(MEDIA.wide).matches;
	for (const el of document.querySelectorAll<HTMLElement>(COVERED)) el.inert = covered;
	// The composer's popups float over the drawer's layer: covered, they close (the meter's spend; the @ picker,
	// which closes as the message field loses focus), so none is left drawn over the open drawer.
	if (covered) {
		const meter = document.getElementById("meter");
		if (meter instanceof HTMLDetailsElement) meter.open = false;
		const focused = document.activeElement;
		if (focused instanceof HTMLElement && focused.closest("#composer")) focused.blur();
	}
}

/** Whether a modal dialog or top-layer popover menu is open and should handle Escape before the drawer does. */
export function hasOpenOverlay(doc: Document = document): boolean {
	if (doc.querySelector("dialog[open]") || isMenuOpen()) return true;
	for (const el of doc.querySelectorAll("[popover]")) {
		try {
			if (el.matches(":popover-open")) return true;
		} catch {}
	}
	return false;
}

/**
 * The drawer's page-wide listeners for the sidebar's life, and its focus moves: closing with focus inside it, focus
 * goes back to the toggle; a drawer opening takes it to its close button.
 */
export function useDrawer(drawer: boolean): void {
	useEffect(() => {
		// In the store's own call (app.js setSidebar), not after React's render: what closed it may move focus on at once
		// (New chat puts it in the composer), and that must find the page live; and a swipe let go of hands its position to
		// the stylesheet in the same frame. Focus inside a sidebar about to go inert would fall to the page's top: it goes
		// back to the toggle instead, once the header is live again.
		const stop = app.subscribe(
			(s) => s.prefs.sidebarOpen,
			(open) => {
				applySidebar();
				if (!open && drawerEls.aside?.contains(document.activeElement)) {
					if (mediaQuery(MEDIA.wide).matches) requestAnimationFrame(() => drawerEls.expand?.focus({ preventScroll: true }));
					else drawerEls.toggle?.focus();
				}
			},
			{ fireImmediately: true },
		);
		const escape = (event: KeyboardEvent) => {
			if (event.key !== "Escape" || hasOpenOverlay()) return;
			closeDrawer();
		};
		document.addEventListener("keydown", escape);
		const wide = mediaQuery(MEDIA.wide);
		// A drawer left open as the screen widens docks, and covers the chat no longer: the state may not change, the covering does.
		const widened = () => {
			setSidebar(wide.matches && sidebarPref() !== "closed", { remember: false });
			applySidebar();
		};
		wide.addEventListener("change", widened);
		const resized = () => {
			viewportHeight();
			zoomed();
		};
		window.visualViewport?.addEventListener("resize", resized);
		viewportHeight();
		return () => {
			stop();
			document.removeEventListener("keydown", escape);
			wide.removeEventListener("change", widened);
			window.visualViewport?.removeEventListener("resize", resized);
		};
	}, []);
	// A drawer opening takes focus to its close button: the next frame, once React has made it live (focus can't land in
	// an inert one). Not scrolled to: the drawer is still sliding in.
	useEffect(() => {
		if (!drawer) return;
		const frame = requestAnimationFrame(() => drawerEls.close?.focus({ preventScroll: true }));
		return () => cancelAnimationFrame(frame);
	}, [drawer]);
}

/*
 * Slide the drawer on a phone, as in the ChatGPT and Claude apps: a swipe right over the chat pulls it open, a swipe left
 * on it (or on the strip of chat beside it) pushes it shut. It follows the finger, then settles open or shut by how far
 * and how fast it went. @use-gesture recognizes the swipe (one finger, held to the x axis, its velocity); the
 * stylesheet's touch-action leaves the page's vertical scrolling to the browser, which takes a touch that goes that way.
 * The screen's edges are the browser's and the system's: Safari's Back and Forward swipes, Android's Back gesture. No
 * page can take a swipe back from them (with nothing kept of an entry of this page behind, Safari's Back shows a blank
 * white page), so a swipe that starts on one is left to them.
 *
 * While the finger is down the drawer and the backdrop take its position as --drawer-progress, inline, with their
 * transitions off (body[data-swiping]); the store changes only on letting go, and in the same call the inline position
 * gives way to body[data-sidebar]'s, the transitions on again to slide from where the finger left it.
 */
const EDGE_PX = 24;
/** A flick: a finger going faster than this (px/ms) as it lets go decides the way, however far it went. */
const FLICK = 0.4;

type Swipe = { open: boolean; width: number; from: number; progress: number };
let swipe: Swipe | undefined;

/** The tallest the viewport has been at each width (an orientation), learned as it resizes. */
const tallest = new Map<number, number>();
function viewportHeight(): number {
	const height = window.visualViewport?.height ?? window.innerHeight;
	tallest.set(window.innerWidth, Math.max(tallest.get(window.innerWidth) ?? 0, height));
	return height;
}

/**
 * Whether the on-screen keyboard is up. Focus alone doesn't say: a select keeps focus once its picker closes (and never
 * raises a keyboard), Back on Android drops the keyboard but not the focus, and iOS keeps the composer focused after a
 * tap on the chat. The keyboard shrinks the viewport (the visual one on iOS; the page on Android, which this page asks
 * for with interactive-widget=resizes-content), so it is up when a text field has focus and the viewport is well short
 * of the tallest it has been at this width. Safari's toolbars change it by less than 120px.
 */
function keyboardUp(): boolean {
	const el = document.activeElement;
	const text = !!el && el.matches("input:not([type=checkbox],[type=radio],[type=button],[type=submit],[type=range],[type=file]), textarea, [contenteditable]:not([contenteditable=false])");
	return text && (tallest.get(window.innerWidth) ?? 0) - viewportHeight() > 120;
}

/** body[data-zoomed] while pinched in: the stylesheet gives a finger back to the browser to pan the page every way. */
function zoomed(): void {
	if ((window.visualViewport?.scale ?? 1) > 1.01) document.body.dataset.zoomed = "";
	else delete document.body.dataset.zoomed;
}

/** Whether `el` or what holds it (up to the chat or the drawer) scrolls sideways: a swipe there scrolls it. */
function scrollsSideways(el: Element): boolean {
	for (let at: Element | null = el; at && at !== document.body; at = at.parentElement) {
		if (at.scrollWidth > at.clientWidth && /auto|scroll/.test(getComputedStyle(at).overflowX)) return true;
	}
	return false;
}

/** Where the drawer is now, 0 shut to 1 open: still sliding when a finger takes it again. */
function shownProgress(aside: HTMLElement, width: number): number {
	const x = new DOMMatrixReadOnly(getComputedStyle(aside).transform).m41;
	return Math.min(1, Math.max(0, 1 + x / width));
}

function show(progress: number | undefined): void {
	for (const el of [drawerEls.aside, drawerEls.backdrop]) {
		if (progress === undefined) el?.style.removeProperty("--drawer-progress");
		else el?.style.setProperty("--drawer-progress", String(progress));
	}
}

/** Whether a swipe that has just started is the drawer's: one way on the chat, the other on the drawer, off the edges. */
function claims(event: PointerEvent, x: number, dx: number): boolean {
	if (event.pointerType === "mouse" || mediaQuery(MEDIA.wide).matches || "zoomed" in document.body.dataset || document.querySelector("dialog[open]")) return false;
	const target = event.target instanceof Element ? event.target : null;
	if (!target || scrollsSideways(target)) return false;
	if (isOpen()) return dx < 0 && x < innerWidth - EDGE_PX && !!target.closest("#sidebar, #sidebar-backdrop");
	// With the keyboard up a swipe stays with the page, and one on a text field moves its caret.
	return dx > 0 && x > EDGE_PX && !keyboardUp() && !!target.closest("body > .panels") && !target.closest("input, textarea, select, [contenteditable]:not([contenteditable=false])");
}

const onDrag: Handler<"drag", PointerEvent> = ({ first, last, event, xy: [x], initial: [x0], velocity: [vx], direction: [way], swipe: [flicked], cancel }) => {
	const { aside } = drawerEls;
	if (first) {
		if (!aside || !claims(event, x0, x - x0)) return cancel();
		const width = aside.offsetWidth;
		const open = isOpen();
		swipe = { open, width, from: shownProgress(aside, width), progress: open ? 1 : 0 };
		document.body.dataset.swiping = "";
		swallowClick();
	}
	if (!swipe) return;
	swipe.progress = Math.min(1, Math.max(0, swipe.from + (x - x0) / swipe.width));
	if (!last) return show(swipe.progress);
	const { open, progress } = swipe;
	// The browser took the touch (a scroll, a system gesture): the drawer goes back to how it was. Else a flick decides
	// it (a quick swipe, by @use-gesture's measure, or a finger still going fast as it let go), and a slow drag goes by
	// which side of halfway it let go on (a finger that stopped had no speed left).
	const settled = event.type === "pointercancel" ? open : flicked ? flicked > 0 : vx > FLICK ? way > 0 : progress > 0.5;
	endSwipe();
	setSidebar(settled);
	if (settled && !open) refreshSideLists();
};

/**
 * The click a swipe's touch may still end in: the browser lets a touch that moved less than its slop (about 15px) end
 * in a tap, and the drawer takes one from 10px. On the backdrop it would shut a drawer just settled open; on the
 * drawer it would press what the finger started on. Swallowed in the capture phase, once, from the swipe taken until
 * just after it ends (the click comes straight after the touch's end) or the next touch, whose own tap it is. Only a
 * pointer's click: one from a key or a script (detail 0) is the user's own.
 */
let unswallow: (() => void) | undefined;
function swallowClick(): void {
	unswallow?.();
	const swallow = (event: MouseEvent) => {
		if (!event.detail) return;
		event.preventDefault();
		event.stopPropagation();
		done();
	};
	const done = () => {
		removeEventListener("click", swallow, true);
		removeEventListener("pointerdown", done, true);
		if (unswallow === done) unswallow = undefined;
	};
	addEventListener("click", swallow, true);
	addEventListener("pointerdown", done, true);
	unswallow = done;
}

/** The swipe's own styles gone, the drawer where the store says. */
function endSwipe(): void {
	swipe = undefined;
	delete document.body.dataset.swiping;
	show(undefined);
	const stop = unswallow;
	if (stop) setTimeout(stop, 500);
}

/** The drawer's swipe, on the whole page (its touches are told apart by where they start). */
export function DrawerSwipe() {
	// The recognizer follows a touch until it ends or is cancelled: one the system took without either (an aborted Back
	// swipe) would hold it for good, and leave the drawer part way. A lost swipe is dropped and the recognizer started
	// afresh: the page hidden, the browser gone Back, or a new first finger while a touch is still down.
	const [generation, setGeneration] = useState(0);
	useEffect(() => {
		const down = new Set<number>();
		const lost = () => {
			if (!swipe && !down.size) return;
			down.clear();
			endSwipe();
			setGeneration((n) => n + 1);
		};
		const pressed = (event: PointerEvent) => {
			if (event.isPrimary && down.size) lost();
			down.add(event.pointerId);
		};
		const lifted = (event: PointerEvent) => void down.delete(event.pointerId);
		const hidden = () => document.visibilityState === "hidden" && lost();
		addEventListener("pointerdown", pressed, true);
		addEventListener("pointerup", lifted, true);
		addEventListener("pointercancel", lifted, true);
		document.addEventListener("visibilitychange", hidden);
		addEventListener("pagehide", lost);
		addEventListener("popstate", lost);
		return () => {
			removeEventListener("pointerdown", pressed, true);
			removeEventListener("pointerup", lifted, true);
			removeEventListener("pointercancel", lifted, true);
			document.removeEventListener("visibilitychange", hidden);
			removeEventListener("pagehide", lost);
			removeEventListener("popstate", lost);
		};
	}, []);
	return <Recognizer key={generation} />;
}

function Recognizer() {
	// On the window, not captured: a touch is the element's it started on already, and capturing a mouse's would take
	// its clicks and text selection.
	// Held to the x axis once the finger has gone 8px (by default a touch is held to whichever way its first move went,
	// and a finger landing with a pixel's wobble down would never open the drawer).
	useDrag(onDrag, { target: window, axis: "x", axisThreshold: { touch: 8, pen: 8 }, threshold: 10, pointer: { capture: false } });
	return null;
}
