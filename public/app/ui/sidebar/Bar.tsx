import { useQuery } from "@tanstack/react-query";
import { MAIN_CONVERSATION } from "../../state.js";
import { useApp, useConv, useTab } from "../../store/hooks.ts";
import { projectsQuery } from "../../store/projects.ts";
import { backToMain, showTab } from "../../store/route.ts";
import { drawerEls, toggleSidebar } from "./drawer.tsx";
import { chatName } from "./chats.ts";

/*
 * The bar's sidebar pieces: the menu toggle, Back to chat, Back to Main, the thread's title, the view's title and the
 * connection chip. App.tsx places them in <header class="bar"> among other regions' pieces.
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
	if (tab !== "agent" || focusId === MAIN_CONVERSATION || kind === "main" || kind === "temp") return null;
	return (
		<button
			type="button"
			id="chat-back"
			className="icon-button chat-back"
			aria-label="Back to Main"
			title="Back to Main"
			onClick={() => {
				backToMain();
				drawerEls.toggle?.focus();
			}}
		>
			<svg className="icon" viewBox="0 0 20 20" width="20" height="20" aria-hidden="true"><path d="M12.5 4.5L7 10l5.5 5.5" /></svg>
		</button>
	);
}

/** #chat-title: the thread shown (experimental), after the model; the main chat, an agent's and a temporary one say nothing. */
export function ChatTitle() {
	const tab = useTab();
	const threadsOn = useApp((s) => s.prefs.threadsOn);
	const focus = useConv((c) => c.focus);
	const focusId = useConv((c) => c.focusId);
	const thread = threadsOn && tab === "agent" && focus.kind === "thread" && focusId !== MAIN_CONVERSATION;
	return (
		<p id="chat-title" className="chat-title" hidden={!thread}>
			{thread ? chatName(focus) : ""}
		</p>
	);
}

const VIEW_TITLES: Partial<Record<string, string>> = { files: "Files", today: "Today", artifacts: "Artifacts", memory: "Memory", usage: "Usage" };

/**
 * #view-title: the view's name in the model picker's place (style.css keys it on body[data-tab]); on a project's page,
 * the project's name once it is listed.
 */
export function ViewTitle() {
	const tab = useTab();
	const shown = useApp((s) => (s.ui.tab === "project" ? s.ui.projectShown : undefined));
	const { data: project } = useQuery({ ...projectsQuery, select: (projects) => projects.list.find((p) => p.id === shown)?.name });
	return (
		<h1 id="view-title" className="view-title">
			{tab === "project" ? (project ?? "") : (VIEW_TITLES[tab] ?? "")}
		</h1>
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
