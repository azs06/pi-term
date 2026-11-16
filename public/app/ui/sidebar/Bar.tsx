import { useQuery } from "@tanstack/react-query";
import { useStore } from "zustand";
import { agentPageHash, chatHash, MAIN_CONVERSATION, newChatInBar, settingsHash, threadHeader } from "../../state.js";
import { MEDIA, useMediaQuery } from "../../lib/media.ts";
import { useApp, useConv, useTab } from "../../store/hooks.ts";
import { projectsQuery } from "../../store/projects.ts";
import { app } from "../../store/app.ts";
import { backToMain, type ChatRoute, goBack, showTab, useRoute } from "../../store/route.ts";
import { sheetStore } from "../agents/sheet.ts";
import { useMainName } from "../agents/main.ts";
import { SECTION_NAMES, usePluginLabel, useSettingsAt } from "../settings/where.ts";
import { chatSummary, summaryInputs } from "../../store/unread.ts";
import { BELL_ICON, lastReply, markAgentUnread, MORE_ICON, PIN_ICON, TRASH_ICON } from "../agents/agents.ts";
import { closeMenu, MenuRow, MenuSeparator, openMenu, type Rect } from "../common/Menu.tsx";
import { drawerEls, toggleSidebar } from "./drawer.tsx";
import { type Chat, chatName, confirmDelete, patchChat } from "./chats.ts";
import { goToProject } from "../projects/data.ts";
import { useShownSession } from "../projects/Bar.tsx";
import { openChanges } from "../../store/changes.ts";
import { newChat } from "../../store/chat.ts";
import { CHANGES_ICON } from "../changes/ChangesChip.tsx";

/*
 * The bar's sidebar pieces: the menu toggle, Back to chat, Back to Main, the thread's title and ⋯, the view's title and
 * the connection chip. App.tsx places them in <header class="bar"> among other regions' pieces.
 */

/** #sidebar-toggle: opens and closes the sidebar (a drawer on a phone, docked beside the chat on a wide screen). */
export function SidebarToggle() {
	const open = useApp((s) => s.prefs.sidebarOpen);
	return (
		<button
			type="button"
			id="sidebar-toggle"
			className="icon-button"
			aria-controls="sidebar"
			aria-expanded={open}
			aria-label="Menu"
			title="Today, Files, Artifacts, Memory, Usage, agents, devices, projects and Settings"
			ref={(el) => void (drawerEls.toggle = el)}
			onClick={toggleSidebar}
		>
			<svg className="icon" viewBox="0 0 20 20" width="20" height="20" aria-hidden="true"><path d="M5 4h10a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2ZM8 4v12" /></svg>
		</button>
	);
}

/**
 * #bar-new-chat: a new chat with Main from the phone's top bar, at its right end as the ChatGPT and Claude apps have it
 * (style.css shows it on a phone only; the docked sidebar has Main's + instead). Only where New chat exists: with
 * Settings → Experimental → Multiple chats per agent on, on the chat (state.js newChatInBar).
 */
export function BarNewChat() {
	const tab = useTab();
	const threads = useApp((s) => s.prefs.threadsOn);
	const kind = useConv((c) => c.focus.kind);
	const main = useMainName();
	if (!newChatInBar({ tab, threads, kind })) return null;
	return (
		<button type="button" id="bar-new-chat" className="icon-button bar-new-chat" aria-label={`New chat with ${main}`} title={`New chat with ${main}`} onClick={() => newChat()}>
			<svg className="icon" viewBox="0 0 20 20" width="20" height="20" aria-hidden="true"><path d="M10 4.5v11M4.5 10h11" /></svg>
		</button>
	);
}

/** #view-back: on a view in the chat's place, back to the chat (style.css shows it on those views). */
export function ViewBack() {
	return (
		<button
			type="button"
			id="view-back"
			className="icon-button view-back"
			aria-label="Back to chat"
			title="Back to chat"
			onClick={() => {
				showTab("agent");
				drawerEls.toggle?.focus();
			}}
		>
			<svg className="icon" viewBox="0 0 20 20" width="20" height="20" aria-hidden="true"><path d="M12.5 4.5L7 10l5.5 5.5" /></svg>
		</button>
	);
}

/**
 * #chat-back: on a thread, a coding session or an agent's chat, back to the main chat (on a phone: style.css; a computer's
 * docked sidebar has Main's row).
 */
export function ChatBack() {
	const tab = useTab();
	const kind = useConv((c) => c.focus.kind);
	const focusId = useConv((c) => c.focusId);
	const main = useMainName();
	if (tab !== "agent" || focusId === MAIN_CONVERSATION || kind === "main" || kind === "temp") return null;
	return (
		<button
			type="button"
			id="chat-back"
			className="icon-button chat-back"
			aria-label={`Back to ${main}`}
			title={`Back to ${main}`}
			onClick={() => {
				backToMain();
				drawerEls.toggle?.focus();
			}}
		>
			<svg className="icon" viewBox="0 0 20 20" width="20" height="20" aria-hidden="true"><path d="M12.5 4.5L7 10l5.5 5.5" /></svg>
		</button>
	);
}

/**
 * #chat-title: the name of the thread or coding session shown, first in its bare header (useBareHeader); the main chat,
 * an agent's and a temporary one say nothing.
 */
export function ChatTitle() {
	const bare = useBareHeader();
	const focus = useConv((c) => c.focus);
	const name = !bare ? "" : focus.kind === "session" ? focus.title || "Coding session" : chatName(focus);
	return (
		<p id="chat-title" className="chat-title" hidden={!bare}>
			{name}
		</p>
	);
}

/**
 * Whether the bar is a bare header, as Claude Code's mobile app has (state.js threadHeader): on a thread or a coding
 * session, Back, its name over a small line, and ⋯ for the rest; none of the main chat's bar. App.tsx sets
 * body[data-thread] from it, which style.css keys on.
 */
export function useBareHeader(): boolean {
	const tab = useTab();
	const threadsOn = useApp((s) => s.prefs.threadsOn);
	const focus = useConv((c) => c.focus);
	const focusId = useConv((c) => c.focusId);
	return tab === "agent" && focusId !== MAIN_CONVERSATION && threadHeader(focus, threadsOn, undefined).bare;
}

/**
 * #chat-more: the bare header's ⋯, with what the main chat's bar shows elsewhere. A coding session: Changes, Open PR,
 * Open project. A thread: its sidebar row's menu (Pin, Mark as unread, Delete; renaming stays in the row).
 */
export function ChatMore() {
	const bare = useBareHeader();
	const session = useShownSession();
	const chat = useConv((c) => (bare ? c.conversations?.find((each) => each.id === c.focusId) : undefined));
	if (!bare || (!chat && !session)) return null;
	return (
		<button
			type="button"
			id="chat-more"
			className="icon-button chat-more-bar"
			aria-label="Chat menu"
			aria-haspopup="menu"
			title={session ? "Changes, pull request, project" : "Pin, mark as unread, delete"}
			onClick={(event) => openChatMenu(chat, session, event.currentTarget.getBoundingClientRect())}
		>
			<svg className="icon" viewBox="0 0 20 20" width="20" height="20" aria-hidden="true"><path d={MORE_ICON} /></svg>
		</button>
	);
}

function openChatMenu(chat: Chat | undefined, session: ReturnType<typeof useShownSession>, at: Rect): void {
	const unread = chat !== undefined && lastReply(chat.id) !== undefined && !(chatSummary(chat.id, summaryInputs(app.getState()), chat).unread > 0);
	const pr = session?.session.pr;
	const prUrl = pr !== undefined && session?.project.repo ? `https://github.com/${session.project.repo}/pull/${pr}` : undefined;
	const act = (run: () => void) => () => {
		closeMenu();
		run();
	};
	openMenu(
		<>
			{/* Its label alone: counts beside it would widen the menu past the screen's edge on a phone. */}
			{session && <MenuRow icon={CHANGES_ICON} label="Changes" onClick={act(() => openChanges(session.session.conversationId))} />}
			{prUrl && <MenuRow icon={LINK_ICON} label={`Open PR #${pr}`} onClick={act(() => void window.open(prUrl, "_blank", "noopener,noreferrer"))} />}
			{session && <MenuRow icon={FOLDER_ICON} label={`Open ${session.project.name}`} onClick={act(() => goToProject(session.project.id))} />}
			{chat && (
				<>
					{session && <MenuSeparator />}
					<MenuRow icon={PIN_ICON} label={chat.pinned ? "Unpin" : "Pin"} onClick={act(() => void patchChat(chat.id, { pinned: !chat.pinned }, chat.pinned ? "Unpinned." : "Pinned."))} />
					{unread && <MenuRow icon={BELL_ICON} label="Mark as unread" onClick={act(() => void markAgentUnread({ id: chat.id }))} />}
					<MenuSeparator />
					<MenuRow icon={TRASH_ICON} label="Delete" className="danger" onClick={act(() => confirmDelete(chat))} />
				</>
			)}
		</>,
		at,
	);
}

const FOLDER_ICON = "M3 6a1.5 1.5 0 0 1 1.5-1.5h3.2l1.6 1.8h6.2A1.5 1.5 0 0 1 17 7.8v6.7a1.5 1.5 0 0 1-1.5 1.5h-11A1.5 1.5 0 0 1 3 14.5Z";
const LINK_ICON = "M8.5 11.5l3-3M7 9.5l-1.5 1.5a2.5 2.5 0 0 0 3.5 3.5L10.5 13M13 10.5l1.5-1.5A2.5 2.5 0 0 0 11 5.5L9.5 7";

const VIEW_TITLES: Partial<Record<string, string>> = { files: "Files", today: "Today", artifacts: "Artifacts", memory: "Memory", usage: "Usage" };

/**
 * #view-title: the view's name in the model picker's place (style.css keys it on body[data-tab]); on a project's page,
 * the project's name once it is listed; on Settings, "Settings" (a phone's section: its own name); on an agent's page,
 * its name. Settings and an agent's page put focus on it as they open.
 */
export function ViewTitle() {
	const tab = useTab();
	const shown = useApp((s) => (s.ui.tab === "project" ? s.ui.projectShown : undefined));
	const { data: project } = useQuery({ ...projectsQuery, select: (projects) => projects.list.find((p) => p.id === shown)?.name });
	return (
		<h1 id="view-title" className="view-title" tabIndex={-1}>
			{tab === "project" ? (project ?? "") : tab === "settings" ? <SettingsTitle /> : tab === "agent-page" ? <AgentTitle /> : (VIEW_TITLES[tab] ?? "")}
		</h1>
	);
}

/** Settings' title: "Settings", the section after it in the summary; on a phone a section's own name, beside its Back. */
function SettingsTitle() {
	const { section, plugin } = useSettingsAt();
	const label = usePluginLabel(section === "integration" ? plugin : undefined);
	const twoPanes = useMediaQuery(MEDIA.twoPanes);
	if (twoPanes || section === "general") return "Settings";
	return section === "integration" ? (label ?? SECTION_NAMES.connectors) : SECTION_NAMES[section];
}

/** The agent whose page is shown: its name (as saved, while it is edited), or New agent. */
function useAgentPage(): { name: string; conversationId?: number; route?: Extract<ChatRoute, { kind: "agent-page" }> } {
	const { chat } = useRoute();
	const id = chat.kind === "agent-page" ? chat.id : undefined;
	const record = useStore(sheetStore, (s) => (id !== undefined && s.sheet?.id === id ? s.sheet.record : undefined));
	const row = useConv((c) => (id === undefined ? undefined : c.summaries.find((r) => r.agent?.id === id)));
	const main = useMainName();
	if (chat.kind !== "agent-page") return { name: "" };
	if (chat.new) return { name: chat.from ? `New agent from ${main}` : "New agent", route: chat };
	// Main's own page: its name as it is now (another device may rename it while it shows).
	if (chat.main) return { name: main, conversationId: MAIN_CONVERSATION, route: chat };
	return { name: record?.name ?? row?.agent?.name ?? "Agent", conversationId: record?.conversationId ?? row?.id, route: chat };
}

function AgentTitle() {
	return useAgentPage().name;
}

/**
 * #page-back: a page's Back, a step up from where it is: a built-in connector's page to Connectors (on every screen), a
 * phone's Settings section to General, and on a phone an agent's edit to its settings, and its settings or the New
 * agent form back where they were opened from (a computer has the sidebar beside them).
 */
export function PageBack() {
	const tab = useTab();
	const { chat } = useRoute();
	const twoPanes = useMediaQuery(MEDIA.twoPanes);
	const wide = useMediaQuery(MEDIA.wide);
	const agent = useAgentPage();
	let label: string | undefined;
	let back = () => {};
	if (tab === "settings" && chat.kind === "settings") {
		if (chat.section === "integration") {
			label = "Back to Connectors";
			back = () => goBack(settingsHash("connectors"));
		} else if (!twoPanes && chat.section !== "general") {
			label = "Back to Settings";
			back = () => goBack(settingsHash("general"));
		}
	} else if (tab === "agent-page" && chat.kind === "agent-page" && !wide) {
		if (chat.edit) {
			label = `Back to ${agent.name}`;
			back = () => goBack(agentPageHash({ id: chat.id }));
		} else {
			label = "Back";
			back = () => goBack(agent.conversationId !== undefined ? chatHash(agent.conversationId) : "", () => true);
		}
	}
	if (!label) return null;
	return (
		<button type="button" id="page-back" className="icon-button page-back" aria-label={label} title={label} onClick={back}>
			<svg className="icon" viewBox="0 0 20 20" width="20" height="20" aria-hidden="true"><path d="M12.5 4.5L7 10l5.5 5.5" /></svg>
		</button>
	);
}

/** #connection: only while this page is off the line, counting what waits to go. The machines are under Devices. */
export function ConnectionChip() {
	const connected = useApp((s) => s.session.connected);
	const unsent = useApp((s) => s.session.unsent);
	return (
		<span id="connection" className="chip" role="status" hidden={connected}>
			<span className="dot" aria-hidden="true"></span>
			<span id="connection-label">{unsent ? `Connecting · ${unsent} unsent` : "Connecting"}</span>
		</span>
	);
}
