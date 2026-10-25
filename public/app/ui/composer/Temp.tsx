/*
 * ---------- Temporary chats (docs/threads.md §7, §17) ----------
 * The bar's Temporary toggle opens one with the agent on screen (Main, until dedicated agents come): a dashed pill and
 * composer, listed nowhere, kept out of memory. What it does is store/chat.ts's (startTemp, leaveTemp, keepTemp…); these
 * draw it: the toggle, the banner under the bar, and the dialog leaving one with messages asks.
 */
import { keepReady } from "../../state.js";
import { app } from "../../store/app.ts";
import { answerTempLeave, toggleTemp } from "../../store/chat.ts";
import { useApp, useConnected, useConv } from "../../store/hooks.ts";
import { closeDrawer } from "../../store/persist.ts";
import { Dialog } from "../common/Dialog.tsx";

/** #temp-toggle: a temporary chat with the agent on screen; pressed while one is, and then it ends it. */
export function TempToggle() {
	const kind = useConv((c) => c.focus.kind);
	const on = kind === "temp";
	const onClick = () => {
		// Starting one closes a phone's drawer, as opening any chat does (app.js startTemp).
		if (app.getState().session.temp === undefined) closeDrawer();
		toggleTemp();
	};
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
			onClick={onClick}
		>
			<svg className="icon" viewBox="0 0 20 20" width="20" height="20" aria-hidden="true"><circle cx="10" cy="10" r="7" strokeDasharray="2.4 2.2" /></svg><span className="temp-toggle-label">Temporary</span>
		</button>
	);
}

/** #temp-banner: while a temporary chat is on screen, what it is, under the bar. */
export function TempBanner() {
	const on = useConv((c) => c.focus.kind === "temp");
	return (
		<div id="temp-banner" className="temp-banner" hidden={!on}>
			<span className="temp-pill"><svg className="icon" viewBox="0 0 20 20" width="15" height="15" aria-hidden="true"><circle cx="10" cy="10" r="7" strokeDasharray="2.4 2.2" /></svg>Temporary chat with Main</span>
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
		<Dialog id="temp-end" className="token chat-delete temp-end" aria-labelledby="temp-end-title" open={asked !== undefined} onClose={answerTempLeave}>
			<form method="dialog">
				<p id="temp-end-title" className="token-title">End this temporary chat?</p>
				<p>It will be deleted. Nothing from it is saved to your chats or added to Main's memory.</p>
				<div className="chat-delete-actions">
					<button type="submit" value="cancel" className="ghost">Cancel</button>
					<button type="submit" value="keep" id="temp-end-keep" className="ghost" hidden={!offered} disabled={offered && !ready.enabled}>Keep it as a chat</button>
					{/* showModal focuses it: React doesn't render the autofocus attribute, so it is set here. */}
					<button type="submit" value="end" className="temp-end-confirm" ref={(el) => el?.setAttribute("autofocus", "")}>End and delete</button>
				</div>
				<p id="temp-end-offline" className="temp-end-offline" hidden={!offered || ready.enabled}>{ready.reason ?? ""}</p>
			</form>
		</Dialog>
	);
}
