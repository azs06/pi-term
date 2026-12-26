import { PageSkeleton } from "../pages/PageSkeleton.tsx";
import { toast } from "../../lib/toast.ts";
import { useQuery } from "@tanstack/react-query";
import { type FormEvent, useEffect, useRef, useState } from "react";
import { api, qk, queryClient } from "../../store/queries.ts";
import { askToConfirm } from "../common/confirm.ts";
import { PLUS_ICON } from "../common/icons.ts";
import { connectorsOpen, handoff } from "./boot.ts";
import { CopyRow } from "./CopyRow.tsx";
import { type Connector, type ConnectorDependents, type ConnectorNote, type ConnectorTool, connectorsQuery, suggestedName } from "./types.ts";
import { connectorAccessLines } from "../../state.js";
import { Dialog } from "../common/Dialog.tsx";
import { RowTile } from "./RowTile.tsx";

const TOKEN_NOTE = "Leave it empty to sign in instead, where the server offers that. A token is encrypted before it is stored, and never shown again.";
export const ENCRYPTION_COMMAND = "openssl rand -base64 32 | npx wrangler secret put CONNECTORS_KEY";
const OFF_NOTE = 'Connectors are off while approvals are off (APPROVALS = "off"): the agent can\'t use these.';

const reload = () => queryClient.invalidateQueries({ queryKey: qk.connectors });
/** After a removal that changed agents: their settings read their records again. */
const reloadAgents = () => queryClient.invalidateQueries({ queryKey: qk.agents });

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
	const { data, error, dataUpdatedAt, errorUpdateCount, isFetching } = useQuery(connectorsQuery(open));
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
				MCP servers and APIs
			</h2>
			<p className="sheet-note">External tool servers and web APIs. Write actions ask for approval by default.</p>
			<p id="connectors-note" className={`sheet-note connectors-warn${note?.ok === true ? " connectors-ok" : ""}`} hidden={note === undefined}>
				{note?.text ?? ""}
			</p>
			{!data && isFetching && <PageSkeleton layout="list" label="Loading servers" />}
			<ul id="connectors-list" hidden={!data} className="connectors-list settings-card">
				{servers === undefined ? null : servers.length > 0 ? servers.map((server) => <ConnectorRow key={server.name} server={server} others={servers.filter((each) => each.name !== server.name).map((each) => each.name)} act={act} failed={(text) => setNote({ text })} />) : <li className="connector-empty">Nothing connected yet.</li>}
			</ul>
			<ConnectorAdd canStoreTokens={data?.canStoreTokens ?? true} />
			<ApiAdd canStoreTokens={data?.canStoreTokens ?? true} />
		</section>
	);
}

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

const listed = (names: string[]) => names.join(", ").replace(/, ([^,]*)$/, " and $1");

/**
 * Removing a connector agents are on: who they are, and the choice the removal needs, to take it off them or move them
 * to another connector, whose difference in tools and approvals is shown before anything is applied.
 */
function ConnectorRemoveDialog({ server, deps, others, close }: { server: Connector; deps: ConnectorDependents | undefined; others: string[]; close: (removed: boolean) => void }) {
	const [mode, setMode] = useState<"detach" | "replace">("detach");
	const [target, setTarget] = useState("");
	const [access, setAccess] = useState<ConnectorDependents["access"]>();
	const [busy, setBusy] = useState(false);
	const [failed, setFailed] = useState<string>();
	const path = `/connectors/${encodeURIComponent(server.name)}`;
	const open = deps !== undefined;
	useEffect(() => {
		setMode("detach");
		setTarget(others[0] ?? "");
		setFailed(undefined);
	}, [open]);
	// What the chosen replacement would change, asked each time it is chosen: nothing is applied by looking.
	useEffect(() => {
		setAccess(undefined);
		if (!open || mode !== "replace" || !target) return;
		let current = true;
		api<ConnectorDependents>(`${path}/agents?with=${encodeURIComponent(target)}`).then(
			(answer) => current && setAccess(answer.access),
			(error: Error) => current && setFailed(error.message),
		);
		return () => {
			current = false;
		};
	}, [open, mode, target]);
	const agents = deps?.agents ?? [];
	const names = agents.map((agent) => agent.name);
	const mentioned = (deps?.references ?? []).map((agent) => agent.name);
	const waiting = mode === "replace" && (!target || access === undefined);
	const remove = async () => {
		setBusy(true);
		setFailed(undefined);
		try {
			await api(`${path}?agents=${mode}${mode === "replace" ? `&with=${encodeURIComponent(target)}` : ""}`, { method: "DELETE" });
			await Promise.all([reload(), reloadAgents()]);
			close(true);
		} catch (error) {
			setFailed((error as Error).message);
		} finally {
			setBusy(false);
		}
	};
	return (
		<Dialog className="token chat-delete connector-remove" aria-labelledby="connector-remove-title" open={open} onClose={() => close(false)} closeOnBackdrop>
			<form
				method="dialog"
				onSubmit={(event) => {
					event.preventDefault();
					void remove();
				}}
			>
				<p id="connector-remove-title" className="token-title">{`Remove ${server.name}?`}</p>
				<p>{`${listed(names)} ${names.length === 1 ? "uses" : "use"} it. PiTerm deletes its ${server.credential === "oauth" ? "sign-in" : server.hasToken ? "token" : "settings"} and everything allowed for its tools.`}</p>
				<fieldset className="connector-remove-choice">
					<legend className="visually-hidden">What happens to those agents</legend>
					<label className="agent-check">
						<input type="radio" name="connector-remove-mode" checked={mode === "detach"} onChange={() => setMode("detach")} />
						<span>{`Take it off ${names.length === 1 ? names[0] : "them"}`}</span>
					</label>
					<label className="agent-check">
						<input type="radio" name="connector-remove-mode" checked={mode === "replace"} disabled={others.length === 0} onChange={() => setMode("replace")} />
						<span>{others.length === 0 ? "Replace it (no other connector to move to)" : "Replace it with"}</span>
						{others.length > 0 && (
							<select aria-label="Replacement connector" value={target} disabled={mode !== "replace"} onChange={(event) => setTarget(event.target.value)}>
								{others.map((name) => (
									<option key={name} value={name}>
										{name}
									</option>
								))}
							</select>
						)}
					</label>
				</fieldset>
				{mode === "detach" && <p className="sheet-note">{`${names.length === 1 ? "It keeps" : "They keep"} working without ${server.name}'s tools. A connector added later under this name is not given back to ${names.length === 1 ? "it" : "them"}.`}</p>}
				{mode === "replace" && (
					<ul className="connector-remove-access" aria-label={`What changes with ${target}`}>
						{access === undefined && !failed && <li>Comparing…</li>}
						{connectorAccessLines(access).map((line) => (
							<li key={line.text} className={line.warn ? "connector-expired" : undefined}>
								{line.text}
							</li>
						))}
					</ul>
				)}
				{mentioned.length > 0 && <p className="sheet-note">{`${listed(mentioned)} ${mentioned.length === 1 ? "names" : "name"} ${server.name} in ${mentioned.length === 1 ? "its" : "their"} brief, purpose or notes. Those words aren't changed: review them after.`}</p>}
				{failed && (
					<p className="sheet-note connectors-warn" role="alert">
						{failed}
					</p>
				)}
				<div className="chat-delete-actions">
					<button type="button" className="ghost" onClick={() => close(false)}>
						Cancel
					</button>
					<button type="submit" className="danger-button" disabled={busy || waiting}>
						{mode === "replace" ? "Replace and remove" : "Remove"}
					</button>
				</div>
			</form>
		</Dialog>
	);
}

function ConnectorRow({ server, others, act, failed }: { server: Connector; others: string[]; act: (run: Run) => Promise<void>; failed: (text: string) => void }) {
	// Set while the removal's dialog is asked: the agents on it, read when Remove was pressed.
	const [removing, setRemoving] = useState<ConnectorDependents>();
	let where = server.url;
	try {
		where = new URL(server.url).host;
	} catch {}
	const path = `/connectors/${encodeURIComponent(server.name)}`;
	const signsIn = server.credential === "oauth";
	const credential = server.signedOut ? "signed out" : server.signInNeeded ? "sign-in expired" : signsIn ? "signed in" : server.hasToken ? (server.api ? "key saved" : "token saved") : "";
	const facts = [where, [server.source === "config" ? "from MCP_SERVERS" : "", server.api ? "API" : "", credential].filter(Boolean).join(" · ")].filter(Boolean).join("\n");
	const tools = server.tools;
	return (
		<li className="connector">
			<div className="setting">
				<RowTile letter={server.name} />
				<span className="setting-text" title={server.url}>
					<span>{server.name}</span>
					<small className={server.signInNeeded && !server.signedOut ? "connector-expired" : ""}>{facts}</small>
				</span>
				{signsIn && (server.signedOut || server.signInNeeded) ? (
					<ConnectorButton label="Sign in" className="primary" act={act} run={() => signIn(api(`${path}/sign-in`, { method: "POST" }))} />
				) : server.api ? null : (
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
						onClick={async () => {
							// Who is on it first: with agents, the removal asks what becomes of them (ConnectorRemoveDialog).
							let deps: ConnectorDependents;
							try {
								deps = await api<ConnectorDependents>(`${path}/agents`);
							} catch (error) {
								failed((error as Error).message);
								return;
							}
							if (deps.agents.length > 0) return setRemoving(deps);
							const mentioned = deps.references.map((agent) => agent.name);
							askToConfirm({
								title: `Remove ${server.name}?`,
								body: `No agent is set to use it. Main stops using its tools, and PiTerm deletes its ${signsIn ? "sign-in" : server.hasToken ? "token" : "settings"}. You can connect it again with its URL.${mentioned.length > 0 ? ` ${listed(mentioned)} ${mentioned.length === 1 ? "names" : "name"} it in ${mentioned.length === 1 ? "its" : "their"} brief, purpose or notes: review those after.` : ""}`,
								action: "Remove",
								run: async () => {
									await api(path, { method: "DELETE" });
									await Promise.all([reload(), reloadAgents()]);
								},
							});
						}}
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
			<ConnectorRemoveDialog server={server} deps={removing} others={others} close={() => setRemoving(undefined)} />
		</li>
	);
}

function ConnectorToolRow({ server, tool, failed }: { server: string; tool: ConnectorTool; failed: (text: string) => void }) {
	// The box as tapped, until the list answers again.
	const [pending, setPending] = useState<boolean>();
	// Nothing to choose, so no box: one that can't be changed reads as broken.
	if (tool.alwaysAsks) {
		return (
			<li>
				<div className="connector-tool connector-tool-fixed">
					<span className="setting-text">
						<span>{tool.name}</span>
						<small>{tool.description}</small>
					</span>
					<span className="connector-ask">Always asks</span>
				</div>
			</li>
		);
	}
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
							toast("success", "Tool setting saved.");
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

function ConnectorAdd({ canStoreTokens }: { canStoreTokens: boolean }) {
	const add = useRef<HTMLDetailsElement>(null);
	const form = useRef<HTMLFormElement>(null);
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
				<RowTile icon={PLUS_ICON} add />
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

/** A server's error, which starts in lower case, as a sentence of its own. */
const sentence = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/** A web API without an MCP server (src/mcp/api.ts): its address, a key, and optionally its OpenAPI description. */
function ApiAdd({ canStoreTokens }: { canStoreTokens: boolean }) {
	const add = useRef<HTMLDetailsElement>(null);
	const form = useRef<HTMLFormElement>(null);
	const nameTyped = useRef(false);
	const [busy, setBusy] = useState(false);
	const [failure, setFailure] = useState<string>();
	const send = async (event: FormEvent<HTMLFormElement>) => {
		event.preventDefault();
		const value = (name: string) => ((form.current?.elements.namedItem(name) as HTMLInputElement | null)?.value ?? "").trim();
		setBusy(true);
		setFailure(undefined);
		try {
			await api("/connectors", { method: "POST", body: JSON.stringify({ name: value("name"), url: value("url"), token: value("key"), test: value("test"), api: { header: value("header"), docs: value("docs") } }) });
			form.current?.reset();
			nameTyped.current = false;
			if (add.current) add.current.open = false;
			await reload();
		} catch (error) {
			setFailure(sentence((error as Error).message));
		} finally {
			setBusy(false);
		}
	};
	return (
		<details id="api-add" className="connector-add settings-card" ref={add}>
			<summary>
				<RowTile icon={PLUS_ICON} add />
				Connect an API
			</summary>
			<form id="api-form" className="connector-form" noValidate ref={form} onSubmit={send}>
				<label>
					API address
					<input
						name="url"
						type="url"
						required
						placeholder="https://api.example.com/v1"
						autoComplete="off"
						spellCheck={false}
						onInput={(event) => {
							const name = form.current?.elements.namedItem("name") as HTMLInputElement | null | undefined;
							if (name && !nameTyped.current) name.value = suggestedName(event.currentTarget.value.trim());
						}}
					/>
					<small>The agent can only reach paths under this address.</small>
				</label>
				<label>
					Name
					<input name="name" required maxLength={32} placeholder="shop" autoComplete="off" autoCapitalize="off" spellCheck={false} onInput={(event) => (nameTyped.current = event.currentTarget.value !== "")} />
					<small>Lower-case letters, digits, - or _. The agent calls it by this.</small>
				</label>
				<label>
					Key
					<input name="key" type="password" placeholder="Optional" autoComplete="off" disabled={!canStoreTokens} />
					<small>{canStoreTokens ? "Encrypted before it is stored, and never shown again. Prefer a read-only key if you only need to read." : "Keys need an encryption key first. Run this once in your PiTerm folder:"}</small>
				</label>
				{!canStoreTokens && <CopyRow label="Terminal" value={ENCRYPTION_COMMAND} />}
				<details className="connector-tools connector-more">
					<summary>More options</summary>
					<div>
						<label>
							Key header
							<input name="header" placeholder="X-API-Key" autoComplete="off" autoCapitalize="off" spellCheck={false} />
							<small>Only if the API wants the key in its own header. Otherwise it goes as a bearer token.</small>
						</label>
						<label>
							OpenAPI link
							<input name="docs" type="url" placeholder="https://example.com/openapi.json" autoComplete="off" spellCheck={false} />
							<small>Lets the agent look up what the API can do. OpenAPI 3, in JSON.</small>
						</label>
						<label>
							Test path
							<input name="test" placeholder="/me" autoComplete="off" autoCapitalize="off" spellCheck={false} />
							<small>Read once when you connect, to check that the key works.</small>
						</label>
					</div>
				</details>
				<p className="connector-error" role="alert" hidden={failure === undefined}>
					{failure}
				</p>
				<button type="submit" className="primary" disabled={busy}>
					{busy ? "Connecting…" : "Connect"}
				</button>
			</form>
		</details>
	);
}
