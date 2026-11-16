import { useQuery } from "@tanstack/react-query";
import { type ReactNode, useState } from "react";
import {
	agentBriefHead,
	agentGrantRows,
	agentGrantsNote,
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
import { useMainName } from "./main.ts";
import { askBrief, change, confirmAgentDelete, grantsQuery, revokeGrant, type Sheet } from "./sheet.ts";

/**
 * An agent's settings as its page shows them (AgentView.dc.html), read-only: what it is for, its brief and notes, what
 * it may do unasked, its details, and Delete last. Open chat, Pause or Resume and Edit are in the page's header; Edit is
 * the one way to change any of it. The actions here are asking Main for a brief, revoking a grant, and Delete.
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

/**
 * Main's page (#a/main), read-only as an agent's is, with what Main has: what it is, and its model. Main is never paused
 * or deleted, so there is no Delete; Open chat and Edit are in the header.
 */
export function MainSummary({ sheet }: { sheet: Sheet }) {
	const choices = useConv((c) => c.choices);
	const name = useMainName();
	// Its chat's model, as its row says it now (the model pill changes it too).
	const model = useConv((c) => (c.summaries.find((r) => r.kind === "main") as { model?: { provider: string; modelId: string } } | undefined)?.model);
	const key = model ? `${model.provider}/${model.modelId}` : "";
	return (
		<>
			<section className="agent-summary-purpose">
				<h2 className="agent-section">What it's for</h2>
				<p>{`${name} is your agent, with memory across all your conversations. It is always there: it can't be paused or deleted.`}</p>
			</section>
			{key && (
				<section className="agent-summary-purpose agent-details" aria-labelledby="agent-details-title">
					<h2 id="agent-details-title" className="agent-section">Details</h2>
					<dl className="agent-summary">
						<Row term="Model">
							<dd>{modelName(choices, key) || model?.modelId}</dd>
						</Row>
					</dl>
				</section>
			)}
			{sheet.errors.form && (
				<p className="agent-error agent-form-error" role="alert">
					{sheet.errors.form}
				</p>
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
		["Shares your USER.md", record.shareUserMd ? "Yes" : "No"],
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

/**
 * Settings' Brief (Settings.dc.html): read-only, with who set it and when (Main, or the user in Edit), and "Ask Main to
 * refresh", an action: Main writes it. Edit is where the user writes it.
 */
function BriefSection({ sheet, record }: { sheet: Sheet; record: Agent }) {
	const [asking, setAsking] = useState(false);
	const main = useMainName();
	const head = agentBriefHead(record);
	const toggle = () => change(sheet.key, (s) => ({ briefOpen: !s.briefOpen }));
	// One of pi-term's scouts (src/agents/scouts.ts): pi-term's brief, from its integrations, which Main doesn't write.
	if (record.fixedBrief)
		return (
			<section className="agent-summary-purpose agent-memory">
				<div className="agent-memory-head">
					<h2 className="agent-section">Brief</h2>
				</div>
				<p className="agent-summary-note">From pi-term, for the integrations it has</p>
				<SheetMarkdown text={record.fixedBrief} open={sheet.briefOpen} toggle={toggle} />
			</section>
		);
	const ask = async () => {
		setAsking(true);
		try {
			await askBrief(sheet.key, sheet.id ?? "");
		} catch (error) {
			toast("error", `Couldn't ask ${main}: ${words(error)}`);
		} finally {
			setAsking(false);
		}
	};
	return (
		<section className="agent-summary-purpose agent-memory">
			<div className="agent-memory-head">
				<h2 className="agent-section">Brief</h2>
				<button type="button" className="link-button" disabled={sheet.busy || head.asked || asking} onClick={() => void ask()}>
					{head.asked ? `Asked ${main}…` : record.brief ? `Ask ${main} to refresh` : `Ask ${main} for one`}
				</button>
			</div>
			{head.line && <p className="agent-summary-note">{head.line}</p>}
			{record.brief ? <SheetMarkdown text={record.brief} open={sheet.briefOpen} toggle={toggle} /> : <p className="agent-summary-note">{head.asked ? `${main} is writing it.` : "None yet."}</p>}
		</section>
	);
}

/** Settings' Notes: the agent's own, read-only here (Edit rewrites them). */
function NotesSection({ sheet, record }: { sheet: Sheet; record: Agent }) {
	return (
		<section className="agent-summary-purpose agent-memory">
			<div className="agent-memory-head">
				<h2 className="agent-section">Its notes</h2>
			</div>
			{record.notes ? (
				<SheetMarkdown text={record.notes} open={sheet.notesOpen} toggle={() => change(sheet.key, (s) => ({ notesOpen: !s.notesOpen }))} />
			) : (
				<p className="agent-summary-note">None yet. It writes them as it works.</p>
			)}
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
