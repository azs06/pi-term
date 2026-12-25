/* MCP clients that may operate the agents (src/mcp/access.ts): who is connected, whom each reaches, and what it may do. */
import { useQuery } from "@tanstack/react-query";
import { type FormEvent, useRef, useState } from "react";
import { ago, claudeMcpCommand, mcpReachText } from "../../state.js";
import { agentsQuery, api, qk, queryClient } from "../../store/queries.ts";
import { useMainName } from "../agents/main.ts";
import { askToConfirm } from "../common/confirm.ts";
import { PLUS_ICON, TERMINAL_ICON } from "../common/icons.ts";
import { CopyRow } from "./CopyRow.tsx";
import { RowTile } from "./RowTile.tsx";
import { type McpAccessAnswer, type McpClientAccess, type McpClientView, mcpAccessQuery } from "./types.ts";

const NEW_ACCESS: McpClientAccess = { all: false, agents: [], main: false, can: { message: true, pause: true, resume: false } };
const ACTIONS: [keyof McpClientAccess["can"], string, string][] = [
	["message", "Send work and read answers", "Each message counts toward the agent's daily runs"],
	["pause", "Pause agents", ""],
	["resume", "Resume agents", "Lets it start an agent you paused"],
];

const take = (answer: McpAccessAnswer) => queryClient.setQueryData(qk.mcpAccess, { ...answer, added: undefined });

export function McpAccessSection({ open }: { open: boolean }) {
	const { data, error } = useQuery(mcpAccessQuery(open));
	const [failure, setFailure] = useState<string>();
	// A new client's token, shown this once: the server never sends it again.
	const [added, setAdded] = useState<McpAccessAnswer["added"]>();
	const [access, setAccess] = useState(NEW_ACCESS);
	const [busy, setBusy] = useState(false);
	const form = useRef<HTMLFormElement>(null);
	const details = useRef<HTMLDetailsElement>(null);
	const add = async (event: FormEvent<HTMLFormElement>) => {
		event.preventDefault();
		setBusy(true);
		setFailure(undefined);
		try {
			const name = String(new FormData(event.currentTarget).get("name") ?? "").trim();
			const answer = await api<McpAccessAnswer>("/mcp-access", { method: "POST", body: JSON.stringify({ name, ...access }) });
			take(answer);
			setAdded(answer.added);
			setAccess(NEW_ACCESS);
			form.current?.reset();
			if (details.current) details.current.open = false;
		} catch (failed) {
			setFailure((failed as Error).message);
		} finally {
			setBusy(false);
		}
	};
	const clients = data?.clients ?? [];
	const url = `${location.origin}${data?.path ?? ""}`;
	const warning = failure ?? (error && !data ? `Couldn't load MCP access: ${error.message}` : undefined);
	return (
		<section className="connectors mcp-access" data-page="connectors" aria-labelledby="mcp-access-title">
			<h2 id="mcp-access-title" className="settings-head">
				MCP access
			</h2>
			<p className="sheet-note">Use your agents from Claude Code or another MCP client. You choose which agents each one reaches. It can't approve anything: what an agent does outside PiTerm still asks you here.</p>
			{warning && (
				<p className="sheet-note connectors-warn" role="alert">
					{warning}
				</p>
			)}
			<ul className="connectors-list settings-card" hidden={!data}>
				{clients.length === 0 ? <li className="connector-empty">Nothing connected yet.</li> : clients.map((client) => <ClientRow key={client.id} client={client} failed={setFailure} removed={() => setAdded((shown) => (shown?.id === client.id ? undefined : shown))} />)}
			</ul>
			{added && data && (
				<div className="settings-card event-secret" role="status">
					<p className="sheet-note">{`${added.name} was added. Copy this now: its token isn't shown again.`}</p>
					<CopyRow label="Claude Code command" value={claudeMcpCommand(url, added.token)} />
					<p className="sheet-note">For another client, use the address and send the token as a bearer token.</p>
					<CopyRow label="Address" value={url} />
					<CopyRow label="Token" value={added.token} />
					<button type="button" className="ghost" onClick={() => setAdded(undefined)}>
						Done
					</button>
				</div>
			)}
			<details className="connector-add settings-card" ref={details}>
				<summary>
					<RowTile icon={PLUS_ICON} add />
					Add an MCP client
				</summary>
				<form className="connector-form" noValidate ref={form} onSubmit={add}>
					<label>
						Name
						<input name="name" required maxLength={40} placeholder="Claude Code" autoComplete="off" />
						<small>Shown on the messages it sends.</small>
					</label>
					<AccessFields access={access} change={(next) => setAccess((now) => ({ ...now, ...next }))} />
					<button type="submit" className="primary" disabled={busy}>
						{busy ? "Adding…" : "Add"}
					</button>
				</form>
			</details>
		</section>
	);
}

function ClientRow({ client, failed, removed }: { client: McpClientView; failed: (text: string | undefined) => void; removed: () => void }) {
	const agents = useQuery(agentsQuery).data?.agents ?? [];
	const main = useMainName();
	// The choice as made, until the server's answer shows it.
	const [pending, setPending] = useState<Partial<McpClientAccess>>();
	const path = `/mcp-access/${encodeURIComponent(client.id)}`;
	const shown = { ...client, ...pending };
	const change = async (next: Partial<McpClientAccess>) => {
		setPending(next);
		failed(undefined);
		try {
			take(await api<McpAccessAnswer>(path, { method: "PATCH", body: JSON.stringify(next) }));
		} catch (error) {
			failed(`${client.name}'s access wasn't changed: ${(error as Error).message}`);
		} finally {
			setPending(undefined);
		}
	};
	const remove = () =>
		askToConfirm({
			title: `Remove ${client.name}?`,
			body: "Its token stops working at once, and messages it sent that haven't reached an agent are cancelled.",
			action: "Remove",
			run: async () => {
				take(await api<McpAccessAnswer>(path, { method: "DELETE" }));
				removed();
			},
		});
	return (
		<li className="connector">
			<div className="setting">
				<RowTile icon={TERMINAL_ICON} />
				<span className="setting-text">
					<span>{client.name}</span>
					<small>{`${mcpReachText(shown, agents, main)}\n${client.lastAt ? `Last used ${ago(client.lastAt)}` : "Not used yet"}`}</small>
				</span>
				<button type="button" className="ghost danger" aria-label={`Remove ${client.name}`} onClick={remove}>
					Remove
				</button>
			</div>
			<details className="connector-tools">
				<summary>Change access</summary>
				<AccessFields access={shown} change={change} busy={pending !== undefined} />
			</details>
		</li>
	);
}

function AccessFields({ access, change, busy = false }: { access: McpClientAccess; change: (next: Partial<McpClientAccess>) => void; busy?: boolean }) {
	const agents = useQuery(agentsQuery).data?.agents ?? [];
	const main = useMainName();
	const pick = (id: string, on: boolean) => change({ agents: on ? [...access.agents, id] : access.agents.filter((each) => each !== id) });
	return (
		<div className="mcp-access-fields">
			<fieldset disabled={busy}>
				<legend>Agents it reaches</legend>
				<label className="agent-check">
					<input type="radio" checked={access.all} onChange={() => change({ all: true })} />
					<span>
						All agents <small>Also ones you make later</small>
					</span>
				</label>
				<label className="agent-check">
					<input type="radio" checked={!access.all} onChange={() => change({ all: false })} />
					<span>Only these</span>
				</label>
				{!access.all && (
					<div className="mcp-access-agents">
						{agents.length === 0 && <small>You have no agents yet.</small>}
						{agents.map((agent) => (
							<label key={agent.id} className="agent-check">
								<input type="checkbox" checked={access.agents.includes(agent.id)} onChange={(event) => pick(agent.id, event.currentTarget.checked)} />
								<span>{agent.name}</span>
							</label>
						))}
					</div>
				)}
				<label className="agent-check">
					<input type="checkbox" checked={access.main} onChange={(event) => change({ main: event.currentTarget.checked })} />
					<span>
						{main} <small>Its answers can draw on your memory and private connections</small>
					</span>
				</label>
			</fieldset>
			<fieldset disabled={busy}>
				<legend>What it can do</legend>
				{ACTIONS.map(([key, label, note]) => (
					<label key={key} className="agent-check">
						<input type="checkbox" checked={access.can[key]} onChange={(event) => change({ can: { ...access.can, [key]: event.currentTarget.checked } })} />
						<span>
							{label} {note && <small>{note}</small>}
						</span>
					</label>
				))}
			</fieldset>
		</div>
	);
}
