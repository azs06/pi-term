/*
 * The page: index.html's body as it was, each region's component in its place. Rendered into <body> itself, not a
 * wrapper, because style.css lays the page out with body's own children (body > .panels takes what is left of the
 * column). The body's attributes style.css keys on (data-tab, data-busy, data-mac, data-sidebar) are set here.
 */
import { useEffect } from "react";
import { MEDIA, useMediaQuery } from "../lib/media.ts";
import { useApp, useShallow } from "../store/hooks.ts";
import { AgentDeleteDialog } from "./agents/AgentDeleteDialog.tsx";
import { AgentSheet } from "./agents/AgentSheet.tsx";
import { BarAgent } from "./agents/BarAgent.tsx";
import { MenuHost } from "./common/Menu.tsx";
import { Toast } from "./common/Toast.tsx";
import { AddMenu } from "./composer/AddMenu.tsx";
import { Composer } from "./composer/Composer.tsx";
import { ModelPicker } from "./composer/ModelPicker.tsx";
import { TempBanner, TempEndDialog, TempToggle } from "./composer/Temp.tsx";
import { ArtifactsPage } from "./pages/ArtifactsPage.tsx";
import { MemoryPage } from "./pages/MemoryPage.tsx";
import { TodayPage } from "./pages/TodayPage.tsx";
import { UsagePage } from "./pages/UsagePage.tsx";
import { BarProjectMore, ProjectChip, TreeRefresh } from "./projects/Bar.tsx";
import { DiffDialog } from "./projects/DiffDialog.tsx";
import { FilesPanel } from "./projects/FilesPanel.tsx";
import { ProjectPage } from "./projects/ProjectPage.tsx";
import { ProjectSheet } from "./projects/ProjectSheet.tsx";
import { ProjectTrashDialog } from "./projects/ProjectTrashDialog.tsx";
import { Viewer } from "./projects/Viewer.tsx";
import { SettingsDialog } from "./settings/SettingsDialog.tsx";
import { TokenDialog } from "./settings/TokenDialog.tsx";
import { ChatTitle, ConnectionChip, SidebarToggle, ViewBack, ViewTitle } from "./sidebar/Bar.tsx";
import { ChatDeleteDialog } from "./sidebar/ChatDeleteDialog.tsx";
import { Sidebar } from "./sidebar/Sidebar.tsx";
import { Approvals } from "./transcript/Approvals.tsx";
import { ChatView } from "./transcript/ChatView.tsx";
import { Notices } from "./transcript/Notices.tsx";
import { Tickers } from "./transcript/Tickers.tsx";

export function App() {
	useBodyAttributes();
	return (
		<>
			<header className="bar">
				<div className="bar-start">
					<SidebarToggle />
					{/* On Files and Today: back to the chat. */}
					<ViewBack />
				</div>
				<div className="bar-center">
					{/* The agent this chat is with: its avatar and name, before the model it answers on. */}
					<BarAgent />
					<ModelPicker />
					{/* Experimental: the thread shown (its title), after the model; the main chat says nothing. */}
					<ChatTitle />
					<ViewTitle />
				</div>
				<div className="bar-end">
					{/* The project the chat works in, while one is open: a tap shows its row in the sidebar. */}
					<ProjectChip />
					{/* Only while this page is off the line: the machines themselves are under Devices in the sidebar. */}
					<ConnectionChip />
					{/* On a project's page on a phone: its ⋯ menu, in the bar as the ChatGPT and Claude apps put it. */}
					<BarProjectMore />
					<TreeRefresh />
					{/* A temporary chat with the agent on screen (docs/threads.md §17): a pill on a computer, a round icon on a phone. */}
					<TempToggle />
				</div>
			</header>

			<TempBanner />
			<Tickers />
			<Sidebar />
			<DiffDialog />
			<Notices />
			<Toast />

			<main className="panels">
				<ChatView />
				<FilesPanel />
				<TodayPage />
				<ArtifactsPage />
				<MemoryPage />
				<UsagePage />
				<ProjectPage />
			</main>

			<Approvals />
			<Composer />
			{/* The composer's + menu: outside the form, so it is not inert with it while the drawer is open. */}
			<AddMenu />

			<TokenDialog />
			<ChatDeleteDialog />
			<TempEndDialog />
			<AgentSheet />
			<AgentDeleteDialog />
			<SettingsDialog />
			<Viewer />
			<ProjectTrashDialog />
			<ProjectSheet />
			{/* The page's one popover menu (a message's, a chat's, an agent's…), last in the body as app.js appended it. */}
			<MenuHost />
		</>
	);
}

/**
 * body[data-tab], [data-busy], [data-mac] and [data-sidebar], which style.css keys on; and an open drawer makes what it
 * covers inert (neither focus nor a screen reader's cursor goes there; the notices stay live).
 */
function useBodyAttributes(): void {
	const { tab, busy, connected, sidebarOpen, runners } = useApp(
		useShallow((s) => ({ tab: s.ui.tab, busy: s.conv.busy, connected: s.session.connected, sidebarOpen: s.prefs.sidebarOpen, runners: s.conv.runners })),
	);
	const wide = useMediaQuery(MEDIA.wide);
	const mac = !connected ? "unknown" : runners.find((runner) => runner.runnerId === "mac")?.online ? "online" : "offline";
	useEffect(() => void (document.body.dataset.tab = tab), [tab]);
	useEffect(() => void (document.body.dataset.busy = String(busy)), [busy]);
	useEffect(() => void (document.body.dataset.mac = mac), [mac]);
	const drawer = sidebarOpen && !wide;
	useEffect(() => {
		document.body.dataset.sidebar = sidebarOpen ? "open" : "closed";
		for (const el of document.querySelectorAll<HTMLElement>("body > .bar, body > .panels, #tickers, #approvals, #composer")) el.inert = drawer;
	}, [sidebarOpen, drawer]);
}
