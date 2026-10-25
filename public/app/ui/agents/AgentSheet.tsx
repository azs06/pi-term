/** #agent-sheet: New agent's form and an agent's settings. Stub: the region's static markup from index.html until it is ported. */
export function AgentSheet() {
	return (
		<dialog id="agent-sheet" className="sheet page modal agent-sheet" aria-labelledby="agent-sheet-title" data-mode="new">
			<header className="panel-head">
				<span id="agent-sheet-avatar" className="agent-avatar" aria-hidden="true" hidden></span>
				<h2 id="agent-sheet-title">New agent</h2>
				<button type="button" id="agent-sheet-edit" className="icon-button" aria-label="Edit name, icon and settings" title="Edit" hidden>
					<svg className="icon" viewBox="0 0 20 20" width="20" height="20" aria-hidden="true"><path d="M13.5 4l2.5 2.5L7.5 15H5v-2.5Z" /></svg>
				</button>
				<button type="button" id="agent-sheet-close" className="icon-button" aria-label="Close" title="Close">
					<svg className="icon" viewBox="0 0 20 20" width="20" height="20" aria-hidden="true"><path d="M5 5l10 10M15 5L5 15" /></svg>
				</button>
			</header>
			<form id="agent-form" className="agent-form modal-body" noValidate></form>
		</dialog>
	);
}
