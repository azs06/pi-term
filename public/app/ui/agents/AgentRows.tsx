/** #new-agent: New agent, the + beside the Agents heading. Stub: the region's static markup from index.html until it is ported. */
export function NewAgentButton() {
	return (
		<button type="button" id="new-agent" className="icon-button agent-add" aria-label="New agent" title="New agent">
			<svg className="icon" viewBox="0 0 20 20" width="18" height="18" aria-hidden="true"><path d="M10 4.5v11M4.5 10h11" /></svg>
		</button>
	);
}

/** #agent-rows: the user's agents under Main, pinned first, then the most recently active. Stub: the region's static markup from index.html until it is ported. */
export function AgentRows() {
	return (
		<div id="agent-rows" className="agent-rows"></div>
	);
}
