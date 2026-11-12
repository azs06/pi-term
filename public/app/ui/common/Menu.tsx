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

type MenuState = { content?: ReactNode; at: Rect; focus: "first" | "none"; place: Placement; spot?: Spot; seq: number; placed: number };
const menu = createStore<MenuState>(() => ({ at: pointRect(0, 0), focus: "none", place: {}, seq: 0, placed: 0 }));

/**
 * Show `content` (menu rows) at `at`: below it if it fits, else above, kept inside the window (menuPlace.ts, with
 * `align` and `fallback`). `focus: "first"` (the default) puts focus on its first row, as app.js openMenu; a message's
 * menu opened by a tap passes "none". `spot`: a long-pressed message, kept clear while the rest of the page dims (a
 * phone's message menu only; every other menu opens over the page as it is).
 */
export function openMenu(content: ReactNode, at: Rect, { focus = "first", spot, ...place }: { focus?: "first" | "none"; spot?: Spot } & Placement = {}): void {
	menu.setState((m) => ({ content, at, focus, place, spot, seq: m.seq + 1, placed: m.placed + 1 }));
}

/** Place the open menu again (its rows grew: More reactions). */
export function placeMenu(at: Rect = menu.getState().at): void {
	menu.setState((m) => ({ at, placed: m.placed + 1 }));
}

/** The host's element, while it is mounted. */
let host: HTMLDivElement | null = null;

export function closeMenu(): void {
	if (host?.matches(":popover-open")) host.hidePopover();
}

export function MenuHost() {
	const { content, at, focus, place, spot, seq, placed } = useStore(menu);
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
	// Closed (a tap outside, Escape, a row's action): its rows go, and their state with them.
	useEffect(() => {
		const el = ref.current;
		const toggled = (event: Event) => {
			if ((event as ToggleEvent).newState === "closed") menu.setState({ content: undefined });
		};
		el?.addEventListener("toggle", toggled);
		return () => el?.removeEventListener("toggle", toggled);
	}, []);
	// A long-pressed message that moves (the chat scrolled as a reply grew, the window turned) would leave the clear spot
	// and the menu behind: the menu closes instead.
	const spotted = content !== undefined && spot !== undefined;
	useEffect(() => {
		if (!spotted) return;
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
	}, [spotted, seq]);
	// The arrow keys move through its rows, as in the + menu.
	const keys = (event: KeyboardEvent<HTMLDivElement>) => {
		if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
		event.preventDefault();
		const rows = [...event.currentTarget.querySelectorAll<HTMLElement>("button:not([hidden])")].filter((row) => row.offsetParent);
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
				className="message-menu"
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

/**
 * A ⋯ menu's destructive row (Remove, Delete): the first tap arms it (it turns red and says `armedLabel`), a second
 * within a few seconds closes the menu and runs `onConfirm` (app.js armedMenuRow; what follows a failure is the caller's).
 */
export function ArmedMenuRow({ icon, label, armedLabel, onConfirm }: { icon: string; label: string; armedLabel: string; onConfirm: () => void }) {
	const [armed, arm, disarm] = useArmed();
	return (
		<MenuRow
			icon={icon}
			label={armed ? armedLabel : label}
			className="danger"
			data-armed={armed ? "true" : undefined}
			onClick={() => {
				if (!armed) return arm();
				disarm();
				closeMenu();
				onConfirm();
			}}
		/>
	);
}
