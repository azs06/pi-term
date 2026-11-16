/*
 * Settings → Connectors, built in: services built into pi-term (src/plugins/), a row each drawn from GET /plugins, and
 * a page of its own: the setup checklist until it is signed in, then who uses it and how.
 */
import { createContext, type FormEvent, type ReactNode, useContext, useEffect, useRef, useState } from "react";
import { dollars, INTEGRATION_USES, integrationAddButton, integrationsView, integrationUseLine, mainLabel } from "../../state.js";
import { api, qk, queryClient } from "../../store/queries.ts";
import { Icon } from "../common/Icon.tsx";
import { askToConfirm } from "../common/confirm.ts";
import { handoff, integrationsOpen } from "./boot.ts";
import { signIn } from "./Connectors.tsx";
import { CopyRow } from "./CopyRow.tsx";
import { type IntegrationNotice, type Plugin, type PluginField, type PluginsAnswer, type PluginTool, patternList } from "./types.ts";

/** How a tool may run, in the user's words: a read runs unasked unless set to ask; a write always asks. */
const TOOL_SETTING_WORDS: Record<string, string> = { auto: "Runs unasked", ask: "Asks first", off: "Off" };
const ENCRYPTION_COMMAND = "openssl rand -base64 32 | npx wrangler secret put CONNECTORS_KEY";
const CHEVRON = "M8 5l5 5-5 5";
const EXTERNAL_ICON = "M8 5H5.5A1.5 1.5 0 0 0 4 6.5v8A1.5 1.5 0 0 0 5.5 16h8a1.5 1.5 0 0 0 1.5-1.5V12M11 4h5v5M16 4l-7 7";
const TICK = "M4.5 10.5l3.5 3.5L15.5 6";

/** What the dialog hands its integration parts: the last list, and what happens on its page. */
export type IntegrationsShared = {
	/** What GET /plugins said last (kept through a failure). */
	answer: PluginsAnswer | undefined;
	/** Why the last GET /plugins failed, until one answers. */
	failure: string | undefined;
	/** When the list last answered: the page's controls are drawn afresh from each answer, as the server has them. */
	drawn: number;
	failures: number;
	/** The integration whose page is open, or opens next. */
	shown: string | undefined;
	/** Whether its page is the one on screen. */
	onPage: boolean;
	notice: IntegrationNotice | undefined;
	setNotice: (notice: IntegrationNotice | undefined) => void;
	openIntegration: (id: string) => void;
};

const Shared = createContext<IntegrationsShared | undefined>(undefined);

export function IntegrationsProvider({ value, children }: { value: IntegrationsShared; children: ReactNode }) {
	return <Shared value={value}>{children}</Shared>;
}

function useShared(): IntegrationsShared {
	const shared = useContext(Shared);
	if (!shared) throw new Error("IntegrationsProvider is missing");
	return shared;
}

/** List the integrations again (app.js loadIntegrations); a failure is the list's own line. */
export const reloadIntegrations = () => queryClient.invalidateQueries({ queryKey: qk.plugins });

/** What agents are offered may have changed (added, removed, signed in or out): GET /agents is asked again. */
const offeredChanged = () => void queryClient.invalidateQueries({ queryKey: qk.agents });

const pluginPath = (plugin: Plugin) => `/plugins/${encodeURIComponent(plugin.id)}`;

/** Whether it can be signed in to now: the encryption key and its keys are set. */
const canSignIn = (answer: PluginsAnswer, plugin: Plugin) => answer.canStoreSecrets && plugin.missing.length === 0 && (plugin.setup === null || plugin.setup.keys !== null);

const message = (error: unknown) => (error as Error).message;

/* ---------- The Built in group over Your servers ---------- */

export function IntegrationsGroup() {
	const { answer, failure, drawn, failures } = useShared();
	const view = integrationsView(answer, failure);
	const [note, setNote] = useState<string>();
	// Each answer shows what was left to say over the list, once; a failure says why.
	useEffect(() => {
		if (!drawn) return;
		setNote(handoff.integrationsListNote);
		handoff.integrationsListNote = undefined;
	}, [drawn]);
	useEffect(() => {
		if (failures > 0 && failure !== undefined) setNote(`Could not load the built-in connectors: ${failure}`);
	}, [failures]);
	return (
		<section id="integrations-group" className="integrations" data-page="connectors" aria-labelledby="integrations-title" hidden={!view.group}>
			<h2 id="integrations-title" className="settings-head">
				Built in
			</h2>
			<p id="integrations-intro" className="sheet-note" hidden={!view.intro}>
				Ask {mainLabel()} things like “any new X mentions?”. {mainLabel()} uses what you add itself, or hands it to a scout if you choose one. What it reads makes the rest of that turn ask before anything goes out, and every post asks you first.
			</p>
			<p id="integrations-note" className="sheet-note connectors-warn" hidden={note === undefined}>
				{note ?? ""}
			</p>
			{/* A build with none (src/plugins/registry.ts) has no Built in group at all, as before there were any. */}
			<ul id="integrations-list" className="connectors-list settings-card integrations-list">
				{answer?.plugins.map((plugin) => (
					<IntegrationRow key={plugin.id} plugin={plugin} />
				))}
			</ul>
		</section>
	);
}

/** Its tile: the name's first letter on a square, as Claude's and ChatGPT's connector lists show an app's icon. */
function Tile({ plugin }: { plugin: Plugin }) {
	return (
		<span className="integration-tile" data-plugin={plugin.id} aria-hidden="true">
			{plugin.label.slice(0, 1)}
		</span>
	);
}

/** Where it stands, at the row's far end: ready, a button to set it up, or the account it is signed in as. */
function Status({ plugin }: { plugin: Plugin }) {
	if (!plugin.added) return <span className="setting-value">Not added</span>;
	if (plugin.draftOnly) return <span className="setting-value">Drafts only</span>;
	if (plugin.auth === "none") return <span className="setting-value">Ready</span>;
	if (!plugin.supported) return <span className="setting-value">Not available</span>;
	if (plugin.signInNeeded) return <span className="setting-value integration-fault">Sign in again</span>;
	if (plugin.connected) return <span className="setting-value">{plugin.account?.handle ?? "Connected"}</span>;
	return <span className="integration-setup">Set up</span>;
}

function IntegrationRow({ plugin }: { plugin: Plugin }) {
	const { openIntegration } = useShared();
	// Not added: its row still opens its page, and its + sits at its end, a button of its own.
	return (
		<li className={plugin.added ? undefined : "integration-unadded"}>
			<button type="button" className="setting setting-link integration-row" data-plugin={plugin.id} onClick={() => openIntegration(plugin.id)}>
				<Tile plugin={plugin} />
				<span className="setting-text">
					<span>{plugin.label}</span>
					<small>{plugin.tagline ?? plugin.summary}</small>
				</span>
				{plugin.added && <Status plugin={plugin} />}
				{plugin.added && <Icon path={CHEVRON} size={16} />}
			</button>
			{!plugin.added && <AddButton plugin={plugin} />}
		</li>
	);
}

/**
 * Add, a + as the sidebar's are, named for the integration: on, and Main's or an agent's to use from now on (its row,
 * or its page). A failure shows where it was tapped.
 */
function AddButton({ plugin }: { plugin: Plugin }) {
	const { shown, onPage, setNotice } = useShared();
	const [busy, setBusy] = useState(false);
	const view = integrationAddButton(plugin.label);
	return (
		<button
			type="button"
			className="icon-button integration-add"
			aria-label={view.label}
			title={view.label}
			disabled={busy}
			onClick={async () => {
				setBusy(true);
				try {
					await api(`${pluginPath(plugin)}/add`, { method: "POST" });
				} catch (error) {
					if (shown === plugin.id && onPage) setNotice({ plugin: plugin.id, kind: "fault", text: message(error) });
					else handoff.integrationsListNote = `Could not add ${plugin.label}: ${message(error)}`;
				} finally {
					setBusy(false);
				}
				// The agent form asks again what it can offer, as after any change here (IntegrationButton).
				offeredChanged();
				await reloadIntegrations();
			}}
		>
			<Icon path={view.icon} size={18} />
		</button>
	);
}

/* ---------- An integration's page ---------- */

/** The page of the integration shown, drawn from the last list; text typed in its keys and not yet saved stays. */
export function IntegrationPage() {
	const { answer, failure, shown } = useShared();
	if (answer === undefined) return <p className={failure !== undefined ? "sheet-note connectors-warn" : "sheet-note"}>{integrationsView(answer, failure).wait}</p>;
	// Gone from the list: the dialog goes back to Connectors.
	const plugin = answer.plugins.find((each) => each.id === shown);
	if (plugin === undefined) return null;
	const signsIn = plugin.auth === "oauth2" && plugin.supported;
	// The bar names it; under it, its tile and what it does.
	return (
		<>
			<div className="integration-head">
				<Tile plugin={plugin} />
				<p>{plugin.tagline ?? plugin.summary}</p>
			</div>
			<NoticeLine plugin={plugin} answer={answer} />
			{!plugin.added ? (
				<Intro plugin={plugin} />
			) : signsIn && !plugin.connected ? (
				<>
					<SetupChecklist plugin={plugin} answer={answer} />
					<RemoveCard plugin={plugin} />
				</>
			) : (
				<Settings plugin={plugin} answer={answer} />
			)}
		</>
	);
}

/** What its last sign-in or tap came to, in a line: red only for a fault, plain for a sign-in cancelled. */
function NoticeLine({ plugin, answer }: { plugin: Plugin; answer: PluginsAnswer }) {
	const shared = useShared();
	const notice = shared.notice?.plugin === plugin.id ? shared.notice : undefined;
	if (notice === undefined) return null;
	const as = plugin.account?.handle ?? plugin.account?.id;
	const words: Partial<Record<IntegrationNotice["kind"], string>> = {
		"signed-in": `Signed in to ${plugin.label}${as ? ` as ${as}` : ""}.`,
		cancelled: `You cancelled the ${plugin.label} sign-in. Nothing was saved.`,
		// Set as a Worker secret, there is nothing in step 3 to paste it into.
		"invalid-client": `${plugin.label} didn't accept the Client Secret. ${plugin.setup?.keys === "env" ? "Check the Worker secret it is set as." : "Paste it again in step 3."}`,
	};
	const tone = notice.kind === "signed-in" ? "ok" : notice.kind === "cancelled" ? "plain" : "fault";
	return (
		<div className={`integration-notice ${tone}`} role={tone === "fault" ? "alert" : "status"}>
			<span>{words[notice.kind] ?? notice.text}</span>
			{notice.kind === "cancelled" && canSignIn(answer, plugin) && <SignInButton plugin={plugin} label="Sign in again" />}
		</div>
	);
}

/** What an integration's page asks before something it can't take back: the dialog's words and its red button's. */
type Confirm = { title: string; body: string; action: string };

/**
 * A button on an integration's page; a failure shows on its page, then the list reloads. `confirm`: asked first in the
 * app's confirm dialog (a failure then shows there). `run` answering false: leaving for a sign-in page, so no reload.
 */
function IntegrationButton({ label, run, className = "", confirm, disabled = false }: { label: string; run: () => unknown; className?: string; confirm?: Confirm; disabled?: boolean }) {
	const { shown, setNotice } = useShared();
	const [busy, setBusy] = useState(false);
	const go = async () => {
		setBusy(true);
		try {
			if ((await run()) === false) return;
		} catch (error) {
			setNotice({ plugin: shown, kind: "fault", text: message(error) });
		} finally {
			setBusy(false);
		}
		offeredChanged();
		await reloadIntegrations();
	};
	return (
		<button
			type="button"
			className={className || undefined}
			disabled={disabled || busy}
			onClick={() => {
				if (!confirm) return void go();
				askToConfirm({
					...confirm,
					run: async () => {
						await run();
						offeredChanged();
						await reloadIntegrations();
					},
				});
			}}
		>
			{label}
		</button>
	);
}

/** Off to the provider's sign-in page; it comes back to /plugins/<id>/oauth/callback, then to this page. */
function SignInButton({ plugin, label, className = "primary", disabled }: { plugin: Plugin; label: string; className?: string; disabled?: boolean }) {
	return <IntegrationButton label={label} className={className} disabled={disabled} run={() => signIn(api(`${pluginPath(plugin)}/connect`, { method: "POST" }))} />;
}

/** Remove: signed out, off every agent and off the Scout; its keys and settings stay, for adding it again. */
function RemoveButton({ plugin }: { plugin: Plugin }) {
	return (
		<IntegrationButton
			label="Remove"
			className="danger"
			confirm={{ title: `Remove ${plugin.label}?`, body: removeWords(plugin), action: "Remove" }}
			run={() => api(`${pluginPath(plugin)}/remove`, { method: "POST" })}
		/>
	);
}

/** What removing it does, and what stays. */
function removeWords(plugin: Plugin): string {
	return plugin.auth === "none" || !plugin.connected
		? `${mainLabel()} and every agent stop using it. Its settings stay, for when you add it again.`
		: `pi-term signs out of ${plugin.label}, and ${mainLabel()} and every agent stop using it. Its keys and settings stay, for when you add it again.`;
}

/** Not added yet: what it would give an agent, and Add. Nothing of it reaches an agent until then. */
function Intro({ plugin }: { plugin: Plugin }) {
	const posts = plugin.tools.some((tool) => tool.effect === "write");
	return (
		<div className="settings-card">
			<div className="setting">
				<span className="setting-text">
					<span>Not added yet</span>
					<small>{`It gives ${mainLabel()} ${plugin.summary}. Nothing uses it until you add it; then ${mainLabel()} uses it itself or hands it to a scout.${posts ? " Every post asks you first." : ""}`}</small>
				</span>
				<AddButton plugin={plugin} />
			</div>
		</div>
	);
}

/** Remove, last on an added one's page, with what it does. */
function RemoveCard({ plugin }: { plugin: Plugin }) {
	return (
		<div className="settings-card">
			<div className="setting">
				<span className="setting-text">
					<span>{`Remove ${plugin.label}`}</span>
					<small>{removeWords(plugin)}</small>
				</span>
				<RemoveButton plugin={plugin} />
			</div>
		</div>
	);
}

/** A link out of the app, to the provider's own page. */
function OutLink({ label, href }: { label: string; href: string }) {
	return (
		<a className="integration-out" href={href} target="_blank" rel="noopener noreferrer">
			{label}
			<Icon path={EXTERNAL_ICON} size={14} />
		</a>
	);
}

/** Save one setting, then draw the page again; a refusal shows on the page. */
function useSaveSetting(plugin: Plugin) {
	const { setNotice } = useShared();
	return async (key: string, value: unknown) => {
		try {
			await api(`${pluginPath(plugin)}/settings`, { method: "PUT", body: JSON.stringify({ values: { [key]: value } }) });
		} catch (error) {
			setNotice({ plugin: plugin.id, kind: "fault", text: message(error) });
		}
		await reloadIntegrations();
	};
}

function Step({ number, title, done, children }: { number: number; title: string; done: boolean; children?: ReactNode }) {
	return (
		<li className={`setup-step${done ? " done" : ""}`}>
			<span className="setup-mark" aria-label={done ? "Done" : `Step ${number}`}>
				{done ? <Icon path={TICK} size={14} /> : String(number)}
			</span>
			<div className="setup-body">
				<h3>{title}</h3>
				{children}
			</div>
		</li>
	);
}

/**
 * Setting up one that signs in with the user's own app, until it is signed in: numbered steps, each ticked from what
 * the server says now (the encryption key, its keys); the page reloads when the user comes back from the terminal or
 * the provider's console.
 */
function SetupChecklist({ plugin, answer }: { plugin: Plugin; answer: PluginsAnswer }) {
	const { canStoreSecrets, publicUrl } = answer;
	const setup: NonNullable<Plugin["setup"]> = plugin.setup ?? {};
	const keysSet = setup.keys != null;
	const an = /^([aeio]|[fhlmnrsx]\b)/i.test(plugin.label) ? "an" : "a";
	const origin = location.origin;
	const where =
		publicUrl && publicUrl !== origin ? (
			<p className="integration-warn">
				{`You opened pi-term at ${origin}, but ${plugin.label} will send you back to ${publicUrl}. Open pi-term there before you sign in. `}
				<a href={`${publicUrl}/#settings/connectors/${plugin.id}`}>Open there</a>
			</p>
		) : publicUrl ? undefined : (
			<p className="integration-hint">{`Always sign in to ${plugin.label} from this same address.`}</p>
		);
	const writes = plugin.settings.find((field) => field.key === "writes" && field.type === "boolean");
	// Counted from 1: the encryption key, when it is still to set up, is step 1 and moves the rest along.
	const first = canStoreSecrets ? 1 : 2;
	return (
		<ol className="setup-steps">
			{!canStoreSecrets && (
				<Step number={1} title="Encryption key" done={false}>
					<p>pi-term encrypts sign-ins with a key only your Worker has. Run this once in your pi-term folder.</p>
					<CopyRow label="Terminal" value={ENCRYPTION_COMMAND} />
					<IntegrationButton label="Check again" run={() => undefined} />
				</Step>
			)}
			<Step number={first} title={`Create ${an} ${plugin.label} app`} done={keysSet}>
				{setup.create && <p>{setup.create}</p>}
				{setup.console && <OutLink label={`Open ${plugin.label} developer console`} href={setup.console} />}
			</Step>
			<Step number={first + 1} title="Turn on sign-in for the app" done={false}>
				{setup.signIn && <p>{setup.signIn}</p>}
				{setup.callback && <CopyRow label="Callback URI" value={setup.callback} />}
				{setup.website && <CopyRow label="Website URL" value={setup.website} />}
				{where}
			</Step>
			<Step number={first + 2} title="Paste its keys" done={keysSet}>
				{setup.keys === "env" ? <p>Set as Worker secrets.</p> : <KeysForm plugin={plugin} canStoreSecrets={canStoreSecrets} />}
			</Step>
			<Step number={first + 3} title="Sign in" done={false}>
				{writes && <PostingCheck plugin={plugin} field={writes} />}
				<SignInButton plugin={plugin} label={`Sign in with ${plugin.label}`} disabled={!canSignIn(answer, plugin)} />
				<p className="integration-hint">{`You'll go to ${plugin.label} and come back here.`}</p>
			</Step>
		</ol>
	);
}

/** Whether it may post, asked before signing in: the sign-in asks for the write scopes too. */
function PostingCheck({ plugin, field }: { plugin: Plugin; field: PluginField }) {
	const save = useSaveSetting(plugin);
	// The box as tapped, until the list answers again.
	const [pending, setPending] = useState<boolean>();
	return (
		<label className="setup-check">
			<input
				type="checkbox"
				checked={pending ?? field.value === true}
				disabled={pending !== undefined}
				onChange={async (event) => {
					setPending(event.currentTarget.checked);
					await save("writes", event.currentTarget.checked);
					setPending(undefined);
				}}
			/>
			<span>Let pi-term post for me (every post asks you first)</span>
		</label>
	);
}

/** Its app's keys to paste (those not set as Worker secrets): sealed once saved, and never shown again. */
function KeysForm({ plugin, canStoreSecrets }: { plugin: Plugin; canStoreSecrets: boolean }) {
	const { setNotice } = useShared();
	const [saving, setSaving] = useState(false);
	const fields = plugin.settings.filter((field) => field.type === "secret" && field.signIn && !field.fromEnv);
	const submit = async (event: FormEvent<HTMLFormElement>) => {
		event.preventDefault();
		const inputs = [...event.currentTarget.querySelectorAll<HTMLInputElement>("input[data-key]")];
		const values = Object.fromEntries(inputs.filter((input) => input.value.trim()).map((input) => [input.dataset.key, input.value.trim()]));
		if (Object.keys(values).length === 0) return;
		setSaving(true);
		try {
			await api(`${pluginPath(plugin)}/settings`, { method: "PUT", body: JSON.stringify({ values }) });
			for (const input of inputs) input.value = "";
		} catch (error) {
			setNotice({ plugin: plugin.id, kind: "fault", text: message(error) });
		}
		await reloadIntegrations();
		setSaving(false);
	};
	return (
		<form className="setup-keys" noValidate onSubmit={submit}>
			{fields.map((field) => (
				<label key={field.key}>
					<span>
						{field.label}
						{field.set && <small>Saved</small>}
					</span>
					<input type="password" autoComplete="off" spellCheck={false} placeholder={field.set ? "Saved" : ""} disabled={!canStoreSecrets} data-key={field.key} />
				</label>
			))}
			<button type="submit" disabled={!canStoreSecrets || saving}>
				Save
			</button>
		</form>
	);
}

/** How it stands, in a line: signed in as whom and what it may do, or what it needs. */
function integrationState(plugin: Plugin): string {
	if (plugin.draftOnly) return `Drafts only: pi-term doesn't read or post on ${plugin.label}.`;
	if (plugin.auth === "none") return "Ready. No sign-in needed.";
	if (!plugin.supported) return `Its sign-in (${plugin.auth}) isn't supported yet.`;
	const as = plugin.account?.handle ?? plugin.account?.id;
	const can = plugin.settings.some((field) => field.key === "writes") ? ` · can read${plugin.writes ? " and post" : ""}` : "";
	if (plugin.connected) return `${plugin.auth === "oauth2" ? "Signed in" : "Connected"}${as ? ` as ${as}` : ""}${can}`;
	return plugin.auth === "oauth2" ? "Not signed in" : "Not connected";
}

function Line({ words, tone, commands = [], children }: { words: string; tone: string; commands?: string[]; children?: ReactNode }) {
	return (
		<div className={`setting integration-line ${tone}`}>
			<span className="setting-text">
				<span>{words}</span>
				{commands.map((command) => (
					<CopyRow key={command} label="Terminal" value={command} />
				))}
			</span>
			{children}
		</div>
	);
}

/**
 * Once it is set up (or needs nothing): how it stands, the questions its sign-in asks, who uses it, its settings, its
 * tools, what it cost today, then signing out, last. Drawn afresh from each answer of the list (keyed by it), as the
 * server has every value now.
 */
function Settings({ plugin, answer }: { plugin: Plugin; answer: PluginsAnswer }) {
	const { drawn } = useShared();
	return <SettingsCards key={drawn} plugin={plugin} answer={answer} />;
}

function SettingsCards({ plugin, answer }: { plugin: Plugin; answer: PluginsAnswer }) {
	const path = pluginPath(plugin);
	const connect = plugin.auth === "api-key" && plugin.supported && !plugin.connected;
	const as = plugin.account?.handle ?? plugin.account?.id ?? "this account";
	const questions = plugin.settings.filter((each) => each.ask && plugin.connected && !each.answered);
	const fields = plugin.settings.filter((field) => !(field.type === "secret" && field.signIn) && !(field.ask && !field.answered));
	// What it cost today, as pi-term estimates it (the provider's bill is the real count), against its daily stop.
	const { today = 0, limit = null } = plugin.spend ?? {};
	const reached = limit !== null && today >= limit;
	return (
		<>
			<div className="settings-card">
				<div className="setting">
					<span className="setting-text">
						<span>{integrationState(plugin)}</span>
					</span>
					{connect && answer.canStoreSecrets && plugin.missing.length === 0 && <IntegrationButton label="Connect" className="primary" run={() => api(`${path}/connect`, { method: "POST" })} />}
				</div>
				{plugin.signInNeeded ? (
					<Line words={`${plugin.label}'s sign-in ran out.`} tone="fault">
						<SignInButton plugin={plugin} label="Sign in again" />
					</Line>
				) : (
					plugin.writesNeedSignIn && (
						<Line words="Posting is allowed, but this sign-in can't post yet." tone="warn">
							<SignInButton plugin={plugin} label="Sign in again" />
						</Line>
					)
				)}
				{connect && !answer.canStoreSecrets && <Line words="Keys need an encryption key first. Run this once in your pi-term folder." tone="warn" commands={[ENCRYPTION_COMMAND]} />}
				{connect && answer.canStoreSecrets && plugin.missing.length > 0 && (
					<Line words={`Set ${plugin.missing.join(" and ")} as Worker ${plugin.missing.length === 1 ? "secret" : "secrets"} first. Run this in your pi-term folder.`} tone="warn" commands={plugin.missing.map((key) => `npx wrangler secret put ${key}`)} />
				)}
				{/* One that needs no sign-in says this of itself; what a provider said of a sign-in is its answer. */}
				{!plugin.draftOnly && plugin.problem?.reason && <Line words={plugin.auth === "none" ? plugin.problem.reason : `${plugin.label} said: ${plugin.problem.reason}`} tone={plugin.auth === "none" ? "plain" : "fault"} />}
				{!plugin.draftOnly && plugin.problem?.sunset && <Line words={`${plugin.label} ends this access: ${plugin.problem.sunset}.`} tone="plain" />}
			</div>
			{questions.map((field) => (
				<Question key={field.key} plugin={plugin} field={field} as={as} />
			))}
			{plugin.usedBy && (
				<div className="settings-card integration">
					<UsedBy plugin={plugin} usedBy={plugin.usedBy} />
				</div>
			)}
			{fields.length > 0 && (
				<div className="settings-card integration">
					{fields.map((field) => (
						<Field key={field.key} plugin={plugin} field={field} canStoreSecrets={answer.canStoreSecrets} />
					))}
				</div>
			)}
			{plugin.tools.length > 0 && (
				<div className="settings-card integration">
					<Tools plugin={plugin} />
				</div>
			)}
			{(limit !== null || today > 0) && (
				<div className="settings-card">
					<div className="setting">
						<span className="setting-text">
							<span>{`Spending today: ${dollars(today)}${limit === null ? "" : ` of ${dollars(limit)}`}`}</span>
							<small className={reached ? "connector-expired" : undefined}>
								{reached ? `The daily stop is reached: nothing more goes to ${plugin.label} until midnight UTC. ` : "Estimated; resets at midnight UTC. "}
								{plugin.setup?.spendLimit && <OutLink label={`Set a hard limit in ${plugin.label}'s console`} href={plugin.setup.spendLimit} />}
							</small>
						</span>
					</div>
				</div>
			)}
			{plugin.supported && plugin.auth !== "none" && plugin.connected ? (
				<div className="settings-card">
					<div className="setting integration-actions">
						<IntegrationButton label="Check" run={() => api(`${path}/check`, { method: "POST" })} />
						<IntegrationButton
							label={plugin.auth === "oauth2" ? "Sign out" : "Disconnect"}
							className="danger"
							confirm={{
								title: plugin.auth === "oauth2" ? `Sign out of ${plugin.label}?` : `Disconnect ${plugin.label}?`,
								body: `pi-term forgets ${as === "this account" ? "the account" : as}, and ${mainLabel()} can't use ${plugin.label} until you ${plugin.auth === "oauth2" ? "sign in" : "connect"} again. Its keys and settings stay.`,
								action: plugin.auth === "oauth2" ? "Sign out" : "Disconnect",
							}}
							run={() => api(`${path}/sign-out`, { method: "POST" })}
						/>
						<RemoveButton plugin={plugin} />
					</div>
				</div>
			) : (
				<RemoveCard plugin={plugin} />
			)}
		</>
	);
}

/** A setting asked once, of the account signed in ("Did you create this X app with @handle?"): Yes or No. */
function Question({ plugin, field, as }: { plugin: Plugin; field: PluginField; as: string }) {
	const save = useSaveSetting(plugin);
	const [busy, setBusy] = useState<boolean>();
	const choices: [string, boolean][] = [
		["Yes", true],
		["No", false],
	];
	return (
		<div className="settings-card">
			<div className="setting">
				<span className="setting-text">
					<span>{field.ask?.replace("{handle}", as)}</span>
					{field.help && <small>{field.help}</small>}
				</span>
				<div className="integration-actions">
					{choices.map(([label, value]) => (
						<button
							key={label}
							type="button"
							disabled={busy === value}
							onClick={async () => {
								setBusy(value);
								await save(field.key, value);
								setBusy(undefined);
							}}
						>
							{label}
						</button>
					))}
				</div>
			</div>
		</div>
	);
}

/**
 * Who uses it (src/agents/scouts.ts): Main itself, or a scout Main's requests for it go to, the shared Scout or an agent
 * of its own, which pi-term makes the first time Main asks.
 */
function UsedBy({ plugin, usedBy }: { plugin: Plugin; usedBy: NonNullable<Plugin["usedBy"]> }) {
	const { setNotice } = useShared();
	const [busy, setBusy] = useState(false);
	const { use } = usedBy;
	return (
		<div className="setting">
			<span className="setting-text">
				<span>Used by</span>
				<small>{integrationUseLine(plugin.label, usedBy)}</small>
			</span>
			<div className="segmented" role="group" aria-label={`Who uses ${plugin.label}`}>
				{(INTEGRATION_USES as [string, string][]).map(([value, label]) => (
					<button
						key={value}
						type="button"
						aria-pressed={use === value}
						disabled={busy}
						onClick={async () => {
							if (use === value) return;
							setBusy(true);
							try {
								await api(`${pluginPath(plugin)}/use`, { method: "PUT", body: JSON.stringify({ use: value }) });
							} catch (error) {
								setNotice({ plugin: plugin.id, kind: "fault", text: message(error) });
							}
							await reloadIntegrations();
							setBusy(false);
						}}
					>
						{value === "main" ? mainLabel() : label}
					</button>
				))}
			</div>
		</div>
	);
}

/**
 * The DOM's change event (on leaving the field or Enter), not React's onChange, which is every keystroke: a typed
 * value is saved once, as typed.
 */
function onCommit(handler: (input: HTMLInputElement) => void) {
	return (input: HTMLInputElement | null) => {
		if (!input) return;
		const changed = () => handler(input);
		input.addEventListener("change", changed);
		return () => input.removeEventListener("change", changed);
	};
}

/** A setting's row: its name, then a control by its type. A secret is never shown, only whether it is set. */
function Field({ plugin, field, canStoreSecrets }: { plugin: Plugin; field: PluginField; canStoreSecrets: boolean }) {
	const saveSetting = useSaveSetting(plugin);
	const [busy, setBusy] = useState(false);
	const save = async (value: unknown) => {
		setBusy(true);
		await saveSetting(field.key, value);
		setBusy(false);
	};
	let help = field.help;
	let control: ReactNode;
	if (field.type === "boolean") {
		control = <input className="switch" type="checkbox" role="switch" defaultChecked={field.value === true} disabled={busy} aria-label={field.label} onChange={(event) => save(event.currentTarget.checked)} />;
	} else if (field.type === "enum") {
		control = (
			<select defaultValue={typeof field.value === "string" ? field.value : undefined} disabled={busy} aria-label={field.label} onChange={(event) => save(event.currentTarget.value)}>
				{(field.options ?? []).map((option) => (
					<option key={option} value={option}>
						{option}
					</option>
				))}
			</select>
		);
	} else if (field.type === "secret") {
		// Set while signed in, it is what the sign-in uses: sign out to change it.
		const locked = field.signIn === true && plugin.connected;
		if (locked) help = [field.help, "Sign out to change it"].filter(Boolean).join(". ");
		control = (
			<input
				type="password"
				autoComplete="off"
				placeholder={field.set ? "Saved" : "Not set"}
				disabled={!canStoreSecrets || locked || busy}
				aria-label={field.label}
				ref={onCommit((input) => void (input.value.trim() && save(input.value.trim())))}
			/>
		);
	} else {
		const shown = field.type === "list" ? ((field.value as string[] | null) ?? []).join(", ") : ((field.value as string | number | null) ?? "");
		control = (
			<input
				type={field.type === "number" ? "number" : "text"}
				defaultValue={String(shown)}
				autoComplete="off"
				spellCheck={false}
				disabled={busy}
				aria-label={field.label}
				ref={onCommit((input) => {
					const value = input.value.trim();
					void save(value === "" ? null : field.type === "number" ? Number(value) : field.type === "list" ? patternList(value) : value);
				})}
			/>
		);
	}
	return (
		<label className="setting">
			<span className="setting-text">
				<span>{field.label}</span>
				{help && <small>{help}</small>}
			</span>
			{control}
		</label>
	);
}

/** Its tools, folded: each with how it may run, only tighter than its default (a write always asks). */
function Tools({ plugin }: { plugin: Plugin }) {
	const asking = plugin.tools.filter((tool) => tool.setting === "ask").length;
	const off = plugin.tools.filter((tool) => tool.setting === "off").length;
	return (
		<details className="connector-tools" open={integrationsOpen.has(plugin.id)} onToggle={(event) => (event.currentTarget.open ? integrationsOpen.add(plugin.id) : integrationsOpen.delete(plugin.id))}>
			<summary>{[`${plugin.tools.length} ${plugin.tools.length === 1 ? "tool" : "tools"}`, `${asking} ask first`, off > 0 ? `${off} off` : ""].filter(Boolean).join(" · ")}</summary>
			<ul className="connector-tool-list">
				{plugin.tools.map((tool) => (
					<ToolRow key={tool.name} plugin={plugin} tool={tool} />
				))}
			</ul>
		</details>
	);
}

function ToolRow({ plugin, tool }: { plugin: Plugin; tool: PluginTool }) {
	const { setNotice } = useShared();
	const [busy, setBusy] = useState(false);
	const facts = [tool.effect === "read" ? "reads" : "posts or changes something", tool.offered ? "" : "not offered while approvals are off", tool.description];
	return (
		<li>
			<label className="connector-tool">
				<span className="setting-text">
					<span>{tool.name}</span>
					<small>{facts.filter(Boolean).join(" · ")}</small>
				</span>
				<select
					aria-label={`How ${tool.name} may run`}
					defaultValue={tool.setting}
					disabled={busy}
					onChange={async (event) => {
						const setting = event.currentTarget.value;
						setBusy(true);
						try {
							await api(`${pluginPath(plugin)}/tools/${encodeURIComponent(tool.name)}`, { method: "PUT", body: JSON.stringify({ setting }) });
						} catch (error) {
							setNotice({ plugin: plugin.id, kind: "fault", text: message(error) });
						}
						await reloadIntegrations();
						setBusy(false);
					}}
				>
					{tool.choices.map((choice) => (
						<option key={choice} value={choice}>
							{TOOL_SETTING_WORDS[choice] ?? choice}
						</option>
					))}
				</select>
			</label>
		</li>
	);
}
