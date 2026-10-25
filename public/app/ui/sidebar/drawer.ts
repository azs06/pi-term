/*
 * The sidebar as a drawer on a phone and a panel docked beside the chat on a wide screen: what app.js setSidebar did to
 * the page beyond the state (store/persist.ts keeps that), Escape, the screen widening, and the swipe that slides it.
 * App sets body[data-sidebar] and the inert covering on the bar, the panels and the composer.
 */
import { useEffect } from "react";
import { MEDIA, mediaQuery } from "../../lib/media.ts";
import { app } from "../../store/app.ts";
import { closeDrawer, setSidebar, sidebarPref } from "../../store/persist.ts";
import { refreshSideLists } from "../../store/queries.ts";
import { canGoBack } from "../../store/route.ts";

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
 * The drawer's page-wide listeners for the sidebar's life, and its focus moves: closing with focus inside it, focus
 * goes back to the toggle; a drawer opening takes it to its close button.
 */
export function useDrawer(drawer: boolean): void {
	useEffect(() => {
		// Focus inside a sidebar about to go inert would fall to the page's top: it goes back to the toggle instead, once
		// the header is live again. Both now, in the closing's own call (app.js setSidebar), not after React's render: what
		// closed it may move focus on at once (New chat puts it in the composer), and that must find the page live.
		const stop = app.subscribe(
			(s) => s.prefs.sidebarOpen,
			(open) => {
				if (open) return;
				for (const el of document.querySelectorAll<HTMLElement>(COVERED)) el.inert = false;
				if (drawerEls.aside?.contains(document.activeElement)) drawerEls.toggle?.focus();
			},
		);
		const escape = (event: KeyboardEvent) => event.key === "Escape" && !document.querySelector("dialog[open]") && closeDrawer();
		document.addEventListener("keydown", escape);
		const wide = mediaQuery(MEDIA.wide);
		const widened = () => setSidebar(wide.matches && sidebarPref() !== "closed", { remember: false });
		wide.addEventListener("change", widened);
		const resized = () => void viewportHeight();
		window.visualViewport?.addEventListener("resize", resized);
		viewportHeight();
		document.addEventListener("touchstart", swipeStart, { passive: true });
		return () => {
			stop();
			document.removeEventListener("keydown", escape);
			wide.removeEventListener("change", widened);
			window.visualViewport?.removeEventListener("resize", resized);
			document.removeEventListener("touchstart", swipeStart);
			swipeStop();
		};
	}, []);
	// A drawer opening takes focus to its close button: the next frame, once App has set body[data-sidebar], which is what
	// makes the drawer visible (focus can't land in a hidden one).
	useEffect(() => {
		if (!drawer) return;
		const frame = requestAnimationFrame(() => drawerEls.close?.focus());
		return () => cancelAnimationFrame(frame);
	}, [drawer]);
}

/*
 * Slide the drawer on a phone: a swipe right from the left edge pulls it open, a swipe left on it (or on the chat
 * behind it) pushes it shut. It follows the finger, then settles open or shut by how far and how fast it went.
 * The left edge is also the browser's Back (Safari's swipe, Android's back gesture): while there is an entry to go back
 * to (a thread opened from the main chat), the edge is the browser's, and the menu button opens the drawer.
 */
const EDGE_PX = 24;
/** A flick is judged by the finger's last moments, and a finger that stopped before it let go isn't flicking. */
const FLICK_MS = 100;

type Swipe = {
	open: boolean;
	x: number;
	y: number;
	dx: number;
	dragging: boolean;
	last: { x: number; t: number };
	velocity: number;
	travel?: number;
	progress?: number;
};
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

// The move and end listeners exist only during a swipe: a page-wide touchmove listener that may cancel would make every
// scroll of the chat wait for this code first.
function swipeStart(event: TouchEvent): void {
	if (swipe || mediaQuery(MEDIA.wide).matches || event.touches.length !== 1 || document.querySelector("dialog[open]")) return;
	const touch = event.touches[0]!;
	const open = isOpen();
	if (open ? !(event.target as Element | null)?.closest?.("#sidebar, #sidebar-backdrop") : touch.clientX > EDGE_PX) return;
	// With the keyboard up an edge swipe stays with the page, and with an entry to go back to it is the browser's Back:
	// either way it can't pull the drawer open.
	if (!open && (keyboardUp() || canGoBack())) return;
	swipe = { open, x: touch.clientX, y: touch.clientY, dx: 0, dragging: false, last: { x: touch.clientX, t: event.timeStamp }, velocity: 0 };
	document.addEventListener("touchmove", swipeMove, { passive: false });
	document.addEventListener("touchend", swipeEnd);
	document.addEventListener("touchcancel", swipeEnd);
	addEventListener("popstate", swipeBack);
}

function swipeStop(): void {
	swipe = undefined;
	document.removeEventListener("touchmove", swipeMove);
	document.removeEventListener("touchend", swipeEnd);
	document.removeEventListener("touchcancel", swipeEnd);
	removeEventListener("popstate", swipeBack);
}

/** The browser went Back during a swipe (its own gesture took it, with no touchcancel): the drawer stays as it was. */
function swipeBack(): void {
	swipeStop();
	for (const el of [drawerEls.aside, drawerEls.backdrop]) el?.removeAttribute("style");
}

function swipeMove(event: TouchEvent): void {
	const { aside, backdrop } = drawerEls;
	if (!swipe || !aside || !backdrop) return;
	const touch = event.touches[0]!;
	const dx = touch.clientX - swipe.x;
	const dy = touch.clientY - swipe.y;
	if (!swipe.dragging) {
		if (Math.abs(dx) < 8 && Math.abs(dy) < 8) return;
		// A scroll, or a swipe the wrong way for the drawer's state: not ours.
		if (Math.abs(dy) > Math.abs(dx) || (swipe.open ? dx > 0 : dx < 0)) {
			swipeStop();
			return;
		}
		swipe.dragging = true;
		swipe.travel = aside.offsetWidth; // shut, it sits one width off screen (translateX(-100%))
		aside.style.transition = "none";
		aside.style.visibility = "visible";
		backdrop.style.transition = "none";
		backdrop.style.visibility = "visible";
	}
	if (event.cancelable) event.preventDefault();
	const elapsed = event.timeStamp - swipe.last.t;
	if (elapsed > 0) {
		swipe.velocity = (touch.clientX - swipe.last.x) / elapsed;
		swipe.last = { x: touch.clientX, t: event.timeStamp };
	}
	const travel = swipe.travel ?? aside.offsetWidth;
	swipe.dx = dx;
	swipe.progress = Math.min(1, Math.max(0, (swipe.open ? 1 : 0) + dx / travel));
	aside.style.transform = `translateX(${(swipe.progress - 1) * travel}px)`;
	backdrop.style.opacity = String(swipe.progress);
}

function swipeEnd(event: TouchEvent): void {
	const drag = swipe;
	swipeStop();
	if (!drag?.dragging) return;
	const velocity = event.timeStamp - drag.last.t > FLICK_MS ? 0 : drag.velocity;
	// A flick decides it; a slow drag goes by which side of halfway it let go on. Both slide on from where the finger left
	// them (the stylesheet's transitions take over from the inline position).
	const open = event.type === "touchcancel" ? drag.open : Math.abs(velocity) > 0.4 ? velocity > 0 : (drag.progress ?? 0) > 0.5;
	for (const el of [drawerEls.aside, drawerEls.backdrop]) el?.removeAttribute("style");
	setSidebar(open);
	if (!open) return;
	refreshSideLists();
	// Settled back open: app.js's setSidebar focused the close button on every call (a drawer just opened is focused by
	// useDrawer, once it is live).
	if (drag.open) drawerEls.close?.focus();
}
