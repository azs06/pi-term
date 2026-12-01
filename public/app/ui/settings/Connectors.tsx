/* Settings → Connectors: the MCP servers the agent may use (src/mcp/). */
import { useQuery } from "@tanstack/react-query";
import { type FormEvent, useEffect, useRef, useState } from "react";
import { api, qk, queryClient } from "../../store/queries.ts";
import { askToConfirm } from "../common/confirm.ts";
import { Icon } from "../common/Icon.tsx";
import { PLUS_ICON } from "../common/icons.ts";
import { connectorsOpen, handoff } from "./boot.ts";
import { CopyRow } from "./CopyRow.tsx";
import { type Connector, type ConnectorNote, type ConnectorTool, connectorsQuery, suggestedName } from "./types.ts";

const TOKEN_NOTE = "Leave it empty to sign in instead, where the server offers that. A token is encrypted before it is stored, and never shown again.";
const ENCRYPTION_COMMAND = "openssl rand -base64 32 | npx wrangler secret put CONNECTORS_KEY";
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
			<h2 id="connectors-title" className="settings-head">
				Your MCP servers
			</h2>
			<p className="sheet-note">Servers that give the agent more tools: mail, calendars, issue trackers. A tool that changes something waits for your approval unless you say otherwise.</p>
			<p id="connectors-note" className={`sheet-note connectors-warn${note?.ok === true ? " connectors-ok" : ""}`} hidden={note === undefined}>
				{note?.text ?? ""}
			</p>
			<ul id="connectors-list" className="connectors-list settings-card">
				{servers === undefined ? null : servers.length > 0 ? servers.map((server) => <ConnectorRow key={server.name} server={server} act={act} failed={(text) => setNote({ text })} />) : <li className="connector-empty">No servers yet. Connect one with its URL, below.</li>}
			</ul>
			<ConnectorAdd canStoreTokens={data?.canStoreTokens ?? true} />
		</section>
	);
}

/** A button in a connector's row; a failure shows on the list's line, then the list reloads (app.js connectorButton). */
function ConnectorButton({ label, run, act, className = "ghost" }: { label: string; run: Run; act: (run: Run) => Promise<void>; className?: string }) {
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
				{signsIn && !server.signedOut && (
					<button
						type="button"
						className="ghost"
						onClick={() =>
							askToConfirm({
								title: `Sign out of ${server.name}?`,
								body: `PiTerm forgets its sign-in, and the agent can't use ${server.name}'s tools until you sign in again.`,
								action: "Sign out",
								run: async () => {
									await api(`${path}/sign-out`, { method: "POST" });
									await reload();
								},
							})
						}
					>
						Sign out
					</button>
				)}
				{server.source === "settings" && (
					<button
						type="button"
						className="ghost danger"
						onClick={() =>
							askToConfirm({
								title: `Remove ${server.name}?`,
								body: `The agent stops using its tools, and PiTerm deletes its ${signsIn ? "sign-in" : server.hasToken ? "token" : "settings"}. You can connect it again with its URL.`,
								action: "Remove",
								run: async () => {
									await api(path, { method: "DELETE" });
									await reload();
								},
							})
						}
					>
						Remove
					</button>
				)}
			</div>
			{tools === null ? (
				<p className="sheet-note">Tools not listed yet: choose Refresh.</p>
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
					<small>{[tool.readOnly ? "read-only" : "not marked read-only", tool.chosen ? "your choice" : "", tool.description ?? ""].filter(Boolean).join(" · ")}</small>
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

/** Add a connector: a URL suggests its name until one is typed; a server that wants a sign-in goes to its page. */
function ConnectorAdd({ canStoreTokens }: { canStoreTokens: boolean }) {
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
			const answer = await api<{ signIn?: string }>("/connectors", {
				method: "POST",
				body: JSON.stringify({ name: field("name").value.trim(), url: field("url").value.trim(), ...(token.disabled || !token.value ? {} : { token: token.value }) }),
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
			<summary>
				<Icon path={PLUS_ICON} size={16} />
				Connect a server
			</summary>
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
					<small id="connector-token-note">{canStoreTokens ? TOKEN_NOTE : "Tokens and sign-ins need an encryption key first. Servers that need neither work now. Run this once in your PiTerm folder:"}</small>
				</label>
				{!canStoreTokens && <CopyRow label="Terminal" value={ENCRYPTION_COMMAND} />}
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
