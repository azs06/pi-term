/*
 * The page: index.html's body as it was, each region's component in its place. Rendered into <body> itself, not a
 * wrapper, because style.css lays the page out with body's own children (body > .panels takes what is left of the
 * column). The body's attributes style.css keys on (data-tab, data-busy, data-mac, data-thread) are set here; data-sidebar is the
 * drawer's (sidebar/drawer.tsx).
 */
import { type ComponentType, useEffect, useLayoutEffect, useSyncExternalStore } from "react";
import { useApp, useShallow } from "../store/hooks.ts";
import { usePageOpen } from "../store/route.ts";
import { AgentDeleteDialog } from "./agents/AgentDeleteDialog.tsx";
import { BarAgentNext } from "./agents/AgentNext.tsx";
import { BarAgent } from "./agents/BarAgent.tsx";
import { PublishedChip } from "./changes/PublishedChip.tsx";
import { ChangesChip } from "./changes/ChangesChip.tsx";
import { MachineChip } from "./machines/MachineChip.tsx";
import { MachineSheet } from "./machines/MachineSheet.tsx";
import { ConfirmDialog } from "./common/ConfirmDialog.tsx";
import { Guard } from "./common/Guard.tsx";
import { MenuHost } from "./common/Menu.tsx";
import { Toast } from "./common/Toast.tsx";
import { UpdateNotice } from "./common/UpdateNotice.tsx";
import { AddMenu } from "./composer/AddMenu.tsx";
import { Composer } from "./composer/Composer.tsx";
import { TempBanner, TempEndDialog, TempToggle } from "./composer/Temp.tsx";
import { ArtifactsPage } from "./pages/ArtifactsPage.tsx";
import { MemoryPage } from "./pages/MemoryPage.tsx";
import { PageActionsSlot, PageLeadSlot, PageSummarySlot } from "./pages/PageHead.tsx";
import { TodayPage } from "./pages/TodayPage.tsx";
import { UsagePage } from "./pages/UsagePage.tsx";
import { BarProjectMore, ChatStatus, ProjectChip, TreeRefresh } from "./projects/Bar.tsx";
import { useLocal } from "./projects/data.ts";
import { TokenDialog } from "./settings/TokenDialog.tsx";
import { BarNewChat, ChatBack, ChatMore, ChatTitle, ConnectionChip, PageBack, SidebarToggle, useBareHeader, ViewTitle } from "./sidebar/Bar.tsx";
import { ChatDeleteDialog } from "./sidebar/ChatDeleteDialog.tsx";
import { Sidebar } from "./sidebar/Sidebar.tsx";
import { Approvals } from "./transcript/Approvals.tsx";
import { ChatAnnounce, ChatSyncing, ChatView } from "./transcript/ChatView.tsx";
import { Notices } from "./transcript/Notices.tsx";
import { Tickers } from "./transcript/Tickers.tsx";

/** later.ts's parts, once its chunk is in. */
type Parts = typeof import("./later.ts");
let parts: Parts | undefined;
let loading: Promise<void> | undefined;
const partsIn = new Set<() => void>();

/** later.ts's chunk, asked for once: when the page needs one of its parts, else in the first idle time after the chat. */
function loadParts(): void {
	loading ??= import("./later.ts").then(
		(module) => {
			parts = module;
			for (const told of partsIn) told();
		},
		(error: unknown) => {
			// Offline, say: asked again when next needed.
			loading = undefined;
			console.error(error);
		},
	);
}

const subscribeParts = (told: () => void) => {
	partsIn.add(told);
	return () => partsIn.delete(told);
};

/**
 * A part from later.ts, in its place once the chunk is in, and from then on: a page over the chat (a diff, a file), a
 * sheet, and the pages in its place that load rarely first (Files, a project's, Settings, an agent's). They are dialogs
 * and views that show and hide themselves, so each stays mounted once drawn (a dialog closes as it should, a view keeps
 * its state).
 */
function later(name: keyof Parts): ComponentType {
	return function Later() {
		const loaded = useSyncExternalStore(subscribeParts, () => parts !== undefined);
		const Part = loaded && parts ? (parts[name] as ComponentType) : undefined;
		return Part ? (
			<Guard name={PART_NAMES[name]}>
				<Part />
			</Guard>
		) : null;
	};
}

/** How a part's error line names it (common/Guard.tsx). */
const PART_NAMES: Record<keyof Parts, string> = {
	AgentPage: "the agent's page",
	ChangesPage: "the changes",
	ChangesPanel: "the changes",
	DiffDialog: "the diff",
	FilesPanel: "the files",
	ProjectPage: "the project",
	ProjectSheet: "the new project form",
	ProjectTrashDialog: "the recently deleted files",
	Viewer: "the file",
	SettingsPage: "Settings",
};

const AgentPage = later("AgentPage");
const FilesPanel = later("FilesPanel");
const DiffDialog = later("DiffDialog");
const ChangesPanel = later("ChangesPanel");
const ChangesPage = later("ChangesPage");
const ProjectPage = later("ProjectPage");
const ProjectSheet = later("ProjectSheet");
const ProjectTrashDialog = later("ProjectTrashDialog");
const Viewer = later("Viewer");
const SettingsPage = later("SettingsPage");

/**
 * Asks for later.ts's chunk: at once when what is shown needs a part of it (the URL names Settings, an agent's page, a
 * diff, Files or a project; a sheet or the viewer is asked for), else when the browser is next idle after the chat's
 * first snapshot is drawn, so a first tap on one doesn't wait for it.
 */
function LoadParts() {
	const tab = useApp((s) => s.ui.tab === "files" || s.ui.tab === "project" || s.ui.tab === "settings" || s.ui.tab === "agent-page");
	const sheet = useApp((s) => s.ui.projectSheet);
	const viewer = useLocal((s) => s.viewer !== undefined);
	const diff = usePageOpen("diff");
	const changes = usePageOpen("changes");
	// A coding session's Changes panel, kept open from before on this device.
	const panel = useApp((s) => s.prefs.changesOpen && s.conv.focus.kind === "session");
	// Not while a long chat's whole snapshot is still coming after its newest entries: that comes first on a phone.
	const drawn = useApp((s) => s.session.loadedFocus !== undefined && !s.session.partial);
	const needed = tab || sheet || viewer || diff || changes || panel;
	useEffect(() => {
		if (needed) loadParts();
		else if (drawn && "requestIdleCallback" in window) requestIdleCallback(loadParts, { timeout: 2000 });
		// Safari has no requestIdleCallback: a moment after.
		else if (drawn) setTimeout(loadParts, 200);
	}, [needed, drawn]);
	return null;
}

export function App() {
	useBodyAttributes();
	return (
		<>
			{/* Each region in a boundary of its own (common/Guard.tsx): an error in one shows a line there, not a blank page. */}
			<Guard name="the top bar">
				<header className="bar">
					<div className="bar-start">
						<SidebarToggle />
						{/* On a step below a page (a built-in connector's page, a phone's Settings section, an agent's page on a phone): back up. */}
						<PageBack />
						{/* On a thread, a coding session or an agent's chat, on a phone: back to the main chat. */}
						<ChatBack />
					</div>
					<div className="bar-center">
						{/* The agent this chat is with: its avatar and name, in the bar (the model picker is in the composer). */}
						<BarAgent />
						{/* Experimental: the thread shown (its title), after the agent; the main chat says nothing. */}
						<ChatTitle />
						{/* A coding session's line: its branch and PR, which says so once merged or closed. */}
						<ChatStatus />
						{/* A page's tile before its title (an agent's face, on its page). */}
						<PageLeadSlot />
						<ViewTitle />
						{/* A page's summary after its title, and its actions at the far end (pages/PageHead.tsx): the one page header. */}
						<PageSummarySlot />
					</div>
					<div className="bar-end">
						{/* The project the chat works in, while one is open: a tap shows its row in the sidebar. */}
						<ProjectChip />
						{/* Only while this page is off the line: the machines themselves are under Machines in the sidebar. */}
						<ConnectionChip />
						<PageActionsSlot />
						{/* On a project's page on a phone: its ⋯ menu, in the bar as the ChatGPT and Claude apps put it. */}
						<BarProjectMore />
						<TreeRefresh />
						{/* A scheduled agent's next check on desktop, keeping the transcript footer on mobile. */}
						<BarAgentNext />
						{/* A temporary chat with the agent on screen (docs/threads.md §17): a pill on a computer, a round icon on a phone. */}
						<TempToggle />
						{/* The bare header's ⋯ (a thread, a coding session): what the main chat's bar shows elsewhere. */}
						<ChatMore />
						{/* On a phone, with threads on: New chat with Main, last, under the thumb (the docked sidebar has Main's +). */}
						<BarNewChat />
					</div>
					{/* A chat drawn as it was last seen, its fresh copy on its way: a thin bar along the header's foot. */}
					<ChatSyncing />
					<ChatAnnounce />
				</header>
			</Guard>

			<Guard name="the notices" quiet>
				<TempBanner />
				<Tickers />
			</Guard>
			<Guard name="the sidebar">
				<Sidebar />
			</Guard>
			<DiffDialog />
			<ChangesPanel />
			<ChangesPage />
			<Guard name="the notices" quiet>
				<Notices />
				<Toast />
				<UpdateNotice />
			</Guard>

			<main className="panels">
				<Guard name="the chat">
					<ChatView />
				</Guard>
				<FilesPanel />
				<Guard name="Today">
					<TodayPage />
				</Guard>
				<Guard name="Artifacts">
					<ArtifactsPage />
				</Guard>
				<Guard name="Memory">
					<MemoryPage />
				</Guard>
				<Guard name="Usage">
					<UsagePage />
				</Guard>
				<ProjectPage />
				<SettingsPage />
				<AgentPage />
			</main>

			<Guard name="the approvals">
				<Approvals />
			</Guard>
			{/* The chat's machine (several machines only). A coding session's changes, +added −removed: the Changes panel beside the chat, or its page on a phone. And
			    what the chat put online (apps, shared files, a branch preview): a tap lists them. */}
			<div className="changes-chip-row">
				{/* The machine the chat's tools use, with several machines of the user's: a tap moves it (MachineSheet). */}
				<Guard name="the machine" quiet>
					<MachineChip />
				</Guard>
				<Guard name="the changes" quiet>
					<ChangesChip />
				</Guard>
				<Guard name="what is online" quiet>
					<PublishedChip />
				</Guard>
			</div>
			<Guard name="the composer">
				<Composer />
				{/* The composer's + menu: outside the form, so it is not inert with it while the drawer is open. */}
				<AddMenu />
			</Guard>

			<Guard name="a dialog">
				<TokenDialog />
				<ChatDeleteDialog />
				<TempEndDialog />
			</Guard>
			<Guard name="a dialog">
				<AgentDeleteDialog />
			</Guard>
			<Viewer />
			<ProjectTrashDialog />
			<ProjectSheet />
			<Guard name="a dialog">
				<MachineSheet />
			</Guard>
			{/* Asks before what can't be taken back (common/confirm.ts), over any page or dialog. */}
			<Guard name="a dialog">
				<ConfirmDialog />
			</Guard>
			<LoadParts />
			{/* The page's one popover menu (a message's, a chat's, an agent's…), last in the body as app.js appended it. */}
			<MenuHost />
		</>
	);
}

/**
 * body[data-tab], [data-busy] and [data-mac], which style.css keys on. Not [data-sidebar]: the drawer sets it in the
 * store's own call (sidebar/drawer.tsx), so opening and closing the sidebar draws nothing here again.
 */
function useBodyAttributes(): void {
	const { tab, busy, connected, runners } = useApp(useShallow((s) => ({ tab: s.ui.tab, busy: s.conv.busy, connected: s.session.connected, runners: s.conv.runners })));
	const mac = !connected ? "unknown" : runners.find((runner) => runner.runnerId === "mac")?.online ? "online" : "offline";
	useEffect(() => void (document.body.dataset.tab = tab), [tab]);
	useEffect(() => void (document.body.dataset.busy = String(busy)), [busy]);
	useEffect(() => void (document.body.dataset.mac = mac), [mac]);
	// A bare header (sidebar/Bar.tsx useBareHeader): style.css hides the main chat's bar pieces under it.
	const thread = useBareHeader();
	// Before paint, so the first frame of a thread already has the bare header.
	useLayoutEffect(() => void document.body.toggleAttribute("data-thread", thread), [thread]);
}
