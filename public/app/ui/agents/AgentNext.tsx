import { agentNextLine, type SummaryAgent } from "../../state.js";
import { useNow } from "../../lib/time.ts";
import { useShownAgent, useTab } from "../../store/hooks.ts";

/**
 * #agent-next: a scheduled agent's next check, muted after its chat (inside #scroller): "Next check tomorrow 8:00", or
 * "Checking now…" while one runs; hidden on any other chat.
 */
export function AgentNext() {
	const tab = useTab();
	const shown = useShownAgent();
	// "today 14:00" turns into "tomorrow" and back as the clock moves.
	useNow();
	const agent = tab === "agent" ? (shown?.agent as SummaryAgent | undefined) : undefined;
	const next = agentNextLine(agent);
	return (
		<p id="agent-next" className="agent-next" data-checking={agent?.checking ? "" : undefined} hidden={!next}>
			<span>{next}</span>
		</p>
	);
}

/**
 * #bar-agent-next: the scheduled agent's next check at the right end of the desktop top bar, so it stays visible even
 * when scrolled up in a long agent transcript (style.css shows it on wide screens only).
 */
export function BarAgentNext() {
	const tab = useTab();
	const shown = useShownAgent();
	useNow();
	const agent = tab === "agent" ? (shown?.agent as SummaryAgent | undefined) : undefined;
	const next = agentNextLine(agent);
	return (
		<span id="bar-agent-next" className="bar-agent-next" data-checking={agent?.checking ? "" : undefined} hidden={!next}>
			{next}
		</span>
	);
}
