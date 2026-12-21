import { useEffect, useState } from "react";
import { toast } from "../../lib/toast.ts";
import { api, qk, queryClient } from "../../store/queries.ts";
import { Icon } from "../common/Icon.tsx";
import { PLUS_ICON } from "../common/icons.ts";
import type { AgentTrigger, TriggersAnswer } from "../settings/types.ts";

/** What GitHub sends (src/agents/events.ts GITHUB_EVENT_TYPES), in words. */
const GITHUB_TYPES: [string, string][] = [
	["failed", "A check failed"],
	["passed", "A failed check passes again"],
	["changes_requested", "A review asks for changes"],
	["approved", "A review approves"],
	["commented", "A review comments"],
	["merged", "A pull request is merged"],
	["closed", "A pull request is closed"],
];

/**
 * An agent's event triggers (src/agents/events.ts), in its settings: which source and event type start a run, and what
 * the user wants done then. Saved on their own (PUT /agents/<id>/triggers), apart from the page's Save.
 */
export function AgentTriggers({ id }: { id: string }) {
	const [answer, setAnswer] = useState<TriggersAnswer>();
	const [rows, setRows] = useState<AgentTrigger[]>([]);
	const [error, setError] = useState<string>();
	const [busy, setBusy] = useState(false);
	const path = `/agents/${encodeURIComponent(id)}/triggers`;
	useEffect(() => {
		let stale = false;
		setAnswer(undefined);
		setError(undefined);
		void api<TriggersAnswer>(path).then(
			(read) => {
				// An older server, or one that doesn't know the route, answers without them: then there is nothing to show.
				if (stale || !Array.isArray(read?.triggers) || !Array.isArray(read?.sources)) return;
				setAnswer(read);
				setRows(read.triggers);
			},
			() => {},
		);
		return () => {
			stale = true;
		};
	}, [path]);
	if (answer === undefined) return null;
	const { sources } = answer;
	const changed = JSON.stringify(rows) !== JSON.stringify(answer.triggers);
	const set = (index: number, change: Partial<AgentTrigger>) => setRows(rows.map((row, at) => (at === index ? { ...row, ...change } : row)));
	const save = async () => {
		setBusy(true);
		setError(undefined);
		try {
			const read = await api<TriggersAnswer>(path, { method: "PUT", body: JSON.stringify({ triggers: rows }) });
			setAnswer(read);
			setRows(read.triggers);
			void queryClient.invalidateQueries({ queryKey: qk.events });
			toast("success", "Event triggers saved.");
		} catch (failure) {
			setError((failure as Error).message);
		} finally {
			setBusy(false);
		}
	};
	return (
		<fieldset className="agent-field agent-triggers">
			<div className="agent-field-head">
				<legend className="agent-field-label">Wake on events</legend>
				{sources.length > 0 && (
					<button type="button" className="icon-button" aria-label="Add an event trigger" disabled={rows.length >= 10} onClick={() => setRows([...rows, { source: sources[0]!.id, type: sources[0]!.id === "github" ? "failed" : "", note: "" }])}>
						<Icon path={PLUS_ICON} size={16} />
					</button>
				)}
			</div>
			<small>
				{sources.length === 0
					? "No event sources yet. Add one in Settings → Connectors → Events."
					: "An event starts one run, counted toward the daily runs. It is evidence only: it can't approve, publish or resume this agent while paused."}
			</small>
			{rows.map((row, index) => (
				<div key={index} className="agent-trigger">
					<div className="agent-trigger-when">
						<select aria-label="Event source" value={row.source} onChange={(event) => set(index, { source: event.target.value, type: event.target.value === "github" ? "failed" : "" })}>
							{sources.map((source) => (
								<option key={source.id} value={source.id}>
									{source.name}
								</option>
							))}
						</select>
						{row.source === "github" ? (
							<select aria-label="Event type" value={row.type} onChange={(event) => set(index, { type: event.target.value })}>
								{GITHUB_TYPES.map(([value, label]) => (
									<option key={value} value={value}>
										{label}
									</option>
								))}
							</select>
						) : (
							<input aria-label="Event type" placeholder="customer.paid" value={row.type} autoCapitalize="off" spellCheck={false} onChange={(event) => set(index, { type: event.target.value.trim().toLowerCase() })} />
						)}
						<button type="button" className="text-button" onClick={() => setRows(rows.filter((_, at) => at !== index))}>
							Remove
						</button>
					</div>
					<textarea aria-label="What the agent should do when it arrives" rows={2} maxLength={1000} placeholder="What should it do when this arrives?" value={row.note} onChange={(event) => set(index, { note: event.target.value })} />
				</div>
			))}
			{error && (
				<small className="agent-error" role="alert">
					{error}
				</small>
			)}
			{changed && (
				<div className="agent-trigger-save">
					<button type="button" className="ghost" disabled={busy} onClick={() => (setRows(answer.triggers), setError(undefined))}>
						Undo
					</button>
					<button type="button" disabled={busy} onClick={() => void save()}>
						Save triggers
					</button>
				</div>
			)}
		</fieldset>
	);
}
