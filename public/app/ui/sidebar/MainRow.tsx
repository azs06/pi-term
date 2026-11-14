import { holdsChat, MAIN_CONVERSATION, previewText, relativeTime } from "../../state.js";
import { useNow } from "../../lib/time.ts";
import { app } from "../../store/app.ts";
import { goToChat, newChat } from "../../store/chat.ts";
import { current } from "../../store/conversation.ts";
import { useApp, useShallow } from "../../store/hooks.ts";
import { closeDrawer } from "../../store/persist.ts";
import { showTab } from "../../store/route.ts";
import { chatSummary, summaryInputs } from "../../store/unread.ts";
import { Avatar, type DotTone, StatusDot } from "../common/Icon.tsx";
import { RUN_TONE, RUN_WORDS, runState } from "../transcript/live.ts";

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
	// The chat shown's live words and busy count only while that is the main chat: another's streaming draws nothing here.
	const inputs = useApp(
		useShallow((s) => {
			const all = summaryInputs(s);
			return all.focusId === MAIN_CONVERSATION && all.loadedFocus === MAIN_CONVERSATION ? all : { ...all, last: undefined, busy: false };
		}),
	);
	const { tab, threadsOn } = useApp(useShallow((s) => ({ tab: s.ui.tab, threadsOn: s.prefs.threadsOn })));
	const main = chatSummary(MAIN_CONVERSATION, inputs);
	// Its run's state, as its chat says it (live.ts runState): waiting on you wins over working.
	const waiting = useApp((s) => s.conv.approvals.some((approval) => holdsChat(approval, { id: MAIN_CONVERSATION })));
	const run = runState({ waiting, busy: main.busy });
	// With the threads under it, "The main chat" is the row marked, not Main's own.
	const marked = !threadsOn && tab === "agent" && inputs.focusId === MAIN_CONVERSATION;
	return (
		<div className="agent-item" data-agent="main">
			{/* The main chat: the one with memory. Its preview is its last message; the dot shows it working. */}
			<button
				type="button"
				id="nav-agent"
				className="agent-row"
				aria-current={marked ? "page" : undefined}
				title="Main: your agent, with memory across conversations"
				onClick={() => {
					// Picking a view closes the drawer on a phone; a docked sidebar stays.
					closeDrawer();
					// Main: the main chat, from a thread too (pushed, so Back returns to the thread).
					if (current().focusId !== MAIN_CONVERSATION) return goToChat(MAIN_CONVERSATION);
					showTab("agent");
				}}
			>
				{/* Main has no record to keep a face (src/agents/agents.ts): its letter, as one tile like the rest. */}
				<Avatar agent={{ name: "Main" }} />
				<span className="agent-text">
					<span className="agent-name">Main</span>
					{/* Its state in words while it has one (the dot at the far edge beside it), else its last message. */}
					<span id="agent-main-preview" className="agent-preview">{run ? RUN_WORDS[run] : previewText(main.last) || "Your agent, with memory"}</span>
				</span>
				<AgentMeta id="agent-main" at={main.last?.at} now={now} unread={main.unread} tone={run && RUN_TONE[run]} />
			</button>
			{/* Experimental: a new thread with Main, on the model in the picker. */}
			<button
				type="button"
				id="new-chat"
				className="icon-button agent-new-thread"
				aria-label="New chat with Main"
				title="New chat with Main"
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
		</div>
	);
}
