/*
 * Rendered into <body> itself, not a wrapper, because style.css lays the page out with body's own children (body >
 * .panels takes what is left of the column)
 */
import { type ComponentType, useEffect, useLayoutEffect, useState, useSyncExternalStore } from "react";
import { MEDIA, useMediaQuery } from "../lib/media.ts";
import { useApp, useShallow } from "../store/hooks.ts";
import { usePageOpen } from "../store/route.ts";
import type { Tab } from "../store/types.ts";
import { AgentDeleteDialog } from "./agents/AgentDeleteDialog.tsx";
import { BarAgentNext } from "./agents/AgentNext.tsx";
import { BarAgent } from "./agents/BarAgent.tsx";
import { PublishedChip } from "./changes/PublishedChip.tsx";
import { CloudAlertBanner } from "./machines/CloudAlertBanner.tsx";
import { MemoryAlertBanner } from "./machines/MemoryAlertBanner.tsx";
import { ChangesChip } from "./changes/ChangesChip.tsx";
import { MachineChip } from "./machines/MachineChip.tsx";
import { MachineSheet } from "./machines/MachineSheet.tsx";
import { ConfirmDialog } from "./common/ConfirmDialog.tsx";
import { ErrorCard } from "./common/ErrorCard.tsx";
import { Guard } from "./common/Guard.tsx";
import { MenuHost } from "./common/Menu.tsx";
import { Tooltip } from "./common/Tooltip.tsx";
import { Toast } from "./common/Toast.tsx";
import { UpdateNotice } from "./common/UpdateNotice.tsx";
import { AddMenu } from "./composer/AddMenu.tsx";
import { Composer } from "./composer/Composer.tsx";
import { TempBanner, TempEndDialog, TempToggle } from "./composer/Temp.tsx";
import { PageActionsSlot, PageLeadSlot, PageSummarySlot } from "./pages/PageHead.tsx";
import { PageSkeleton } from "./pages/PageSkeleton.tsx";
import { BarProjectMore, ChatStatus, FromChatChip, PrChip, ProjectChip, TreeRefresh } from "./projects/Bar.tsx";
import { useLocal } from "./projects/data.ts";
import { TokenDialog } from "./settings/TokenDialog.tsx";
import { BarBrand, BarNewChat, ChatBack, ChatMore, ChatTitle, ConnectionChip, PageBack, SidebarToggle, useBareHeader, ViewTitle } from "./sidebar/Bar.tsx";
import { ChatDeleteDialog } from "./sidebar/ChatDeleteDialog.tsx";
import { Sidebar } from "./sidebar/Sidebar.tsx";
import { Approvals } from "./transcript/Approvals.tsx";
import { ChatAnnounce, ChatSyncing, ChatView } from "./transcript/ChatView.tsx";
import { Notices } from "./transcript/Notices.tsx";
import { Tickers } from "./transcript/Tickers.tsx";

type Parts = typeof import("./later.ts");
let parts: Parts | undefined;
let loading: Promise<void> | undefined;
let failed = false;
const partsIn = new Set<() => void>();
const partsStatus = () => parts ? "ready" : failed ? "failed" : "loading";

function notifyParts() {
	for (const told of partsIn) told();
}

/** later.ts's chunk, asked for once: when the page needs one of its parts, else in the first idle time after the chat. */
function loadParts(): void {
	if (failed) {
		failed = false;
		notifyParts();
	}
	loading ??= import("./later.ts").then(
		(module) => {
			parts = module;
			notifyParts();
		},
		(error: unknown) => {
			// Offline, say: asked again when next needed.
			loading = undefined;
			failed = true;
			notifyParts();
			console.error(error);
		},
	);
}

const subscribeParts = (told: () => void) => {
	partsIn.add(told);
	return () => partsIn.delete(told);
};

/**
 * Each part stays mounted once drawn: they are dialogs and views that show and hide themselves (a dialog closes as
 * it should, a view keeps its state).
 */
function later(name: keyof Parts, tab?: Tab): ComponentType {
	return function Later() {
		const status = useSyncExternalStore(subscribeParts, partsStatus);
		// Idle preloading should not create hidden page trees. Once opened, keep forms,
		// filters and scroll positions intact across navigation.
		const [visited, setVisited] = useState(tab === undefined);
		const active = useApp((s) => !visited && s.ui.tab === tab);
		useEffect(() => {
			if (active && status === "ready") setVisited(true);
		}, [active, status]);
		if (active && !parts) {
			return (
				<section className="page-view" aria-label={PART_NAMES[name]}>
					{status === "failed" ? (
						<ErrorCard title={`Couldn’t load ${PART_NAMES[name]}.`}>
							<button type="button" className="ghost" onClick={loadParts}>Try again</button>
						</ErrorCard>
					) : (
						<PageSkeleton layout="list" label={`Loading ${PART_NAMES[name]}`} />
					)}
				</section>
			);
		}
		const Part = (visited || active) && parts ? (parts[name] as ComponentType) : undefined;
		return Part ? (
			<Guard name={PART_NAMES[name]}>
				<Part />
			</Guard>
		) : null;
	};
}

/** How a part's error line names it (common/Guard.tsx). */
const PART_NAMES: Record<keyof Parts, string> = {
	TodayPage: "Today",
	MemoryPage: "Memory",
	ArtifactsPage: "Artifacts",
	UsagePage: "Usage",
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

const TodayPage = later("TodayPage", "today");
const MemoryPage = later("MemoryPage", "memory");
const ArtifactsPage = later("ArtifactsPage", "artifacts");
const UsagePage = later("UsagePage", "usage");
const AgentPage = later("AgentPage", "agent-page");
const FilesPanel = later("FilesPanel", "files");
const DiffDialog = later("DiffDialog");
const ChangesPanel = later("ChangesPanel");
const ChangesPage = later("ChangesPage");
const ProjectPage = later("ProjectPage", "project");
const ProjectSheet = later("ProjectSheet");
const ProjectTrashDialog = later("ProjectTrashDialog");
const Viewer = later("Viewer");
const SettingsPage = later("SettingsPage", "settings");

/**
 * Asks for later.ts's chunk: at once when what is shown needs a part of it (the URL names Settings, an agent's page, a
 * diff, Files or a project; a sheet or the viewer is asked for), else when the browser is next idle after the chat's
 * first snapshot is drawn, so a first tap on one doesn't wait for it.
 */
function LoadParts() {
	const tab = useApp((s) => s.ui.tab);
	const sheet = useApp((s) => s.ui.projectSheet);
	const viewer = useLocal((s) => s.viewer !== undefined);
	const diff = usePageOpen("diff");
	const changes = usePageOpen("changes");
	// A coding session's Changes panel, kept open from before on this device.
	const panel = useApp((s) => s.prefs.changesOpen && s.conv.focus.kind === "session");
	// Not while a long chat's whole snapshot is still coming after its newest entries: that comes first on a phone.
	const drawn = useApp((s) => s.session.loadedFocus !== undefined && !s.session.partial);
	const needed = tab !== "agent" || sheet || viewer || diff || changes || panel;
	useEffect(() => {
		if (needed) return loadParts();
		if (!drawn || parts) return;
		if ("requestIdleCallback" in window) {
			const idle = requestIdleCallback(loadParts, { timeout: 2000 });
			return () => cancelIdleCallback(idle);
		}
		const timer = setTimeout(loadParts, 200);
		return () => clearTimeout(timer);
	}, [needed, drawn, tab]);
	return null;
}

export function App() {
	useBodyAttributes();
	const wide = useMediaQuery(MEDIA.wide);
	return (
		<>
			<Guard name="the top bar">
				<header className="bar">
					<div className="bar-start">
						<SidebarToggle />
						<PageBack />
						<ChatBack />
						<BarBrand />
					</div>
					<div className="bar-center">
						<BarAgent compact={!wide} />
						<ChatTitle />
						<ChatStatus />
						<PageLeadSlot />
						<ViewTitle />
						<PageSummarySlot />
					</div>
					<div className="bar-end">
						<ProjectChip />
						<ConnectionChip />
						<PageActionsSlot />
						<BarProjectMore />
						<TreeRefresh />
						{wide && <BarAgentNext />}
						<TempToggle />
						<ChatMore />
						<BarNewChat />
					</div>
					<ChatSyncing />
					<ChatAnnounce />
				</header>
			</Guard>

			<Guard name="the notices" quiet>
				<CloudAlertBanner />
				<MemoryAlertBanner />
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
				<TodayPage />
				<ArtifactsPage />
				<MemoryPage />
				<UsagePage />
				<ProjectPage />
				<SettingsPage />
				<AgentPage />
			</main>

			<Guard name="the approvals">
				<Approvals />
			</Guard>
			<div className="changes-chip-row">
				<Guard name="the machine" quiet>
					<MachineChip />
				</Guard>
				<Guard name="the chat it came from" quiet>
					<FromChatChip />
				</Guard>
				<Guard name="the changes" quiet>
					<ChangesChip />
				</Guard>
				<Guard name="the pull request" quiet>
					<PrChip />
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
			<Guard name="a dialog">
				<ConfirmDialog />
			</Guard>
			<LoadParts />
			{/* The page's one popover menu, last in the body */}
			<MenuHost />
			<Tooltip />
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
