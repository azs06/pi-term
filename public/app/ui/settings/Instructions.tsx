import { queryOptions, useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { toast } from "../../lib/toast.ts";
import { api, qk, queryClient } from "../../store/queries.ts";

/** GET /instructions (src/agent-do.ts `instructionsRoute`). */
export type InstructionsAnswer = {
	text: string;
	hash: string;
	at: number | null;
	by: string | null;
	partial: boolean;
	max: number;
	conflicts: { machine: string; name: string; text: string; at: number }[];
};

export const instructionsQuery = (open: boolean) => queryOptions({ queryKey: qk.instructions, queryFn: () => api<InstructionsAnswer>("/instructions"), enabled: open });

/** Whether Save has something to save: the text differs from the server's, and fits. */
export const canSave = (draft: string, data: InstructionsAnswer | undefined): boolean => data !== undefined && draft !== data.text && draft.length <= data.max;

/**
 * The standing instructions: what goes into every chat. The server's copy; each machine keeps the same text as
 * ~/workspace/pi-term/USER.md, and a machine whose file changed while this did is listed below for the user to choose.
 */
export function InstructionsSection({ open }: { open: boolean }) {
	const { data, error } = useQuery(instructionsQuery(open));
	const [draft, setDraft] = useState<string>();
	// The server's version the typing began from: a save names it, so one that changed meanwhile isn't written over.
	const [began, setBegan] = useState<string>();
	const [busy, setBusy] = useState(false);
	// What is typed stays while the server's copy is the one it began from; a change from elsewhere shows once nothing is typed.
	useEffect(() => {
		if (data !== undefined && (draft === undefined || draft === data.text)) setDraft(undefined);
	}, [data, draft]);
	const text = draft ?? data?.text ?? "";
	const put = (body: Record<string, unknown>, done: () => void) => {
		setBusy(true);
		api<InstructionsAnswer>("/instructions", { method: "PUT", body: JSON.stringify(body) })
			.then((answer) => {
				queryClient.setQueryData(qk.instructions, answer);
				done();
			})
			.catch((failure: unknown) => toast("error", failure instanceof Error ? failure.message : "Not saved."))
			.finally(() => setBusy(false));
	};
	const drop = (machine: string) =>
		api<InstructionsAnswer>(`/instructions?machine=${encodeURIComponent(machine)}`, { method: "DELETE" })
			.then((answer) => queryClient.setQueryData(qk.instructions, answer))
			.catch(() => toast("error", "Not removed."));
	return (
		<section data-page="general" aria-labelledby="instructions-title">
			<h2 id="instructions-title" className="settings-head">
				Standing instructions
			</h2>
			{error ? (
				<p className="sheet-note">Couldn't load them.</p>
			) : (
				<div className="settings-card instructions-card">
					<textarea id="instructions-text" className="instructions-text" rows={8} aria-labelledby="instructions-title" placeholder="What every chat should know or do." value={text} disabled={data === undefined || busy} onChange={(event) => {
							if (draft === undefined) setBegan(data?.hash);
							setDraft(event.target.value);
						}}
					/>
					<div className="instructions-actions">
						<small>{data && text.length > data.max ? `${text.length} of ${data.max} characters` : data?.partial ? "A machine's file is longer than fits; this is its beginning." : ""}</small>
						<button type="button" id="instructions-save" className="primary" disabled={busy || !canSave(text, data)} onClick={() => put({ text, base: began ?? data!.hash }, () => setDraft(undefined))}>
							Save
						</button>
					</div>
					{data?.conflicts.map((conflict) => (
						<div className="setting instructions-conflict" key={conflict.machine}>
							<span className="setting-text">
								<span>{conflict.name} has another version</span>
								<small>{conflict.text.trim().slice(0, 140) || "Empty"}</small>
							</span>
							<button type="button" disabled={busy} onClick={() => put({ text: conflict.text, machine: conflict.machine }, () => setDraft(undefined))}>
								Use it
							</button>
							<button type="button" disabled={busy} onClick={() => void drop(conflict.machine)}>
								Dismiss
							</button>
						</div>
					))}
				</div>
			)}
		</section>
	);
}
