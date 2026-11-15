import { useQuery } from "@tanstack/react-query";
import { type ReactNode, useState } from "react";
import {
	agentBriefHead,
	agentGrantRows,
	agentGrantsNote,
	agentNotesConflict,
	agentNotesPayload,
	agentRunsLine,
	agentTextFolds,
	agentTodayLine,
	extensionLabel,
	modelName,
	type SummaryAgent,
} from "../../state.js";
import { notesMarkdown } from "../../lib/markdown.ts";
import { useNow } from "../../lib/time.ts";
import { toast } from "../../lib/toast.ts";
import { useConv } from "../../store/hooks.ts";
import { type Agent, words } from "./agents.ts";
import { askBrief, change, confirmAgentDelete, focusOn, grantsQuery, revokeGrant, saveAgentField, type Sheet } from "./sheet.ts";

/**
 * An agent's settings as its page shows them (AgentView.dc.html): what it is for, its brief and notes, what it may do
 * unasked, its details, and Delete last. Open chat, Pause or Resume and Edit are in the page's header.
 */
export function AgentSummary({ sheet }: { sheet: Sheet }) {
	const { record } = sheet;
	const id = sheet.id ?? "";
	return (
		<>
			{!record ? <p className="agent-summary-note">{sheet.busy ? "Loading…" : ""}</p> : <Summary sheet={sheet} record={record} />}
			{sheet.errors.form && (
				<p className="agent-error agent-form-error" role="alert">
					{sheet.errors.form}
				</p>
			)}
			{record && (
				<section className="agent-summary-purpose agent-delete">
					<h2 className="agent-section">Delete this agent</h2>
					<div className="agent-delete-row">
						<p className="agent-summary-note">Its chat, notes and schedule go with it.</p>
						<button type="button" className="ghost danger agent-delete-button" onClick={() => confirmAgentDelete(id, record.name)}>
							Delete agent
						</button>
					</div>
				</section>
			)}
		</>
	);
}

function Summary({ sheet, record }: { sheet: Sheet; record: Agent }) {
	const choices = useConv((c) => c.choices);
	// The live row's (the record's moves only on a read): today's spend, and the next and last checks.
	const live = useConv((c) => c.summaries.find((r) => r.agent?.id === sheet.id)?.agent);
	// "next: today 14:00" and "last: 7:58" as the clock moves.
	useNow();
	const model = record.model ? `${record.model.provider}/${record.model.modelId}` : "";
	// When it runs, then its next check and how the last went.
	const runs = agentRunsLine({ ...record, ...live });
	const rows: [string, ReactNode][] = [
		["Model", modelName(choices, model) || (record.model?.modelId ?? "")],
		[
			"When it runs",
			<dd className="agent-runs-summary">
				<span>{runs.text}</span>
				{runs.next && <small>{runs.next}</small>}
				{runs.last && <small>{runs.last}</small>}
			</dd>,
		],
		["Tools", record.extensions.length > 0 ? record.extensions.map(extensionLabel).join(", ") : "None"],
		...(record.extensions.includes("connectors") ? [["Connectors", record.connectors?.length ? record.connectors.join(", ") : "None given"] as [string, string]] : []),
		["Today", agentTodayLine((live ?? record) as SummaryAgent)],
		["When the Mac sleeps", record.whenMacSleeps === "wait" ? "Waits for the Mac" : "Uses the paid model"],
	];
	return (
		<>
			<section className="agent-summary-purpose">
				<h2 className="agent-section">What it's for</h2>
				<p>{record.purpose}</p>
			</section>
			<BriefSection sheet={sheet} record={record} />
			<NotesSection sheet={sheet} record={record} />
			<GrantsSection sheet={sheet} />
			<section className="agent-summary-purpose agent-details" aria-labelledby="agent-details-title">
				<h2 id="agent-details-title" className="agent-section">Details</h2>
				<dl className="agent-summary">
					{rows.map(([term, value]) => (
						<Row key={term} term={term}>
							{typeof value === "string" ? <dd>{value}</dd> : value}
						</Row>
					))}
					{/* Preferences: a switch that saves at once (PATCH {shareUserMd}); off, the agent's prompt has no USER.md. */}
					<Row term="Preferences">
						<dd>
							<label className="agent-switch">
								<span>{record.shareUserMd ? "Shares your USER.md" : "Doesn't see your USER.md"}</span>
								<input
									type="checkbox"
									className="switch"
									role="switch"
									aria-label="Share my preferences (USER.md)"
									checked={Boolean(record.shareUserMd)}
									disabled={sheet.busy}
									onChange={(event) => {
										const on = event.target.checked;
										void saveAgentField(sheet.key, sheet.id ?? "", { shareUserMd: on }, on ? "It sees your USER.md from its next message." : "It no longer sees your USER.md.");
									}}
								/>
							</label>
						</dd>
					</Row>
				</dl>
			</section>
		</>
	);
}

function Row({ term, children }: { term: string; children: ReactNode }) {
	return (
		<>
			<dt>{term}</dt>
			{children}
		</>
	);
}

/**
 * The brief or the notes, read as a reply is (markdown), and folded when long until Show all, so the rest of settings
 * stays in reach on a phone. `toggle` flips the sheet's open flag.
 */
function SheetMarkdown({ text, open, toggle }: { text: string; open: boolean | undefined; toggle: () => void }) {
	const folds = agentTextFolds(text);
	return (
		<>
			<div className={folds && !open ? "body agent-markdown clamped" : "body agent-markdown"} dangerouslySetInnerHTML={{ __html: notesMarkdown(text) }} />
			{folds && (
				<button type="button" className="link-button agent-text-more" aria-expanded={Boolean(open)} onClick={toggle}>
					{open ? "Show less" : "Show all"}
				</button>
			)}
		</>
	);
}

/** Settings' Brief (Settings.dc.html): Main's, read-only, with its date, and "Ask Main to refresh". */
function BriefSection({ sheet, record }: { sheet: Sheet; record: Agent }) {
	const [asking, setAsking] = useState(false);
	const head = agentBriefHead(record);
	const toggle = () => change(sheet.key, (s) => ({ briefOpen: !s.briefOpen }));
	// One of pi-term's scouts (src/agents/scouts.ts): pi-term's brief, from its integrations, which Main doesn't write.
	if (record.fixedBrief)
		return (
			<section className="agent-summary-purpose agent-memory">
				<div className="agent-memory-head">
					<h2 className="agent-section">Brief from pi-term</h2>
				</div>
				<SheetMarkdown text={record.fixedBrief} open={sheet.briefOpen} toggle={toggle} />
			</section>
		);
	const ask = async () => {
		setAsking(true);
		try {
			await askBrief(sheet.key, sheet.id ?? "");
		} catch (error) {
			toast("error", `Couldn't ask Main: ${words(error)}`);
		} finally {
			setAsking(false);
		}
	};
	return (
		<section className="agent-summary-purpose agent-memory">
			<div className="agent-memory-head">
				<h2 className="agent-section">{head.title}</h2>
				<button type="button" className="link-button" disabled={sheet.busy || head.asked || asking} onClick={() => void ask()}>
					{head.asked ? "Asked Main…" : record.brief ? "Ask Main to refresh" : "Ask Main for one"}
				</button>
			</div>
			{record.brief ? <SheetMarkdown text={record.brief} open={sheet.briefOpen} toggle={toggle} /> : <p className="agent-summary-note">{head.asked ? "Main is writing it." : "None yet."}</p>}
		</section>
	);
}

/** Settings' Notes: the agent's own, which the user can read and rewrite (PATCH {notes}). */
function NotesSection({ sheet, record }: { sheet: Sheet; record: Agent }) {
	const { key, notesEditing: editing } = sheet;
	const edit = (next: (was: NonNullable<Sheet["notesEditing"]>) => Partial<NonNullable<Sheet["notesEditing"]>>) =>
		change(key, (s) => ({ notesEditing: s.notesEditing && { ...s.notesEditing, ...next(s.notesEditing) } }));
	if (!editing)
		return (
			<section className="agent-summary-purpose agent-memory">
				<div className="agent-memory-head">
					<h2 className="agent-section">Its notes</h2>
					<button
						type="button"
						className="link-button"
						disabled={sheet.busy}
						onClick={() => change(key, { notesEditing: { text: record.notes ?? "", before: record.notes ?? "" }, ...focusOn(".agent-notes-input") })}
					>
						Edit
					</button>
				</div>
				{record.notes ? (
					<SheetMarkdown text={record.notes} open={sheet.notesOpen} toggle={() => change(key, (s) => ({ notesOpen: !s.notesOpen }))} />
				) : (
					<p className="agent-summary-note">None yet. It writes them as it works.</p>
				)}
			</section>
		);
	const save = async () => {
		const { error, body } = agentNotesPayload(editing.text, editing.before);
		edit(() => ({ error }));
		if (error || !body) return;
		const saved = await saveAgentField(key, sheet.id ?? "", body, "Saved its notes.", (failure) => {
			if (!agentNotesConflict(failure)) return false;
			// The agent wrote new notes since the edit began: show them, keep the edit, and a second Save replaces them.
			const theirs = failure.record?.notes ?? "";
			edit(() => ({ theirs, before: theirs, error: "It wrote new notes since you opened these (shown above). Save again to replace them with yours." }));
			return true;
		});
		if (saved) change(key, { notesEditing: undefined });
	};
	return (
		<section className="agent-summary-purpose agent-memory">
			<div className="agent-memory-head">
				<h2 className="agent-section">Its notes</h2>
			</div>
			{editing.theirs !== undefined && <p className="agent-summary-note agent-notes-theirs">{editing.theirs || "(It cleared them.)"}</p>}
			<textarea className="agent-notes-input" value={editing.text} rows={6} maxLength={8000} aria-label="Its notes" onChange={(event) => edit(() => ({ text: event.target.value }))} />
			{editing.error && (
				<small className="agent-error" role="alert">
					{editing.error}
				</small>
			)}
			<div className="agent-actions">
				<span className="actions-gap"></span>
				<button type="button" className="ghost" onClick={() => change(key, { notesEditing: undefined })}>
					Cancel
				</button>
				<button type="button" className="primary" disabled={sheet.busy} onClick={() => void save()}>
					Save notes
				</button>
			</div>
		</section>
	);
}

/**
 * Settings' "Always allowed for this agent" (Settings.dc.html, docs/threads.md §18.7): what its cards' "Always allow"
 * gave it, each with Revoke. Its own only: Main's grants and other agents' never reach it.
 */
function GrantsSection({ sheet }: { sheet: Sheet }) {
	const id = sheet.id ?? "";
	const { data, isError } = useQuery(grantsQuery(id));
	// A read that failed with none shown says so; one failing again after a revoke keeps the list it had.
	const failed = isError && data === undefined;
	const note = agentGrantsNote(data, failed);
	return (
		// Sized as the brief's and notes' sections are.
		<section className="agent-summary-purpose agent-memory agent-grants">
			<h2 className="agent-section">Always allowed for this agent</h2>
			{note && <p className={failed ? "agent-error" : "agent-summary-note"}>{note}</p>}
			{agentGrantRows(data).map((grant) => (
				<GrantRow key={grant.kind} id={id} kind={grant.kind} label={grant.label} />
			))}
			<small className="agent-limits-note">Anything else asks you first.</small>
		</section>
	);
}

function GrantRow({ id, kind, label }: { id: string; kind: string; label: string }) {
	const [revoking, setRevoking] = useState(false);
	return (
		<div className="agent-grant">
			<span>{label}</span>
			<button
				type="button"
				className="ghost"
				aria-label={`Revoke: ${label}`}
				disabled={revoking}
				onClick={async () => {
					setRevoking(true);
					try {
						await revokeGrant(id, kind);
					} catch (error) {
						toast("error", `Couldn't revoke it: ${words(error)}`);
					} finally {
						setRevoking(false);
					}
				}}
			>
				Revoke
			</button>
		</div>
	);
}
