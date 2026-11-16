/*
 * The Save pill: on a page whose form has unsaved changes, what changed in a few words ("Brief changed", "3 changes":
 * state.js changedWords), with Discard and Save. One component and one CSS block (style.css .save-dock) for every page
 * saved by a button. It floats at the foot of the page's column while the page scrolls and settles into the page's flow
 * after its last section (sticky, so it never covers the end of the form, and the page's scroll padding keeps a field
 * focused under it in view); a phone has it as a full-width bar at the foot. Placed as the form's last child, it comes
 * after the form's fields in the keyboard's order. A polite live region says "Unsaved changes" once when it appears.
 */

/**
 * `words`: what changed, or undefined for nothing (then only the live region is drawn). `form`: the form Save submits
 * (its own submit, Enter and all, stay as they are); else `onSave`. `busy`: saving, Save shows it and neither acts.
 */
export function SavePill({ words, busy = false, onDiscard, form, onSave }: { words: string | undefined; busy?: boolean; onDiscard: () => void; form?: string; onSave?: () => void }) {
	return (
		<>
			<span className="visually-hidden" role="status" aria-live="polite">
				{words ? "Unsaved changes" : ""}
			</span>
			{words && (
				<div className="save-dock">
					<div className="save-pill" role="group" aria-label="Unsaved changes">
						<span className="save-pill-words">{words}</span>
						<button type="button" className="save-pill-discard" disabled={busy} onClick={onDiscard}>
							Discard
						</button>
						<button type={form ? "submit" : "button"} form={form} className="save-pill-save" disabled={busy} aria-busy={busy || undefined} onClick={form ? undefined : onSave}>
							{busy ? "Saving…" : "Save"}
						</button>
					</div>
				</div>
			)}
		</>
	);
}
