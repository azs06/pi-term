import { agentNextLine, type SummaryAgent } from "../../state.js";
import { useNow } from "../../lib/time.ts";
import { useChatWaiting, useShownAgent, useTab } from "../../store/hooks.ts";

/**
 * #agent-next: a scheduled agent's next check, muted after its chat (inside #scroller): "Next check tomorrow 8:00", or
 * "Checking now…" while one runs; hidden on any other chat, and while the chat shown has no transcript yet (a skeleton
 * or the failed box: the line belongs after the transcript, never under placeholders, so even "Checking now…" waits).
 */
export function AgentNext() {
	const tab = useTab();
	const shown = useShownAgent();
	// No transcript drawn yet, with one on its way or failed: the line would sit under the skeleton or the error box.
	const waiting = useChatWaiting();
	// "today 14:00" turns into "tomorrow" and back as the clock moves.
	useNow();
	const agent = tab === "agent" ? (shown?.agent as SummaryAgent | undefined) : undefined;
	const next = waiting ? "" : agentNextLine(agent);
	return (
		<p id="agent-next" className="agent-next" data-checking={agent?.checking ? "" : undefined} hidden={!next}>
			<span>{next}</span>
		</p>
	);
}

/**
 * #bar-agent-next: the scheduled agent's next check at the right end of the desktop top bar, so it stays visible even
 * when scrolled up in a long agent transcript (style.css shows it on wide screens only). With no transcript drawn yet it
 * keeps its live word, "Checking now…", but the scheduled time waits for the chat like the transcript's line does.
 */
export function BarAgentNext() {
	const tab = useTab();
	const shown = useShownAgent();
	const waiting = useChatWaiting();
	useNow();
	const agent = tab === "agent" ? (shown?.agent as SummaryAgent | undefined) : undefined;
	const next = agentNextLine(agent, Date.now(), waiting);
	return (
		<span id="bar-agent-next" className="bar-agent-next" data-checking={agent?.checking ? "" : undefined} hidden={!next}>
			{next}
		</span>
	);
}
