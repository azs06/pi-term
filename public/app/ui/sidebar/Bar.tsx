import { useQuery } from "@tanstack/react-query";
import { useEffect, useLayoutEffect, useRef } from "react";
import { useStore } from "zustand";
import { createStore } from "zustand/vanilla";
import { chatHash, MAIN_CONVERSATION, newChatInBar, settingsHash, threadHeader } from "../../state.js";
import { MEDIA, useMediaQuery } from "../../lib/media.ts";
import { useApp, useConv, useTab } from "../../store/hooks.ts";
import { projectsQuery } from "../../store/projects.ts";
import { app } from "../../store/app.ts";
import { backToMain, type ChatRoute, goBack, useRoute } from "../../store/route.ts";
import { sheetStore } from "../agents/sheet.ts";
import { useMainName } from "../agents/main.ts";
import { SECTION_NAMES, usePluginLabel, useSettingsAt } from "../settings/where.ts";
import { chatSummary, summaryInputs } from "../../store/unread.ts";
import { BELL_ICON, lastReply, markAgentUnread, MORE_ICON, PENCIL_ICON, PIN_ICON, TRASH_ICON } from "../agents/agents.ts";
import { closeMenu, MenuRow, MenuSeparator, openMenu, type Rect } from "../common/Menu.tsx";
import { Icon, projectIcon } from "../common/Icon.tsx";
import { ARTIFACTS_ICON, BACK_ICON, LINK_ICON, PLUS_ICON } from "../common/icons.ts";
import { drawerEls, PANEL_ICON, toggleSidebar } from "./drawer.tsx";
import { type Chat, chatName, confirmDelete, patchChat } from "./chats.ts";
import { goToProject } from "../projects/data.ts";
import { useShownSession } from "../projects/Bar.tsx";
import { openChanges } from "../../store/changes.ts";
import { newChat } from "../../store/chat.ts";
import { CHANGES_ICON } from "../changes/ChangesChip.tsx";
import { PublishedList, publishedQuery } from "../changes/PublishedChip.tsx";
import { hasPreview } from "../changes/published.ts";
import { refreshSessionLists } from "../../store/queries.ts";

/*
 * The bar's sidebar pieces: the menu toggle, Back to Main, the thread's title and ⋯, the view's title and
 * the connection chip. App.tsx places them in <header class="bar"> among other regions' pieces.
 */

/**
 * #sidebar-toggle: opens and closes the sidebar (a drawer on a phone, docked beside the chat on a wide screen). Docked
 * open, the sidebar's own head has the button instead (style.css hides this one).
 */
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
			title="Today, Files, Artifacts, Memory, Usage, agents, machines, projects and Settings"
			ref={(el) => void (drawerEls.toggle = el)}
			onClick={toggleSidebar}
		>
			<Icon path={PANEL_ICON} size={20} />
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
			<Icon path={PLUS_ICON} size={20} />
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
			<Icon path={BACK_ICON} size={20} />
		</button>
	);
}

/** The chat whose name is being edited in the bar (⋯ → Rename on a coding session), if one is. */
const renaming = createStore<{ id?: number }>(() => ({}));

/** ⋯ → Rename on a coding session: its name in the bar becomes a field. */
export function startRename(id: number): void {
	renaming.setState({ id });
}

/**
 * #chat-title: the name of the thread or coding session shown, first in its bare header (useBareHeader); the main chat,
 * an agent's and a temporary one say nothing. ⋯ → Rename on a coding session makes it a field in place.
 */
export function ChatTitle() {
	const bare = useBareHeader();
	const focus = useConv((c) => c.focus);
	const focusId = useConv((c) => c.focusId);
	const asked = useStore(renaming, (s) => s.id);
	const editing = asked === focusId && bare && focus.kind === "session";
	// Another chat shown: a rename asked for the one before is over (its field saved what was typed as it went).
	useEffect(() => {
		if (asked !== undefined && asked !== focusId) renaming.setState({ id: undefined });
	}, [asked, focusId]);
	const name = !bare ? "" : focus.kind === "session" ? focus.title || "Coding session" : chatName(focus);
	return (
		<p id="chat-title" className="chat-title" hidden={!bare}>
			{editing ? <TitleField id={focusId} title={focus.title} /> : name}
		</p>
	);
}

/**
 * The session's name as a field: Enter or leaving it saves, Escape keeps the old name (as a thread's row renames). Gone
 * without either (another chat opened, Back): what was typed is saved, as leaving the field would have, since a field
 * taken away by a navigation gets no blur.
 */
function TitleField({ id, title }: { id: number; title: string }) {
	const input = useRef<HTMLInputElement>(null);
	const done = useRef(false);
	/** What is typed, kept as it changes: the input may be gone by the time the field's cleanup runs. */
	const draft = useRef(title);
	const finish = (save: boolean) => {
		if (done.current) return;
		done.current = true;
		const next = draft.current.trim();
		if (renaming.getState().id === id) renaming.setState({ id: undefined });
		if (save && next && next !== title) void renameSession(id, next);
	};
	const finishRef = useRef(finish);
	finishRef.current = finish;
	useLayoutEffect(() => {
		input.current?.focus();
		input.current?.select();
		return () => finishRef.current(true);
	}, []);
	return (
		<input
			ref={input}
			type="text"
			className="chat-title-field"
			defaultValue={title}
			maxLength={120}
			placeholder="Coding session"
			aria-label="Session name"
			onChange={(event) => void (draft.current = event.currentTarget.value)}
			onKeyDown={(event) => {
				// Enter that picks a candidate in an input method (Japanese, Chinese…) isn't a save.
				if (event.nativeEvent.isComposing || event.keyCode === 229) return;
				if (event.key === "Enter") {
					event.preventDefault();
					finish(true);
				} else if (event.key === "Escape") {
					event.preventDefault();
					event.stopPropagation();
					finish(false);
				}
			}}
			onBlur={() => finish(true)}
		/>
	);
}

/** Rename a coding session: its bar at once, then the sidebar's and project page's lists of sessions, as the server has them. */
async function renameSession(id: number, title: string): Promise<void> {
	await patchChat(id, { title }, "Renamed.");
	refreshSessionLists();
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
 * Open project, Rename (in the bar). A thread: its sidebar row's menu (Pin, Mark as unread, Delete; renaming stays in the row).
 * Either, once it put something online: Artifacts from this chat, also those past their 24 hours on the strip or hidden.
 */
export function ChatMore() {
	const bare = useBareHeader();
	const session = useShownSession();
	const chat = useConv((c) => (bare ? c.conversations?.find((each) => each.id === c.focusId) : undefined));
	// A coding session renames by its conversation, so Rename is there also when its project isn't listed (removed since).
	const sessionId = useConv((c) => (bare && c.focus.kind === "session" ? c.focusId : undefined));
	const focusId = useConv((c) => c.focusId);
	const temp = useConv((c) => c.focus.kind === "temp");
	const { data: published } = useQuery({ ...publishedQuery(focusId), enabled: bare && !temp });
	const artifacts = bare && !temp && ((published?.items?.length ?? 0) > 0 || hasPreview(published)) ? focusId : undefined;
	if (!bare || (!chat && !session && sessionId === undefined)) return null;
	return (
		<button
			type="button"
			id="chat-more"
			className="icon-button chat-more-bar"
			aria-label="Chat menu"
			aria-haspopup="menu"
			title={session ? "Changes, pull request, project, rename" : sessionId !== undefined ? "Rename" : "Pin, mark as unread, delete"}
			onClick={(event) => openChatMenu(chat, session, event.currentTarget.getBoundingClientRect(), sessionId, artifacts)}
		>
			<Icon path={MORE_ICON} size={20} />
		</button>
	);
}

function openChatMenu(chat: Chat | undefined, session: ReturnType<typeof useShownSession>, at: Rect, sessionId?: number, artifacts?: number): void {
	const renameId = session?.session.conversationId ?? sessionId;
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
			{/* In this menu's place: the list replaces it (one menu at a time). */}
			{artifacts !== undefined && <MenuRow icon={ARTIFACTS_ICON} label="Artifacts from this chat" onClick={() => openMenu(<PublishedList conversationId={artifacts} mode="all" />, at)} />}
			{session && <MenuRow icon={projectIcon(session.project)} label={`Open ${session.project.name}`} onClick={act(() => goToProject(session.project.id))} />}
			{renameId !== undefined && <MenuRow icon={PENCIL_ICON} label="Rename" onClick={act(() => startRename(renameId))} />}
			{chat && (
				<>
					{(session || artifacts !== undefined) && <MenuSeparator />}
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
 * phone's Settings section to General, and on a phone an agent's page or the New agent form back where they were opened
 * from (a computer has the sidebar beside them).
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
		label = "Back";
		back = () => goBack(agent.conversationId !== undefined ? chatHash(agent.conversationId) : "", () => true);
	}
	if (!label) return null;
	return (
		<button type="button" id="page-back" className="icon-button page-back" aria-label={label} title={label} onClick={back}>
			<Icon path={BACK_ICON} size={20} />
		</button>
	);
}

/** #connection: only while this page is off the line, counting what waits to go. The machines are under Devices. */
export function ConnectionChip() {
	const connected = useApp((s) => s.session.connected);
	const unsent = useApp((s) => s.session.unsent);
	const removed = useApp((s) => s.session.removed);
	return (
		<span id="connection" className="chip" role="status" hidden={connected} title={removed ? "Removed from your devices in Settings on another device; connects again when you use this one" : undefined}>
			<span className="dot" aria-hidden="true"></span>
			<span id="connection-label">{removed ? "Removed" : unsent ? `Connecting · ${unsent} unsent` : "Connecting"}</span>
		</span>
	);
}
