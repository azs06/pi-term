/** #temp-toggle: a temporary chat with the agent on screen. Stub: the region's static markup from index.html until it is ported. */
export function TempToggle() {
	return (
		<button type="button" id="temp-toggle" className="temp-toggle" aria-pressed="false" aria-label="Temporary chat" title="Temporary chat: not saved, not remembered">
			<svg className="icon" viewBox="0 0 20 20" width="20" height="20" aria-hidden="true"><circle cx="10" cy="10" r="7" strokeDasharray="2.4 2.2" /></svg><span className="temp-toggle-label">Temporary</span>
		</button>
	);
}

/** #temp-banner: while a temporary chat is on screen, what it is, under the bar. Stub: the region's static markup from index.html until it is ported. */
export function TempBanner() {
	return (
		<div id="temp-banner" className="temp-banner" hidden>
			<span className="temp-pill"><svg className="icon" viewBox="0 0 20 20" width="15" height="15" aria-hidden="true"><circle cx="10" cy="10" r="7" strokeDasharray="2.4 2.2" /></svg>Temporary chat with Main</span>
			<span className="temp-note">Not saved and not remembered. Ends when you leave.</span>
		</div>
	);
}

/** #temp-end: leaving a temporary chat with messages (store/chat.ts leaveTemp asks through ui.tempLeave). Stub: the region's static markup from index.html until it is ported. */
export function TempEndDialog() {
	return (
		<dialog id="temp-end" className="token chat-delete temp-end" aria-labelledby="temp-end-title">
			<form method="dialog">
				<p id="temp-end-title" className="token-title">End this temporary chat?</p>
				<p>It will be deleted. Nothing from it is saved to your chats or added to Main's memory.</p>
				<div className="chat-delete-actions">
					<button type="submit" value="cancel" className="ghost">Cancel</button>
					<button type="submit" value="keep" id="temp-end-keep" className="ghost">Keep it as a chat</button>
					<button type="submit" value="end" className="temp-end-confirm" data-autofocus="">End and delete</button>
				</div>
				<p id="temp-end-offline" className="temp-end-offline" hidden></p>
			</form>
		</dialog>
	);
}
