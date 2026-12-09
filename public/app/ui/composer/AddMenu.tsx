import { type KeyboardEvent, type ToggleEvent, useEffect, useRef } from "react";
import { MEDIA, useMediaQuery } from "../../lib/media.ts";
import { useConv, useTab } from "../../store/hooks.ts";
import { compactMemory } from "../pages/MemoryPage.tsx";
import { Icon } from "../common/Icon.tsx";
import { CAMERA_ICON, COMPACT_ICON, IMAGE_ICON, NOTE_ICON, PAPERCLIP_ICON } from "../common/icons.ts";
import { addButton, pickers, saveNote } from "./compose.ts";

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
	// Above the composer, clear of its edge, its left edge in line with the + button's; anchored by its bottom, so it
	// needs no measuring before it shows.
	const onBeforeToggle = (event: ToggleEvent<HTMLDivElement>) => {
		const add = addButton.current;
		if (event.newState !== "open" || !add) return;
		const at = add.getBoundingClientRect();
		const top = (add.form ?? add).getBoundingClientRect().top;
		const menu = event.currentTarget;
		menu.style.left = `${Math.max(8, Math.min(at.left, innerWidth - 256))}px`;
		menu.style.top = "auto";
		menu.style.bottom = `${innerHeight - top + 8}px`;
		// A short screen (landscape, keyboard up) may not fit every row above the composer; the menu scrolls instead.
		menu.style.maxHeight = `${Math.max(120, top - 16)}px`;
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
		<div id="add-menu" className="message-menu add-menu surface-raised" role="menu" aria-label="Add" popover="auto" ref={ref} onBeforeToggle={onBeforeToggle} onToggle={onToggle} onKeyDown={onKeyDown}>
			<button type="button" id="add-photos" className="menu-row" role="menuitem" onClick={item(() => pickers.photos.current?.click())}>
				<Icon path={IMAGE_ICON} size={20} /><span>Photos</span>
			</button>
			{/* A camera is a phone's or a tablet's. */}
			<button type="button" id="add-camera" className="menu-row" role="menuitem" hidden={!touch} onClick={item(() => pickers.camera.current?.click())}>
				<Icon path={CAMERA_ICON} size={20} /><span>Camera</span>
			</button>
			<button type="button" id="add-files" className="menu-row" role="menuitem" onClick={item(() => pickers.files.current?.click())}>
				<Icon path={PAPERCLIP_ICON} size={20} /><span>Files</span>
			</button>
			<hr className="menu-rule" role="separator" />
			{/* While a task runs, what is typed steers it or is queued instead. */}
			<button type="button" id="note" className="menu-row" role="menuitem" title="Save to workspace/inbox.md without asking the agent" hidden={busy} onClick={item(() => void saveNote())}>
				<Icon path={NOTE_ICON} size={20} /><span>Save as note</span>
			</button>
			<button type="button" id="compact" className="menu-row" role="menuitem" title="Fold what the agent remembers into fewer, shorter lines now, so every message after sends less" onClick={item(() => void compactMemory(addButton.current))}>
				<Icon path={COMPACT_ICON} size={20} /><span>Compact memory</span>
			</button>
		</div>
	);
}
