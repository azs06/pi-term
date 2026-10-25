import { memo, type MouseEvent, useMemo } from "react";
import { agentPreview, agentRows, relativeTime, shownUnread, unreadOf } from "../../state.js";
import { useNow } from "../../lib/time.ts";
import { patch } from "../../store/app.ts";
import { goToChat } from "../../store/chat.ts";
import { useApp, useShallow } from "../../store/hooks.ts";
import { closeDrawer } from "../../store/persist.ts";
import type { Summary } from "../../store/types.ts";
import { Avatar, Icon } from "../common/Icon.tsx";
import { pointRect } from "../common/Menu.tsx";
import { AGENT_STATE_WORDS, type AgentRowState, MORE_ICON, PAUSE_ICON } from "./agents.ts";
import { openAgentMenu } from "./AgentMenu.tsx";

/** #new-agent: New agent, the + beside the Agents heading (as Slack's "Bots +"). */
export function NewAgentButton() {
	return (
		<button
			type="button"
			id="new-agent"
			className="icon-button agent-add"
			aria-label="New agent"
			title="New agent"
			onClick={() => {
				closeDrawer();
				patch("ui", { agentSheet: { mode: "new" } });
			}}
		>
			<svg className="icon" viewBox="0 0 20 20" width="18" height="18" aria-hidden="true"><path d="M10 4.5v11M4.5 10h11" /></svg>
		</button>
	);
}

/** #agent-rows: the user's agents under Main, pinned first, then the most recently active. */
export function AgentRows() {
	const { summaries, approvals, shown } = useApp(useShallow((s) => ({ summaries: s.conv.summaries, approvals: s.conv.approvals, shown: s.ui.tab === "agent" ? s.conv.focusId : undefined })));
	const rows = useMemo(() => agentRows(summaries, approvals), [summaries, approvals]);
	return (
		<div id="agent-rows" className="agent-rows">
			{rows.map((row) => (
				<AgentRow key={row.id} row={row} rowState={row.state} current={row.id === shown} />
			))}
		</div>
	);
}

/**
 * A row's summary as the sidebar shows it (app.js chatSummary): the server's (the last thing said, busy), with the chat
 * on screen taken from its own transcript (a reply's words show as they stream, and busy follows its events). Only that
 * row reads the live words, so a streaming reply redraws no other.
 */
function useRowSummary(row: Summary): Summary & { unread: number } {
	const live = useApp((s) => s.conv.focusId === row.id && s.session.loadedFocus === row.id);
	const mark = useApp((s) => s.chats.marks[row.id]);
	const inSight = useApp((s) => (live ? s.chats.inSight : undefined));
	const last = useApp((s) => (live ? s.conv.last : undefined));
	const busy = useApp((s) => (live ? s.conv.busy : row.busy));
	if (!live) return { ...row, unread: unreadOf(mark, row) };
	// Covered (a dialog, the phone's drawer), what came meanwhile is still unread.
	return { ...row, ...(last && { last: { ...last, at: last.at ?? row.last?.at } as Summary["last"] }), busy, unread: shownUnread(row.id, inSight, mark, row) };
}

/** One agent's row: a link to its chat (#c/<id>), as a chat's row is. */
const AgentRow = memo(function AgentRow({ row: summary, rowState, current }: { row: Summary; rowState: AgentRowState | undefined; current: boolean }) {
	const row = useRowSummary(summary);
	const agent = row.agent;
	if (!agent) return null;
	const words = rowState ? AGENT_STATE_WORDS[rowState] : undefined;
	const menu = { id: row.id, pinned: row.pinned, unread: row.unread, agent };
	// Through the URL (pushed, so Back returns), as a chat's row; a click to open another tab is the browser's.
	const open = (event: MouseEvent<HTMLAnchorElement>) => {
		if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
		event.preventDefault();
		closeDrawer();
		goToChat(row.id);
	};
	return (
		<div className="agent-item" data-agent={agent.id} data-state={rowState}>
			<a
				className="agent-row"
				href={`#c/${row.id}`}
				aria-current={current ? "page" : undefined}
				title={words ? `${agent.name}: ${words}` : agent.name}
				onClick={open}
				// A right-click (or a long press on Android) on the row opens the same menu where the pointer is.
				onContextMenu={(event) => {
					event.preventDefault();
					openAgentMenu(menu, pointRect(event.clientX, event.clientY));
				}}
			>
				<Avatar agent={agent} />
				<span className="agent-text">
					<span className="agent-line">
						<span className="agent-name">{agent.name}</span>
						{row.last?.at ? <AgentTime at={row.last.at} /> : null}
					</span>
					<span className="agent-line">
						<span className="agent-preview">{agentPreview(row)}</span>
						{row.busy ? (
							<span className="agent-busy" title="Working"></span>
						) : row.unread > 0 ? (
							<span className="agent-unread" aria-label={`${row.unread} unread`}>
								{row.unread > 99 ? "99+" : String(row.unread)}
							</span>
						) : null}
						{rowState && (
							<span className={`agent-glyph agent-glyph-${rowState}`} title={words} role="img" aria-label={words}>
								{rowState === "paused" ? <Icon path={PAUSE_ICON} /> : rowState === "over" ? "$" : null}
							</span>
						)}
					</span>
				</span>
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

/** When the last thing was said: "now" becomes "1m", and so on. */
function AgentTime({ at }: { at: number }) {
	useNow();
	return (
		<span className="agent-time" title={new Date(at).toLocaleString()}>
			{relativeTime(at)}
		</span>
	);
}
