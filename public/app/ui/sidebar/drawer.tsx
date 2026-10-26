/*
 * The sidebar as a drawer on a phone and a panel docked beside the chat on a wide screen: what app.js setSidebar did to
 * the page beyond the state (store/persist.ts keeps that), Escape, the screen widening, and the swipe that slides it.
 * body[data-sidebar] and the inert covering on the bar, the panels and the composer are set here, in the store's own
 * call: the stylesheet slides the drawer by that attribute, and a swipe hands its position over to it on letting go.
 */
import { useEffect } from "react";
import { MEDIA, mediaQuery } from "../../lib/media.ts";
import { app } from "../../store/app.ts";
import { closeDrawer, setSidebar, sidebarPref } from "../../store/persist.ts";
import { refreshSideLists } from "../../store/queries.ts";
import { keepsNoHistory } from "../../store/route.ts";

/** The sidebar's own elements, set by the components that draw them (DOM refs, not the store's). */
export const drawerEls: { aside: HTMLElement | null; backdrop: HTMLElement | null; toggle: HTMLButtonElement | null; close: HTMLButtonElement | null } = {
	aside: null,
	backdrop: null,
	toggle: null,
	close: null,
};

const isOpen = (): boolean => app.getState().prefs.sidebarOpen;

/** What an open drawer covers, made inert by App while it is open. */
const COVERED = "body > .bar, body > .panels, #tickers, #approvals, #composer";

/** The toggle in the bar: open or close it; opening lists the background runs afresh. */
export function toggleSidebar(): void {
	const open = !isOpen();
	setSidebar(open);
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
				if (!open && drawerEls.aside?.contains(document.activeElement)) drawerEls.toggle?.focus();
			},
			{ fireImmediately: true },
		);
		const escape = (event: KeyboardEvent) => event.key === "Escape" && !document.querySelector("dialog[open]") && closeDrawer();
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
 * Slide the drawer on a phone, as Amp's web app does: a swipe right that starts in a strip near the left edge (from 24
 * to 80px in, on the chat) pulls it open; a swipe left on it, or on the strip of chat beside it, pushes it shut. Amp's
 * doesn't start on a control; here the chat's tool rows and cards run the width of the screen, so one may (letting go
 * of a swipe clicks nothing), and only a text field or a slider keeps a sideways drag for itself. It follows the finger, then settles open or shut by how fast and how far it went. The screen's edges
 * are the browser's and the system's: Safari's Back and Forward swipes, Android's Back gesture. No page can take a
 * swipe back from them (with nothing kept of an entry of this page behind, Safari's Back shows a blank white page), so
 * a swipe that starts on one is left to them. The iPhone's home-screen app keeps no entries to go Back to
 * (store/route.ts `keepsNoHistory`), so there the edge is the drawer's too, as in a native app.
 *
 * Plain touch events, as Amp's, not pointer events and CSS touch-action: once a finger that may be the drawer's has
 * gone 8px, more than twice as far across as up or down and the drawer's way, the drawer takes it (preventDefault: the
 * page doesn't scroll, and letting go clicks nothing). Any other way, or a second finger, and the touch is the page's.
 * Pointer events leaned on the browser handing a sideways drag over by touch-action, which the phones didn't do.
 *
 * The page's touchmove and touchend listeners are there from the start, not passive, though they do nothing: the
 * browser reads which listeners a page has when a touch's first move comes in, and one added as the touch began (Amp's
 * way) may not have reached it yet (the main thread busy with a streaming reply, or a 120Hz screen), so none of that
 * touch's moves could be cancelled. It costs a scroll's start a wait for the main thread. The touch itself is followed
 * on the element it began on: its events stay with that element, and stop reaching the page once it is replaced (the
 * streaming reply's last paragraph is, on every update). A move that can't be cancelled after all (the browser is
 * already scrolling) is left to the page.
 *
 * While the finger is down the drawer and the backdrop take its position as --drawer-progress, inline, with their
 * transitions off (body[data-swiping]); the store changes only on letting go, and in the same call the inline position
 * gives way to body[data-sidebar]'s, the transitions on again to slide from where the finger left it.
 */
const EDGE_PX = 24;
/** The edges' width left to the browser and the system: none where there is nothing to go Back or Forward to. */
const edge = (): number => (keepsNoHistory() ? 0 : EDGE_PX);
/** How far in from the left edge a swipe that opens the drawer may start. */
const STRIP_PX = 80;
/** How far a finger goes before its way is read. */
const SLOP_PX = 8;
/** A flick: a finger going faster than this (px/ms) over its last 100ms, and still moving as it lets go, decides the way. */
const FLICK = 0.3;
const FLICK_MS = 100;
const STILL_MS = 80;
/** What a swipe of the drawer's doesn't start on: one there moves a caret or a slider. */
const TEXT = 'input, textarea, select, [contenteditable]:not([contenteditable=false]), [role="slider"]';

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

/** body[data-zoomed] while pinched in: a finger then pans the page every way, and never takes the drawer. */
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

/** Whether a touch that has just started may be the drawer's: from the strip on the chat, or on the drawer, off the edges. */
function mayStart(target: Element, x: number): boolean {
	if (mediaQuery(MEDIA.wide).matches || "zoomed" in document.body.dataset || document.querySelector("dialog[open]") || scrollsSideways(target)) return false;
	if (isOpen()) return x <= innerWidth - edge() && !!target.closest("#sidebar, #sidebar-backdrop") && !target.closest(TEXT);
	// With the keyboard up a swipe stays with the page.
	return x >= edge() && x <= STRIP_PX && !keyboardUp() && !!target.closest("body > .panels") && !target.closest(TEXT);
}

/** The swipe's own styles gone, the drawer where the store says. */
function endSwipe(): void {
	swipe = undefined;
	delete document.body.dataset.swiping;
	show(undefined);
}

/** The drawer's swipe, on the whole page (its touches are told apart by where they start). */
export function DrawerSwipe() {
	useEffect(() => {
		/** The touch that may be the drawer's: where it started, whether the drawer was open then, its recent moves. */
		let touch: { id: number; x: number; y: number; open: boolean; on: GlobalEventHandlers } | undefined;
		let moves: { x: number; t: number }[] = [];
		const progressAt = (x: number) => (swipe ? Math.min(1, Math.max(0, swipe.from + (x - touch!.x) / swipe.width)) : 0);
		// Still the touch it started with, and the drawer as it was then (a button or a key may have moved it since).
		const ours = (point: Touch | undefined): point is Touch => !!touch && point?.identifier === touch.id && isOpen() === touch.open;
		const reset = () => {
			touch?.on.removeEventListener("touchmove", moved);
			touch?.on.removeEventListener("touchend", ended);
			touch?.on.removeEventListener("touchcancel", reset);
			touch = undefined;
			moves = [];
			if (swipe) endSwipe();
		};
		const take = (): boolean => {
			const { aside } = drawerEls;
			if (!aside || !touch) return false;
			const width = aside.offsetWidth;
			swipe = { open: touch.open, width, from: shownProgress(aside, width), progress: touch.open ? 1 : 0 };
			document.body.dataset.swiping = "";
			return true;
		};
		const moved = (event: TouchEvent) => {
			const point = event.touches[0];
			if (event.touches.length !== 1 || !ours(point)) return reset();
			const way = (point.clientX - touch!.x) * (touch!.open ? -1 : 1);
			if (!swipe) {
				// As the browser measures its own slop, before it scrolls.
				if (Math.hypot(way, point.clientY - touch!.y) < SLOP_PX) return;
				if (!event.cancelable || way <= Math.abs(point.clientY - touch!.y) * 2 || !take()) return reset();
			}
			event.preventDefault();
			moves.push({ x: point.clientX, t: event.timeStamp });
			moves = moves.filter((move) => event.timeStamp - move.t <= FLICK_MS);
			swipe!.progress = progressAt(point.clientX);
			show(swipe!.progress);
		};
		// A flick decides it, the swipe's way or back; else which side of halfway it was let go on.
		const settles = (x: number, at: number): boolean => {
			const open = touch!.open;
			const last = moves.at(-1);
			const first = moves.find((move) => last !== undefined && last.t - move.t <= FLICK_MS);
			const speed = last && first && last.t > first.t && at - last.t <= STILL_MS ? ((last.x - first.x) / (last.t - first.t)) * (open ? -1 : 1) : 0;
			if (speed >= FLICK) return !open;
			if (speed <= -FLICK) return open;
			return progressAt(x) >= 0.5;
		};
		const started = (event: TouchEvent) => {
			reset();
			const point = event.touches[0];
			if (event.touches.length !== 1 || !point || !(event.target instanceof HTMLElement || event.target instanceof SVGElement) || !mayStart(event.target, point.clientX)) return;
			touch = { id: point.identifier, x: point.clientX, y: point.clientY, open: isOpen(), on: event.target };
			moves = [{ x: point.clientX, t: event.timeStamp }];
			touch.on.addEventListener("touchmove", moved, { passive: false });
			touch.on.addEventListener("touchend", ended, { passive: false });
			touch.on.addEventListener("touchcancel", reset, { passive: true });
		};
		const ended = (event: TouchEvent) => {
			if (!touch) return;
			const point = [...event.changedTouches].find((each) => each.identifier === touch!.id);
			if (point === undefined) return;
			const taken = swipe !== undefined;
			const open = touch.open;
			const settled = taken && event.touches.length === 0 && ours(point) ? settles(point.clientX, event.timeStamp) : undefined;
			// A swipe clicks nothing it started on, or the backdrop it ended on.
			if (taken) event.preventDefault();
			reset();
			if (settled === undefined) return;
			setSidebar(settled);
			if (settled && !open) refreshSideLists();
		};
		// The page hidden or gone Back with a finger down: a touch the system took without ending it is dropped.
		const hidden = () => document.visibilityState === "hidden" && reset();
		const waited = () => {};
		addEventListener("touchstart", started, { passive: true });
		addEventListener("touchmove", waited, { passive: false });
		addEventListener("touchend", waited, { passive: false });
		document.addEventListener("visibilitychange", hidden);
		addEventListener("pagehide", reset);
		addEventListener("popstate", reset);
		return () => {
			reset();
			removeEventListener("touchstart", started);
			removeEventListener("touchmove", waited);
			removeEventListener("touchend", waited);
			document.removeEventListener("visibilitychange", hidden);
			removeEventListener("pagehide", reset);
			removeEventListener("popstate", reset);
		};
	}, []);
	return null;
}
