import { useEffect, useState } from "react";
import { agentHealthView } from "../../state.js";
import { useNow } from "../../lib/time.ts";
import { api } from "../../store/queries.ts";

/**
 * How an agent's last week went (GET /agents/<id>/health, src/agents/health.ts), on its profile under Today: its state
 * in a line, what it ran and spent, what it said came of it, and what stands in its way. Read as the page opens and
 * again when its record changes (a run ended, a limit moved).
 */
export function AgentHealthSection({ id, stamp }: { id: string; stamp: unknown }) {
	const [health, setHealth] = useState<Parameters<typeof agentHealthView>[0]>();
	const now = useNow();
	useEffect(() => {
		let stale = false;
		void api(`/agents/${encodeURIComponent(id)}/health`).then(
			// An older server answers without it: then there is nothing to show.
			(read) => !stale && setHealth((read as { runs?: unknown })?.runs === undefined ? undefined : read),
			() => {},
		);
		return () => {
			stale = true;
		};
	}, [id, stamp]);
	if (health === undefined) return null;
	const view = agentHealthView(health, now);
	return (
		<div className="agent-group agent-health">
			<h2 className="agent-eyebrow">Last 7 days</h2>
			<div className="agent-health-card">
				<p className="agent-health-state">
					<span className="agent-health-pill" data-tone={view.tone}>
						{view.label}
					</span>
					<span>{view.text}</span>
				</p>
				{view.observed && <small>{view.observed}</small>}
				{view.blocked.length > 1 && (
					<ul className="agent-health-blocked">
						{view.blocked.map((line) => (
							<li key={line}>{line}</li>
						))}
					</ul>
				)}
				<dl className="agent-health-rows">
					{view.rows.map((row) => (
						<div key={row.label}>
							<dt>{row.label}</dt>
							<dd>{row.value}</dd>
						</div>
					))}
				</dl>
			</div>
		</div>
	);
}
