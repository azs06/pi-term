import { agentNextLine, type SummaryAgent } from "../../state.js";
import { useNow } from "../../lib/time.ts";
import { useChatWaiting, useShownAgent, useTab } from "../../store/hooks.ts";
import { Icon } from "../common/Icon.tsx";

/** Keep a running check visible while the initial chat snapshot loads. */
export function BarAgentNext() {
	const tab = useTab();
	const shown = useShownAgent();
	const waiting = useChatWaiting();
	useNow();
	const agent = tab === "agent" ? (shown?.agent as SummaryAgent | undefined) : undefined;
	const next = agentNextLine(agent, Date.now(), waiting);
	return (
		<span id="bar-agent-next" className="bar-agent-next" data-checking={agent?.checking ? "" : undefined} title={next} hidden={!next}>
			<Icon size={14} path="M17.5 10A7.5 7.5 0 1 1 2.5 10A7.5 7.5 0 1 1 17.5 10M10 5.5V10l3 2" />
			<span>{next}</span>
		</span>
	);
}
