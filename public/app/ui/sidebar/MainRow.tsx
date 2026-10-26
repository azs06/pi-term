import { MAIN_CONVERSATION, previewText, relativeTime } from "../../state.js";
import { useNow } from "../../lib/time.ts";
import { app } from "../../store/app.ts";
import { goToChat, newChat } from "../../store/chat.ts";
import { current } from "../../store/conversation.ts";
import { useApp, useShallow } from "../../store/hooks.ts";
import { closeDrawer } from "../../store/persist.ts";
import { showTab } from "../../store/route.ts";
import { chatSummary, summaryInputs } from "../../store/unread.ts";

/** One row's unread count, as its badge shows it (app.js setUnread). */
export function UnreadBadge({ n, busy, id }: { n: number; busy: boolean; id?: string }) {
	return (
		<span id={id} className="agent-unread" hidden={busy || n === 0} aria-label={`${n} unread`}>
			{n > 99 ? "99+" : String(n)}
		</span>
	);
}

/**
 * Main's row, the first agent: the main chat, the one with memory. Its preview is its last message (the words of a
 * reply as they stream, while it is the chat shown); the dot shows it working. With the thread UI on, its + starts a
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
				<span className="agent-avatar" aria-hidden="true">M</span>
				<span className="agent-text">
					<span className="agent-line">
						<span className="agent-name">Main</span>
						<span id="agent-main-time" className="agent-time" title={main.last?.at ? new Date(main.last.at).toLocaleString() : ""}>
							{relativeTime(main.last?.at, now)}
						</span>
					</span>
					<span className="agent-line">
						<span id="agent-main-preview" className="agent-preview">{previewText(main.last) || "Your agent, with memory"}</span>
						<span id="agent-main-busy" className="agent-busy" title="Working" hidden={!main.busy}></span>
						<UnreadBadge id="agent-main-unread" n={main.unread} busy={main.busy} />
					</span>
				</span>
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
