/*
 * Settings: the theme's mode, the access token this browser keeps, and its pages. A page in the URL
 * (#settings): its dialog is open while the route names it. Notifications (pages) and Experimental (sidebar) are other
 * regions' sections in its General page.
 */
import { useQuery } from "@tanstack/react-query";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { MEDIA, useMediaQuery } from "../../lib/media.ts";
import { app, patch, type Theme } from "../../store/app.ts";
import { useApp } from "../../store/hooks.ts";
import { setTheme } from "../../store/persist.ts";
import { qk, queryClient } from "../../store/queries.ts";
import { closePage, usePageOpen } from "../../store/route.ts";
import { token, writeToken } from "../../store/token.ts";
import { askToConfirm } from "../common/confirm.ts";
import { Dialog } from "../common/Dialog.tsx";
import { LEGEND, STATE_TONE, STATE_WORDS } from "../common/dots.ts";
import { StatusDot } from "../common/Icon.tsx";
import { useScrollEdges } from "../common/scrollEdges.ts";
import { AlertsSection } from "../pages/AlertsSection.tsx";
import { ExperimentalSection } from "../sidebar/Experimental.tsx";
import { ApprovalsSection } from "./Approvals.tsx";
import { handoff } from "./boot.ts";
import { ConnectorsSection } from "./Connectors.tsx";
import { DeploySection } from "./Deploys.tsx";
import { IntegrationPage, IntegrationsGroup, IntegrationsProvider, reloadIntegrations } from "./Integrations.tsx";
import { MainFaceSection } from "./MainFace.tsx";
import { connectorsQuery, type IntegrationNotice, pluginsQuery } from "./types.ts";

/** Settings' pages: one at a time (style.css shows only the sections whose data-page names it). */
type Page = "general" | "connectors" | "approvals" | "token" | "integration";
const PAGE_TITLES: Record<Page, string> = { general: "Settings", connectors: "Connectors", approvals: "Approvals", token: "Access token", integration: "Connectors" };
/** The page shown, as a wide screen's header says it after "Settings" (the list on the left names it too). */
const SECTION_NAMES: Record<Page, string> = { ...PAGE_TITLES, general: "General" };

const THEME_OPTIONS: [Theme, string, string][] = [
	["system", "System", "M4 4.5h12a1 1 0 0 1 1 1v7a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1v-7a1 1 0 0 1 1-1ZM7.5 16.5h5M10 13.5v3"],
	["light", "Light", ""],
	["dark", "Dark", "M16 12.2A6.5 6.5 0 0 1 7.8 4a6.5 6.5 0 1 0 8.2 8.2Z"],
];
/** The status dot's four states (the sidebar's rows, the chat's state line, Today's running block), as the legend says them. */
const CHEVRON =<svg className="icon" viewBox="0 0 20 20" width="16" height="16" aria-hidden="true"><path d="M8 5l5 5-5 5" /></svg>;

export function SettingsDialog() {
	const open = usePageOpen("settings");
	const jump = useApp((s) => s.ui.settingsJump);
	const shown = useApp((s) => s.ui.integrationShown);
	const theme = useApp((s) => s.prefs.theme);
	/** Where Settings picks its pages from a list on its left; narrower, from the Agent card's rows, with no token page. */
	const wide = useMediaQuery(MEDIA.twoPanes);
	const [page, setPage] = useState<Page>("general");
	/** What happened last on an integration's page, shown there until another page opens. */
	const [notice, setNotice] = useState<IntegrationNotice>();
	const [hasToken, setHasToken] = useState(false);
	const dialog = useRef<HTMLDialogElement>(null);
	const body = useRef<HTMLDivElement>(null);
	/** Its lists are asked for once the socket is open: before the token is entered each would be a 401, kept. */
	const ready = useApp((s) => open && s.session.connected);
	const plugins = useQuery(pluginsQuery(ready));
	const connectors = useQuery(connectorsQuery(ready));
	const count = connectors.data?.servers.length ?? 0;
	const plugin = page === "integration" ? plugins.data?.plugins.find((each) => each.id === shown) : undefined;
	// A wide screen's dialog scrolls its page in .settings-body: its foot fades while there is more below.
	useScrollEdges(body, open);

	/**
	 * Shows one page of Settings. An integration's page is one of Connectors': Connectors stays picked in the list, and
	 * the bar names the integration. Switched in place, never in the URL: #settings stays, or the route would close it.
	 */
	const showPage = (next: string) => {
		setPage(next as Page);
		if (next !== "integration") setNotice(undefined);
	};
	/** Open an integration's page, over Connectors (Back returns there). */
	const openIntegration = (id: string) => {
		setNotice((last) => (last?.plugin === id ? last : undefined));
		patch("ui", { integrationShown: id });
		showPage("integration");
		if (body.current) body.current.scrollTop = 0;
		void reloadIntegrations();
	};

	// Opening: the page a sign-in or a setup link asked for, else General (then General again next time). While open, a
	// setup link (route.ts settingsAt) goes to its page now.
	const was = useRef({ open: false, jump });
	useLayoutEffect(() => {
		const before = was.current;
		was.current = { open, jump };
		if (!open) return;
		const { settingsStart: start, integrationShown: id } = app.getState().ui;
		if (!before.open) {
			const handed = handoff.integrationNotice;
			handoff.integrationNotice = undefined;
			setPage(start as Page);
			if (start !== "integration") setNotice(undefined);
			else if (handed) setNotice(handed);
			setHasToken(Boolean(token()));
			// Focus on the dialog itself, not its × (app.js's ended there: the URL's #settings took it, after showModal).
			// What had it before still gets it back on closing.
			dialog.current?.focus();
		} else if (jump !== before.jump) {
			if (start === "integration" && id !== undefined) openIntegration(id);
			else showPage(start);
		} else return;
		patch("ui", { settingsStart: "general" });
	}, [open, jump]);

	// An integration gone from the list: back to Connectors.
	useEffect(() => {
		if (page === "integration" && plugins.data && plugin === undefined) showPage("connectors");
	}, [page, plugins.data, plugin]);

	// Back from the terminal or a provider's console: what was set up meanwhile ticks its step.
	useEffect(() => {
		if (!open) return;
		const back = () => {
			if (document.visibilityState !== "visible") return;
			if (page === "connectors") void queryClient.invalidateQueries({ queryKey: qk.connectors });
			if (page === "connectors" || page === "integration") void reloadIntegrations();
		};
		document.addEventListener("visibilitychange", back);
		return () => document.removeEventListener("visibilitychange", back);
	}, [open, page]);

	// The token is a page only on a phone; widened, it is back on General.
	useEffect(() => {
		if (wide && page === "token") showPage("general");
	}, [wide]);

	const listed = page === "integration" ? "connectors" : page;
	const navRow = (to: Page, path: string, label: string) => (
		<button type="button" className="nav-row" data-page={to} aria-current={listed === to ? "page" : undefined} onClick={() => showPage(to)}>
			<svg className="icon" viewBox="0 0 20 20" width="20" height="20" aria-hidden="true">
				<path d={path} />
			</svg>
			<span>{label}</span>
		</button>
	);

	return (
		<Dialog id="settings" className="sheet page modal settings" aria-labelledby="settings-title" data-page={page} open={open} onClose={() => closePage("settings")} closeOnBackdrop ref={dialog}>
			<header className="panel-head">
				{/* A phone's way back from Connectors, Approvals or the token to the first page, and anywhere's from a built-in connector's page to Connectors. */}
				<button type="button" id="settings-back" className="icon-button settings-back" aria-label="Back to Settings" title="Back" onClick={() => showPage(page === "integration" ? "connectors" : "general")}>
					<svg className="icon" viewBox="0 0 20 20" width="20" height="20" aria-hidden="true">
						<path d="M12.5 4.5L7 10l5.5 5.5" />
					</svg>
				</button>
				{/* On a phone a page opened from General is named in the bar, beside Back (the list names it on a wide screen). */}
				<h2 id="settings-title">{wide ? "Settings" : plugin ? plugin.label : page !== "general" ? PAGE_TITLES[page] : "Settings"}</h2>
				{/* A wide screen's header, as every page's: the title, then the page shown, muted. */}
				{wide && <p className="page-summary settings-summary">{plugin ? `Connectors · ${plugin.label}` : SECTION_NAMES[page]}</p>}
				<button type="button" id="settings-close" className="icon-button" aria-label="Close" title="Close" onClick={() => dialog.current?.close()}>
					<svg className="icon" viewBox="0 0 20 20" width="20" height="20" aria-hidden="true">
						<path d="M5 5l10 10M15 5L5 15" />
					</svg>
				</button>
			</header>
			<div className="settings-layout">
				{/* One page of sections at a time: a wide screen picks it from this list, a phone from the Agent card's rows. */}
				<nav id="settings-nav" className="settings-nav" aria-label="Settings sections">
					{navRow("general", "M4 6h12M4 14h12M7.5 4v4M12.5 12v4", "General")}
					{navRow("connectors", "M8.5 11.5a3 3 0 0 0 4.2 0l2.5-2.5a3 3 0 0 0-4.2-4.2l-.8.8M11.5 8.5a3 3 0 0 0-4.2 0L4.8 11a3 3 0 0 0 4.2 4.2l.8-.8", "Connectors")}
					{navRow("approvals", "M4 10.5l3.5 3.5L16 5.5", "Approvals")}
				</nav>
				<div className="settings-body" ref={body}>
					<IntegrationsProvider
						value={{
							answer: plugins.data,
							failure: plugins.error?.message,
							drawn: plugins.dataUpdatedAt,
							failures: plugins.errorUpdateCount,
							shown,
							onPage: page === "integration",
							notice,
							setNotice,
							openIntegration,
						}}
					>
						<section data-page="general" aria-labelledby="appearance-title">
							<h3 id="appearance-title" className="settings-head">
								Appearance
							</h3>
							<div className="settings-card">
								<div className="setting theme-setting">
									<span className="setting-text" aria-hidden="true">
										Theme
									</span>
									<fieldset id="theme" className="theme-picker">
										<legend className="visually-hidden">Theme</legend>
										{THEME_OPTIONS.map(([value, label, path]) => (
											<label key={value} className="theme-option">
												<input type="radio" name="theme" value={value} checked={theme === value} onChange={() => setTheme(value)} />
												{value === "light" ? (
													<svg className="icon" viewBox="0 0 20 20" width="20" height="20" aria-hidden="true">
														<circle cx="10" cy="10" r="3.25" />
														<path d="M10 2.5v1.75M10 15.75v1.75M2.5 10h1.75M15.75 10h1.75M4.7 4.7l1.25 1.25M14.05 14.05l1.25 1.25M4.7 15.3l1.25-1.25M14.05 5.95l1.25-1.25" />
													</svg>
												) : (
													<svg className="icon" viewBox="0 0 20 20" width="20" height="20" aria-hidden="true">
														<path d={path} />
													</svg>
												)}
												<span>{label}</span>
											</label>
										))}
									</fieldset>
								</div>
							</div>
						</section>
						{/* What the status dot means (Settings.dc.html): one dot, everywhere, always beside its words. */}
						<section data-page="general" aria-labelledby="dots-title">
							<h3 id="dots-title" className="settings-head">
								What the status dot means
							</h3>
							<p className="sheet-note">One dot, everywhere in PiTerm, always beside its words. The block cursor shows only while an agent runs a shell command.</p>
							<ul className="dot-legend">
								{/* dots.ts: the words the face picker says too; ready, with no dot, last. */}
								{LEGEND.map((key) => {
									const tone = STATE_TONE[key];
									return (
										<li key={key}>
											{tone ? <StatusDot tone={tone} /> : <span className="dot-legend-none" aria-hidden="true"></span>}
											<span className="dot-legend-name">{STATE_WORDS[key].name}</span>
											<small>{STATE_WORDS[key].means}</small>
										</li>
									);
								})}
							</ul>
						</section>
						<AlertsSection />
						<ExperimentalSection />
						{/* Main has no agent sheet: its face is picked here, with the same section an agent's settings have. */}
						<MainFaceSection />
						{/* On a phone, the Agent card's rows open the pages a wide screen lists on the left. */}
						<section className="settings-agent" data-page="general" aria-labelledby="agent-title">
							<h3 id="agent-title" className="settings-head">
								Agent
							</h3>
							<div id="settings-agent" className="settings-card">
								<button type="button" className="setting setting-link" data-page="connectors" onClick={() => showPage("connectors")}>
									<span className="setting-text">Connectors</span>
									<span id="settings-connectors-count" className="setting-value">
										{count > 0 ? String(count) : ""}
									</span>
									{CHEVRON}
								</button>
								<button type="button" className="setting setting-link" data-page="approvals" onClick={() => showPage("approvals")}>
									<span className="setting-text">Approvals</span>
									{CHEVRON}
								</button>
								<button type="button" id="settings-token-row" className="setting setting-link" data-page="token" hidden={!hasToken} onClick={() => showPage("token")}>
									<span className="setting-text">Access token</span>
									<span className="setting-value">Saved</span>
									{CHEVRON}
								</button>
							</div>
						</section>
						<DeploySection open={ready} />
						{/* General on a wide screen; a page of its own on a phone. */}
						<section id="setting-token" data-page="general token" aria-labelledby="browser-title" hidden={!hasToken}>
							<h3 id="browser-title" className="settings-head">
								This browser
							</h3>
							<div className="settings-card">
								<div className="setting">
									<span className="setting-text">
										<span>Access token</span>
										<small>Saved here; Forget signs this browser out</small>
									</span>
									{/* Forgetting the token asks for it again, as on a browser that never had it. */}
									<button
										type="button"
										id="token-forget"
										className="danger"
										onClick={() =>
											askToConfirm({
												title: "Forget the access token?",
												body: "This browser signs out of pi-term. To use it here again, you'll need the token.",
												action: "Forget",
												run: () => {
													writeToken(undefined);
													location.reload();
												},
											})
										}
									>
										Forget
									</button>
								</div>
							</div>
						</section>
						{/* Built into pi-term (src/plugins/): a row each, drawn from GET /plugins, opening its own page. Shown once the
						     list names one: a build with none looks as if there were no such group. */}
						<IntegrationsGroup />
						<ConnectorsSection open={ready} />
						{/* A built-in connector's own page, opened from its row: its setup checklist until it is signed in, then its settings. */}
						<section id="integration-page" className="integration-page" data-page="integration">
							{shown !== undefined && <IntegrationPage key={shown} />}
						</section>
						<ApprovalsSection open={ready} />
					</IntegrationsProvider>
				</div>
			</div>
		</Dialog>
	);
}
