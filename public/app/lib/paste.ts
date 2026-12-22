/*
 * Pasting a picture (or a file) with ⌘V / Ctrl+V into a box that takes attachments: the chat's composer and a
 * project's New session task.
 */
import { type RefObject, useEffect } from "react";

/** The name every browser gives a pasted screenshot: numbered, so two of them aren't the same file to the agent. */
const UNNAMED = /^image\.(\w+)$/i;
let pasted = 0;

/**
 * The files a paste is for, or none when it is for its words. A spreadsheet or a document puts a picture of the copied
 * cells beside their text: the text is what was meant. A copied picture or file brings no words, or only its address
 * or its name, and no HTML with words of its own (a cell holding just a link or a file's name has that).
 */
export function pastedFiles(data: DataTransfer | null | undefined): File[] {
	const files = [...(data?.files ?? [])];
	if (files.length === 0) return [];
	const text = (data?.getData("text/plain") ?? "").trim();
	if (text) {
		if (hasWords(data?.getData("text/html") ?? "")) return [];
		const names = new Set(files.map((file) => file.name.normalize()));
		if (!/^(https?:|file:|data:)\S+$/i.test(text) && !text.split(/[\r\n]+/).every((line) => names.has(line.trim().normalize()))) return [];
	}
	return files.map((file) => {
		const unnamed = UNNAMED.exec(file.name);
		return unnamed ? new File([file], `pasted-image-${++pasted}.${unnamed[1]}`, { type: file.type }) : file;
	});
}

/** Parsed where nothing in it loads or runs. */
const hasWords = (html: string): boolean => html !== "" && new DOMParser().parseFromString(html, "text/html").body.textContent?.trim() !== "";

const EDITABLE = "input, textarea, select, [contenteditable]:not([contenteditable=false])";

/** A dialog or a menu is open over the page. Not a toast or the update notice (manual popovers), which cover nothing. */
function covered(): boolean {
	if (document.querySelector("dialog[open]")) return true;
	try {
		return document.querySelector('[popover]:not([popover="manual"]):popover-open') !== null;
	} catch {
		// A browser (or jsdom) without popovers has none open.
		return false;
	}
}

const shown = (el: HTMLElement): boolean => !el.closest("[hidden], [inert]") && el.checkVisibility?.() !== false;

/**
 * `take` gets the files pasted into `box`, or anywhere else on the page that isn't a field of its own while the box is
 * shown and no dialog or menu is over it (nothing need be clicked first). A paste of words is left alone.
 */
export function usePasteFiles(box: RefObject<HTMLTextAreaElement | null>, take: (files: File[]) => void): void {
	useEffect(() => {
		const onPaste = (event: ClipboardEvent) => {
			const el = box.current;
			if (!el || event.defaultPrevented) return;
			const target = event.target instanceof Element ? event.target : undefined;
			if (target !== el && (target?.closest(EDITABLE) || !shown(el) || covered())) return;
			const files = pastedFiles(event.clipboardData);
			if (files.length === 0) return;
			event.preventDefault();
			take(files);
		};
		document.addEventListener("paste", onPaste);
		return () => document.removeEventListener("paste", onPaste);
	});
}
