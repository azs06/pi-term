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
import { PLUS_ICON } from "../common/icons.ts";
import { faceExpression, RUN_TONE, RUN_WORDS } from "../transcript/live.ts";

export function UnreadBadge({ n, busy, id }: { n: number; busy: boolean; id?: string }) {
	return (
		<span id={id} className="agent-unread" hidden={busy || n === 0} aria-label={`${n} unread`}>
			{n > 99 ? "99+" : String(n)}
		</span>
	);
}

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
			<button
				type="button"
				id="nav-agent"
				className="agent-row"
				aria-current={marked ? "page" : undefined}
				title={`${name}: ${run ? RUN_WORDS[run] : "your agent, with memory across conversations"}`}
				data-tip={name}
				data-tip-sub={tipSub}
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
					<span id="agent-main-preview" className="agent-preview">{run ? RUN_WORDS[run] : previewText(main.last) || "Your agent, with memory"}</span>
				</span>
				<AgentMeta id="agent-main" at={main.last?.at} now={now} unread={main.unread} tone={tone} />
			</button>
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
				<Icon path={PLUS_ICON} size={15} />
			</button>
			<button
				type="button"
				className="icon-button agent-row-more"
				aria-label={`${name}: settings`}
				aria-haspopup="menu"
				title="Settings"
				onClick={(event) => {
					event.preventDefault();
					event.stopPropagation();
					openMainMenu(event.currentTarget.getBoundingClientRect(), event.currentTarget);
				}}
			>
				<Icon path={MORE_ICON} />
			</button>
		</div>
	);
}
