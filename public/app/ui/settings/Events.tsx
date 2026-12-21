/* Events that wake agents (src/agents/events.ts): who may send them, and what became of the ones that came. */
import { useQuery } from "@tanstack/react-query";
import { type FormEvent, useRef, useState } from "react";
import { ago, EVENT_SIGNING_NOTE, eventDeliveryLine, eventTitle } from "../../state.js";
import { api, qk, queryClient } from "../../store/queries.ts";
import { askToConfirm } from "../common/confirm.ts";
import { Icon } from "../common/Icon.tsx";
import { PLUS_ICON } from "../common/icons.ts";
import { CopyRow } from "./CopyRow.tsx";
import { type EventsAnswer, eventsQuery } from "./types.ts";

export function EventsSection({ open }: { open: boolean }) {
	const { data } = useQuery(eventsQuery(open));
	const [failure, setFailure] = useState<string>();
	// A new source's secret, shown this once: the server never sends it again.
	const [added, setAdded] = useState<EventsAnswer["added"]>();
	const [busy, setBusy] = useState(false);
	const form = useRef<HTMLFormElement>(null);
	const details = useRef<HTMLDetailsElement>(null);
	const take = (answer: EventsAnswer) => queryClient.setQueryData(qk.events, { ...answer, added: undefined });
	const add = async (event: FormEvent<HTMLFormElement>) => {
		event.preventDefault();
		setBusy(true);
		setFailure(undefined);
		try {
			const name = String(new FormData(event.currentTarget).get("name") ?? "").trim();
			const answer = await api<EventsAnswer>("/events/sources", { method: "POST", body: JSON.stringify({ name }) });
			take(answer);
			setAdded(answer.added);
			form.current?.reset();
			if (details.current) details.current.open = false;
		} catch (error) {
			setFailure((error as Error).message);
		} finally {
			setBusy(false);
		}
	};
	const remove = (id: string, name: string) =>
		askToConfirm({
			title: `Remove ${name}?`,
			body: "Its events are refused from now on, and agents' triggers on it are removed. Events it already sent stay listed.",
			action: "Remove",
			run: async () => {
				take(await api<EventsAnswer>(`/events/sources/${encodeURIComponent(id)}`, { method: "DELETE" }));
				setAdded((shown) => (shown?.id === id ? undefined : shown));
			},
		});
	const sources = data?.sources ?? [];
	const events = data?.events ?? [];
	return (
		<section className="connectors events" data-page="connectors" aria-labelledby="events-title">
			<h2 id="events-title" className="settings-head">
				Events
			</h2>
			<p className="sheet-note">
				A source can tell PiTerm that something happened, and an agent with a trigger for it starts a run. An event is evidence only: it can't approve anything, resume a paused agent or publish, and its run asks you before anything outward.
			</p>
			{failure && (
				<p className="sheet-note connectors-warn" role="alert">
					{failure}
				</p>
			)}
			<ul className="connectors-list settings-card" hidden={!data}>
				{sources.length === 0 ? (
					<li className="connector-empty">No event sources yet.</li>
				) : (
					sources.map((source) => (
						<li key={source.id} className="connector">
							<div className="setting">
								<span className="setting-text">
									<span>{source.name}</span>
									<small>{source.builtIn ? "Built in: checks, reviews and merges on the agent's own branches and pull requests" : source.lastAt ? `Last event ${ago(source.lastAt)}` : "No events yet"}</small>
								</span>
								{!source.builtIn && (
									<button type="button" className="ghost" onClick={() => remove(source.id, source.name)}>
										Remove
									</button>
								)}
							</div>
						</li>
					))
				)}
			</ul>
			{added && data && (
				<div className="settings-card event-secret" role="status">
					<p className="sheet-note">{`${added.name} was added. Copy its secret now: it isn't shown again.`}</p>
					<CopyRow label="URL" value={`${location.origin}${data.path}${added.id}`} />
					<CopyRow label="Secret" value={added.secret} />
					<p className="sheet-note">{EVENT_SIGNING_NOTE}</p>
					<button type="button" className="ghost" onClick={() => setAdded(undefined)}>
						Done
					</button>
				</div>
			)}
			<details className="connector-add settings-card" ref={details}>
				<summary>
					<span className="setting-icon-tile setting-icon-add" aria-hidden="true">
						<Icon path={PLUS_ICON} size={18} />
					</span>
					Add an event source
				</summary>
				<form className="connector-form" noValidate ref={form} onSubmit={add}>
					<label>
						Name
						<input name="name" required maxLength={60} placeholder="Factory" autoComplete="off" />
						<small>Who sends the events. Agents see this name with each one.</small>
					</label>
					<button type="submit" className="primary" disabled={busy}>
						{busy ? "Adding…" : "Add"}
					</button>
				</form>
			</details>
			{events.length > 0 && (
				<details className="connector-tools event-log">
					<summary>{`${events.length} recent ${events.length === 1 ? "event" : "events"}`}</summary>
					<ul className="connector-tool-list">
						{events.map((event) => (
							<li key={event.key} className="event-row">
								<span className="setting-text">
									<span>{eventTitle(event)}</span>
									<small>{[ago(event.at), ...(event.deliveries.length === 0 ? ["No agent has a trigger for it"] : event.deliveries.map(eventDeliveryLine))].join("\n")}</small>
								</span>
							</li>
						))}
					</ul>
				</details>
			)}
		</section>
	);
}
