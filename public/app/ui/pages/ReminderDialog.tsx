import { type FormEvent, useEffect, useState } from "react";
import { useStore } from "zustand";
import { createStore } from "zustand/vanilla";
import { api } from "../../store/queries.ts";
import { Dialog } from "../common/Dialog.tsx";
import { type Reminder, reminderText, wallTime } from "./when.ts";

const editing = createStore<{ reminder?: Reminder }>(() => ({}));

export const editReminder = (reminder: Reminder) => editing.setState({ reminder });
const close = () => editing.setState({ reminder: undefined });

/** Edits one reminder: its words, and its time in the agent's zone, as the list shows them. */
export function ReminderDialog({ zone, onSaved }: { zone: string | undefined; onSaved: () => Promise<unknown> }) {
	const { reminder } = useStore(editing);
	const [text, setText] = useState("");
	const [at, setAt] = useState("");
	const [error, setError] = useState<string>();
	const [busy, setBusy] = useState(false);
	useEffect(() => {
		if (!reminder) return;
		setText(reminderText(reminder, zone));
		setAt(wallTime(reminder.at, zone));
		setError(undefined);
	}, [reminder, zone]);
	const save = async (event: FormEvent) => {
		event.preventDefault();
		if (!reminder || busy) return;
		setBusy(true);
		setError(undefined);
		try {
			await api(`/reminders/${reminder.id}`, { method: "PATCH", body: JSON.stringify({ text, at }) });
			await onSaved();
			if (editing.getState().reminder === reminder) close();
		} catch (failure) {
			setError(failure instanceof Error ? failure.message : String(failure));
		} finally {
			setBusy(false);
		}
	};
	return (
		<Dialog id="reminder-edit" className="token chat-delete reminder-edit" aria-labelledby="reminder-edit-title" open={reminder !== undefined} onClose={close} closeOnBackdrop>
			<form noValidate onSubmit={(event) => void save(event)} aria-busy={busy}>
				<p id="reminder-edit-title" className="token-title">
					Edit reminder
				</p>
				<label>
					Text
					<textarea name="text" rows={3} maxLength={500} value={text} onChange={(event) => setText(event.currentTarget.value)} />
				</label>
				<label>
					Time
					<input name="at" type="datetime-local" value={at} onChange={(event) => setAt(event.currentTarget.value)} />
				</label>
				{error !== undefined && (
					<p className="token-error" role="alert">
						{error}
					</p>
				)}
				<div className="chat-delete-actions">
					<button type="button" className="ghost" onClick={close}>
						Cancel
					</button>
					<button type="submit" className="primary" disabled={busy || text.trim() === "" || at === ""}>
						Save
					</button>
				</div>
			</form>
		</Dialog>
	);
}
