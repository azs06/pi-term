/*
 * One header for every page beside the chat. On a computer its parts go into the bar's slots; narrower, where the bar
 * is the phone's, the summary and actions sit on one line at the top of the page instead, so every action stays in
 * reach (the tile stays off a phone's bar).
 */
import { type ReactNode, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { MEDIA, useMediaQuery } from "../../lib/media.ts";

type Slot = "lead" | "summary" | "actions";
const slots: Record<Slot, HTMLElement | null> = { lead: null, summary: null, actions: null };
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
const leadRef = (el: HTMLElement | null) => setSlot("lead", el);
const summaryRef = (el: HTMLElement | null) => setSlot("summary", el);
const actionsRef = (el: HTMLElement | null) => setSlot("actions", el);

export function PageLeadSlot() {
	return <div id="page-lead" className="page-lead-slot" ref={leadRef}></div>;
}

export function PageSummarySlot() {
	return <div id="page-summary" className="page-summary" ref={summaryRef}></div>;
}

export function PageActionsSlot() {
	return <div id="page-actions" className="page-actions" ref={actionsRef}></div>;
}

/**
 * `mono` when the summary is a value the machine produced, such as a path. At most one child action is the primary.
 * `inline` false: nothing at a narrow width, for a page that says it there in its own way (Files' path over the file).
 */
export function PageHead({ shown, lead, summary, mono = false, inline = true, children }: { shown: boolean; lead?: ReactNode; summary?: ReactNode; mono?: boolean; inline?: boolean; children?: ReactNode }) {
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
			{lead && slots.lead && createPortal(lead, slots.lead)}
			{words && slots.summary && createPortal(words, slots.summary)}
			{children && slots.actions && createPortal(children, slots.actions)}
		</>
	);
}
