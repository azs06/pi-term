import { memo, useState } from "react";
import { agentOverLimit, money } from "../../state.js";
import { useShownAgent } from "../../store/hooks.ts";
import { agentLimitAction, openAgentPage } from "../agents/sheet.ts";

type Limits = { id: string; dailyUsd?: number | null; runsPerDay?: number | null; today?: { usd?: number; runs?: number; overLimit?: boolean; holdsUser?: boolean; once?: boolean } };

/** Whether the agent's chat takes no message of the user's: over its spend limit, set to hold theirs too, and not told to go on once. */
export function holdsNow(agent: Limits | undefined): boolean {
	const over = agentOverLimit(agent);
	return agent?.today?.holdsUser === true && agent.today.once !== true && (over === "budget" || over === "both");
}

/** Above the input of an agent's chat that is over its spend limit: the two ways on. */
export const LimitHold = memo(function LimitHold() {
	const shown = useShownAgent();
	const agent = shown?.agent as Limits | undefined;
	const [busy, setBusy] = useState(false);
	if (!agent || !holdsNow(agent)) return null;
	const once = () => {
		setBusy(true);
		void agentLimitAction(agent.id, "continue-once", "POST").finally(() => setBusy(false));
	};
	return (
		<div className="limit-hold" role="status">
			<span className="limit-hold-text">{typeof agent.dailyUsd === "number" ? `${money(agent.dailyUsd)} daily limit reached` : "Daily limit reached"}</span>
			<button type="button" disabled={busy} onClick={once}>
				Continue once
			</button>
			<button type="button" onClick={() => openAgentPage(agent.id)}>
				Raise the limit
			</button>
		</div>
	);
});
