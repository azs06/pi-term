import { useQuery } from "@tanstack/react-query";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { modelsOn, ownMachines, settingsHash } from "../../state.js";
import { MEDIA, useMediaQuery } from "../../lib/media.ts";
import type { Theme } from "../../store/app.ts";
import { useApp, useConv, useTab } from "../../store/hooks.ts";
import { setTheme } from "../../store/persist.ts";
import { themeShortcutLabel } from "../sidebar/ThemeToggle.tsx";
import { qk, queryClient } from "../../store/queries.ts";
import { applyRoute, goBack, goTo, replaceUrl, takeOpener } from "../../store/route.ts";
import { token, writeToken } from "../../store/token.ts";
import { askToConfirm } from "../common/confirm.ts";
import { LEGEND, pausedMeans, STATE_TONE, STATE_WORDS } from "../common/dots.ts";
import { useMainName } from "../agents/main.ts";
import { Icon, StatusDot } from "../common/Icon.tsx";
import { BRANCH_ICON, CHEVRON_RIGHT_ICON, CLOUD_ICON, DEVICE_ICON, LOCK_ICON, MODEL_ICON, MOON_ICON, PLUG_ICON, SKILLS_ICON, SUN_ICON } from "../common/icons.ts";
import { AlertsRow } from "../pages/AlertsSection.tsx";
import { PageHead } from "../pages/PageHead.tsx";
import { ExperimentalRow } from "../sidebar/Experimental.tsx";
import { AdvisorSection } from "./AdvisorSection.tsx";
import { CloudStorageSection } from "./CloudStorage.tsx";
import { ApprovalsSection } from "./Approvals.tsx";
import { InstructionsSection } from "./Instructions.tsx";
import { ProviderKeysSection } from "./ProviderKeys.tsx";
import { TimeZoneSection } from "./TimeZone.tsx";
import { BackupSection } from "./Backup.tsx";
import { handoff } from "./boot.ts";
import { ConnectorsSection } from "./Connectors.tsx";
import { EventsSection } from "./Events.tsx";
import { DeploySection } from "./Deploys.tsx";
import { MachinesSection } from "./Machines.tsx";
import { DevicesSection } from "./Devices.tsx";
import { ModelsSection } from "./Models.tsx";
import { IntegrationPage, IntegrationsGroup, IntegrationsProvider, reloadIntegrations } from "./Integrations.tsx";
import { RowTile } from "./RowTile.tsx";
import { SandboxSection } from "./Sandbox.tsx";
import { SkillsSection } from "./SkillsSection.tsx";
import { connectorsQuery, type IntegrationNotice, pluginsQuery, sandboxQuery, skillsQuery } from "./types.ts";
import { type Section, useSettingsAt } from "./where.ts";

/** The sections the tabs pick between (a built-in connector's page is Connectors'; the token is a phone's only). */
const SECTIONS: [Section, string][] = [
	["general", "General"],
	["models", "Models"],
	["skills", "Skills"],
	["connectors", "Connectors"],
	["runners", "Machines"],
	["sandbox", "Sandbox"],
	["approvals", "Git"],
];
const THEME_OPTIONS: [Theme, string][] = [
	["system", "System"],
	["light", "Light"],
	["dark", "Dark"],
];
const CHEVRON = <Icon path={CHEVRON_RIGHT_ICON} size={16} className="icon setting-chevron" />;

const focusSoon = (find: () => HTMLElement | null | undefined) => requestAnimationFrame(() => find()?.focus({ preventScroll: true }));
const heading = () => document.getElementById("view-title");

export function SettingsPage() {
	const shown = useTab() === "settings";
	const { section, plugin: shownPlugin } = useSettingsAt();
	const main = useMainName();
	const theme = useApp((s) => s.prefs.theme);
	const twoPanes = useMediaQuery(MEDIA.twoPanes);
	const [notice, setNotice] = useState<IntegrationNotice>();
	const [hasToken, setHasToken] = useState(false);
	const page = useRef<HTMLElement>(null);
	/** Its lists are asked for once the socket is open: before the token is entered each would be a 401, kept. */
	const ready = useApp((s) => shown && s.session.connected);
	const plugins = useQuery(pluginsQuery(ready));
	const connectors = useQuery(connectorsQuery(ready));
	const skillsRes = useQuery(skillsQuery(ready));
	const sandbox = useQuery(sandboxQuery(ready)).data;
	const sandboxOn = sandbox?.configured ? sandbox.providers.find((each) => each.id === sandbox.chosen)?.label : undefined;
	const models = useConv((c) => (c.choices.length > 0 ? `${modelsOn(c.choices).length} of ${c.choices.length}` : ""));
	const runnersOnline = useConv((c) => {
		const own = ownMachines(c.runners);
		return own.length > 0 ? `${own.filter((r) => r.online).length} of ${own.length} online` : "";
	});
	const count = connectors.data?.servers.length ?? 0;
	const skillCount = skillsRes.data?.skills.length ?? 0;
	const plugin = section === "integration" ? plugins.data?.plugins.find((each) => each.id === shownPlugin) : undefined;

	const openIntegration = (id: string) => {
		setNotice((last) => (last?.plugin === id ? last : undefined));
		goTo(settingsHash("integration", id));
		void reloadIntegrations();
	};
	/**
	 * The section tabs: one in the place of another, replaced as views are (Back doesn't walk through them).
	 * Connectors from a built-in connector's page is its Back.
	 */
	const pick = (to: Section) => {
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
	// from one, focus on the row that opened it. The selected tab keeps focus where it is.
	const was = useRef<{ section: Section; plugin?: string }>({ section });
	useLayoutEffect(() => {
		const before = was.current;
		was.current = { section, plugin: shownPlugin };
		if (!shown || (before.section === section && before.plugin === shownPlugin)) return;
		if (section !== "integration") setNotice(undefined);
		const into = section === "integration" || (!twoPanes && before.section === "general");
		if ((into || (twoPanes && before.section !== "integration")) && page.current) page.current.scrollTop = 0;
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
			if (section === "sandbox") {
				void queryClient.invalidateQueries({ queryKey: qk.sandbox });
				void queryClient.invalidateQueries({ queryKey: qk.cloudStorage });
			}
			if (section === "skills") void queryClient.invalidateQueries({ queryKey: qk.skills });
			if (section === "connectors") void queryClient.invalidateQueries({ queryKey: qk.connectors });
			if (section === "connectors") void queryClient.invalidateQueries({ queryKey: qk.events });
			if (section === "connectors" || section === "integration") void reloadIntegrations();
		};
		document.addEventListener("visibilitychange", back);
		return () => document.removeEventListener("visibilitychange", back);
	}, [shown, section]);

	const summary = plugin ? `Connectors · ${plugin.label}` : undefined;
	const listed = section === "integration" ? "connectors" : section;
	return (
		<section id="settings" className="page-view settings" aria-label="Settings" data-page={section} hidden={!shown} ref={page}>
			<PageHead shown={shown && twoPanes} summary={summary} />
			{twoPanes && (
				<nav className="segmented settings-sections" aria-label="Settings sections">
					{SECTIONS.map(([to, label]) => (
						<button key={to} type="button" aria-current={listed === to ? "page" : undefined} onClick={() => pick(to)}>
							{label}
						</button>
					))}
				</nav>
			)}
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
									<RowTile icon={theme === "dark" ? MOON_ICON : SUN_ICON} />
									<span className="setting-text" aria-hidden="true">
										<span>Theme</span>
										<small>
											Match your system, or pick light or dark <kbd className="setting-kbd">{themeShortcutLabel()}</kbd>
										</small>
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
						<InstructionsSection open={ready} />
						<TimeZoneSection open={ready} />
						<AdvisorSection open={ready} />
						<DevicesSection open={ready} />
						{!twoPanes && (
							<section className="settings-agent" data-page="general" aria-labelledby="agent-title">
								<h2 id="agent-title" className="settings-head">
									Agent
								</h2>
								<div id="settings-agent" className="settings-card">
									<button type="button" className="setting setting-link" data-page="models" onClick={() => goTo(settingsHash("models"))}>
										<RowTile icon={MODEL_ICON} />
										<span className="setting-text">Models</span>
										<span id="settings-models-count" className="setting-value">
											{models}
										</span>
										{CHEVRON}
									</button>
									<button type="button" className="setting setting-link" data-page="skills" onClick={() => goTo(settingsHash("skills"))}>
										<RowTile icon={SKILLS_ICON} />
										<span className="setting-text">Skills</span>
										<span id="settings-skills-count" className="setting-value">
											{skillCount > 0 ? String(skillCount) : ""}
										</span>
										{CHEVRON}
									</button>
									<button type="button" className="setting setting-link" data-page="connectors" onClick={() => goTo(settingsHash("connectors"))}>
										<RowTile icon={PLUG_ICON} />
										<span className="setting-text">Connectors</span>
										<span id="settings-connectors-count" className="setting-value">
											{count > 0 ? String(count) : ""}
										</span>
										{CHEVRON}
									</button>
									<button type="button" className="setting setting-link" data-page="runners" onClick={() => goTo(settingsHash("runners"))}>
										<RowTile icon={DEVICE_ICON} />
										<span className="setting-text">Machines</span>
										<span id="settings-runners-online" className="setting-value">
											{runnersOnline}
										</span>
										{CHEVRON}
									</button>
									<button type="button" className="setting setting-link" data-page="sandbox" onClick={() => goTo(settingsHash("sandbox"))}>
										<RowTile icon={CLOUD_ICON} />
										<span className="setting-text">Sandbox</span>
										<span id="settings-sandbox-on" className="setting-value">
											{sandboxOn}
										</span>
										{CHEVRON}
									</button>
									<button type="button" className="setting setting-link" data-page="approvals" onClick={() => goTo(settingsHash("approvals"))}>
										<RowTile icon={BRANCH_ICON} />
										<span className="setting-text">Git</span>
										{CHEVRON}
									</button>
									<button type="button" id="settings-token-row" className="setting setting-link" data-page="token" hidden={!hasToken} onClick={() => goTo(settingsHash("token"))}>
										<RowTile icon={LOCK_ICON} />
										<span className="setting-text">Access token</span>
										<span className="setting-value">Saved</span>
										{CHEVRON}
									</button>
								</div>
							</section>
						)}
						<DeploySection open={ready} />
						<BackupSection />
					</div>
					<aside className="settings-general-rail" data-page={twoPanes ? "general" : "general token"} aria-label="Browser and status reference">
						<section id="setting-token" data-page={twoPanes ? "general" : "token"} aria-labelledby="browser-title" hidden={!hasToken}>
							<h2 id="browser-title" className="settings-head">
								This browser
							</h2>
							<div className="settings-card">
								<div className="setting">
									<RowTile icon={LOCK_ICON} />
									<span className="setting-text">
										<span>Access token</span>
										<small>Saved in this browser. Forgetting signs you out.</small>
									</span>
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
						<section data-page="general" aria-labelledby="dots-title">
							<h2 id="dots-title" className="settings-head">
								Agent status
							</h2>
							<p className="sheet-note">Status indicators shown beside each agent.</p>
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
					<ModelsSection />
					<ProviderKeysSection open={ready} />
					{/* Shown once the list names one: a build with none looks as if there were no such group */}
					<SkillsSection open={ready} />
					<IntegrationsGroup />
					<ConnectorsSection open={ready} />
					<ProviderKeysSection open={ready} page="connectors" />
					<EventsSection open={ready} />
					<section id="integration-page" className="integration-page" data-page="integration">
						{section === "integration" && shownPlugin !== undefined && <IntegrationPage key={shownPlugin} />}
					</section>
					<MachinesSection />
					<SandboxSection open={ready} />
					<CloudStorageSection open={ready} />
					<ApprovalsSection open={ready} />
				</IntegrationsProvider>
			</div>
		</section>
	);
}
