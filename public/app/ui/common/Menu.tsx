/*
 * The page's one popover menu (app.js messageMenu: `.message-menu`, a popover="auto" at the end of the body): a message's
 * reactions and Copy, a chat's, an agent's, a project's and an artifact's ⋯ menus. One at a time, so a tap outside,
 * Escape or opening another closes it. Any code opens it with `openMenu(rows, at)`; App renders <MenuHost/> once.
 */
import { type ComponentPropsWithoutRef, type KeyboardEvent, type ReactNode, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useStore } from "zustand";
import { createStore } from "zustand/vanilla";
import { Icon } from "./Icon.tsx";
import { menuPosition, type Placement, type Rect } from "./menuPlace.ts";

/** Where the menu goes: an element's rect, or a point's (pointRect). */
export type { Rect };

/** A point as a rect: where a long press or a right-click landed. */
export const pointRect = (x: number, y: number): Rect => ({ left: x, right: x, top: y, bottom: y });

/** What a long press keeps clear of the dimmed page: the message's box, and its corner. */
export type Spot = { rect: Rect; radius: number };

type MenuState = { content?: ReactNode; at: Rect; focus: "first" | "none"; place: Placement; spot?: Spot; closeOnMove: boolean; opener?: HTMLElement; seq: number; placed: number };
const menu = createStore<MenuState>(() => ({ at: pointRect(0, 0), focus: "none", place: {}, closeOnMove: false, seq: 0, placed: 0 }));

/** The trigger whose pointerdown just light-dismissed the open popover, so its click doesn't reopen it. */
let dismissedOpener: HTMLElement | undefined;
let dismissTimer: ReturnType<typeof setTimeout> | undefined;
let dismissClickCleanup: (() => void) | undefined;

function clearDismissed(): void {
	dismissedOpener = undefined;
	if (dismissTimer !== undefined) {
		clearTimeout(dismissTimer);
		dismissTimer = undefined;
	}
	dismissClickCleanup?.();
	dismissClickCleanup = undefined;
}

function sameTrigger(a: HTMLElement | undefined, b: HTMLElement | undefined): boolean {
	return Boolean(a && b && (a === b || a.contains(b) || b.contains(a)));
}

/**
 * Show `content` (menu rows) at `at`: below it if it fits, else above, kept inside the window (menuPlace.ts, with
 * `align` and `fallback`). `focus: "first"` (the default) puts focus on its first row, as app.js openMenu; a message's
 * menu opened by a tap passes "none". `spot`: a long-pressed message, kept clear while the rest of the page dims (a
 * phone's message menu only; every other menu opens over the page as it is). `closeOnMove`: close when an external
 * container scrolls or the window resizes (rail/footer flyouts). `trigger`: the button that opened this menu so a
 * second click on it closes the menu cleanly even after popover="auto" light-dismisses on pointerdown.
 */
export function openMenu(
	content: ReactNode,
	at: Rect,
	{ focus = "first", spot, closeOnMove = false, trigger, ...place }: { focus?: "first" | "none"; spot?: Spot; closeOnMove?: boolean; trigger?: HTMLElement } & Placement = {},
): void {
	const active = typeof document !== "undefined" && typeof HTMLElement !== "undefined" && document.activeElement instanceof HTMLElement ? document.activeElement : undefined;
	const caller = trigger ?? (active && !host?.contains(active) ? active : undefined);
	if (sameTrigger(dismissedOpener, caller)) {
		clearDismissed();
		return;
	}
	clearDismissed();
	const current = menu.getState();
	if (current.content !== undefined && sameTrigger(current.opener, caller)) {
		closeMenu();
		return;
	}
	const opener = caller ?? current.opener;
	menu.setState((m) => ({ content, at, focus, place, spot, closeOnMove, opener, seq: m.seq + 1, placed: m.placed + 1 }));
}

/** Whether the popover menu is currently open for `trigger`. */
export function useMenuOpenFor(trigger: HTMLElement | null): boolean {
	return useStore(menu, (m) => m.content !== undefined && trigger !== null && sameTrigger(m.opener, trigger));
}

/** Place the open menu again (its rows grew: More reactions). */
export function placeMenu(at: Rect = menu.getState().at): void {
	menu.setState((m) => ({ at, placed: m.placed + 1 }));
}

/** The host's element, while it is mounted. */
let host: HTMLDivElement | null = null;

/** Whether the popover menu is currently open (used by the sidebar drawer to defer Escape). */
export function isMenuOpen(): boolean {
	if (host) {
		try {
			if (host.matches(":popover-open")) return true;
		} catch {}
	}
	return menu.getState().content !== undefined;
}

export function closeMenu(): void {
	if (host?.matches(":popover-open")) host.hidePopover();
	else if (!host) menu.setState({ content: undefined, opener: undefined, closeOnMove: false });
}

export function MenuHost() {
	const { content, at, focus, place, spot, closeOnMove, seq, placed } = useStore(menu);
	const ref = useRef<HTMLDivElement>(null);
	useLayoutEffect(() => {
		const el = ref.current;
		if (!el || seq === 0) return;
		if (!el.matches(":popover-open")) el.showPopover();
		if (focus === "first") el.querySelector<HTMLElement>("button, [role='menuitem']")?.focus();
	}, [seq]);
	useLayoutEffect(() => {
		const el = ref.current;
		if (!el || seq === 0) return;
		const { width, height } = el.getBoundingClientRect();
		// Inside the page's gutter at the sides (16px on a phone), as everything else on the page is.
		const side = Number.parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--gutter")) || 16;
		const { left, top } = menuPosition(at, { width, height }, { width: innerWidth, height: innerHeight }, side, place);
		el.style.left = `${left}px`;
		el.style.top = `${top}px`;
	}, [placed]);
	// Closed (a tap outside, Escape, a row's action): its rows go, and focus returns to its trigger if nothing else took it.
	useEffect(() => {
		const el = ref.current;
		const toggled = (event: Event) => {
			if ((event as ToggleEvent).newState !== "closed") return;
			const opener = menu.getState().opener;
			menu.setState({ content: undefined, opener: undefined, closeOnMove: false });
			const active = document.activeElement;
			if (opener?.isConnected && (!active || active === document.body || el?.contains(active))) {
				opener.focus({ preventScroll: true });
			}
		};
		el?.addEventListener("toggle", toggled);
		return () => el?.removeEventListener("toggle", toggled);
	}, []);
	// Catch a second click on the menu's own trigger BEFORE popover="auto" light-dismisses on pointerdown, so the
	// following click event closes the menu instead of immediately reopening it.
	const open = content !== undefined;
	useEffect(() => {
		if (!open) return;
		const down = (event: PointerEvent) => {
			const target = event.target instanceof Node ? event.target : null;
			const opener = menu.getState().opener;
			if (!target || !opener || !opener.contains(target)) return;
			clearDismissed();
			dismissedOpener = opener;
			const onDocClick = () => clearDismissed();
			const finish = () => {
				dismissTimer = setTimeout(clearDismissed, 250);
			};
			document.addEventListener("click", onDocClick, { once: true });
			document.addEventListener("pointerup", finish, { once: true, capture: true });
			document.addEventListener("pointercancel", finish, { once: true, capture: true });
			dismissClickCleanup = () => {
				document.removeEventListener("click", onDocClick);
				document.removeEventListener("pointerup", finish, true);
				document.removeEventListener("pointercancel", finish, true);
			};
		};
		document.addEventListener("pointerdown", down, true);
		return () => document.removeEventListener("pointerdown", down, true);
	}, [open]);
	// A long-pressed message or anchored sidebar flyout that moves on external scroll or resize closes instead of stranding
	// the popover beside the wrong row. Scrolling inside the menu itself is preserved.
	const dismissOnMove = content !== undefined && (spot !== undefined || closeOnMove);
	useEffect(() => {
		if (!dismissOnMove) return;
		const moved = (event: Event) => {
			if (event.target instanceof Node && ref.current?.contains(event.target)) return;
			closeMenu();
		};
		document.addEventListener("scroll", moved, true);
		addEventListener("resize", moved);
		return () => {
			document.removeEventListener("scroll", moved, true);
			removeEventListener("resize", moved);
		};
	}, [dismissOnMove, seq]);
	// The arrow keys move through its rows, as in the + menu.
	const keys = (event: KeyboardEvent<HTMLDivElement>) => {
		if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
		event.preventDefault();
		// A row may be a link (a list's item opens in a new tab: PublishedChip): one marked as a menu item is a row too.
		const rows = [...event.currentTarget.querySelectorAll<HTMLElement>("button:not([hidden]), a[href][role='menuitem']")].filter((row) => row.offsetParent);
		const step = event.key === "ArrowDown" ? 1 : -1;
		rows[(rows.indexOf(document.activeElement as HTMLElement) + step + rows.length) % rows.length]?.focus();
	};
	return (
		<>
			{/* A long-pressed message's scrim: the page dimmed around the message (its box a hole in the shade), under the
			    menu (the top layer). It takes the tap that closes the menu, so that tap lands on nothing under it. */}
			{content !== undefined && spot && (
				<div className="menu-scrim" aria-hidden="true">
					<span className="menu-spot" style={{ left: spot.rect.left, top: spot.rect.top, width: spot.rect.right - spot.rect.left, height: spot.rect.bottom - spot.rect.top, borderRadius: spot.radius }} />
				</div>
			)}
			<div
				className="message-menu surface-raised"
				role="menu"
				popover="auto"
				ref={(el) => {
					ref.current = el;
					host = el;
				}}
				onKeyDown={keys}
			>
				<MenuContent key={seq}>{content}</MenuContent>
			</div>
		</>
	);
}

function MenuContent({ children }: { children: ReactNode }) {
	return <>{children}</>;
}

/** A menu row: an icon and its words (app.js artifactMenuRow). */
export function MenuRow({ icon, label, className = "", ...rest }: { icon: string; label: ReactNode; className?: string } & Omit<ComponentPropsWithoutRef<"button">, "className" | "children">) {
	return (
		<button type="button" className={`menu-row ${className}`.trim()} role="menuitem" {...rest}>
			<Icon path={icon} />
			<span>{label}</span>
		</button>
	);
}

/** A rule between groups of a menu's rows. */
export function MenuSeparator() {
	return <hr className="menu-separator" role="separator" />;
}

/** How long a first tap stays armed. */
export const ARMED_MS = 4000;

/** A first tap arms (for ARMED_MS), a second runs: `armed`, `arm()`, `disarm()`. */
export function useArmed(ms = ARMED_MS): [armed: boolean, arm: () => void, disarm: () => void] {
	const [armed, setArmed] = useState(false);
	const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
	useEffect(() => () => clearTimeout(timer.current), []);
	const arm = () => {
		clearTimeout(timer.current);
		setArmed(true);
		timer.current = setTimeout(() => setArmed(false), ms);
	};
	const disarm = () => {
		clearTimeout(timer.current);
		setArmed(false);
	};
	return [armed, arm, disarm];
}
