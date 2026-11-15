/*
 * One header for every page beside the chat (Today, Files, Artifacts, Memory, Usage, a project's): the bar itself. Its
 * title is the bar's view title; a page adds a short muted summary after it (a value it has: the date, a count, a path)
 * and its actions at the bar's far end. On a computer they go into the bar's two slots here; narrower, where the bar
 * is the phone's, they sit on one line at the top of the page instead, so every action stays in reach.
 */
import { type ReactNode, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { MEDIA, useMediaQuery } from "../../lib/media.ts";

type Slot = "summary" | "actions";
const slots: Record<Slot, HTMLElement | null> = { summary: null, actions: null };
const listeners = new Set<() => void>();
let drawn = 0;

function setSlot(slot: Slot, el: HTMLElement | null): void {
	if (slots[slot] === el) return;
	slots[slot] = el;
	drawn += 1;
	for (const told of listeners) told();
}

const subscribe = (told: () => void) => {
	listeners.add(told);
	return () => listeners.delete(told);
};

// Stable refs: an inline callback would be detached and attached again on every render of the bar.
const summaryRef = (el: HTMLElement | null) => setSlot("summary", el);
const actionsRef = (el: HTMLElement | null) => setSlot("actions", el);

/** #page-summary: the bar's place for the page's summary, after its title (empty, and so hidden, on the chat). */
export function PageSummarySlot() {
	return <div id="page-summary" className="page-summary" ref={summaryRef}></div>;
}

/** #page-actions: the bar's place for the page's actions, at its far end. */
export function PageActionsSlot() {
	return <div id="page-actions" className="page-actions" ref={actionsRef}></div>;
}

/**
 * The page's part of the header: `summary` (muted; `mono` when it is a value the machine produced, such as a path) and
 * the actions as children, at most one of them the primary. Nothing while the page is hidden. `inline` false: nothing
 * at a narrow width either, for a page that says it there in its own way (Files' path over the file).
 */
export function PageHead({ shown, summary, mono = false, inline = true, children }: { shown: boolean; summary?: ReactNode; mono?: boolean; inline?: boolean; children?: ReactNode }) {
	const wide = useMediaQuery(MEDIA.wide);
	useSyncExternalStore(subscribe, () => drawn);
	if (!shown) return null;
	const words = summary ? <span className={mono ? "page-summary-text mono" : "page-summary-text"}>{summary}</span> : null;
	if (!wide) {
		if (!inline || (!words && !children)) return null;
		return (
			<div className="page-head-inline">
				{words && <div className="page-summary">{words}</div>}
				{children && <div className="page-actions">{children}</div>}
			</div>
		);
	}
	return (
		<>
			{words && slots.summary && createPortal(words, slots.summary)}
			{children && slots.actions && createPortal(children, slots.actions)}
		</>
	);
}
