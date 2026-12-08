/*
 * Settings: a page in the chat's place, as Today is (#settings…): the sidebar beside it with its Settings row picked, the
 * one page header naming it, and one column of sections. Its sections are in the URL (state.js settingsRoute): General,
 * Connectors and Approvals, picked in the header on a wider screen (replaced, as views are) or from the Agent rows on
 * a phone (pushed, with Back in the bar), the access token a section of its own on a phone only, and a built-in
 * connector's own page under Connectors (pushed, with Back to Connectors). What it sets saves at once. Notifications
 * (pages) and Experimental (sidebar) are other regions' sections in its General, beside the user's Machines (and
 * Add machine, which approves a new machine's pairing code) and the user's Devices.
 */
import { useQuery } from "@tanstack/react-query";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { settingsHash } from "../../state.js";
import { MEDIA, useMediaQuery } from "../../lib/media.ts";
import type { Theme } from "../../store/app.ts";
import { useApp, useTab } from "../../store/hooks.ts";
import { setTheme } from "../../store/persist.ts";
import { themeShortcutLabel } from "../sidebar/ThemeToggle.tsx";
import { qk, queryClient } from "../../store/queries.ts";
import { applyRoute, goBack, goTo, replaceUrl, type SettingsSection, takeOpener } from "../../store/route.ts";
import { token, writeToken } from "../../store/token.ts";
import { askToConfirm } from "../common/confirm.ts";
import { LEGEND, pausedMeans, STATE_TONE, STATE_WORDS } from "../common/dots.ts";
import { useMainName } from "../agents/main.ts";
import { Icon, StatusDot } from "../common/Icon.tsx";
import { CHEVRON_RIGHT_ICON } from "../common/icons.ts";
import { AlertsRow } from "../pages/AlertsSection.tsx";
import { PageHead } from "../pages/PageHead.tsx";
import { ExperimentalRow } from "../sidebar/Experimental.tsx";
import { ApprovalsSection } from "./Approvals.tsx";
import { handoff } from "./boot.ts";
import { ConnectorsSection } from "./Connectors.tsx";
import { DeploySection } from "./Deploys.tsx";
import { MachinesSection } from "./Machines.tsx";
import { DevicesSection } from "./Devices.tsx";
import { IntegrationPage, IntegrationsGroup, IntegrationsProvider, reloadIntegrations } from "./Integrations.tsx";
import { connectorsQuery, type IntegrationNotice, pluginsQuery } from "./types.ts";
import { useSettingsAt } from "./where.ts";

/** The sections the header picks between (a built-in connector's page is Connectors'; the token is a phone's only). */
const SECTIONS: [SettingsSection, string][] = [
	["general", "General"],
	["connectors", "Connectors"],
	["approvals", "Approvals"],
];
const THEME_OPTIONS: [Theme, string][] = [
	["system", "System"],
	["light", "Light"],
	["dark", "Dark"],
];
const CHEVRON = <Icon path={CHEVRON_RIGHT_ICON} size={16} />;

/** Focus `el`, a heading or a row, once it is drawn (without scrolling the page to it). */
const focusSoon = (find: () => HTMLElement | null | undefined) => requestAnimationFrame(() => find()?.focus({ preventScroll: true }));
const heading = () => document.getElementById("view-title");

export function SettingsPage() {
	const shown = useTab() === "settings";
	const { section, plugin: shownPlugin } = useSettingsAt();
	const main = useMainName();
	const theme = useApp((s) => s.prefs.theme);
	/** A wider screen picks a section in the header (the token sits on General); a phone, from the Agent rows. */
	const twoPanes = useMediaQuery(MEDIA.twoPanes);
	/** What happened last on an integration's page, shown there until another page opens. */
	const [notice, setNotice] = useState<IntegrationNotice>();
	const [hasToken, setHasToken] = useState(false);
	const page = useRef<HTMLElement>(null);
	/** Its lists are asked for once the socket is open: before the token is entered each would be a 401, kept. */
	const ready = useApp((s) => shown && s.session.connected);
	const plugins = useQuery(pluginsQuery(ready));
	const connectors = useQuery(connectorsQuery(ready));
	const count = connectors.data?.servers.length ?? 0;
	const plugin = section === "integration" ? plugins.data?.plugins.find((each) => each.id === shownPlugin) : undefined;

	/** Open an integration's page, over Connectors (its Back returns there). */
	const openIntegration = (id: string) => {
		setNotice((last) => (last?.plugin === id ? last : undefined));
		goTo(settingsHash("integration", id));
		void reloadIntegrations();
	};
	/**
	 * The header's sections: one in the place of another, replaced as views are (Back doesn't walk through them).
	 * Connectors from a built-in connector's page is its Back.
	 */
	const pick = (to: SettingsSection) => {
		if (section === "integration" && to === "connectors") return goBack(settingsHash("connectors"));
		replaceUrl(settingsHash(to));
		applyRoute();
	};

	// Arriving: the token as this browser has it now, the page at its top, and focus on its heading. Leaving: focus back
	// on what opened it (the sidebar's row, a chip in the chat), where focus was lost with the page and it is still there.
	const opener = useRef<HTMLElement>(undefined);
	useLayoutEffect(() => {
		if (shown) {
			opener.current = takeOpener();
			setHasToken(Boolean(token()));
			if (page.current) page.current.scrollTop = 0;
			focusSoon(heading);
			return;
		}
		const back = opener.current;
		opener.current = undefined;
		const lost = document.activeElement === document.body || (document.activeElement !== null && page.current?.contains(document.activeElement));
		if (back?.isConnected && lost && !back.closest("[inert]") && back.checkVisibility?.() !== false) back.focus({ preventScroll: true });
	}, [shown]);

	// Between sections: an integration's page and a phone's section open at their top with focus on the bar's title; back
	// from one, focus on the row that opened it. The header's choice keeps focus where it is.
	const was = useRef<{ section: SettingsSection; plugin?: string }>({ section });
	useLayoutEffect(() => {
		const before = was.current;
		was.current = { section, plugin: shownPlugin };
		if (!shown || (before.section === section && before.plugin === shownPlugin)) return;
		if (section !== "integration") setNotice(undefined);
		const into = section === "integration" || (!twoPanes && before.section === "general");
		if (into && page.current) page.current.scrollTop = 0;
		if (into) focusSoon(heading);
		else if (before.section === "integration" && before.plugin) focusSoon(() => page.current?.querySelector<HTMLElement>(`.integration-row[data-plugin="${before.plugin}"]`));
		else if (!twoPanes && section === "general") focusSoon(() => page.current?.querySelector<HTMLElement>(`.settings-agent .setting-link[data-page="${before.section}"]`));
	}, [section, shownPlugin, shown]);

	// A sign-in's word for the integration's page it came back to, taken once, as the page shows it.
	useEffect(() => {
		if (!shown || section !== "integration" || !shownPlugin) return;
		const handed = handoff.integrationNotice;
		if (handed?.plugin !== shownPlugin) return;
		handoff.integrationNotice = undefined;
		setNotice(handed);
	}, [shown, section, shownPlugin]);

	// An integration gone from the list (or never in it: a link to one this build doesn't have), once the list is in:
	// Connectors in its place.
	useEffect(() => {
		if (shown && section === "integration" && plugins.data && plugin === undefined) pick("connectors");
	}, [shown, section, plugins.data, plugin]);

	// Back from the terminal or a provider's console: what was set up meanwhile ticks its step.
	useEffect(() => {
		if (!shown) return;
		const back = () => {
			if (document.visibilityState !== "visible") return;
			if (section === "connectors") void queryClient.invalidateQueries({ queryKey: qk.connectors });
			if (section === "connectors" || section === "integration") void reloadIntegrations();
		};
		document.addEventListener("visibilitychange", back);
		return () => document.removeEventListener("visibilitychange", back);
	}, [shown, section]);

	const summary = plugin ? `Connectors · ${plugin.label}` : undefined;
	const listed = section === "integration" ? "connectors" : section;
	return (
		<section id="settings" className="page-view settings" aria-label="Settings" data-page={section} hidden={!shown} ref={page}>
			{/* The header: the section switcher on a wider screen (a phone has the Agent rows instead); the summary only names a connector subpage. */}
			<PageHead shown={shown && twoPanes} summary={summary}>
				<nav className="segmented settings-sections" aria-label="Settings sections">
					{SECTIONS.map(([to, label]) => (
						<button key={to} type="button" aria-current={listed === to ? "page" : undefined} onClick={() => pick(to)}>
							{label}
						</button>
					))}
				</nav>
			</PageHead>
			<div className="settings-body page-lead">
				<IntegrationsProvider
					value={{
						answer: plugins.data,
						failure: plugins.error?.message,
						drawn: plugins.dataUpdatedAt,
						failures: plugins.errorUpdateCount,
						shown: shownPlugin,
						onPage: section === "integration",
						notice,
						setNotice,
						openIntegration,
					}}
				>
					<div className="settings-general-main" data-page="general">
						<section data-page="general" aria-labelledby="device-title">
							<h2 id="device-title" className="settings-head">
								This device
							</h2>
							<div className="settings-card">
								<div className="setting theme-setting">
									<span className="setting-text" aria-hidden="true">
										<span>Theme</span>
										<small>Match your system, or pick light or dark ({themeShortcutLabel()})</small>
									</span>
									<fieldset id="theme" className="theme-picker">
										<legend className="visually-hidden">Theme</legend>
										{THEME_OPTIONS.map(([value, label]) => (
											<label key={value} className="theme-option">
												<input type="radio" name="theme" value={value} checked={theme === value} onChange={() => setTheme(value)} />
												<span>{label}</span>
											</label>
										))}
									</fieldset>
								</div>
								<AlertsRow />
								<ExperimentalRow />
							</div>
						</section>
						{/* The machines tools run on, and Add machine (web pairing, docs/multi-device.md PR5). */}
						<MachinesSection />
						{/* Where the user talks to the agent from (src/push/devices.ts); a tap opens a device's sheet. */}
						<DevicesSection open={ready} />
						{/* On a phone, the Agent rows open the sections a wider screen picks in the header (PhoneSettings.dc.html). */}
						{!twoPanes && (
							<section className="settings-agent" data-page="general" aria-labelledby="agent-title">
								<h2 id="agent-title" className="settings-head">
									Agent
								</h2>
								<div id="settings-agent" className="settings-card">
									<button type="button" className="setting setting-link" data-page="connectors" onClick={() => goTo(settingsHash("connectors"))}>
										<span className="setting-text">Connectors</span>
										<span id="settings-connectors-count" className="setting-value">
											{count > 0 ? String(count) : ""}
										</span>
										{CHEVRON}
									</button>
									<button type="button" className="setting setting-link" data-page="approvals" onClick={() => goTo(settingsHash("approvals"))}>
										<span className="setting-text">Approvals</span>
										{CHEVRON}
									</button>
									<button type="button" id="settings-token-row" className="setting setting-link" data-page="token" hidden={!hasToken} onClick={() => goTo(settingsHash("token"))}>
										<span className="setting-text">Access token</span>
										<span className="setting-value">Saved</span>
										{CHEVRON}
									</button>
								</div>
							</section>
						)}
						<DeploySection open={ready} />
					</div>
					<aside className="settings-general-rail" data-page={twoPanes ? "general" : "general token"} aria-label="Browser and status reference">
						{/* General on a wider screen; a section of its own on a phone. */}
						<section id="setting-token" data-page={twoPanes ? "general" : "token"} aria-labelledby="browser-title" hidden={!hasToken}>
							<h2 id="browser-title" className="settings-head">
								This browser
							</h2>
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
												body: "This browser signs out of PiTerm. To use it here again, you'll need the token.",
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
						{/* What the status dot means (Settings.dc.html): one dot, everywhere, always beside its words. */}
						<section data-page="general" aria-labelledby="dots-title">
							<h2 id="dots-title" className="settings-head">
								What the status dot means
							</h2>
							<p className="sheet-note">One dot, everywhere in PiTerm, always beside its words. The block cursor shows only while an agent runs a shell command.</p>
							<div className="settings-card">
								<ul className="dot-legend">
									{/* dots.ts: the words the face picker says too; ready, with no dot, last. */}
									{LEGEND.map((key) => {
										const tone = STATE_TONE[key];
										return (
											<li key={key}>
												{tone ? <StatusDot tone={tone} /> : <span className="dot-legend-none" aria-hidden="true"></span>}
												<span className="dot-legend-text">
													<span className="dot-legend-name">{STATE_WORDS[key].name}</span>
													<small>{key === "paused" ? pausedMeans(main) : STATE_WORDS[key].means}</small>
												</span>
											</li>
										);
									})}
								</ul>
							</div>
						</section>
					</aside>
					{/* Built into PiTerm (src/plugins/): a row each, drawn from GET /plugins, opening its own page. Shown once the
					     list names one: a build with none looks as if there were no such group. */}
					<IntegrationsGroup />
					<ConnectorsSection open={ready} />
					{/* A built-in connector's own page, opened from its row: its setup checklist until it is signed in, then its settings. */}
					<section id="integration-page" className="integration-page" data-page="integration">
						{section === "integration" && shownPlugin !== undefined && <IntegrationPage key={shownPlugin} />}
					</section>
					<ApprovalsSection open={ready} />
				</IntegrationsProvider>
			</div>
		</section>
	);
}
