/** #bar-agent: the agent this chat is with, in the bar; on an agent's chat a button opening its menu. Stub: the region's static markup from index.html until it is ported. */
export function BarAgent() {
	return (
		<span id="bar-agent" className="bar-agent"><span id="bar-agent-avatar" className="agent-avatar" aria-hidden="true">M</span><span className="bar-agent-text"><span id="bar-agent-name" className="bar-agent-name">Main</span><span id="bar-agent-status" className="bar-agent-status" hidden></span></span></span>
	);
}
