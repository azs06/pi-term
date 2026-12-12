import { useQuery } from "@tanstack/react-query";
import { memo, useEffect, useRef, useState } from "react";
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
import { CHEVRON_DOWN_ICON, CLOSE_ICON, SEARCH_ICON, USAGE_ICON } from "../common/icons.ts";
import { useScrollEdges } from "../common/scrollEdges.ts";
import { ArtifactsCount, galleryQuery } from "../pages/ArtifactsPage.tsx";
import { BackgroundRuns } from "../pages/BackgroundRuns.tsx";
import { ProjectsSection } from "../projects/ProjectsSection.tsx";
import { Threads } from "./ChatList.tsx";
import { chatName } from "./chats.ts";
import { Devices } from "./Devices.tsx";
import { DrawerSwipe, drawerEls, PANEL_ICON, useDrawer } from "./drawer.tsx";
import { MainRow } from "./MainRow.tsx";
import { SidebarSearch } from "./SidebarSearch.tsx";
import { ThemeToggle } from "./ThemeToggle.tsx";

export function Sidebar() {
	const open = useApp((s) => s.prefs.sidebarOpen);
	const wide = useMediaQuery(MEDIA.wide);
	// A drawer, opening, takes focus; on a wide screen the sidebar stays docked (expanded or collapsed to its icon rail).
	const drawer = open && !wide;
	const rail = wide && !open;
	useDrawer(drawer);
	const [search, setSearch] = useState<string>();
	const searchButton = useRef<HTMLButtonElement>(null);
	const query = search?.trim();
	useEffect(() => {
		if (!open) setSearch(undefined);
	}, [open]);
	const finishSearch = () => {
		setSearch(undefined);
		searchButton.current?.focus({ preventScroll: true });
	};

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
				onKeyDown={(event) => {
					if (event.key === "Escape" && search !== undefined && !event.nativeEvent.isComposing && !event.defaultPrevented) {
						event.preventDefault();
						event.stopPropagation();
						finishSearch();
					}
				}}
				ref={(el) => void (drawerEls.aside = el)}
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
					) : search !== undefined ? (
						<input type="text" role="searchbox" className="chat-search" aria-label="Search sidebar" placeholder="Search…" autoFocus autoComplete="off" value={search} onChange={(event) => setSearch(event.target.value)} />
					) : (
						<span className="sidebar-title">
							<BrandMark />
							<span>PiTerm</span>
						</span>
					)}
					{!rail && (
						<button type="button" ref={searchButton} className="icon-button sidebar-search" aria-label={search === undefined ? "Search sidebar" : "Close search"} title={search === undefined ? "Search sidebar" : "Close search"} onClick={() => search === undefined ? setSearch("") : finishSearch()}>
							<Icon path={search === undefined ? SEARCH_ICON : CLOSE_ICON} />
						</button>
					)}
					<button
						type="button"
						hidden={!wide && search !== undefined}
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
				{query && open && <SidebarSearch query={query} done={finishSearch} />}
				<SidebarLists hidden={!!query && open} />
				<div className="sidebar-foot">
					<Devices />
					<div className="sidebar-foot-actions">
						<ThemeToggle />
						<SettingsRow />
					</div>
				</div>
			</aside>
			<WindowTitle />
			<DrawerSwipe />
		</>
	);
}

/** Picked again while it shows, it goes to General */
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
const SidebarLists = memo(function SidebarLists({ hidden }: { hidden: boolean }) {
	// Scrolled, rows pass under the brand's header and over the footer: their edges fade there (style.css).
	const scroll = useRef<HTMLDivElement>(null);
	useScrollEdges(scroll, !hidden);
	return (
		<div className="sidebar-scroll" hidden={hidden} ref={scroll}>
			<Views />
			<div className="sidebar-rail-rule" aria-hidden="true"></div>
			<Agents />
			<BackgroundRuns />
			<div className="sidebar-rail-rule" aria-hidden="true"></div>
			<ProjectsSection />
		</div>
	);
});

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
				<NewAgentButton />
			</div>
			<div id="agent-list" className="agent-list" hidden={!agentsOpen && !rail}>
				<MainRow />
				<Threads />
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

const viewKeys = ["today", "files", "artifacts", "memory", "usage"] as const;

function Views() {
	useEffect(() => {
		const shortcut = (event: KeyboardEvent) => {
			if (!event.altKey || !event.shiftKey || event.ctrlKey || event.metaKey || event.repeat || event.isComposing || event.defaultPrevented) return;
			if (!/^Digit[1-5]$/.test(event.code) || document.querySelector('dialog[open], [popover="auto"]:popover-open')) return;
			if (event.target instanceof Element && event.target.closest("input, textarea, select, [contenteditable]")) return;
			const name = viewKeys[Number(event.code.slice(-1)) - 1];
			if (!name) return;
			event.preventDefault();
			closeDrawer();
			showTab(name);
		};
		window.addEventListener("keydown", shortcut);
		return () => window.removeEventListener("keydown", shortcut);
	}, []);
	const tab = useTab();
	const { data: activity } = useQuery(activityQuery);
	const { data: artifacts = [] } = useQuery(galleryQuery);
	const attentionCount = activity?.attention.length ?? 0;
	const artifactsCount = artifacts.length;
	const row = (name: Exclude<Tab, "agent" | "project" | "settings" | "agent-page">, label: string, sub?: string) => ({
		id: `nav-${name}`,
		"aria-current": tab === name ? ("page" as const) : undefined,
		"aria-label": sub ? `${label} (${sub})` : label,
		"aria-keyshortcuts": `Alt+Shift+${viewKeys.indexOf(name) + 1}`,
		"data-tip": sub ? `${label} · ${sub}` : label,
		"data-tip-sub": `Alt+Shift+${viewKeys.indexOf(name) + 1}`,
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
				<TodayCount />
			</button>
			<button type="button" className="nav-row view-pill" {...row("files", "Files")}>
				<svg className="icon" viewBox="0 0 20 20" width="20" height="20" aria-hidden="true"><path d="M5.5 3.5h6l3.5 3.5v8.5a1.5 1.5 0 0 1-1.5 1.5h-8A1.5 1.5 0 0 1 4 15.5V5a1.5 1.5 0 0 1 1.5-1.5ZM11 3.5V7h3.5M7 10.5h6M7 13.5h4" /></svg>
			</button>
			<button type="button" className="nav-row view-pill" {...row("artifacts", "Artifacts", artifactsCount ? String(artifactsCount) : undefined)}>
				<svg className="icon" viewBox="0 0 20 20" width="20" height="20" aria-hidden="true"><path d="M4.5 4.5h4v4h-4zM11.5 4.5h4v4h-4zM4.5 11.5h4v4h-4zM11.5 11.5h4v4h-4z" /></svg>
				<ArtifactsCount />
			</button>
			<button type="button" className="nav-row view-pill" {...row("memory", "Memory")}>
				<svg className="icon" viewBox="0 0 20 20" width="20" height="20" aria-hidden="true"><path d="M10 4.5C9.8 3.4 8.8 2.8 7.7 3C6.6 3.1 5.8 4 5.8 5C4.5 5.2 3.6 6.3 3.8 7.6C3 8.3 2.8 9.7 3.5 10.7C2.9 11.9 3.4 13.4 4.6 13.8C4.8 15.2 6.1 16.2 7.5 16C8.5 16.8 10 16.5 10 15.2ZM10 4.5C10.2 3.4 11.2 2.8 12.3 3C13.4 3.1 14.2 4 14.2 5C15.5 5.2 16.4 6.3 16.2 7.6C17 8.3 17.2 9.7 16.5 10.7C17.1 11.9 16.6 13.4 15.4 13.8C15.2 15.2 13.9 16.2 12.5 16C11.5 16.8 10 16.5 10 15.2" /></svg>
			</button>
			<button type="button" className="nav-row view-pill" {...row("usage", "Usage")}>
				<Icon path={USAGE_ICON} />
			</button>
		</nav>
	);
}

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

