import { memo, type MouseEvent, useMemo } from "react";
import { agentPreview, agentRows, relativeTime } from "../../state.js";
import { useNow } from "../../lib/time.ts";
import { goToChat } from "../../store/chat.ts";
import { useApp, useShallow } from "../../store/hooks.ts";
import { closeDrawer } from "../../store/persist.ts";
import { useRoute } from "../../store/route.ts";
import type { Summary } from "../../store/types.ts";
import { useChatSummary } from "../../store/unread.ts";
import { Avatar, type DotTone, Icon, StatusDot } from "../common/Icon.tsx";
import { faceExpression, RUN_TONE, rowRun, runWords } from "../transcript/live.ts";
import { pointRect } from "../common/Menu.tsx";
import { AgentMeta } from "../sidebar/MainRow.tsx";
import { type AgentRowState, MORE_ICON } from "./agents.ts";
import { openAgentMenu } from "./AgentMenu.tsx";
import { openNewAgent } from "./sheet.ts";

/** #new-agent: New agent, the + beside the Agents heading (and centered in the collapsed icon rail). */
export function NewAgentButton() {
	return (
		<button
			type="button"
			id="new-agent"
			className="icon-button agent-add"
			aria-label="New agent"
			title="New agent"
			data-tip="New agent"
			onClick={() => {
				closeDrawer();
				openNewAgent();
			}}
		>
			<svg className="icon" viewBox="0 0 20 20" width="18" height="18" aria-hidden="true"><path d="M10 4.5v11M4.5 10h11" /></svg>
		</button>
	);
}

/** #agent-rows: the user's agents under Main, pinned first, then the most recently active. */
export function AgentRows() {
	const { summaries, approvals, shown, page } = useApp(useShallow((s) => ({ summaries: s.conv.summaries, approvals: s.conv.approvals, shown: s.ui.tab === "agent" ? s.conv.focusId : undefined, page: s.ui.tab === "agent-page" })));
	const rows = useMemo(() => agentRows(summaries, approvals), [summaries, approvals]);
	// On an agent's page, its row is the one marked, as a view's row is on its view.
	const { chat } = useRoute();
	const pageAgent = page && chat.kind === "agent-page" ? chat.id : undefined;
	return (
		<div id="agent-rows" className="agent-rows">
			{rows.map((row) => (
				<AgentRow key={row.id} row={row} rowState={row.state} current={row.id === shown || (pageAgent !== undefined && row.agent?.id === pageAgent)} />
			))}
		</div>
	);
}

/** One agent's row: a link to its chat (#c/<id>), as a chat's row is. */
const AgentRow = memo(function AgentRow({ row: summary, rowState, current }: { row: Summary; rowState: AgentRowState | undefined; current: boolean }) {
	const row = useChatSummary(summary);
	const agent = row.agent;
	if (!agent) return null;
	// Its run's state, as its chat says it (live.ts runState): waiting on you, working, paused, over today's limit.
	const run = rowRun({ busy: row.busy, state: rowState, agent });
	const words = runWords(run, agent.pausedReason);
	const tone = run && RUN_TONE[run];
	const menu = { id: row.id, pinned: row.pinned, unread: row.unread, agent };
	// Through the URL (pushed, so Back returns), as a chat's row; a click to open another tab is the browser's.
	const open = (event: MouseEvent<HTMLAnchorElement>) => {
		if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
		event.preventDefault();
		closeDrawer();
		goToChat(row.id);
	};
	const now = useNow(60_000);
	const tipSub = words ?? (row.unread > 0 ? `${row.unread} unread` : relativeTime(row.last?.at, now) || undefined);
	return (
		<div className="agent-item" data-agent={agent.id} data-state={rowState}>
			<a
				className="agent-row"
				href={`#c/${row.id}`}
				aria-current={current ? "page" : undefined}
				title={words ? `${agent.name}: ${words}` : agent.name}
				data-tip={agent.name}
				data-tip-sub={tipSub}
				onClick={open}
				// A right-click (or a long press on Android) on the row opens the same menu where the pointer is.
				onContextMenu={(event) => {
					event.preventDefault();
					openAgentMenu(menu, pointRect(event.clientX, event.clientY));
				}}
			>
				<span className="agent-avatar-wrap">
					<Avatar agent={agent} expression={faceExpression(run)} />
					{tone && <StatusDot tone={tone} className="status-dot avatar-status" />}
					{tone !== "working" && row.unread > 0 && (
						<span className="avatar-unread" aria-hidden="true">
							{row.unread > 99 ? "99+" : String(row.unread)}
						</span>
					)}
				</span>
				<span className="agent-text">
					<span className="agent-name">{agent.name}</span>
					{/* Its state in words while it has one (the dot at the far edge beside it), else what it last said. */}
					<span className="agent-preview">{words ?? agentPreview(row)}</span>
				</span>
				<AgentTimeMeta at={row.last?.at} unread={row.unread} tone={tone} />
			</a>
			{/* Its menu, from the row (as ChatGPT puts a chat's): shown on hover or focus, and on the row of the chat on screen. */}
			<button
				type="button"
				className="icon-button agent-row-more"
				aria-label={`${agent.name}: settings, pause, delete`}
				aria-haspopup="menu"
				title="Settings, pause, delete"
				onClick={(event) => {
					event.preventDefault();
					event.stopPropagation();
					openAgentMenu(menu, event.currentTarget.getBoundingClientRect());
				}}
			>
				<Icon path={MORE_ICON} />
			</button>
		</div>
	);
});

/** The row's far edge (sidebar/MainRow.tsx AgentMeta), its time kept fresh: "now" becomes "1m", and so on. */
function AgentTimeMeta(props: { at: number | undefined; unread: number; tone: DotTone | undefined }) {
	const now = useNow();
	return <AgentMeta {...props} now={now} />;
}
