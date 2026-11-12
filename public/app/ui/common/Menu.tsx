/*
 * The page's one popover menu (app.js messageMenu: `.message-menu`, a popover="auto" at the end of the body): a message's
 * reactions and Copy, a chat's, an agent's, a project's and an artifact's ⋯ menus. One at a time, so a tap outside,
 * Escape or opening another closes it. Any code opens it with `openMenu(rows, at)`; App renders <MenuHost/> once.
 */
import { type ComponentPropsWithoutRef, type KeyboardEvent, type ReactNode, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useStore } from "zustand";
import { createStore } from "zustand/vanilla";
import { Icon } from "./Icon.tsx";

/** Where the menu goes: an element's rect, or a point's (pointRect). */
export type Rect = { left: number; right: number; top: number; bottom: number };

/** A point as a rect: where a long press or a right-click landed. */
export const pointRect = (x: number, y: number): Rect => ({ left: x, right: x, top: y, bottom: y });

type MenuState = { content?: ReactNode; at: Rect; focus: "first" | "none"; seq: number; placed: number };
const menu = createStore<MenuState>(() => ({ at: pointRect(0, 0), focus: "none", seq: 0, placed: 0 }));

/**
 * Show `content` (menu rows) at `at`: below it if it fits, else above, kept inside the window. `focus: "first"` (the
 * default) puts focus on its first row, as app.js openMenu; a message's menu opened by a tap passes "none".
 */
export function openMenu(content: ReactNode, at: Rect, { focus = "first" }: { focus?: "first" | "none" } = {}): void {
	menu.setState((m) => ({ content, at, focus, seq: m.seq + 1, placed: m.placed + 1 }));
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
	const { content, at, focus, seq, placed } = useStore(menu);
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
		const margin = 8;
		// Inside the page's gutter at the sides (16px on a phone), as everything else on the page is; a menu that would
		// run past the right edge ends under its button's right edge instead of its left.
		const side = Number.parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--gutter")) || 16;
		const start = at.left + width > innerWidth - side ? at.right - width : at.left;
		const left = Math.min(Math.max(side, start), innerWidth - width - side);
		const top = at.bottom + margin + height <= innerHeight - margin ? at.bottom + margin : Math.max(margin, at.top - margin - height);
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
	// The arrow keys move through its rows, as in the + menu.
	const keys = (event: KeyboardEvent<HTMLDivElement>) => {
		if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
		event.preventDefault();
		const rows = [...event.currentTarget.querySelectorAll<HTMLElement>("button:not([hidden])")].filter((row) => row.offsetParent);
		const step = event.key === "ArrowDown" ? 1 : -1;
		rows[(rows.indexOf(document.activeElement as HTMLElement) + step + rows.length) % rows.length]?.focus();
	};
	return (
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
