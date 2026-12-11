/*
 * One component and one CSS block (style.css .save-dock) for every page saved by a button. Place it as the form's last
 * child so it comes after the form's fields in keyboard order
 */
import { useEffect, useRef } from "react";

export function saveShortcutLabel(nav: Pick<Navigator, "platform" | "userAgent"> | null = typeof navigator === "undefined" ? null : navigator): string {
	const hint = `${nav?.platform ?? ""} ${nav?.userAgent ?? ""}`;
	if (/(Mac|iPhone|iPad|iPod)/i.test(hint)) return "⌘S";
	if (/(Win|Linux|Android|CrOS)/i.test(hint)) return "Ctrl+S";
	return "⌘S";
}

/** True when a keydown event is a plain ⌘S or Ctrl+S save shortcut (never both modifiers together). */
export function isSaveShortcut(event: Pick<KeyboardEvent, "key" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey" | "defaultPrevented" | "isComposing">): boolean {
	return !event.defaultPrevented && !event.isComposing && event.metaKey !== event.ctrlKey && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "s";
}

/**
 * `words`: what changed, or undefined for nothing (then only the live region is drawn). `form`: the form Save submits
 * (its own submit, Enter and all, stay as they are); else `onSave`. `busy`: saving, Save shows it and neither acts.
 */
export function SavePill({ words, busy = false, onDiscard, form, onSave }: { words: string | undefined; busy?: boolean; onDiscard: () => void; form?: string; onSave?: () => void }) {
	const pillRef = useRef<HTMLDivElement>(null);
	const shortcut = saveShortcutLabel();

	useEffect(() => {
		if (!words) return;
		const onKeyDown = (event: KeyboardEvent) => {
			if (!isSaveShortcut(event)) return;
			const node = pillRef.current;
			if (!node || !node.isConnected || node.closest("[hidden], [inert]")) return;
			if (document.querySelector("dialog[open]")) return;
			event.preventDefault();
			if (busy) return;
			if (onSave) {
				onSave();
				return;
			}
			if (!form) return;
			const formEl = document.getElementById(form);
			if (formEl instanceof HTMLFormElement) {
				if (typeof formEl.requestSubmit === "function") formEl.requestSubmit();
				else formEl.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
			}
		};
		window.addEventListener("keydown", onKeyDown);
		return () => window.removeEventListener("keydown", onKeyDown);
	}, [words, busy, form, onSave]);

	return (
		<>
			<span className="visually-hidden" role="status" aria-live="polite">
				{words ? "Unsaved changes" : ""}
			</span>
			{words && (
				<div className="save-dock">
					<div className="save-pill surface-raised" role="group" aria-label="Unsaved changes" ref={pillRef}>
						<span className="save-pill-dot" aria-hidden="true" />
						<span className="save-pill-words">{words}</span>
						<button type="button" className="save-pill-discard" disabled={busy} onClick={onDiscard}>
							Discard
						</button>
						<button
							type={form ? "submit" : "button"}
							form={form}
							className="save-pill-save"
							disabled={busy}
							aria-busy={busy || undefined}
							aria-keyshortcuts="Meta+S Control+S"
							onClick={form ? undefined : onSave}
						>
							<span>{busy ? "Saving…" : "Save"}</span>
							{!busy && (
								<kbd className="save-pill-kbd" aria-hidden="true">
									{shortcut}
								</kbd>
							)}
						</button>
					</div>
				</div>
			)}
		</>
	);
}
