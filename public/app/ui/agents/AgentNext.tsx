import { agentNextLine, type SummaryAgent } from "../../state.js";
import { useNow } from "../../lib/time.ts";
import { useChatWaiting, useShownAgent, useTab } from "../../store/hooks.ts";
import { Icon } from "../common/Icon.tsx";
import { CLOCK_ICON } from "../common/icons.ts";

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
			<Icon size={14} path={CLOCK_ICON} />
			<span>{next}</span>
		</span>
	);
}
