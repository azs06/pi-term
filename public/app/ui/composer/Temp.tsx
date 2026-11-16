/*
 * ---------- Temporary chats (docs/threads.md §7, §17) ----------
 * The bar's Temporary toggle (an hourglass) opens one with the agent on screen (Main, until dedicated agents come): a
 * dashed pill and composer, listed nowhere, kept out of memory. What it does is store/chat.ts's (startTemp, leaveTemp, keepTemp…); these
 * draw it: the toggle, the banner under the bar, and the dialog leaving one with messages asks.
 */
import { keepReady, mainLabel } from "../../state.js";
import { answerTempLeave, toggleTemp } from "../../store/chat.ts";
import { useApp, useConnected, useConv } from "../../store/hooks.ts";
import { Dialog } from "../common/Dialog.tsx";

/** A temporary chat's mark: an hourglass, drawn in the icons' line (a dashed ring read as the hollow status dot). */
const TEMP_ICON = "M6 3.5h8M6 16.5h8M7 3.5v2.3c0 1.6 1.1 2.7 3 4.2 1.9-1.5 3-2.6 3-4.2V3.5M7 16.5v-2.3c0-1.6 1.1-2.7 3-4.2 1.9 1.5 3 2.6 3 4.2v2.3";

/** #temp-toggle: a temporary chat with the agent on screen; pressed while one is, and then it ends it. */
export function TempToggle() {
	const kind = useConv((c) => c.focus.kind);
	const on = kind === "temp";
	return (
		// None on an agent's chat: the server makes temporary chats with Main only so far (an agent's own is a later PR).
		<button
			type="button"
			id="temp-toggle"
			className="temp-toggle"
			aria-pressed={on}
			aria-label="Temporary chat"
			title={on ? "End the temporary chat" : "Temporary chat: not saved, not remembered"}
			hidden={kind === "agent"}
			onClick={toggleTemp}
		>
			<svg className="icon" viewBox="0 0 20 20" width="20" height="20" aria-hidden="true"><path d={TEMP_ICON} /></svg><span className="temp-toggle-label">Temporary</span>
		</button>
	);
}

/** #temp-banner: while a temporary chat is on screen, what it is, under the bar. */
export function TempBanner() {
	const on = useConv((c) => c.focus.kind === "temp");
	return (
		<div id="temp-banner" className="temp-banner" hidden={!on}>
			<span className="temp-pill"><svg className="icon" viewBox="0 0 20 20" width="15" height="15" aria-hidden="true"><path d={TEMP_ICON} /></svg>Temporary chat with {mainLabel()}</span>
			<span className="temp-note">Not saved and not remembered. Ends when you leave.</span>
		</div>
	);
}

/**
 * #temp-end: leaving a temporary chat with messages (store/chat.ts leaveTemp asks through ui.tempLeave). Its answer is
 * the button's value: End, Keep it as a chat, or anything else (Cancel, Escape) to stay.
 */
export function TempEndDialog() {
	const asked = useApp((s) => s.ui.tempLeave);
	const connected = useConnected();
	const offered = Boolean(asked?.keep);
	// Keep it as a chat, while offered: pressed only with the server there to answer (state.js keepReady), else why not.
	const ready = keepReady({ keep: offered, connected });
	return (
		<Dialog id="temp-end" className="token chat-delete temp-end" aria-labelledby="temp-end-title" open={asked !== undefined} onClose={answerTempLeave} closeOnBackdrop>
			<form method="dialog">
				<p id="temp-end-title" className="token-title">End this temporary chat?</p>
				<p>It will be deleted. Nothing from it is saved to your chats or added to {mainLabel()}'s memory.</p>
				<div className="chat-delete-actions">
					<button type="submit" value="cancel" className="ghost">Cancel</button>
					<button type="submit" value="keep" id="temp-end-keep" className="ghost" hidden={!offered} disabled={offered && !ready.enabled}>Keep it as a chat</button>
					{/* showModal focuses it: React doesn't render the autofocus attribute, so it is set here. */}
					<button type="submit" value="end" className="danger-button temp-end-confirm" ref={(el) => el?.setAttribute("autofocus", "")}>End and delete</button>
				</div>
				<p id="temp-end-offline" className="temp-end-offline" hidden={!offered || ready.enabled}>{ready.reason ?? ""}</p>
			</form>
		</Dialog>
	);
}
