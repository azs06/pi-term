import { type KeyboardEvent, type ToggleEvent, useEffect, useRef } from "react";
import { MEDIA, useMediaQuery } from "../../lib/media.ts";
import { useConv, useTab } from "../../store/hooks.ts";
import { addButton, pickers, saveNote } from "./compose.ts";

/** The Memory page's compaction (pages region), whose chunk comes in with the page, not before the first paint. */
const compact = async (button: HTMLButtonElement | null): Promise<void> => (await import("../pages/MemoryPage.tsx")).compactMemory(button);

/**
 * #add-menu: the composer's + menu, outside the form so it is not inert with it. Photos, the camera, any file, then the
 * typed text as a note, and compacting memory. A popover, so a tap outside, Escape or a pick closes it; the + button
 * toggles it (popovertarget).
 */
export function AddMenu() {
	const ref = useRef<HTMLDivElement>(null);
	const busy = useConv((c) => c.busy);
	const touch = useMediaQuery(MEDIA.touch);
	const tab = useTab();
	// Off the chat the composer is hidden, and its menu goes with it.
	useEffect(() => {
		const el = ref.current;
		if (tab !== "agent" && el?.matches(":popover-open")) el.hidePopover();
	}, [tab]);

	const items = () => [...(ref.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? [])].filter((item) => !item.hidden);
	// Above the + button, its left edges in line; anchored by its bottom, so it needs no measuring before it shows.
	const onBeforeToggle = (event: ToggleEvent<HTMLDivElement>) => {
		const add = addButton.current;
		if (event.newState !== "open" || !add) return;
		const at = add.getBoundingClientRect();
		const menu = event.currentTarget;
		menu.style.left = `${Math.max(8, Math.min(at.left, innerWidth - 256))}px`;
		menu.style.top = "auto";
		menu.style.bottom = `${innerHeight - at.top + 8}px`;
		// A short screen (landscape, keyboard up) may not fit every row above the button; the menu scrolls instead.
		menu.style.maxHeight = `${Math.max(120, at.top - 16)}px`;
	};
	const onToggle = (event: ToggleEvent<HTMLDivElement>) => {
		const open = event.newState === "open";
		addButton.current?.setAttribute("aria-expanded", String(open));
		addButton.current?.setAttribute("aria-label", open ? "Close add menu" : "Add");
		if (open) items()[0]?.focus();
	};
	// Up and Down move between the items, wrapping at the ends.
	const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
		if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
		event.preventDefault();
		const shown = items();
		const step = event.key === "ArrowDown" ? 1 : -1;
		shown[(shown.indexOf(document.activeElement as HTMLElement) + step + shown.length) % shown.length]?.focus();
	};
	/** A menu item: closes the menu, then acts. */
	const item = (run: () => void) => () => {
		ref.current?.hidePopover();
		run();
	};

	return (
		<div id="add-menu" className="message-menu add-menu" role="menu" aria-label="Add" popover="auto" ref={ref} onBeforeToggle={onBeforeToggle} onToggle={onToggle} onKeyDown={onKeyDown}>
			<button type="button" id="add-photos" className="menu-row" role="menuitem" onClick={item(() => pickers.photos.current?.click())}>
				<svg className="icon" viewBox="0 0 20 20" width="20" height="20" aria-hidden="true"><path d="M4 5h12a1 1 0 0 1 1 1v8a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1ZM3 13l4-4 3 3 2-2 5 4M12.5 8.5h.01" /></svg><span>Photos</span>
			</button>
			{/* A camera is a phone's or a tablet's. */}
			<button type="button" id="add-camera" className="menu-row" role="menuitem" hidden={!touch} onClick={item(() => pickers.camera.current?.click())}>
				<svg className="icon" viewBox="0 0 20 20" width="20" height="20" aria-hidden="true"><path d="M4 7h2.5l1.5-2h4l1.5 2H16a1 1 0 0 1 1 1v7a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V8a1 1 0 0 1 1-1ZM10 13.5a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5Z" /></svg><span>Camera</span>
			</button>
			<button type="button" id="add-files" className="menu-row" role="menuitem" onClick={item(() => pickers.files.current?.click())}>
				<svg className="icon" viewBox="0 0 20 20" width="20" height="20" aria-hidden="true"><path d="M15.5 9.5l-5.8 5.8a3.5 3.5 0 0 1-5-5L11 4a2.3 2.3 0 0 1 3.3 3.3l-6.2 6.2a1.2 1.2 0 0 1-1.7-1.7L12 6.2" /></svg><span>Files</span>
			</button>
			<hr className="menu-rule" role="separator" />
			{/* While a task runs, what is typed steers it or is queued instead. */}
			<button type="button" id="note" className="menu-row" role="menuitem" title="Save to workspace/inbox.md without asking the agent" hidden={busy} onClick={item(() => void saveNote())}>
				<svg className="icon" viewBox="0 0 20 20" width="20" height="20" aria-hidden="true"><path d="M11.5 4.5h-6a1 1 0 0 0-1 1v9a1 1 0 0 0 1 1h9a1 1 0 0 0 1-1v-6M14 3.5l2.5 2.5-6 6H8V9.5Z" /></svg><span>Save as note</span>
			</button>
			<button type="button" id="compact" className="menu-row" role="menuitem" title="Fold what the agent remembers into fewer, shorter lines now, so every message after sends less" onClick={item(() => void compact(addButton.current))}>
				<svg className="icon" viewBox="0 0 20 20" width="20" height="20" aria-hidden="true"><path d="M10 2.5v5M7.5 5L10 7.5 12.5 5M10 17.5v-5M7.5 15l2.5-2.5 2.5 2.5M4 10h12" /></svg><span>Compact memory</span>
			</button>
		</div>
	);
}
