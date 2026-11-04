/* Settings → Connectors: the MCP servers the agent may use (src/mcp/). */
import { useQuery } from "@tanstack/react-query";
import { type FormEvent, useEffect, useRef, useState } from "react";
import { api, qk, queryClient } from "../../store/queries.ts";
import { ConfirmingButton } from "../common/ConfirmingButton.tsx";
import { connectorsOpen, handoff } from "./boot.ts";
import { type Connector, type ConnectorNote, type ConnectorTool, connectorsQuery, type GoogleServer, suggestedName } from "./types.ts";

const TOKEN_NOTE = "Leave it empty to sign in instead, where the server offers that. A token is encrypted before it is stored, and never shown again.";
const OFF_NOTE = 'Connectors are off while approvals are off (APPROVALS = "off"): the agent can\'t use these.';

/** List the connectors again (app.js loadConnectors); a failure is the list's own line. */
const reload = () => queryClient.invalidateQueries({ queryKey: qk.connectors });

/** What a run in a connector's row answers: false when nothing changed (a sign-in page to go to), so no reload. */
type Run = () => Promise<unknown>;

/** Off to the server's sign-in page, when the answer has one; it comes back to /connector-callback, then here. */
export async function signIn(answer: Promise<{ signIn?: string }>): Promise<false | undefined> {
	const { signIn: page } = await answer;
	if (!page) return;
	location.assign(page);
	return false;
}

/**
 * Sign out of a connector. One that shares its sign-in with others (Google's, one client for each server) isn't revoked
 * at the server, which would end theirs too: the note says so, over the list's reload.
 */
async function signOut(path: string, name: string): Promise<void> {
	const { sharedWith } = await api<{ sharedWith?: string[] }>(`${path}/sign-out`, { method: "POST" });
	if (sharedWith?.length) {
		handoff.connectorNotice = { text: `Signed out of ${name}, but not revoked at the server: ${sharedWith.join(", ")} share${sharedWith.length === 1 ? "s" : ""} its sign-in. To end them all, remove pi-term's access in your account there.` };
	}
}

export function ConnectorsSection({ open }: { open: boolean }) {
	const { data, error, dataUpdatedAt, errorUpdateCount } = useQuery(connectorsQuery(open));
	const [note, setNote] = useState<ConnectorNote>();
	// Each answer says it again: a sign-in's return once, else whether connectors are off.
	useEffect(() => {
		if (!dataUpdatedAt || !data) return;
		setNote(handoff.connectorNotice ?? (data.enabled ? undefined : { text: OFF_NOTE }));
		handoff.connectorNotice = undefined;
	}, [dataUpdatedAt]);
	useEffect(() => {
		if (errorUpdateCount > 0 && error) setNote({ text: `Could not load connectors: ${error.message}` });
	}, [errorUpdateCount]);
	/**
	 * A button's run in a row: a failure shows on the list's line, then nothing reloads; else the list reloads. false:
	 * nothing changed (off to a sign-in), so no reload.
	 */
	const act = async (run: Run) => {
		try {
			if ((await run()) === false) return;
		} catch (failed) {
			setNote({ text: (failed as Error).message });
			return;
		}
		await reload();
	};
	const servers = data?.servers;
	return (
		<section className="connectors" data-page="connectors" aria-labelledby="connectors-title">
			<h3 id="connectors-title" className="settings-head">
				Your servers (MCP)
			</h3>
			<p className="sheet-note">MCP servers the agent can use: mail, calendars, issue trackers. Tools that change something wait for your approval unless you say otherwise.</p>
			<p id="connectors-note" className={`sheet-note connectors-warn${note?.ok === true ? " connectors-ok" : ""}`} hidden={note === undefined}>
				{note?.text ?? ""}
			</p>
			<ul id="connectors-list" className="connectors-list settings-card">
				{servers === undefined ? null : servers.length > 0 ? servers.map((server) => <ConnectorRow key={server.name} server={server} act={act} failed={(text) => setNote({ text })} />) : <li className="connector-empty">None yet.</li>}
			</ul>
			{data?.google && data.google.length > 0 && <GoogleAdd google={data.google} redirectUri={data.redirectUri} canStore={data.canStoreTokens} existing={new Set(servers?.map((server) => server.name))} />}
			<ConnectorAdd canStoreTokens={data?.canStoreTokens ?? true} redirectUri={data?.redirectUri} />
		</section>
	);
}

/** A button in a connector's row; a failure shows on the list's line, then the list reloads (app.js connectorButton). */
function ConnectorButton({ label, run, act, className = "" }: { label: string; run: Run; act: (run: Run) => Promise<void>; className?: string }) {
	const [running, setRunning] = useState(false);
	return (
		<button
			type="button"
			className={className}
			disabled={running}
			onClick={async () => {
				setRunning(true);
				await act(async () => {
					try {
						return await run();
					} finally {
						setRunning(false);
					}
				});
			}}
		>
			{label}
		</button>
	);
}

function ConnectorRow({ server, act, failed }: { server: Connector; act: (run: Run) => Promise<void>; failed: (text: string) => void }) {
	let where = server.url;
	try {
		where = new URL(server.url).host;
	} catch {}
	const path = `/connectors/${encodeURIComponent(server.name)}`;
	const signsIn = server.credential === "oauth";
	const credential = server.signedOut ? "signed out" : server.signInNeeded ? "sign-in expired" : signsIn ? "signed in" : server.hasToken ? "token saved" : "";
	const facts = [where, [server.source === "config" ? "from MCP_SERVERS" : "", credential].filter(Boolean).join(" · ")].filter(Boolean).join("\n");
	const tools = server.tools;
	return (
		<li className="connector">
			<div className="setting">
				<span className="setting-text" title={server.url}>
					<span>{server.name}</span>
					<small className={server.signInNeeded && !server.signedOut ? "connector-expired" : ""}>{facts}</small>
				</span>
				{signsIn && (server.signedOut || server.signInNeeded) ? (
					<ConnectorButton label="Sign in" className="primary" act={act} run={() => signIn(api(`${path}/sign-in`, { method: "POST" }))} />
				) : (
					<ConnectorButton label="Refresh" act={act} run={() => api(`${path}/refresh`, { method: "POST" })} />
				)}
				{signsIn && !server.signedOut && <ConfirmingButton label="Sign out" onConfirm={() => act(() => signOut(path, server.name))} />}
				{server.source === "settings" && <ConfirmingButton label="Remove" className="danger" onConfirm={() => act(() => api(path, { method: "DELETE" }))} />}
			</div>
			{tools === null ? (
				<p className="sheet-note">Tools not listed yet: tap Refresh.</p>
			) : (
				<details className="connector-tools" open={connectorsOpen.has(server.name)} onToggle={(event) => (event.currentTarget.open ? connectorsOpen.add(server.name) : connectorsOpen.delete(server.name))}>
					<summary>{`${tools.length} ${tools.length === 1 ? "tool" : "tools"} · ${tools.filter((tool) => tool.ask).length} ask first`}</summary>
					<ul className="connector-tool-list">
						{tools.map((tool) => (
							<ConnectorToolRow key={tool.name} server={server.name} tool={tool} failed={failed} />
						))}
					</ul>
				</details>
			)}
		</li>
	);
}

function ConnectorToolRow({ server, tool, failed }: { server: string; tool: ConnectorTool; failed: (text: string) => void }) {
	// The box as tapped, until the list answers again.
	const [pending, setPending] = useState<boolean>();
	return (
		<li>
			<label className="connector-tool">
				<span className="setting-text">
					<span>{tool.name}</span>
					<small>{[tool.unavailable ? "unavailable: pi-term asks only for read access" : tool.readOnly ? "read-only" : "not marked read-only", tool.chosen ? "your choice" : "", tool.description ?? ""].filter(Boolean).join(" · ")}</small>
				</span>
				<span className="connector-ask">Ask first</span>
				<input
					type="checkbox"
					checked={pending ?? tool.ask}
					disabled={pending !== undefined}
					onChange={async (event) => {
						const checked = event.currentTarget.checked;
						setPending(checked);
						// Back to the server's default when it matches, so a later change of the server's hint applies.
						const ask = checked === !tool.readOnly ? null : checked;
						try {
							await api(`/connectors/${encodeURIComponent(server)}/tools/${encodeURIComponent(tool.name)}`, { method: "PUT", body: JSON.stringify({ ask }) });
						} catch (error) {
							setPending(!checked);
							failed((error as Error).message);
						}
						await reload();
						setPending(undefined);
					}}
				/>
			</label>
		</li>
	);
}

const GOOGLE_NEEDS_KEY = "Signing in needs an encryption key first. Run this once: openssl rand -base64 32 | npx wrangler secret put CONNECTORS_KEY.";

/**
 * Add Google's own MCP servers (Gmail, Calendar, Drive, …). Google registers no apps, so it takes an OAuth client from
 * the user's own Google Cloud project; one sign-in page follows another for the servers ticked, each its own connector.
 */
function GoogleAdd({ google, redirectUri, canStore, existing }: { google: GoogleServer[]; redirectUri?: string; canStore: boolean; existing: Set<string> }) {
	const [submit, setSubmit] = useState<"Connect Google" | "Opening sign-in…">("Connect Google");
	const [failure, setFailure] = useState<string>();
	const send = async (event: FormEvent<HTMLFormElement>) => {
		event.preventDefault();
		const data = new FormData(event.currentTarget);
		const picked = google.filter((server) => data.get(`pick-${server.name}`) === "on" && !existing.has(server.name));
		const clientId = String(data.get("clientId") ?? "").trim();
		const clientSecret = String(data.get("clientSecret") ?? "").trim();
		if (picked.length === 0) return setFailure("Tick at least one Google server that isn't added yet.");
		if (!clientId || !clientSecret) return setFailure("Paste the OAuth client's ID and secret.");
		setSubmit("Opening sign-in…");
		setFailure(undefined);
		let leaving = false;
		try {
			const [first, ...rest] = picked;
			const answer = await api<{ signIn?: string }>("/connectors", {
				method: "POST",
				body: JSON.stringify({ name: first.name, url: first.url, oauth: { clientId, clientSecret }, ...(rest.length > 0 && { also: rest.map(({ name, url }) => ({ name, url })) }) }),
			});
			if (answer.signIn) {
				leaving = true;
				location.assign(answer.signIn);
			}
		} catch (error) {
			setFailure((error as Error).message);
		} finally {
			if (!leaving) setSubmit("Connect Google");
		}
	};
	return (
		<details id="google-add" className="connector-add settings-card">
			<summary>Add Google (Gmail, Calendar, Drive)</summary>
			<form id="google-form" className="connector-form" noValidate onSubmit={send}>
				<ol className="google-steps">
					<li>In your Google Cloud project, enable the Gmail, Calendar and Drive APIs and their MCP APIs (gmailmcp, calendarmcp, drivemcp: each name.googleapis.com). Google's Workspace MCP servers are a Developer Preview: the account may need enrolling.</li>
					<li>Google Auth Platform → Audience: set the app to "In production". In "Testing" Google ends the sign-in after 7 days.</li>
					<li>Clients → Create client → Web application. Tick "Use this client for an AI-powered agent" and add this redirect URI:</li>
				</ol>
				<input className="google-redirect" readOnly aria-label="Redirect URI" value={redirectUri ?? `${location.origin}/connector-callback`} onFocus={(event) => event.currentTarget.select()} />
				<fieldset className="google-picks">
					<legend>Servers</legend>
					{google.map((server) => (
						<label key={server.name} className="google-pick">
							<input type="checkbox" name={`pick-${server.name}`} defaultChecked={server.default && !existing.has(server.name)} disabled={existing.has(server.name)} />
							<span>{server.label}</span>
							{existing.has(server.name) && <small>added</small>}
						</label>
					))}
				</fieldset>
				<label>
					OAuth client ID
					<input name="clientId" placeholder="….apps.googleusercontent.com" autoComplete="off" spellCheck={false} disabled={!canStore} />
				</label>
				<label>
					OAuth client secret
					<input name="clientSecret" type="password" autoComplete="off" disabled={!canStore} />
					<small>{canStore ? "Encrypted before it is stored, and never shown again. Reading mail, events and files runs on its own; a draft or a new Drive file asks you first, and nothing else changes." : GOOGLE_NEEDS_KEY}</small>
				</label>
				<p className="connector-error" role="alert" hidden={failure === undefined}>
					{failure}
				</p>
				<button type="submit" className="primary" disabled={submit !== "Connect Google" || !canStore}>
					{submit}
				</button>
			</form>
		</details>
	);
}

/** Add a connector: a URL suggests its name until one is typed; a server that wants a sign-in goes to its page. */
function ConnectorAdd({ canStoreTokens, redirectUri }: { canStoreTokens: boolean; redirectUri?: string }) {
	const add = useRef<HTMLDetailsElement>(null);
	const form = useRef<HTMLFormElement>(null);
	/** Whether the user typed a name, so a URL no longer suggests one. */
	const nameTyped = useRef(false);
	const [submit, setSubmit] = useState<"Connect" | "Connecting…" | "Opening sign-in…">("Connect");
	const [failure, setFailure] = useState<string>();
	const field = (name: string) => form.current?.elements.namedItem(name) as HTMLInputElement;
	const send = async (event: FormEvent<HTMLFormElement>) => {
		event.preventDefault();
		let leaving = false;
		setSubmit("Connecting…");
		setFailure(undefined);
		try {
			const token = field("token");
			const clientId = field("clientId").value.trim();
			const clientSecret = field("clientSecret").value.trim();
			if (clientSecret && !clientId) throw new Error("Give the OAuth client's ID as well as its secret.");
			const answer = await api<{ signIn?: string }>("/connectors", {
				method: "POST",
				body: JSON.stringify({
					name: field("name").value.trim(),
					url: field("url").value.trim(),
					...(token.disabled || !token.value ? {} : { token: token.value }),
					...(clientId && { oauth: { clientId, ...(clientSecret && { clientSecret }) } }),
				}),
			});
			// The server wants a sign-in: its page, then back here.
			if (answer.signIn) {
				leaving = true;
				setSubmit("Opening sign-in…");
				location.assign(answer.signIn);
				return;
			}
			form.current?.reset();
			nameTyped.current = false;
			if (add.current) add.current.open = false;
			await reload();
		} catch (error) {
			setFailure((error as Error).message);
		} finally {
			if (!leaving) setSubmit("Connect");
		}
	};
	return (
		<details id="connector-add" className="connector-add settings-card" ref={add}>
			<summary>Add a connector</summary>
			<form id="connector-form" className="connector-form" noValidate ref={form} onSubmit={send}>
				<label>
					Server URL
					<input
						name="url"
						type="url"
						required
						placeholder="https://example.com/mcp"
						autoComplete="off"
						spellCheck={false}
						onInput={(event) => {
							if (!nameTyped.current) field("name").value = suggestedName(event.currentTarget.value.trim());
						}}
					/>
				</label>
				<label>
					Name
					<input name="name" required maxLength={32} placeholder="mail" autoComplete="off" autoCapitalize="off" spellCheck={false} onInput={(event) => (nameTyped.current = event.currentTarget.value !== "")} />
					<small>Lower-case letters, digits, - or _. The agent calls it by this.</small>
				</label>
				<label>
					Token
					<input name="token" type="password" placeholder="Optional: the server's API key or bearer token" autoComplete="off" disabled={!canStoreTokens} />
					<small id="connector-token-note">
						{canStoreTokens ? TOKEN_NOTE : "Tokens and sign-ins need an encryption key first. Run this once: openssl rand -base64 32 | npx wrangler secret put CONNECTORS_KEY. Servers that need neither work now."}
					</small>
				</label>
				<details className="connector-oauth">
					<summary>OAuth client (for servers that don't register apps)</summary>
					<label>
						Client ID
						<input name="clientId" autoComplete="off" spellCheck={false} disabled={!canStoreTokens} />
					</label>
					<label>
						Client secret
						<input name="clientSecret" type="password" autoComplete="off" disabled={!canStoreTokens} />
						<small>From an OAuth client you made at the service, with {redirectUri ?? `${location.origin}/connector-callback`} as its redirect URI. Used instead of a token.</small>
					</label>
				</details>
				<p id="connector-error" className="connector-error" role="alert" hidden={failure === undefined}>
					{failure}
				</p>
				<button type="submit" className="primary" disabled={submit !== "Connect"}>
					{submit}
				</button>
			</form>
		</details>
	);
}
