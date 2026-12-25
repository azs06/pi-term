/* Making a webhook, in Settings and on an agent's page: its name, then its URL, shown this once (src/agents/events.ts). */
import { useId, useState } from "react";
import { EVENT_SIGNING_NOTE } from "../../state.js";
import { api, qk, queryClient } from "../../store/queries.ts";
import { CopyRow } from "./CopyRow.tsx";
import type { AddedWebhook, EventsAnswer } from "./types.ts";

/** Keep the list as the server left it, without what is shown once. */
export const takeWebhooks = (answer: EventsAnswer) => queryClient.setQueryData(qk.events, { ...answer, added: undefined });

/** Not a form: on an agent's page it is inside the page's own. */
export function WebhookName({ onAdded }: { onAdded: (added: AddedWebhook) => void }) {
	const [name, setName] = useState("");
	const [busy, setBusy] = useState(false);
	const [failure, setFailure] = useState<string>();
	const id = useId();
	const add = async () => {
		if (busy) return;
		setBusy(true);
		setFailure(undefined);
		try {
			const answer = await api<EventsAnswer>("/events/sources", { method: "POST", body: JSON.stringify({ name: name.trim() }) });
			takeWebhooks(answer);
			setName("");
			if (answer.added) onAdded({ ...answer.added, path: answer.path });
		} catch (error) {
			setFailure((error as Error).message);
		} finally {
			setBusy(false);
		}
	};
	return (
		<div className="connector-form">
			<label>
				What will send to it?
				<input
					type="text"
					value={name}
					maxLength={60}
					placeholder="Stripe"
					autoComplete="off"
					aria-invalid={failure ? "true" : undefined}
					aria-describedby={`${id}-hint`}
					onChange={(event) => setName(event.target.value)}
					onKeyDown={(event) => {
						if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
						event.preventDefault();
						void add();
					}}
				/>
				<small id={`${id}-hint`} role={failure ? "alert" : undefined} className={failure ? "agent-error" : undefined}>
					{failure ?? "Just a name, so you and your agents can tell webhooks apart."}
				</small>
			</label>
			<button type="button" className="primary" disabled={busy || name.trim() === ""} aria-busy={busy ? "true" : undefined} onClick={() => void add()}>
				Create webhook
			</button>
		</div>
	);
}

export function WebhookUrl({ added }: { added: AddedWebhook }) {
	const signed = `${location.origin}${added.path}${added.id}`;
	const url = `${signed}/${added.urlKey}`;
	return (
		<>
			<p>{`Paste this URL into ${added.name}. Anyone who has it can send to it, so keep it private. It isn't shown again, but you can make a new one.`}</p>
			<CopyRow label="URL" value={url} />
			<CopyRow label="Try it" value={`curl -X POST ${url} -H 'content-type: application/json' -d '{"event":"test"}'`} />
			{added.secret && (
				<details className="connector-tools webhook-signed">
					<summary>For your own code: sign each request instead</summary>
					<CopyRow label="Signed URL" value={signed} />
					<CopyRow label="Secret" value={added.secret} />
					<p>{EVENT_SIGNING_NOTE}</p>
				</details>
			)}
		</>
	);
}
