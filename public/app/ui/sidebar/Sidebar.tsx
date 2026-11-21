import { useQuery } from "@tanstack/react-query";
import { memo, useEffect, useRef } from "react";
import { MAIN_CONVERSATION } from "../../state.js";
import { MEDIA, useMediaQuery } from "../../lib/media.ts";
import { activityQuery } from "../../store/activity.ts";
import { useApp, useConv, useShallow, useTab } from "../../store/hooks.ts";
import { closeDrawer, setAgentsOpen, setSidebar } from "../../store/persist.ts";
import { goTo, showTab } from "../../store/route.ts";
import type { Tab } from "../../store/types.ts";
import { AgentRows, NewAgentButton } from "../agents/AgentRows.tsx";
import { BrandMark } from "../common/Icon.tsx";
import { useScrollEdges } from "../common/scrollEdges.ts";
import { ArtifactsCount } from "../pages/ArtifactsPage.tsx";
import { BackgroundRuns } from "../pages/BackgroundRuns.tsx";
import { ProjectsSection } from "../projects/ProjectsSection.tsx";
import { Threads } from "./ChatList.tsx";
import { chatName } from "./chats.ts";
import { Devices } from "./Devices.tsx";
import { DrawerSwipe, drawerEls, PANEL_ICON, useDrawer } from "./drawer.tsx";
import { MainRow } from "./MainRow.tsx";

/**
 * The backdrop and the sidebar (#sidebar): Agents (Main's row and its threads; the agents' rows are the agents
 * region's), the views, the devices, the background runs (pages), the projects (projects) and Settings. Docked beside
 * the chat on a wide screen, a drawer over it on a phone.
 */
export function Sidebar() {
	const open = useApp((s) => s.prefs.sidebarOpen);
	const wide = useMediaQuery(MEDIA.wide);
	// A drawer, opening, takes focus; a docked panel sits beside the chat.
	const drawer = open && !wide;
	useDrawer(drawer);
	return (
		<>
			{/* Shown by the stylesheet, from body[data-sidebar], in step with the drawer. */}
			<div id="sidebar-backdrop" className="sidebar-backdrop" ref={(el) => void (drawerEls.backdrop = el)} onClick={closeDrawer}></div>
			{/* Shut, it is inert: neither focus nor a screen reader's cursor goes into what is off screen. */}
			<aside id="sidebar" className="sidebar" aria-label="Sidebar" inert={!open} ref={(el) => void (drawerEls.aside = el)}>
				<div className="sidebar-head">
					<span className="sidebar-title">
						<BrandMark />
						PiTerm
					</span>
					{/* A drawer's close (×); docked beside the chat, the panel button that shuts it (the bar's is hidden meanwhile). */}
					<button
						type="button"
						id="sidebar-close"
						className="icon-button"
						aria-label={wide ? "Close sidebar" : "Close menu"}
						aria-controls="sidebar"
						title={wide ? "Close sidebar" : "Close"}
						ref={(el) => void (drawerEls.close = el)}
						onClick={() => setSidebar(false)}
					>
						<svg className="icon" viewBox="0 0 20 20" width="20" height="20" aria-hidden="true"><path d={wide ? PANEL_ICON : "M5 5l10 10M15 5L5 15"} /></svg>
					</button>
				</div>
				<SidebarLists />
				<div className="sidebar-foot">
					<SettingsRow />
				</div>
			</aside>
			<WindowTitle />
			<DrawerSwipe />
		</>
	);
}

/**
 * #settings-open: Settings, a page in the chat's place (pushed, so Back returns), marked while it is on screen as a
 * view's row is. Picked again while it shows, it goes to General.
 */
function SettingsRow() {
	const shown = useTab() === "settings";
	return (
		<button
			type="button"
			id="settings-open"
			className="nav-row"
			aria-current={shown ? "page" : undefined}
			onClick={() => {
				closeDrawer();
				goTo("#settings");
			}}
		>
			<svg className="icon" viewBox="0 0 20 20" width="20" height="20" aria-hidden="true"><path d="M4 6h12M4 14h12M7.5 4v4M12.5 12v4" /></svg><span>Settings</span>
		</button>
	);
}

/** The sidebar's lists, each kept by its own part of the store: opening and closing it draws none of them again. */
const SidebarLists = memo(function SidebarLists() {
	// Scrolled, rows pass under the brand's header and over Settings: their edges fade there (style.css).
	const scroll = useRef<HTMLDivElement>(null);
	useScrollEdges(scroll, true);
	return (
		<div className="sidebar-scroll" ref={scroll}>
			{/*
				Agents (docs/threads.md §17): one row per agent, as a messenger lists conversations. Main is the first, and
				the user's dedicated agents follow it. With Settings → Experimental → Multiple chats per agent on, Main's row opens onto its
				threads (Main.dc.html's option A).
			*/}
			<Agents />
			<Views />
			<Devices />
			<BackgroundRuns />
			<ProjectsSection />
		</div>
	);
});

/** #agents: folded or not (kept on this device), Main's row, its threads with the thread UI on, then the agents'. */
function Agents() {
	const { agentsOpen, threadsOn } = useApp(useShallow((s) => ({ agentsOpen: s.prefs.agentsOpen, threadsOn: s.prefs.threadsOn })));
	return (
		<section id="agents" className={threadsOn ? "sidebar-section agents threads-on" : "sidebar-section agents"} aria-labelledby="agents-toggle">
			<div className="agents-head">
				<button type="button" id="agents-toggle" className="nav-row agents-toggle" aria-expanded={agentsOpen} aria-controls="agent-list" onClick={() => setAgentsOpen(!agentsOpen)}>
					<svg className="icon" viewBox="0 0 20 20" width="20" height="20" aria-hidden="true"><path d="M7 9.5a2.75 2.75 0 1 0 0-5.5 2.75 2.75 0 0 0 0 5.5ZM2.5 16c0-2.6 2-4.5 4.5-4.5s4.5 1.9 4.5 4.5M14 10.5a2.25 2.25 0 1 0 0-4.5 2.25 2.25 0 0 0 0 4.5ZM12.6 12.4c.4-.2.9-.3 1.4-.3 2 0 3.5 1.6 3.5 3.9" /></svg><span>Agents</span>
					<svg className="icon agents-chevron" viewBox="0 0 20 20" width="16" height="16" aria-hidden="true"><path d="M6 8l4 4 4-4" /></svg>
				</button>
				{/* Dedicated agents: New agent, a compact + beside the heading (as Slack's "Bots +"). */}
				<NewAgentButton />
			</div>
			<div id="agent-list" className="agent-list" hidden={!agentsOpen}>
				<MainRow />
				{/* Experimental: Main's threads, under its row (docs/threads.md §5). */}
				<Threads />
				{/* Dedicated agents: the user's agents, pinned first, then the most recently active. */}
				<AgentRows />
			</div>
		</section>
	);
}

/** Each view's row in the sidebar's list (the chat's is Main's row), marked while it is on screen. */
/**
 * Beside Today: how many things need the user (a PR's checks failing or changes asked for, a job that paused itself),
 * each PR or job once; none, nothing. A merge or a report never counts.
 */
function TodayCount() {
	const { data } = useQuery(activityQuery);
	const count = data?.attention.length ?? 0;
	return (
		<span id="today-count" className={count ? "nav-hint nav-attention" : "nav-hint"} aria-label={count ? `${count} need${count === 1 ? "s" : ""} attention` : undefined}>
			{count ? String(count) : ""}
		</span>
	);
}

function Views() {
	const tab = useTab();
	const row = (name: Exclude<Tab, "agent" | "project" | "settings" | "agent-page">) => ({
		id: `nav-${name}`,
		"aria-current": tab === name ? ("page" as const) : undefined,
		// Picking a view closes the drawer on a phone; a docked sidebar stays.
		onClick: () => {
			closeDrawer();
			showTab(name);
		},
	});
	return (
		<nav className="sidebar-nav" aria-label="Views">
			<button type="button" className="nav-row" {...row("today")}>
				<svg className="icon" viewBox="0 0 20 20" width="20" height="20" aria-hidden="true"><path d="M4.5 5h11a1 1 0 0 1 1 1v9.5a1 1 0 0 1-1 1h-11a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1ZM3.5 8.5h13M7 3v3.5M13 3v3.5" /></svg><span>Today</span><TodayCount />
			</button>
			<button type="button" className="nav-row" {...row("files")}>
				<svg className="icon" viewBox="0 0 20 20" width="20" height="20" aria-hidden="true"><path d="M4 3.5v11h5M4 8h5M10.5 6h5.5v4h-5.5zM10.5 12.5h5.5v4h-5.5z" /></svg><span>Files</span>
			</button>
			<button type="button" className="nav-row" {...row("artifacts")}>
				<svg className="icon" viewBox="0 0 20 20" width="20" height="20" aria-hidden="true"><path d="M4.5 4.5h4v4h-4zM11.5 4.5h4v4h-4zM4.5 11.5h4v4h-4zM11.5 11.5h4v4h-4z" /></svg><span>Artifacts</span><ArtifactsCount />
			</button>
			<button type="button" className="nav-row" {...row("memory")}>
				<svg className="icon" viewBox="0 0 20 20" width="20" height="20" aria-hidden="true"><path d="M10 5C10 3.6 8.9 2.8 7.8 3C6.6 3.1 5.8 4 5.8 5C4.4 5.1 3.4 6.3 3.6 7.6C2.7 8.3 2.5 9.8 3.2 10.8C2.6 12 3.1 13.6 4.4 14C4.6 15.5 6 16.6 7.5 16.3C8.4 17.2 10 16.9 10 15.5ZM10 5C10 3.6 11.1 2.8 12.2 3C13.4 3.1 14.2 4 14.2 5C15.6 5.1 16.6 6.3 16.4 7.6C17.3 8.3 17.5 9.8 16.8 10.8C17.4 12 16.9 13.6 15.6 14C15.4 15.5 14 16.6 12.5 16.3C11.6 17.2 10 16.9 10 15.5M5.8 5c0 .9.6 1.6 1.4 1.8M3.6 7.6c.5.5 1.1.8 1.8.8M3.2 10.8c.7.5 1.6.6 2.4.2M4.4 14c.3-.8 1-1.3 1.9-1.4M14.2 5c0 .9-.6 1.6-1.4 1.8M16.4 7.6c-.5.5-1.1.8-1.8.8M16.8 10.8c-.7.5-1.6.6-2.4.2M15.6 14c-.3-.8-1-1.3-1.9-1.4" /></svg><span>Memory</span>
			</button>
			<button type="button" className="nav-row" {...row("usage")}>
				<svg className="icon" viewBox="0 0 20 20" width="20" height="20" aria-hidden="true"><path d="M4 16V9M8.7 16V4.5M13.3 16v-5M18 16H3" /></svg><span>Usage</span>
			</button>
		</nav>
	);
}

/** The window's title names the chat on screen, as the bar does. */
function WindowTitle() {
	const tab = useTab();
	const threadsOn = useApp((s) => s.prefs.threadsOn);
	const focus = useConv((c) => c.focus);
	const focusId = useConv((c) => c.focusId);
	useEffect(() => {
		document.title =
			focus.kind === "temp"
				? tab === "agent"
					? "Temporary chat · PiTerm"
					: "PiTerm"
				: focus.kind === "agent"
					? `${focus.title || "Agent"} · PiTerm`
					: threadsOn && focusId !== MAIN_CONVERSATION
						? `${chatName(focus)} · PiTerm`
						: "PiTerm";
	}, [focus, focusId, tab, threadsOn]);
	return null;
}

