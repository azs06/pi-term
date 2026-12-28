/*
 * Where the cloud machine runs (src/cloud/sandbox.ts): Cloudflare, built in, or the user's own account at another
 * provider. The server says which there are and what each needs, so a new one shows here by itself. A key typed here is
 * sent once and never comes back.
 */
import { useQuery } from "@tanstack/react-query";
import { type FormEvent, useEffect, useRef, useState } from "react";
import { toast } from "../../lib/toast.ts";
import { dollars, sandboxSizeLabel } from "../../state.js";
import { api, qk, queryClient } from "../../store/queries.ts";
import { askToConfirm } from "../common/confirm.ts";
import { Icon } from "../common/Icon.tsx";
import { CHEVRON_RIGHT_ICON, CLOUD_ICON, PLUS_ICON } from "../common/icons.ts";
import { askWakeCloudMachine, formatStorageBytes, formatStorageDate, useCloudStorageCleaning } from "./CloudStorage.tsx";
import { cloudUsageWords } from "./CloudUsage.tsx";
import { ENCRYPTION_COMMAND } from "./Connectors.tsx";
import { CopyRow } from "./CopyRow.tsx";
import { RowTile } from "./RowTile.tsx";
import {
	type CloudStorageAnswer,
	type CloudUsageAnswer,
	type SandboxAnswer,
	type SandboxProvider,
	type SandboxSize,
	cloudStorageQuery,
	cloudUsageQuery,
	hourlyRate,
	sandboxQuery,
} from "./types.ts";

type Sandbox = Extract<SandboxAnswer, { configured: true }>;

const PUBLISH_COMMAND = "npm run image -- --public ghcr.io/OWNER/pi-term-runner";

/** What to say while the machine is still up somewhere other than where its next start goes. */
export function movingWords(sandbox: Sandbox): string | undefined {
	if (sandbox.running === null || sandbox.running === sandbox.chosen) return undefined;
	const label = (id: string) => sandbox.providers.find((each) => each.id === id)?.label ?? id;
	return `Still running on ${label(sandbox.running)}. Next start uses ${label(sandbox.chosen)}.`;
}

const SIZE_WORDS: Record<string, string> = {
	tiny: "Notes, small scripts",
	standard: "Most work",
	large: "Big builds, test suites",
};

/** What to say while the machine is up at another size than its next start gets. */
export function resizingWords({ size, runningSize }: Pick<Sandbox, "size" | "runningSize">): string | undefined {
	if (runningSize === null || runningSize === size) return undefined;
	return `Running at ${sandboxSizeLabel(runningSize)} now. Next start uses ${sandboxSizeLabel(size)}.`;
}

/** A setup command with what has been typed so far: `{app}` is the field of that name. */
export function commandWith(command: string, typed: Record<string, string>): string {
	return command.replace(/\{(\w+)\}/g, (_match, name: string) => typed[name]?.trim() || name.toUpperCase());
}

/** Compact session cap label: "2 hours" → "2h max", "45 minutes" → "45m max". */
function lifetimeShort(lifetime: string): string {
	const hours = /^(\d+)\s+hours?$/i.exec(lifetime.trim());
	if (hours) return `${hours[1]}h max`;
	const minutes = /^(\d+)\s+minutes?$/i.exec(lifetime.trim());
	if (minutes) return `${minutes[1]}m max`;
	return `${lifetime} max`;
}

/** Single-line compact specs, preserving exact GiB/GB units. */
function compactSpecs(size: string): string {
	const match = /(\d+)\s+CPUs?,\s*([\d.]+)\s+GiB\s+memory,\s*([\d.]+)\s+GB\s+disk/i.exec(size);
	if (match) return `${match[1]} vCPU, ${match[2]} GiB RAM, ${match[3]} GB disk`;
	return size;
}

/** Duration and outcome of the last complete start, e.g. "Last start 18s" or "Last start failed after 3m". */
export function lastStartWords(usage: Extract<CloudUsageAnswer, { configured: true }> | undefined): string | undefined {
	const last = usage?.timings?.find((each) => each.kind === "start" && !each.partial);
	if (last === undefined) return undefined;
	const s = Math.round(last.totalMs / 1000);
	const dur = s < 60 ? `${s}s` : `${Math.floor(s / 60)}m${s % 60 === 0 ? "" : ` ${s % 60}s`}`;
	return last.ok ? `Last start ${dur}` : `Last start failed after ${dur}`;
}

/** Change it, and show the server's answer. */
async function change(path: string, method: "PUT" | "DELETE", body?: unknown): Promise<Sandbox> {
	const answer = await api<Sandbox>(path, { method, ...(body !== undefined && { body: JSON.stringify(body) }) });
	queryClient.setQueryData(qk.sandbox, answer);
	return answer;
}

export function SandboxSection({ open }: { open: boolean }) {
	const { data, error } = useQuery(sandboxQuery(open));
	const storageQuery = useQuery(cloudStorageQuery(open));
	const usageQuery = useQuery(cloudUsageQuery(open));
	const [failure, setFailure] = useState<string>();
	const [openDrawer, setOpenDrawer] = useState<string>();
	const drafts = useRef<Record<string, Record<string, string>>>({});
	const drawerTrigger = useRef<HTMLElement | null>(null);
	const drawerEl = useRef<HTMLDivElement | null>(null);
	const prevUsageAwake = useRef<boolean | undefined>(undefined);

	const sandbox = data?.configured ? data : undefined;
	const storage = storageQuery.data?.configured ? storageQuery.data : undefined;
	const usage = usageQuery.data?.configured ? usageQuery.data : undefined;

	// Usage polls while awake; when it flips to asleep or awake, refresh storage and sandbox so the overview stays in sync.
	useEffect(() => {
		const awake = usage?.awake;
		if (awake !== undefined && prevUsageAwake.current !== undefined && prevUsageAwake.current !== awake) {
			void queryClient.invalidateQueries({ queryKey: qk.cloudStorage });
			void queryClient.invalidateQueries({ queryKey: qk.sandbox });
		}
		if (awake !== undefined) prevUsageAwake.current = awake;
	}, [usage?.awake]);

	const added = sandbox?.providers.filter((each) => each.state !== "off") ?? [];
	const more = sandbox?.providers.filter((each) => each.state === "off") ?? [];
	const rows = sandbox ? (sandbox.hasImage ? [...added, ...more] : added) : [];
	const drawerProvider = openDrawer ? sandbox?.providers.find((each) => each.id === openDrawer && each.setup !== undefined) : undefined;
	const moving = sandbox && movingWords(sandbox);
	const resizing = sandbox && resizingWords(sandbox);
	const problem = failure ?? (error === null ? undefined : `Couldn't load: ${error.message}`);

	// Focus the inline form's first enabled input (or heading) on open, and return focus to the trigger on close.
	const prevDrawer = useRef<string | undefined>(undefined);
	useEffect(() => {
		const id = drawerProvider?.id;
		if (id !== undefined && id !== prevDrawer.current) {
			const node = drawerEl.current;
			const target = node?.querySelector<HTMLElement>("input:not(:disabled)") ?? node?.querySelector<HTMLElement>("button");
			target?.focus();
			node?.scrollIntoView?.({ block: "nearest" });
		} else if (id === undefined && prevDrawer.current !== undefined) {
			const back = drawerTrigger.current;
			drawerTrigger.current = null;
			if (back?.isConnected) back.focus();
		}
		prevDrawer.current = id;
	}, [drawerProvider?.id]);

	const toggleDrawer = (id: string, trigger: HTMLElement | null) => {
		setOpenDrawer((cur) => {
			if (cur === id) return undefined;
			drawerTrigger.current = trigger;
			return id;
		});
	};
	const closeDrawer = (id?: string) => setOpenDrawer((cur) => (id === undefined || cur === id ? undefined : cur));

	if (data?.configured === false) {
		return (
			<section id="setting-sandbox" data-page="sandbox" aria-labelledby="sandbox-title">
				<h2 id="sandbox-title" className="settings-head">
					Sandbox
				</h2>
				<p className="sheet-note">This deployment has no cloud machine.</p>
			</section>
		);
	}

	const providerNote = [sandbox && storage?.keepsWorkspace !== false ? "Workspace carries over between providers." : "", moving ?? ""]
		.filter(Boolean)
		.join(" ");

	return (
		<>
			{sandbox && (
				<SandboxOverview
					sandbox={sandbox}
					storage={storage}
					storagePending={storageQuery.isPending}
					storageError={storageQuery.error instanceof Error ? storageQuery.error.message : undefined}
					usage={usage}
					usageError={usageQuery.error instanceof Error ? usageQuery.error.message : undefined}
					refreshing={storageQuery.isFetching}
				/>
			)}
			<section id="setting-sandbox" data-page="sandbox" aria-labelledby="sandbox-title">
				<h2 id="sandbox-title" className="settings-head">
					Provider
				</h2>
				{providerNote && <p className="sheet-note">{providerNote}</p>}
				{problem !== undefined && (
					<p id="sandbox-error" className="connector-error" role="alert">
						{problem}
					</p>
				)}
				{sandbox && (
					<>
						<ul id="sandbox-list" className="connectors-list settings-card">
							{rows.map((provider) => {
								const isDrawer = drawerProvider?.id === provider.id;
								const drawerId = `sandbox-drawer-${provider.id}`;
								return (
									<ProviderRow
										key={provider.id}
										provider={provider}
										sandbox={sandbox}
										drawerOpen={isDrawer}
										drawerId={drawerId}
										drawerRef={isDrawer ? drawerEl : undefined}
										draft={drafts.current[provider.id]}
										onDraft={(values) => {
											drafts.current[provider.id] = values;
										}}
										onToggleDrawer={(trigger) => toggleDrawer(provider.id, trigger)}
										onCloseDrawer={() => closeDrawer(provider.id)}
										onSaved={() => {
											delete drafts.current[provider.id];
											closeDrawer(provider.id);
										}}
										onRemoved={() => {
											delete drafts.current[provider.id];
											closeDrawer(provider.id);
										}}
										failed={setFailure}
									/>
								);
							})}
						</ul>
						{more.length > 0 && !sandbox.hasImage && (
							<div className="settings-card sandbox-publish-card">
								<p className="sheet-note">{`${listed(more.map((each) => each.label))} can run the cloud machine on your own account once its image is published. Publish it once from your PiTerm folder, then commit and deploy.`}</p>
								<div className="connector-form">
									<CopyRow label="Terminal" value={PUBLISH_COMMAND} />
								</div>
							</div>
						)}
					</>
				)}
			</section>
			{sandbox && sandbox.sizes.length > 1 && (
				<section id="setting-sandbox-size" data-page="sandbox" aria-labelledby="sandbox-size-title">
					<h2 id="sandbox-size-title" className="settings-head">
						Size
					</h2>
					<p className="sheet-note">
						Default machine size. Override per agent or in chat with <code className="sandbox-inline-code">@sandbox-tiny</code>,{" "}
						<code className="sandbox-inline-code">@sandbox-standard</code>, or <code className="sandbox-inline-code">@sandbox-large</code>. Using a tag moves the chat to the cloud machine until you move it back.
						{resizing !== undefined && ` ${resizing}`}
					</p>
					<ul id="sandbox-sizes" className="connectors-list settings-card">
						{sandbox.sizes.map((each) => (
							<SizeRow key={each.id} size={each} sandbox={sandbox} failed={setFailure} />
						))}
					</ul>
				</section>
			)}
		</>
	);
}

function SandboxOverview({
	sandbox,
	storage,
	storagePending,
	storageError,
	usage,
	usageError,
	refreshing,
}: {
	sandbox: Sandbox;
	storage: Extract<CloudStorageAnswer, { configured: true }> | undefined;
	storagePending: boolean;
	storageError: string | undefined;
	usage: Extract<CloudUsageAnswer, { configured: true }> | undefined;
	usageError: string | undefined;
	refreshing: boolean;
}) {
	const [waking, setWaking] = useState(false);
	const [wakeError, setWakeError] = useState<string>();
	const cleaning = useCloudStorageCleaning();

	// Single consistent running state: prefer storage when loaded so pill and Wake/Refresh never disagree.
	const isRunning = storage !== undefined ? storage.awake : usage !== undefined ? usage.awake : sandbox.running !== null;
	const activeProviderId = isRunning && sandbox.running !== null ? sandbox.running : sandbox.chosen;
	const activeProvider = sandbox.providers.find((each) => each.id === activeProviderId);
	const activeLabel = activeProvider?.label ?? activeProviderId;
	const activeSize = isRunning && sandbox.runningSize !== null ? sandbox.runningSize : sandbox.size;
	const activeSizeInfo = sandbox.sizes.find((each) => each.id === activeSize);
	const activeSpecText = activeSizeInfo?.size ?? activeProvider?.size;
	const overviewSub = [activeProvider?.about?.replace(/\.$/, ""), activeSpecText ? compactSpecs(activeSpecText) : ""].filter(Boolean).join(" · ");
	const usageWords = usage ? cloudUsageWords(usage) : undefined;
	const startWord = lastStartWords(usage);
	const report = storage?.report ?? null;

	const wake = () => {
		setWakeError(undefined);
		askWakeCloudMachine({
			start: () => setWaking(true),
			end: () => setWaking(false),
			fail: (message) => setWakeError(message),
		});
	};

	const refresh = () => {
		setWakeError(undefined);
		void queryClient.invalidateQueries({ queryKey: qk.cloudStorage });
		void queryClient.invalidateQueries({ queryKey: qk.cloudUsage });
		void queryClient.invalidateQueries({ queryKey: qk.sandbox });
	};

	const showKpis = Boolean(usageWords || usageError || storage || storagePending || storageError);

	return (
		<section id="setting-sandbox-overview" data-page="sandbox" aria-labelledby="sandbox-overview-title">
			<h2 id="sandbox-overview-title" className="settings-head">
				Sandbox
			</h2>
			<p className="sheet-note">Runs agents in the cloud when your machines are offline. Stops after 5m idle.</p>
			<div className="settings-card sandbox-overview">
				<div className="setting sandbox-overview-head">
					<RowTile icon={CLOUD_ICON} online={isRunning} />
					<span className="setting-text">
						<span className="sandbox-overview-title-row">
							<span>{sandbox.sizes.length > 1 ? `${activeLabel} · ${sandboxSizeLabel(activeSize)}` : activeLabel}</span>
							{isRunning ? (
								<span className="setting-live-pill">
									<span className="setting-live-dot" aria-hidden="true" />
									Running
								</span>
							) : (
								<span className="setting-pill sandbox-sleep-pill">
									<span className="sandbox-sleep-dot" aria-hidden="true" />
									Asleep
								</span>
							)}
						</span>
						{overviewSub && <small>{overviewSub}</small>}
					</span>
					{storage &&
						(storage.awake ? (
							<button type="button" className="ghost" disabled={refreshing || cleaning} onClick={refresh}>
								Refresh
							</button>
						) : (
							<button type="button" className="ghost" disabled={waking} onClick={wake}>
								{waking ? "Waking…" : "Wake machine"}
							</button>
						))}
				</div>

				{wakeError !== undefined && (
					<p id="sandbox-wake-error" className="connector-error sandbox-overview-error" role="alert">
						{wakeError}
					</p>
				)}

				{showKpis && (
					<div className="sandbox-kpis">
						<div className="sandbox-kpi">
							<span className="sandbox-kpi-label">{usageWords?.month ?? "This month"}</span>
							{usageWords ? (
								<>
									<span className="sandbox-kpi-val">{usageWords.range}</span>
									<span className="sandbox-kpi-sub">
										{[usageWords.awake, usageWords.since, "est. list price"].filter(Boolean).join(" · ")}
									</span>
									{startWord && <span className="sandbox-kpi-sub">{startWord}</span>}
								</>
							) : usageError ? (
								<>
									<span className="sandbox-kpi-val">—</span>
									<span className="sandbox-kpi-sub">{`Couldn't load: ${usageError}`}</span>
								</>
							) : (
								<>
									<span className="sandbox-kpi-val">—</span>
									<span className="sandbox-kpi-sub">Checking…</span>
								</>
							)}
						</div>

						<div className="sandbox-kpi">
							<span className="sandbox-kpi-label">Disk</span>
							{report ? (
								<>
									<span className="sandbox-kpi-val">{`${formatStorageBytes(report.disk.usedBytes)} / ${formatStorageBytes(report.disk.totalBytes)}`}</span>
									<span className="sandbox-kpi-sub">{`${formatStorageBytes(report.disk.freeBytes)} free`}</span>
								</>
							) : storagePending ? (
								<>
									<span className="sandbox-kpi-val">—</span>
									<span className="sandbox-kpi-sub">Checking…</span>
								</>
							) : storageError ? (
								<>
									<span className="sandbox-kpi-val">—</span>
									<span className="sandbox-kpi-sub">Couldn't load</span>
								</>
							) : (
								<>
									<span className="sandbox-kpi-val">—</span>
									<span className="sandbox-kpi-sub">{storage?.awake ? "Not measured yet" : "Machine asleep"}</span>
								</>
							)}
						</div>

						<div className="sandbox-kpi">
							<span className="sandbox-kpi-label">Last saved</span>
							{storagePending ? (
								<>
									<span className="sandbox-kpi-val">—</span>
									<span className="sandbox-kpi-sub">Checking…</span>
								</>
							) : storageError ? (
								<>
									<span className="sandbox-kpi-val">—</span>
									<span className="sandbox-kpi-sub">Couldn't load</span>
								</>
							) : (
								<>
									<span className="sandbox-kpi-val">
										{storage?.lastSave ? formatStorageDate(storage.lastSave.savedAt) : storage?.keepsWorkspace === false ? "Off" : "Not yet"}
									</span>
									<span className="sandbox-kpi-sub">
										{storage?.lastSave?.size !== undefined
											? `${formatStorageBytes(storage.lastSave.size)} packed`
											: storage?.keepsWorkspace === false
												? "Workspace saving off"
												: "Workspace backup"}
									</span>
								</>
							)}
						</div>
					</div>
				)}
				{usageWords && (
					<p className="sandbox-overview-note">
						Estimates use list prices (upper bound assumes full CPU while awake) and exclude plan allowances or network charges.
					</p>
				)}
			</div>
		</section>
	);
}

function SizeRow({ size: { id, size, hourly, mostUsd }, sandbox, failed }: { size: SandboxSize; sandbox: Sandbox; failed: (text: string | undefined) => void }) {
	const [busy, setBusy] = useState(false);
	const label = sandboxSizeLabel(id);
	const chosen = sandbox.size === id;
	const use = async () => {
		if (chosen || busy) return;
		setBusy(true);
		failed(undefined);
		try {
			await change("/sandbox", "PUT", { size: id });
			toast("success", `Cloud machine starts at ${label} from now on.`);
		} catch (error) {
			failed((error as Error).message);
		} finally {
			setBusy(false);
		}
	};
	return (
		<li className="connector" data-size={id}>
			<div className="setting">
				<RowTile letter={label} online={sandbox.runningSize === id} />
				<span className="setting-text">
					<span>{label}</span>
					<small>{[compactSpecs(size), SIZE_WORDS[id]].filter(Boolean).join(" · ")}</small>
				</span>
				<span className="sandbox-row-end">
					<span className="sandbox-row-rate">{`${hourlyRate(hourly)} · max ${dollars(mostUsd)}`}</span>
					{chosen ? (
						<span className="setting-value sandbox-row-state">In use</span>
					) : (
						<button type="button" className="ghost" aria-label={`Use ${label}`} disabled={busy} onClick={() => void use()}>
							Use
						</button>
					)}
				</span>
			</div>
		</li>
	);
}

const listed = (names: string[]) => new Intl.ListFormat("en", { type: "conjunction" }).format(names);

function ProviderRow({
	provider,
	sandbox,
	drawerOpen,
	drawerId,
	drawerRef,
	draft,
	onDraft,
	onToggleDrawer,
	onCloseDrawer,
	onSaved,
	onRemoved,
	failed,
}: {
	provider: SandboxProvider;
	sandbox: Sandbox;
	drawerOpen: boolean;
	drawerId: string;
	drawerRef: React.RefObject<HTMLDivElement | null> | undefined;
	draft: Record<string, string> | undefined;
	onDraft: (values: Record<string, string>) => void;
	onToggleDrawer: (trigger: HTMLElement | null) => void;
	onCloseDrawer: () => void;
	onSaved: () => void;
	onRemoved: () => void;
	failed: (text: string | undefined) => void;
}) {
	const [busy, setBusy] = useState(false);
	const { id, label, about, size, lifetime, hourly, state, reason, update, setup } = provider;
	const chosen = sandbox.chosen === id;
	const online = sandbox.running === id;
	const subline = [about.replace(/\.$/, ""), compactSpecs(size), lifetimeShort(lifetime)].filter(Boolean).join(" · ");

	const act = async (run: () => Promise<unknown>, done?: string) => {
		setBusy(true);
		failed(undefined);
		try {
			await run();
			if (done !== undefined) toast("success", done);
		} catch (error) {
			failed((error as Error).message);
		} finally {
			setBusy(false);
		}
	};

	if (state === "off") {
		const nameId = `sandbox-provider-name-${id}`;
		const descId = `sandbox-provider-desc-${id}`;
		return (
			<li className="connector sandbox-add-item" data-provider={id}>
				<button
					type="button"
					className="setting setting-link sandbox-add-toggle"
					aria-expanded={drawerOpen}
					aria-controls={drawerId}
					aria-labelledby={nameId}
					aria-describedby={descId}
					onClick={(event) => onToggleDrawer(event.currentTarget)}
				>
					<RowTile icon={PLUS_ICON} add />
					<span className="setting-text">
						<span id={nameId}>{`Set up ${label}`}</span>
						<small id={descId}>{subline}</small>
					</span>
					<span className="sandbox-row-end">
						<span className="sandbox-row-rate">{hourlyRate(hourly)}</span>
						<Icon path={CHEVRON_RIGHT_ICON} size={16} className={`icon setting-chevron${drawerOpen ? " is-open" : ""}`} />
					</span>
				</button>
				{drawerOpen && setup && (
					<div ref={drawerRef} id={drawerId} className="sandbox-inline-form" data-drawer-provider={id}>
						<ProviderForm
							key={`${id}:${state}`}
							provider={provider}
							canStoreKeys={sandbox.canStoreKeys}
							draft={draft}
							onDraft={onDraft}
							onCancel={onCloseDrawer}
							onSaved={onSaved}
						/>
					</div>
				)}
			</li>
		);
	}

	const canRetry = state === "failed" || update?.failed !== undefined;
	return (
		<li className="connector" data-provider={id}>
			<div className="setting">
				<RowTile letter={label} online={online} />
				<span className="setting-text">
					<span>{label}</span>
					<small>{subline}</small>
					{state === "building" && <small>Building machine image… This takes a few minutes.</small>}
					{state === "failed" && <small className="setting-blocked">{`Image build failed: ${reason}`}</small>}
					{update !== undefined && update.failed === undefined && (
						<small>Updating machine image… Starts from the previous copy until ready.</small>
					)}
					{update?.failed !== undefined && (
						<small className="setting-blocked">{`Image update failed: ${update.failed}. Still using the previous copy.`}</small>
					)}
				</span>
				<span className="sandbox-row-end">
					<span className="sandbox-row-rate">{hourlyRate(hourly)}</span>
					{chosen && <span className="setting-value sandbox-row-state">In use</span>}
					{!chosen && state === "ready" && (
						<button
							type="button"
							className="ghost"
							aria-label={`Use ${label}`}
							disabled={busy}
							onClick={() => void act(() => change("/sandbox", "PUT", { provider: id }), `Cloud machine starts on ${label} from now on.`)}
						>
							Use
						</button>
					)}
					{canRetry && (
						<button
							type="button"
							className="ghost"
							aria-label={update === undefined ? `Try setting up ${label} again` : `Try updating ${label} again`}
							disabled={busy}
							onClick={() => void act(() => change(`/sandbox/providers/${id}`, "PUT", { config: valuesOf(setup) }))}
						>
							Try again
						</button>
					)}
					{setup && (
						<button
							type="button"
							className="ghost"
							aria-label={`${label} details`}
							aria-expanded={drawerOpen}
							aria-controls={drawerId}
							onClick={(event) => onToggleDrawer(event.currentTarget)}
						>
							{drawerOpen ? "Close" : "Details"}
						</button>
					)}
					{setup && (
						<button
							type="button"
							className="ghost danger"
							aria-label={`Remove ${label}`}
							onClick={() =>
								askToConfirm({
									title: `Remove ${label}?`,
									body: `PiTerm forgets its key.${chosen ? " The cloud machine starts on Cloudflare from now on." : ""}${sandbox.running === id ? " The one running there stops as usual." : ""} Nothing at ${label} is deleted.`,
									action: "Remove",
									run: async () => {
										await change(`/sandbox/providers/${id}`, "DELETE");
										onRemoved();
									},
								})
							}
						>
							Remove
						</button>
					)}
				</span>
			</div>
			{drawerOpen && setup && (
				<div ref={drawerRef} id={drawerId} className="sandbox-inline-form" data-drawer-provider={id}>
					<ProviderForm
						key={`${id}:${state}`}
						provider={provider}
						canStoreKeys={sandbox.canStoreKeys}
						draft={draft}
						onDraft={onDraft}
						onCancel={onCloseDrawer}
						onSaved={onSaved}
					/>
				</div>
			)}
		</li>
	);
}

const valuesOf = (setup: SandboxProvider["setup"]): Record<string, string> => Object.fromEntries((setup?.fields ?? []).map(({ name, value }) => [name, value ?? ""]));

function ProviderForm({
	provider: { id, label, state, setup },
	canStoreKeys,
	draft,
	onDraft,
	onCancel,
	onSaved,
}: {
	provider: SandboxProvider;
	canStoreKeys: boolean;
	draft: Record<string, string> | undefined;
	onDraft: (values: Record<string, string>) => void;
	onCancel: () => void;
	onSaved: () => void;
}) {
	const form = useRef<HTMLFormElement>(null);
	const [typed, setTyped] = useState(() => ({ ...valuesOf(setup), ...draft }));
	const [busy, setBusy] = useState(false);
	const [failure, setFailure] = useState<string>();
	if (setup === undefined) return null;
	const isNew = state === "off";
	const send = async (event: FormEvent<HTMLFormElement>) => {
		event.preventDefault();
		const key = form.current?.elements.namedItem("key") as HTMLInputElement;
		setBusy(true);
		setFailure(undefined);
		try {
			await change(`/sandbox/providers/${id}`, "PUT", { config: typed, key: key.value });
			key.value = "";
			toast("success", isNew ? `${label} is set up.` : `${label} is updated.`);
			onSaved();
		} catch (error) {
			setFailure((error as Error).message);
		} finally {
			setBusy(false);
		}
	};
	return (
		<form className="connector-form" noValidate ref={form} onSubmit={send}>
			{setup.fields.map((field) => (
				<label key={field.name}>
					{field.label}
					<input
						name={field.name}
						required
						value={typed[field.name] ?? ""}
						placeholder={field.placeholder}
						autoComplete="off"
						autoCapitalize="off"
						spellCheck={false}
						onChange={(event) => {
							const next = { ...typed, [field.name]: event.currentTarget.value };
							setTyped(next);
							onDraft(next);
						}}
					/>
					{field.hint && <small>{field.hint}</small>}
				</label>
			))}
			{setup.steps.map((step) => (
				<div key={step.text} className="sandbox-step">
					<p>{step.text}</p>
					{step.command !== undefined && <CopyRow label="Terminal" value={commandWith(step.command, typed)} />}
				</div>
			))}
			<label>
				{setup.key.label}
				<input
					name="key"
					type="password"
					required={isNew}
					placeholder={isNew ? setup.key.placeholder : "Leave empty to keep the one saved"}
					autoComplete="off"
					disabled={!canStoreKeys}
				/>
				<small>{canStoreKeys ? setup.key.hint : "Keys need an encryption key first. Run this once in your PiTerm folder:"}</small>
			</label>
			{!canStoreKeys && <CopyRow label="Terminal" value={ENCRYPTION_COMMAND} />}
			{failure !== undefined && (
				<p className="connector-error" role="alert">
					{failure}
				</p>
			)}
			<div className="sandbox-form-actions">
				<button type="submit" className="primary" disabled={busy || !canStoreKeys}>
					{busy ? `Checking with ${label}…` : isNew ? `Set up ${label}` : "Save"}
				</button>
				<button type="button" className="ghost" onClick={onCancel}>
					Cancel
				</button>
			</div>
		</form>
	);
}
