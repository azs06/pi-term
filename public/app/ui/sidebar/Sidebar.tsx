import { useQuery } from "@tanstack/react-query";
import { memo, useCallback, useEffect, useRef, useState } from "react";
import { MAIN_CONVERSATION } from "../../state.js";
import { MEDIA, useMediaQuery } from "../../lib/media.ts";
import { activityQuery } from "../../store/activity.ts";
import { useApp, useConv, useShallow, useTab } from "../../store/hooks.ts";
import { closeDrawer, setAgentsOpen, setSidebar } from "../../store/persist.ts";
import { refreshSideLists } from "../../store/queries.ts";
import { goTo, showTab } from "../../store/route.ts";
import type { Tab } from "../../store/types.ts";
import { AgentRows, NewAgentButton } from "../agents/AgentRows.tsx";
import { BrandMark, Icon } from "../common/Icon.tsx";
import { CHEVRON_DOWN_ICON, CLOSE_ICON } from "../common/icons.ts";
import { useScrollEdges } from "../common/scrollEdges.ts";
import { ArtifactsCount, galleryQuery } from "../pages/ArtifactsPage.tsx";
import { BackgroundRuns } from "../pages/BackgroundRuns.tsx";
import { ProjectsSection } from "../projects/ProjectsSection.tsx";
import { Threads } from "./ChatList.tsx";
import { chatName } from "./chats.ts";
import { Devices } from "./Devices.tsx";
import { DrawerSwipe, drawerEls, PANEL_ICON, useDrawer } from "./drawer.tsx";
import { MainRow } from "./MainRow.tsx";
import { ThemeToggle } from "./ThemeToggle.tsx";

type RailTip = { label: string; sub?: string; top: number };

/**
 * The backdrop and the sidebar (#sidebar): Views (horizontal pill switcher, vertical icons in the rail), Agents (Main's
 * row, its threads and dedicated agents), Background runs, Projects, and a pinned footer with Machines (Devices.tsx),
 * Theme toggle (ThemeToggle.tsx) + Settings.
 * On a wide screen, collapsing shrinks it to a 56px icon rail; on a phone it slides away as a drawer.
 */
export function Sidebar() {
	const open = useApp((s) => s.prefs.sidebarOpen);
	const wide = useMediaQuery(MEDIA.wide);
	// A drawer, opening, takes focus; on a wide screen the sidebar stays docked (expanded or collapsed to its icon rail).
	const drawer = open && !wide;
	const rail = wide && !open;
	useDrawer(drawer);

	const [tip, setTip] = useState<RailTip>();
	const clearTip = useCallback(() => setTip(undefined), []);
	const showTipFrom = useCallback(
		(target: EventTarget | null) => {
			if (!rail || !(target instanceof Element)) return;
			const host = target.closest<HTMLElement>("[data-tip]");
			const label = host?.dataset.tip?.trim();
			if (!host || !label) {
				setTip(undefined);
				return;
			}
			const rect = host.getBoundingClientRect();
			setTip({ label, sub: host.dataset.tipSub || undefined, top: rect.top + rect.height / 2 });
		},
		[rail],
	);
	useEffect(() => {
		if (!rail) setTip(undefined);
	}, [rail]);

	const expandRail = () => {
		setSidebar(true);
		refreshSideLists();
		requestAnimationFrame(() => drawerEls.close?.focus({ preventScroll: true }));
	};

	return (
		<>
			{/* Shown by the stylesheet, from body[data-sidebar], in step with the drawer. */}
			<div id="sidebar-backdrop" className="sidebar-backdrop" ref={(el) => void (drawerEls.backdrop = el)} onClick={closeDrawer}></div>
			{/* Shut on a phone, it is inert; on a wide screen the collapsed icon rail remains live and interactive. */}
			<aside
				id="sidebar"
				className="sidebar surface-nav"
				aria-label="Sidebar"
				data-rail={rail ? "" : undefined}
				inert={!open && !wide}
				ref={(el) => void (drawerEls.aside = el)}
				onPointerOver={(event) => showTipFrom(event.target)}
				onPointerLeave={clearTip}
				onFocus={(event) => showTipFrom(event.target)}
				onBlur={clearTip}
				onClick={clearTip}
				onScrollCapture={clearTip}
			>
				<div className="sidebar-head">
					{rail ? (
						<button
							type="button"
							id="sidebar-expand"
							className="sidebar-brand-expand"
							aria-label="Expand sidebar"
							aria-controls="sidebar"
							aria-expanded={false}
							title="Expand sidebar"
							data-tip="Expand sidebar"
							ref={(el) => void (drawerEls.expand = el)}
							onClick={expandRail}
						>
							<BrandMark />
							<Icon path={PANEL_ICON} size={18} className="icon sidebar-expand-icon" />
						</button>
					) : (
						<span className="sidebar-title">
							<BrandMark />
							<span>PiTerm</span>
						</span>
					)}
					{/* A drawer's close (×); docked open beside the chat, the panel button that collapses it to its icon rail. */}
					<button
						type="button"
						id="sidebar-close"
						className="icon-button"
						aria-label={wide ? "Collapse sidebar" : "Close menu"}
						aria-controls="sidebar"
						title={wide ? "Collapse sidebar" : "Close"}
						ref={(el) => void (drawerEls.close = el)}
						onClick={() => setSidebar(false)}
					>
						<Icon path={wide ? PANEL_ICON : CLOSE_ICON} size={20} />
					</button>
				</div>
				<SidebarLists />
				<div className="sidebar-foot">
					<Devices />
					<div className="sidebar-foot-actions">
						<ThemeToggle />
						<SettingsRow />
					</div>
				</div>
			</aside>
			{rail && tip && (
				<span className="rail-tooltip" role="tooltip" style={{ top: `${Math.round(tip.top)}px` }}>
					<span>{tip.label}</span>
					{tip.sub && <span className="rail-tooltip-sub">{tip.sub}</span>}
				</span>
			)}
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
			className="nav-row sidebar-settings-btn"
			aria-current={shown ? "page" : undefined}
			aria-label="Settings"
			title="Settings"
			data-tip="Settings"
			onClick={() => {
				closeDrawer();
				goTo("#settings");
			}}
		>
			<svg className="icon" viewBox="0 0 20 20" width="20" height="20" aria-hidden="true"><path d="M4 6h12M4 14h12M7.5 4v4M12.5 12v4" /></svg>
			<span className="sidebar-settings-label">Settings</span>
		</button>
	);
}

/** The sidebar's lists, each kept by its own part of the store: opening and closing it draws none of them again. */
const SidebarLists = memo(function SidebarLists() {
	// Scrolled, rows pass under the brand's header and over the footer: their edges fade there (style.css).
	const scroll = useRef<HTMLDivElement>(null);
	useScrollEdges(scroll, true);
	return (
		<div className="sidebar-scroll" ref={scroll}>
			<Views />
			<div className="sidebar-rail-rule" aria-hidden="true"></div>
			{/*
				Agents (docs/threads.md §17): one row per agent, as a messenger lists conversations. Main is the first, and
				the user's dedicated agents follow it. With Settings → Experimental → Multiple chats per agent on, Main's row opens onto its
				threads (Main.dc.html's option A).
			*/}
			<Agents />
			<BackgroundRuns />
			<div className="sidebar-rail-rule" aria-hidden="true"></div>
			<ProjectsSection />
		</div>
	);
});

/** #agents: folded or not (kept on this device), Main's row, its threads with the thread UI on, then the agents'. */
function Agents() {
	const wide = useMediaQuery(MEDIA.wide);
	const { agentsOpen, threadsOn, sidebarOpen } = useApp(useShallow((s) => ({ agentsOpen: s.prefs.agentsOpen, threadsOn: s.prefs.threadsOn, sidebarOpen: s.prefs.sidebarOpen })));
	const rail = wide && !sidebarOpen;
	return (
		<section id="agents" className={threadsOn ? "sidebar-section agents threads-on" : "sidebar-section agents"} aria-labelledby="agents-toggle">
			<div className="agents-head">
				<button type="button" id="agents-toggle" className="nav-row agents-toggle" aria-expanded={agentsOpen} aria-controls="agent-list" onClick={() => setAgentsOpen(!agentsOpen)}>
					<svg className="icon" viewBox="0 0 20 20" width="20" height="20" aria-hidden="true"><path d="M7 9.5a2.75 2.75 0 1 0 0-5.5 2.75 2.75 0 0 0 0 5.5ZM2.5 16c0-2.6 2-4.5 4.5-4.5s4.5 1.9 4.5 4.5M14 10.5a2.25 2.25 0 1 0 0-4.5 2.25 2.25 0 0 0 0 4.5ZM12.6 12.4c.4-.2.9-.3 1.4-.3 2 0 3.5 1.6 3.5 3.9" /></svg><span>Agents</span>
					<Icon path={CHEVRON_DOWN_ICON} size={16} className="icon agents-chevron" />
				</button>
				{/* Dedicated agents: New agent, a compact + beside the heading (stays visible in the collapsed rail too). */}
				<NewAgentButton />
			</div>
			<div id="agent-list" className="agent-list" hidden={!agentsOpen && !rail}>
				<MainRow />
				{/* Experimental: Main's threads, under its row (docs/threads.md §5). */}
				<Threads />
				{/* Dedicated agents: the user's agents, pinned first, then the most recently active. */}
				<AgentRows />
			</div>
		</section>
	);
}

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

/**
 * Views: a compact horizontal pill switcher when expanded (only the active view expands its label pill, preventing
 * double-selection while chatting with an agent), morphing cleanly into a vertical icon stack in the 56px rail.
 */
function Views() {
	const tab = useTab();
	const { data: activity } = useQuery(activityQuery);
	const { data: artifacts = [] } = useQuery(galleryQuery);
	const attentionCount = activity?.attention.length ?? 0;
	const artifactsCount = artifacts.length;
	const row = (name: Exclude<Tab, "agent" | "project" | "settings" | "agent-page">, label: string, sub?: string) => ({
		id: `nav-${name}`,
		"aria-current": tab === name ? ("page" as const) : undefined,
		"aria-label": sub ? `${label} (${sub})` : label,
		title: sub ? `${label} · ${sub}` : label,
		"data-tip": label,
		"data-tip-sub": sub,
		// Picking a view closes the drawer on a phone; a docked sidebar stays.
		onClick: () => {
			closeDrawer();
			showTab(name);
		},
	});
	return (
		<nav className="sidebar-nav" aria-label="Views">
			<button type="button" className="nav-row view-pill" {...row("today", "Today", attentionCount ? `${attentionCount} need${attentionCount === 1 ? "s" : ""} attention` : undefined)}>
				<svg className="icon" viewBox="0 0 20 20" width="20" height="20" aria-hidden="true"><path d="M4.5 5h11a1 1 0 0 1 1 1v9.5a1 1 0 0 1-1 1h-11a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1ZM3.5 8.5h13M7 3v3.5M13 3v3.5" /></svg>
				<span className="view-pill-label">Today</span>
				<TodayCount />
			</button>
			<button type="button" className="nav-row view-pill" {...row("files", "Files")}>
				<svg className="icon" viewBox="0 0 20 20" width="20" height="20" aria-hidden="true"><path d="M5.5 3.5h6l3.5 3.5v8.5a1.5 1.5 0 0 1-1.5 1.5h-8A1.5 1.5 0 0 1 4 15.5V5a1.5 1.5 0 0 1 1.5-1.5ZM11 3.5V7h3.5M7 10.5h6M7 13.5h4" /></svg>
				<span className="view-pill-label">Files</span>
			</button>
			<button type="button" className="nav-row view-pill" {...row("artifacts", "Artifacts", artifactsCount ? String(artifactsCount) : undefined)}>
				<svg className="icon" viewBox="0 0 20 20" width="20" height="20" aria-hidden="true"><path d="M4.5 4.5h4v4h-4zM11.5 4.5h4v4h-4zM4.5 11.5h4v4h-4zM11.5 11.5h4v4h-4z" /></svg>
				<span className="view-pill-label">Artifacts</span>
				<ArtifactsCount />
			</button>
			<button type="button" className="nav-row view-pill" {...row("memory", "Memory")}>
				<svg className="icon" viewBox="0 0 20 20" width="20" height="20" aria-hidden="true"><path d="M10 4.5C9.8 3.4 8.8 2.8 7.7 3C6.6 3.1 5.8 4 5.8 5C4.5 5.2 3.6 6.3 3.8 7.6C3 8.3 2.8 9.7 3.5 10.7C2.9 11.9 3.4 13.4 4.6 13.8C4.8 15.2 6.1 16.2 7.5 16C8.5 16.8 10 16.5 10 15.2ZM10 4.5C10.2 3.4 11.2 2.8 12.3 3C13.4 3.1 14.2 4 14.2 5C15.5 5.2 16.4 6.3 16.2 7.6C17 8.3 17.2 9.7 16.5 10.7C17.1 11.9 16.6 13.4 15.4 13.8C15.2 15.2 13.9 16.2 12.5 16C11.5 16.8 10 16.5 10 15.2" /></svg>
				<span className="view-pill-label">Memory</span>
			</button>
			<button type="button" className="nav-row view-pill" {...row("usage", "Usage")}>
				<svg className="icon" viewBox="0 0 20 20" width="20" height="20" aria-hidden="true"><path d="M4.5 16V10M10 16V4.5M15.5 16V7.5M3 16h14" /></svg>
				<span className="view-pill-label">Usage</span>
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

