/** #add-menu: the composer's + menu, outside the form so it is not inert with it. Stub: the region's static markup from index.html until it is ported. */
export function AddMenu() {
	return (
		<div id="add-menu" className="message-menu add-menu" role="menu" aria-label="Add" popover="auto">
			<button type="button" id="add-photos" className="menu-row" role="menuitem">
				<svg className="icon" viewBox="0 0 20 20" width="20" height="20" aria-hidden="true"><path d="M4 5h12a1 1 0 0 1 1 1v8a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1ZM3 13l4-4 3 3 2-2 5 4M12.5 8.5h.01" /></svg><span>Photos</span>
			</button>
			<button type="button" id="add-camera" className="menu-row" role="menuitem" hidden>
				<svg className="icon" viewBox="0 0 20 20" width="20" height="20" aria-hidden="true"><path d="M4 7h2.5l1.5-2h4l1.5 2H16a1 1 0 0 1 1 1v7a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V8a1 1 0 0 1 1-1ZM10 13.5a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5Z" /></svg><span>Camera</span>
			</button>
			<button type="button" id="add-files" className="menu-row" role="menuitem">
				<svg className="icon" viewBox="0 0 20 20" width="20" height="20" aria-hidden="true"><path d="M15.5 9.5l-5.8 5.8a3.5 3.5 0 0 1-5-5L11 4a2.3 2.3 0 0 1 3.3 3.3l-6.2 6.2a1.2 1.2 0 0 1-1.7-1.7L12 6.2" /></svg><span>Files</span>
			</button>
			<hr className="menu-rule" role="separator" />
			<button type="button" id="note" className="menu-row" role="menuitem" title="Save to workspace/inbox.md without asking the agent">
				<svg className="icon" viewBox="0 0 20 20" width="20" height="20" aria-hidden="true"><path d="M11.5 4.5h-6a1 1 0 0 0-1 1v9a1 1 0 0 0 1 1h9a1 1 0 0 0 1-1v-6M14 3.5l2.5 2.5-6 6H8V9.5Z" /></svg><span>Save as note</span>
			</button>
			<button type="button" id="compact" className="menu-row" role="menuitem" title="Fold what the agent remembers into fewer, shorter lines now, so every message after sends less">
				<svg className="icon" viewBox="0 0 20 20" width="20" height="20" aria-hidden="true"><path d="M10 2.5v5M7.5 5L10 7.5 12.5 5M10 17.5v-5M7.5 15l2.5-2.5 2.5 2.5M4 10h12" /></svg><span>Compact memory</span>
			</button>
		</div>
	);
}
