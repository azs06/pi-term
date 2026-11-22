import { MAIN_CONVERSATION, previewText, relativeTime } from "../../state.js";
import { useNow } from "../../lib/time.ts";
import { app } from "../../store/app.ts";
import { goToChat, newChat } from "../../store/chat.ts";
import { current } from "../../store/conversation.ts";
import { useApp, useShallow } from "../../store/hooks.ts";
import { closeDrawer } from "../../store/persist.ts";
import { showTab, useRoute } from "../../store/route.ts";
import { MORE_ICON } from "../agents/agents.ts";
import { openMainMenu } from "../agents/AgentMenu.tsx";
import { useMainName, useMainRow, useMainTile } from "../agents/main.ts";
import { pointRect } from "../common/Menu.tsx";
import { Avatar, type DotTone, Icon, StatusDot } from "../common/Icon.tsx";
import { faceExpression, RUN_TONE, RUN_WORDS } from "../transcript/live.ts";

/** One row's unread count, as its badge shows it (app.js setUnread). */
export function UnreadBadge({ n, busy, id }: { n: number; busy: boolean; id?: string }) {
	return (
		<span id={id} className="agent-unread" hidden={busy || n === 0} aria-label={`${n} unread`}>
			{n > 99 ? "99+" : String(n)}
		</span>
	);
}

/**
 * An agent row's far edge, one fixed column on every row: the status dot while the agent has a state (its words are the
 * row's second line), else when it last said something (in the machine's mono), with its unread count under it.
 */
export function AgentMeta({ id, at, now, unread, tone }: { id?: string; at: number | undefined; now?: number; unread: number; tone: DotTone | undefined }) {
	return (
		<span className="agent-meta">
			{tone ? (
				<StatusDot tone={tone} />
			) : (
				<span id={id && `${id}-time`} className="agent-time" title={at ? new Date(at).toLocaleString() : ""}>
					{relativeTime(at, now)}
				</span>
			)}
			<UnreadBadge id={id && `${id}-unread`} n={unread} busy={tone === "working"} />
		</span>
	);
}

/**
 * Main's row, the first agent: the main chat, the one with memory. Its preview is its last message (the words of a
 * reply as they stream, while it is the chat shown), or its run's state in words beside the dot. With the thread UI on, its + starts a
 * new thread with Main.
 */
export function MainRow() {
	const now = useNow(60_000);
	const { tab, threadsOn } = useApp(useShallow((s) => ({ tab: s.ui.tab, threadsOn: s.prefs.threadsOn })));
	// Its last message and its run's state, as its chat says it (agents/main.ts): waiting on you wins over working.
	const { main, run, focusId } = useMainRow();
	const tile = useMainTile();
	const name = useMainName();
	// With the threads under it, "The main chat" is the row marked, not Main's own; on Main's page (#a/main), its row is.
	const { chat } = useRoute();
	const marked = (!threadsOn && tab === "agent" && focusId === MAIN_CONVERSATION) || (tab === "agent-page" && chat.kind === "agent-page" && chat.main === true);
	const tone = run && RUN_TONE[run];
	const tipSub = run ? RUN_WORDS[run] : main.unread > 0 ? `${main.unread} unread` : relativeTime(main.last?.at, now) || undefined;
	return (
		<div className="agent-item" data-agent="main">
			{/* The main chat: the one with memory. Its preview is its last message; the dot shows it working. */}
			<button
				type="button"
				id="nav-agent"
				className="agent-row"
				aria-current={marked ? "page" : undefined}
				title={`${name}: ${run ? RUN_WORDS[run] : "your agent, with memory across conversations"}`}
				data-tip={name}
				data-tip-sub={tipSub}
				// A right-click (or a long press on Android) opens its menu where the pointer is, as an agent's row does.
				onContextMenu={(event) => {
					event.preventDefault();
					openMainMenu(pointRect(event.clientX, event.clientY));
				}}
				onClick={() => {
					// Picking a view closes the drawer on a phone; a docked sidebar stays.
					closeDrawer();
					// Main: the main chat, from a thread too (pushed, so Back returns to the thread).
					if (current().focusId !== MAIN_CONVERSATION) return goToChat(MAIN_CONVERSATION);
					showTab("agent");
				}}
			>
				{/* Its face when it wears one (Settings), with corner status/unread badges that survive into the 56px icon rail. */}
				<span className="agent-avatar-wrap">
					<Avatar agent={tile} expression={faceExpression(run)} />
					{tone && <StatusDot tone={tone} className="status-dot avatar-status" />}
					{tone !== "working" && main.unread > 0 && (
						<span className="avatar-unread" aria-hidden="true">
							{main.unread > 99 ? "99+" : String(main.unread)}
						</span>
					)}
				</span>
				<span className="agent-text">
					<span className="agent-name">{name}</span>
					{/* Its state in words while it has one (the dot at the far edge beside it), else its last message. */}
					<span id="agent-main-preview" className="agent-preview">{run ? RUN_WORDS[run] : previewText(main.last) || "Your agent, with memory"}</span>
				</span>
				<AgentMeta id="agent-main" at={main.last?.at} now={now} unread={main.unread} tone={tone} />
			</button>
			{/* Experimental: a new thread with Main, on the model in the picker. */}
			<button
				type="button"
				id="new-chat"
				className="icon-button agent-new-thread"
				aria-label={`New chat with ${name}`}
				title={`New chat with ${name}`}
				hidden={!threadsOn}
				onClick={() => {
					if (!app.getState().prefs.threadsOn) return;
					closeDrawer();
					// From a temporary chat: ended first (asked when it has messages), then the new chat.
					newChat();
				}}
			>
				<svg className="icon" viewBox="0 0 20 20" width="18" height="18" aria-hidden="true"><path d="M10 4.5v11M4.5 10h11" /></svg>
			</button>
			{/* Its menu, as an agent's row has: only what applies to Main (Edit). */}
			<button
				type="button"
				className="icon-button agent-row-more"
				aria-label={`${name}: settings`}
				aria-haspopup="menu"
				title="Settings"
				onClick={(event) => {
					event.preventDefault();
					event.stopPropagation();
					openMainMenu(event.currentTarget.getBoundingClientRect());
				}}
			>
				<Icon path={MORE_ICON} />
			</button>
		</div>
	);
}
