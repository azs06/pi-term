/* Webhooks that wake agents (src/agents/events.ts): the ones there are, and what became of what they sent. */
import { useQuery } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { ago, eventDeliveryLine, eventTitle } from "../../state.js";
import { api } from "../../store/queries.ts";
import { askToConfirm } from "../common/confirm.ts";
import { GITHUB_ICON, PLUS_ICON, PULSE_ICON } from "../common/icons.ts";
import { type AddedWebhook, type EventsAnswer, eventsQuery } from "./types.ts";
import { RowTile } from "./RowTile.tsx";
import { takeWebhooks, WebhookName, WebhookUrl } from "./WebhookNew.tsx";

export function EventsSection({ open }: { open: boolean }) {
	const { data } = useQuery(eventsQuery(open));
	// A webhook's URL, shown this once: the server never sends it again.
	const [added, setAdded] = useState<AddedWebhook>();
	const details = useRef<HTMLDetailsElement>(null);
	const remove = (id: string, name: string) =>
		askToConfirm({
			title: `Remove ${name}?`,
			body: "Its URL stops working, and it no longer wakes any agent. What it already sent stays listed.",
			action: "Remove",
			run: async () => {
				takeWebhooks(await api<EventsAnswer>(`/events/sources/${encodeURIComponent(id)}`, { method: "DELETE" }));
				setAdded((shown) => (shown?.id === id ? undefined : shown));
			},
		});
	const renew = (id: string, name: string) =>
		askToConfirm({
			title: `New URL for ${name}?`,
			body: "Its old URL stops working at once. Agents it wakes stay as they are.",
			action: "Make new URL",
			run: async () => {
				const answer = await api<EventsAnswer>(`/events/sources/${encodeURIComponent(id)}/url`, { method: "POST" });
				takeWebhooks(answer);
				if (answer.added) setAdded({ ...answer.added, path: answer.path });
			},
		});
	const sources = data?.sources ?? [];
	const events = data?.events ?? [];
	return (
		<section className="connectors events" data-page="connectors" aria-labelledby="webhooks-title">
			<h2 id="webhooks-title" className="settings-head">
				Webhooks
			</h2>
			<p className="sheet-note">Let another app wake an agent: a payment comes in, a form is sent, a build breaks.</p>
			<ol className="webhook-steps sheet-note">
				<li>Create a webhook here and paste its URL into the app.</li>
				<li>On an agent's page, under Configure → Wake on events, choose the webhook and say what the agent should do.</li>
			</ol>
			<ul className="connectors-list settings-card" hidden={sources.length === 0}>
				{sources.map((source) => (
					<li key={source.id} className="connector">
						<div className="setting">
							<RowTile icon={source.builtIn ? GITHUB_ICON : PULSE_ICON} />
							<span className="setting-text">
								<span>{source.name}</span>
								<small>{source.builtIn ? "Built in, nothing to set up: checks, reviews and merges on your agents' pull requests" : source.lastAt ? `Last received ${ago(source.lastAt)}` : "Nothing received yet"}</small>
							</span>
							{!source.builtIn && (
								<span className="webhook-actions">
									<button type="button" className="ghost" aria-label={`New URL for ${source.name}`} onClick={() => renew(source.id, source.name)}>
										New URL
									</button>
									<button type="button" className="ghost danger" aria-label={`Remove ${source.name}`} onClick={() => remove(source.id, source.name)}>
										Remove
									</button>
								</span>
							)}
						</div>
					</li>
				))}
			</ul>
			{added && (
				<div className="settings-card event-secret" role="status">
					<WebhookUrl added={added} />
					<button type="button" className="ghost" onClick={() => setAdded(undefined)}>
						Done
					</button>
				</div>
			)}
			<details className="connector-add settings-card" ref={details}>
				<summary>
					<RowTile icon={PLUS_ICON} add />
					New webhook
				</summary>
				<WebhookName
					onAdded={(made) => {
						setAdded(made);
						if (details.current) details.current.open = false;
					}}
				/>
			</details>
			{events.length > 0 && (
				<details className="connector-tools event-log">
					<summary>{`Recently received (${events.length})`}</summary>
					<ul className="connector-tool-list">
						{events.map((event) => (
							<li key={event.key} className="event-row">
								<span className="setting-text">
									<span>{eventTitle(event)}</span>
									<small>{[ago(event.at), ...(event.deliveries.length === 0 ? ["No agent is set to wake on it"] : event.deliveries.map(eventDeliveryLine))].join("\n")}</small>
								</span>
							</li>
						))}
					</ul>
				</details>
			)}
		</section>
	);
}
