import { useQuery } from "@tanstack/react-query";
import { type KeyboardEvent, useEffect } from "react";
import { agentStatusLine, MAIN_CONVERSATION, type SummaryAgent } from "../../state.js";
import { useConnected, useConv, useShownAgent, useTab } from "../../store/hooks.ts";
import { agentsQuery } from "../../store/queries.ts";
import type { FaceExpression } from "../common/faces.ts";
import { Avatar } from "../common/Icon.tsx";
import { agentRunState, faceExpression, waitingOnYou } from "../transcript/live.ts";
import { openAgentMenu, openMainMenu } from "./AgentMenu.tsx";
import { useMainName, useMainRun, useMainTile } from "./main.ts";

/**
 * #bar-agent: the bar on an agent's chat: its tile, name and day ("Paused", "$0.12 of $0.50"), which open its menu (its
 * sidebar row's ⋯ is the other way in); Main's otherwise. On an agent's chat and Main's own its name is a button that
 * opens its menu (Main's: Edit, its Profile); on another chat (a thread, a temporary chat) Main's is a plain name.
 */
export function BarAgent() {
	const tab = useTab();
	const shown = useShownAgent();
	useAgentsAfterSignIn();
	const agent = tab === "agent" ? shown : undefined;
	const details = agent?.agent as SummaryAgent | undefined;
	const line = agent ? agentStatusLine(details) : "";
	const limit = details && !details.paused && typeof details.dailyUsd === "number" && details.dailyUsd > 0 ? details.dailyUsd : undefined;
	const pct = limit !== undefined ? Math.min(100, Math.max(0, Math.round(((details?.today?.usd ?? 0) / limit) * 100))) : undefined;
	const expression = useChatFace(details);
	// Main's own chat shows its face (agents/main.ts), in its run's state; any other chat with no agent keeps the M.
	const mainShown = useConv((c) => c.focusId === MAIN_CONVERSATION);
	const mainTile = useMainTile();
	const mainRun = useMainRun();
	const mainName = useMainName();
	// Main's own chat (not a thread with it): its name opens Main's menu, as an agent's does.
	const mainMenu = tab === "agent" && !agent && mainShown;
	const button = Boolean(agent) || mainMenu;
	// The agent's name in the bar opens its menu, as its sidebar row's ⋯ does.
	const open = (bar: HTMLElement) => {
		if (shown?.agent) openAgentMenu({ id: shown.id, pinned: (shown as { pinned?: boolean }).pinned, agent: shown.agent as SummaryAgent }, bar.getBoundingClientRect());
		else if (mainMenu) openMainMenu(bar.getBoundingClientRect());
	};
	const keys = (event: KeyboardEvent<HTMLSpanElement>) => {
		if (event.key !== "Enter" && event.key !== " ") return;
		if (!button) return;
		event.preventDefault();
		open(event.currentTarget);
	};
	return (
		<span
			id="bar-agent"
			className="bar-agent"
			data-agent={agent ? "" : undefined}
			role={button ? "button" : undefined}
			tabIndex={button ? 0 : undefined}
			aria-haspopup={button ? "menu" : undefined}
			title={mainMenu ? "Settings" : undefined}
			aria-label={agent ? `${agent.title} menu${line ? `, ${line}` : ""}` : undefined}
			onClick={(event) => open(event.currentTarget)}
			onKeyDown={keys}
		>
			{agent ? <Avatar agent={details ?? { name: agent.title }} expression={expression} id="bar-agent-avatar" /> : <Avatar agent={mainShown ? mainTile : { name: mainName }} expression={faceExpression(mainRun)} id="bar-agent-avatar" />}
			<span className="bar-agent-text">
				<span id="bar-agent-name" className="bar-agent-name">{agent ? agent.title : mainName}</span>
				<span id="bar-agent-status" className="bar-agent-status" hidden={!line} data-over={agent && details?.today?.overLimit && !details.paused ? "" : undefined}>
					{pct !== undefined && (
						<span className="bar-agent-meter" aria-hidden="true">
							<span className="bar-agent-meter-fill" style={{ width: `${pct}%` }} />
						</span>
					)}
					<span className="bar-agent-status-text">{line}</span>
				</span>
			</span>
		</span>
	);
}

/**
 * The face of the agent whose chat is shown (its header, its empty screen), in the state its sidebar row reads
 * (live.ts agentRunState): waiting on you, working, paused, over today's limit.
 */
export function useChatFace(agent: SummaryAgent | undefined): FaceExpression {
	const waiting = useConv((c) => waitingOnYou(c.approvals, c.focusId, c.focus.agentId));
	const busy = useConv((c) => c.busy);
	return faceExpression(agentRunState(agent, waiting, busy));
}

/**
 * The agents' records are read once at start; one refused for want of a token (or lost to a failed start) is read again
 * once the socket opens, so a new agent's chat is named from its record before its row is listed. app.js asked again
 * only on opening the sheet (which still does).
 */
function useAgentsAfterSignIn(): void {
	const connected = useConnected();
	const { data, isFetching, refetch } = useQuery(agentsQuery);
	useEffect(() => {
		if (connected && data === undefined && !isFetching) void refetch();
		// Only on connecting: a list that fails again waits for the next connection, or the sheet.
	}, [connected]);
}
