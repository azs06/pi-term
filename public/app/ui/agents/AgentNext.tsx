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
	const next = agentNextLine(tab === "agent" ? (shown?.agent as SummaryAgent | undefined) : undefined);
	return (
		<p id="agent-next" className="agent-next" hidden={!next}>
			{next}
		</p>
	);
}
