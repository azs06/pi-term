import { useQuery } from "@tanstack/react-query";
import { type InputHTMLAttributes, type ReactNode, type Ref, useLayoutEffect, useRef, useState } from "react";
import {
	AGENT_COLOR_NAMES,
	AGENT_COLORS,
	AGENT_LIMITS,
	agentBriefHead,
	agentGrantRows,
	agentGrantsNote,
	agentRunsLine,
	agentToday,
	agentShellNote,
	agentTextFolds,
	agentToolToggle,
	avatarText,
	changedLine,
	DAY_LETTERS,
	extensionLabel,
	type SummaryAgent,
	textCount,
} from "../../state.js";
import { notesMarkdown } from "../../lib/markdown.ts";
import { useNow } from "../../lib/time.ts";
import { toast } from "../../lib/toast.ts";
import { useConv } from "../../store/hooks.ts";
import { agentsQuery } from "../../store/queries.ts";
import { faceOf } from "../common/faces.ts";
import { Avatar } from "../common/Icon.tsx";
import { SavePill } from "../common/SavePill.tsx";
import { type Agent, words } from "./agents.ts";
import { FacePicker } from "./FacePicker.tsx";
import { useMainName } from "./main.ts";
import { agentModels, askBrief, change, confirmAgentDelete, discardSheetEdits, type Fields, grantsQuery, revokeGrant, setField, type Sheet } from "./sheet.ts";

/** The fields that are typed as text. */
type TextField = "name" | "avatar" | "purpose" | "everyCount" | "dailyAt" | "watch" | "dailyUsd" | "runsPerDay";

/** A labelled field: its control, a hint under it, and the field's error when there is one (`after`: what follows it). */
function Field({ label, error, hint, after, children }: { label: string; error?: string; hint?: ReactNode; after?: ReactNode; children: ReactNode }) {
	return (
		<label className="agent-field">
			<span className="agent-field-label">{label}</span>
			{children}
			{hint && <small>{hint}</small>}
			{error && (
				<small className="agent-error" role="alert">
					{error}
				</small>
			)}
			{after}
		</label>
	);
}

/** A text input bound to a field of the sheet's: what is typed is kept, and the tile follows the name and letter. */
function TextInput({ sheet, field, invalid = false, ...attributes }: { sheet: Sheet; field: TextField; invalid?: boolean; ref?: Ref<HTMLInputElement> } & Omit<InputHTMLAttributes<HTMLInputElement>, "value" | "onChange">) {
	return (
		<input
			type="text"
			{...attributes}
			value={String(sheet.fields[field] ?? "")}
			aria-invalid={invalid ? "true" : undefined}
			onChange={(event) => setField(sheet.key, field, event.target.value)}
		/>
	);
}

/** A select bound to a field of the sheet's; an option may have a title (`[value, label, title]`). */
function Select({ sheet, field, options, invalid = false, ...attributes }: { sheet: Sheet; field: "model" | "everyUnit" | "whenMacSleeps"; options: [string, string, string?][]; invalid?: boolean; disabled?: boolean; "aria-label"?: string }) {
	return (
		<select data-field={field} {...attributes} value={sheet.fields[field]} aria-invalid={invalid ? "true" : undefined} onChange={(event) => setField(sheet.key, field, event.target.value)}>
			{options.map(([value, label, title]) => (
				<option key={value} value={value} title={title || undefined}>
					{label}
				</option>
			))}
		</select>
	);
}

/** One of a limit's two fields (a day's dollars, runs a day), with its "No limit" box, which sends null. */
function LimitField({ sheet, label, field, noField, placeholder, inputMode }: { sheet: Sheet; label: string; field: "dailyUsd" | "runsPerDay"; noField: "noDailyLimit" | "noRunLimit"; placeholder: string; inputMode: "decimal" | "numeric" }) {
	const input = useRef<HTMLInputElement>(null);
	const refocus = useRef(false);
	const none = Boolean(sheet.fields[noField]);
	// Unticked with nothing typed: to the field, once it is enabled again.
	useLayoutEffect(() => {
		if (refocus.current && !none) input.current?.focus();
		refocus.current = false;
	}, [none]);
	const box = (
		<label className="agent-check agent-nolimit">
			<input
				type="checkbox"
				checked={none}
				onChange={(event) => {
					refocus.current = !event.target.checked && !input.current?.value;
					setField(sheet.key, noField, event.target.checked);
				}}
			/>
			<span>No limit</span>
		</label>
	);
	return (
		<Field label={label} error={sheet.errors[field]} after={box}>
			<TextInput sheet={sheet} field={field} invalid={Boolean(sheet.errors[field])} inputMode={inputMode} placeholder={placeholder} disabled={none} ref={input} />
		</Field>
	);
}

/** Face, in the sheet: the one picked kept with the rest of the fields (state.js agentPayload: `face`, or null for the letter). */
function SheetFacePicker({ sheet }: { sheet: Sheet }) {
	const { fields, errors, key } = sheet;
	return <FacePicker face={faceOf(fields)} name={fields.name.trim() || "this agent"} letter={avatarText(fields)} error={errors.face} headingId="face-heading" headingClassName="agent-field-label" onPick={(face) => setField(key, "face", face)} />;
}

/** The colour swatches (each showing the letter in its colours) and the letter, under the tile (Pick a colour and letter). */
function Picker({ sheet }: { sheet: Sheet }) {
	const { fields, errors, key } = sheet;
	const color = fields.color ?? "";
	// A colour not in the list (set elsewhere) leaves none checked: the first takes the tab stop.
	const known = AGENT_COLORS.includes(color);
	// A radio group: one tab stop (the colour picked), arrows move and pick, and focus stays on the swatch.
	const pick = (to: string) => setField(key, "color", to);
	return (
		<div className="agent-picker">
			<div className="agent-swatches" role="radiogroup" aria-label="Colour">
				{AGENT_COLORS.map((each, index) => (
					<button
						key={each || "plain"}
						type="button"
						className="agent-avatar agent-swatch"
						role="radio"
						aria-checked={color === each}
						aria-label={AGENT_COLOR_NAMES[each as keyof typeof AGENT_COLOR_NAMES]}
						tabIndex={color === each || (!known && index === 0) ? 0 : -1}
						data-color={each || undefined}
						onClick={() => pick(each)}
						onKeyDown={(event) => {
							const step = ({ ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 } as Record<string, number>)[event.key];
							const to = step ? (index + step + AGENT_COLORS.length) % AGENT_COLORS.length : event.key === "Home" ? 0 : event.key === "End" ? AGENT_COLORS.length - 1 : undefined;
							if (to === undefined) return;
							event.preventDefault();
							pick(AGENT_COLORS[to]);
							(event.currentTarget.parentElement?.children[to] as HTMLElement | undefined)?.focus();
						}}
					>
						{avatarText(fields)}
					</button>
				))}
			</div>
			<Field label="Letter or emoji" error={errors.avatar}>
				<TextInput sheet={sheet} field="avatar" invalid={Boolean(errors.avatar)} maxLength={16} placeholder={avatarText({ name: fields.name })} autoComplete="off" />
			</Field>
		</div>
	);
}

/**
 * A long text field (what it's for, the brief, its notes): it grows with what is typed up to a cap, then scrolls. Its
 * count shows only near its limit or over it (state.js textCount). `meta` and `action` sit on its label's line (who set
 * the brief, Ask Main), `before` between that line and the box (text written meanwhile on the server).
 */
function LongText({ sheet, field, label, limit, rows, placeholder, hint, meta, action, before }: { sheet: Sheet; field: "purpose" | "brief" | "notes"; label: string; limit: number; rows: number; placeholder?: string; hint?: ReactNode; meta?: ReactNode; action?: ReactNode; before?: ReactNode }) {
	const value = String(sheet.fields[field] ?? "");
	const error = sheet.errors[field];
	const count = textCount(value, limit);
	const id = `agent-${field}`;
	return (
		<div className="agent-field">
			<div className="agent-field-head">
				<label className="agent-field-label" htmlFor={id}>
					{label}
				</label>
				{meta && <small>{meta}</small>}
				{action}
			</div>
			{hint && <small>{hint}</small>}
			{before}
			<textarea
				id={id}
				className="agent-long"
				data-field={field}
				rows={rows}
				placeholder={placeholder}
				value={value}
				aria-invalid={error ? "true" : undefined}
				onChange={(event) => setField(sheet.key, field, event.target.value)}
			/>
			{error && (
				<small className="agent-error" role="alert">
					{error}
				</small>
			)}
			{count && !error && (
				<small className={count.over ? "agent-error" : undefined} aria-live="polite">
					{count.text}
				</small>
			)}
		</div>
	);
}

const DAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

/**
 * "When it runs": when you message it (the default: `schedule: null`), every N hours or minutes, or every day at a time
 * on the days ticked (all at first), and the watch that keeps a check from running when nothing changed. The radios are
 * one group; picking one keeps focus on it.
 */
function RunsField({ sheet }: { sheet: Sheet }) {
	const { fields, errors, key } = sheet;
	const off = (value: string) => fields.runs !== value;
	const choice = (value: string, label: string, extra?: ReactNode) => (
		<div className="agent-runs-choice">
			<input type="radio" name="agent-runs" value={value} id={`agent-runs-${value}`} checked={fields.runs === value} onChange={() => setField(key, "runs", value)} />
			<label htmlFor={`agent-runs-${value}`}>{label}</label>
			{extra}
		</div>
	);
	// An integration's watch has no text to show: the field stays empty, says what it watches, and keeps it unless filled.
	const plugin = fields.watchPlugin;
	const help = plugin ? `Now when ${plugin.plugin}'s ${plugin.watch} watch finds something new; a page or path here replaces it.` : "A page, or a GitHub API path. At most every 15 min with a watch, every hour without.";
	return (
		<fieldset className="agent-field agent-runs">
			<legend className="agent-field-label">When it runs</legend>
			{choice("message", "When you message it")}
			{choice(
				"every",
				"Every",
				<>
					<TextInput sheet={sheet} field="everyCount" inputMode="numeric" maxLength={5} disabled={off("every")} className="agent-runs-count" aria-label="How often" />
					<Select
						sheet={sheet}
						field="everyUnit"
						options={[
							["hours", "hours"],
							["minutes", "minutes"],
						]}
						disabled={off("every")}
						aria-label="Hours or minutes"
					/>
				</>,
			)}
			{choice("daily", "Every day at", <TextInput sheet={sheet} field="dailyAt" type="time" disabled={off("daily")} className="agent-runs-time" aria-label="Time of day" />)}
			{fields.runs === "daily" && (
				<div className="agent-days" role="group" aria-label="Days">
					{DAY_LETTERS.map((letter, day) => (
						<button
							key={day}
							type="button"
							className="agent-chip agent-day"
							aria-label={DAY_NAMES[day]}
							aria-pressed={fields.days.includes(day)}
							onClick={() => setField(key, "days", fields.days.includes(day) ? fields.days.filter((each: number) => each !== day) : [...fields.days, day].sort((a, b) => a - b))}
						>
							{letter}
						</button>
					))}
				</div>
			)}
			{errors.schedule && (
				<small className="agent-error" role="alert">
					{errors.schedule}
				</small>
			)}
			{/* The watch: only with a schedule (it is what lets a check run as often as every 15 minutes). */}
			{fields.runs !== "message" && (
				<Field label="Only run if this changes (optional)" error={errors.gate} hint={help}>
					<TextInput sheet={sheet} field="watch" invalid={Boolean(errors.gate)} placeholder="https://… or /repos/o/r/issues" autoComplete="off" inputMode="url" spellCheck={false} />
				</Field>
			)}
		</fieldset>
	);
}


/** A section of an agent's page: its name (the page scale's section heading), then its fields. */
function Section({ title, className, children }: { title: string; className?: string; children: ReactNode }) {
	return (
		<section className={className ? `agent-sec ${className}` : "agent-sec"}>
			<h2 className="agent-section">{title}</h2>
			{children}
		</section>
	);
}

/** The tile (its face, or its colour and letter, picked under it) and the name beside it, then its face. */
function NameFaceSection({ sheet }: { sheet: Sheet }) {
	const { key, fields, errors } = sheet;
	return (
		<Section title="Name and face">
			<div className="agent-head">
				{faceOf(fields) ? (
					<Avatar agent={fields} className="agent-avatar agent-tile" />
				) : (
					<button type="button" className="agent-avatar agent-tile" aria-label="Pick a colour and letter" aria-expanded={sheet.picking} data-color={fields.color || undefined} onClick={() => change(key, (s) => ({ picking: !s.picking }))}>
						{avatarText(fields)}
					</button>
				)}
				<Field label="Name" error={errors.name}>
					<TextInput sheet={sheet} field="name" invalid={Boolean(errors.name)} maxLength={60} placeholder="Reddit scout" autoComplete="off" />
				</Field>
			</div>
			{!faceOf(fields) && (sheet.picking || errors.avatar) && <Picker sheet={sheet} />}
			<SheetFacePicker sheet={sheet} />
		</Section>
	);
}

function PurposeSection({ sheet }: { sheet: Sheet }) {
	return (
		<Section title="What it's for">
			<LongText sheet={sheet} field="purpose" label="In your words" limit={AGENT_LIMITS.purpose} rows={3} placeholder="Watch r/SaaS and r/startups for problems people would pay to solve, and send me the best three each day." />
		</Section>
	);
}

/** Its day so far, read-only, from its live row: spend and runs against its limits, and when it runs (next and last). */
function TodaySection({ sheet }: { sheet: Sheet }) {
	const live = useConv((c) => c.summaries.find((r) => r.agent?.id === sheet.id)?.agent);
	// "next: today 14:00" and "last: 7:58" as the clock moves.
	useNow();
	if (!sheet.record) return null;
	const agent = { ...sheet.record, ...live } as SummaryAgent & Agent;
	const today = agentToday(agent);
	const runs = agentRunsLine(agent);
	return (
		<Section title="Today">
			<dl className="agent-summary">
				<dt>Spent</dt>
				<dd>{today.spent}</dd>
				<dt>Runs</dt>
				<dd>{today.runs}</dd>
				<dt>When it runs</dt>
				<dd className="agent-runs-summary">
					<span>{runs.text}</span>
					{runs.next && <small>{runs.next}</small>}
					{runs.last && <small>{runs.last}</small>}
				</dd>
			</dl>
		</Section>
	);
}

/** Delete, last: what goes with it, and the red button at the far edge (confirmed first: #agent-delete). */
function DeleteSection({ sheet }: { sheet: Sheet }) {
	const name = sheet.record?.name ?? "this agent";
	return (
		<section className="agent-sec agent-delete">
			<div className="setting">
				<span className="setting-text">
					<span>{`Delete ${name}`}</span>
					<small>Its chat, notes and schedule go with it.</small>
				</span>
				<button type="button" className="ghost danger agent-delete-button" disabled={!sheet.record} onClick={() => confirmAgentDelete(sheet.id ?? "", name)}>
					Delete agent
				</button>
			</div>
		</section>
	);
}

/**
 * The brief or a scout's fixed brief, read as a reply is (markdown), folded when long until Show all. `toggle` flips the
 * sheet's open flag.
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
 * The brief (markdown, what the agent gets in its prompt): an agent's to rewrite, with who set it and when, and asking
 * Main to write it (an action: it acts at once); Main's proposal's to edit before it is made; or on the New agent form
 * one to write or leave to Main ("Main writes it a short brief", offered while none is typed). One of pi-term's scouts
 * has pi-term's, read-only.
 */
function BriefField({ sheet }: { sheet: Sheet }) {
	const { fields, key, record } = sheet;
	const main = useMainName();
	const [asking, setAsking] = useState(false);
	if (record?.fixedBrief)
		return (
			<div className="agent-field">
				<span className="agent-field-label">Brief</span>
				<small>From pi-term, for the integrations it has. It isn't yours to write.</small>
				<SheetMarkdown text={record.fixedBrief} open={sheet.briefOpen} toggle={() => change(key, (s) => ({ briefOpen: !s.briefOpen }))} />
			</div>
		);
	if (fields.brief === undefined) return null;
	const fresh = fields.briefFromMain !== undefined;
	const settings = sheet.mode === "settings";
	const head = settings && record ? agentBriefHead(record) : undefined;
	const ask = async () => {
		setAsking(true);
		try {
			await askBrief(key, sheet.id ?? "");
		} catch (error) {
			toast("error", `Couldn't ask ${main}: ${words(error)}`);
		} finally {
			setAsking(false);
		}
	};
	const hint = sheet.proposal ? `${main}'s, from its proposal: what it will know. Change it if you like.` : fresh ? undefined : `What it is told at every turn, in markdown. Write it yourself, or ask ${main}.`;
	return (
		<>
			<LongText
				sheet={sheet}
				field="brief"
				label="Brief"
				limit={AGENT_LIMITS.brief}
				rows={fresh ? 3 : 5}
				placeholder={fresh ? `What it needs to know for its work, in markdown. Or leave it to ${main}.` : head?.asked ? `${main} is writing it.` : undefined}
				hint={hint}
				meta={head?.line}
				action={
					head && (
						<button type="button" className="link-button agent-field-action" disabled={sheet.busy || head.asked || asking} onClick={() => void ask()}>
							{head.asked ? `Asked ${main}…` : record?.brief ? `Ask ${main} to rewrite` : `Ask ${main} for one`}
						</button>
					)
				}
				before={sheet.theirs?.brief !== undefined && <span className="agent-summary-note agent-notes-theirs">{sheet.theirs.brief || "(It was cleared.)"}</span>}
			/>
			{/* The New agent form: Main is asked for a brief once the agent is made (docs/threads.md §18.4), unless one is typed. */}
			{fresh && fields.brief.trim() === "" && (
				<label className="agent-check">
					<input type="checkbox" checked={fields.briefFromMain !== false} onChange={(event) => setField(key, "briefFromMain", event.target.checked)} />
					<span>{`${main} writes it a short brief of what it already knows about this`}</span>
				</label>
			)}
		</>
	);
}

/** What it knows: its brief, its notes (an agent's own, to correct), and whether it gets your USER.md. */
function KnowsSection({ sheet }: { sheet: Sheet }) {
	const { fields, key } = sheet;
	return (
		<Section title="What it knows">
			<BriefField sheet={sheet} />
			{fields.notes !== undefined && (
				<LongText
					sheet={sheet}
					field="notes"
					label="Its notes"
					limit={AGENT_LIMITS.notes}
					rows={4}
					hint="It writes these as it works: what it learned, decided and already did. Correct anything it got wrong."
					placeholder="None yet."
					before={sheet.theirs?.notes !== undefined && <span className="agent-summary-note agent-notes-theirs">{sheet.theirs.notes || "(It cleared them.)"}</span>}
				/>
			)}
			<label className="setting agent-share">
				<span className="setting-text">
					<span>Share your USER.md</span>
					<small>It gets your standing instructions along with its brief.</small>
				</span>
				<input type="checkbox" className="switch" role="switch" checked={Boolean(fields.shareUserMd)} onChange={(event) => setField(key, "shareUserMd", event.target.checked)} />
			</label>
		</Section>
	);
}

/** How it runs: its model, when it runs, its day's limits, and what it does when the Mac sleeps. */
function RunsSection({ sheet }: { sheet: Sheet }) {
	const { fields, errors, key } = sheet;
	const settings = sheet.mode === "settings";
	// The open page's models follow the Mac's sign-ins as they change (a runners update), as the top bar's picker does.
	const choices = useConv((c) => c.choices);
	return (
		<Section title="How it runs">
			<Field label="Model" error={errors.model} hint={settings ? "Its chat's model pill changes it too." : undefined}>
				<Select sheet={sheet} field="model" invalid={Boolean(errors.model)} options={agentModels(choices, fields.model, sheet.record)} />
			</Field>
			<RunsField sheet={sheet} />
			<fieldset className="agent-field agent-daily">
				<legend className="agent-field-label">Daily limit</legend>
				<div className="agent-limit-grid">
					<LimitField sheet={sheet} label="Spend, in dollars" field="dailyUsd" noField="noDailyLimit" placeholder="$0.50" inputMode="decimal" />
					<LimitField sheet={sheet} label="Runs" field="runsPerDay" noField="noRunLimit" placeholder="24" inputMode="numeric" />
				</div>
				<small className="agent-limits-note">Runs are the ones it starts on its own; your messages never count, and always get an answer.</small>
			</fieldset>
			<fieldset className="agent-field agent-runs">
				<legend className="agent-field-label">When the Mac sleeps</legend>
				{(
					[
						["fallback", "Use the paid model"],
						["wait", "Wait for the Mac"],
					] as const
				).map(([value, label]) => (
					<div key={value} className="agent-runs-choice">
						<input type="radio" name="agent-sleeps" value={value} id={`agent-sleeps-${value}`} checked={fields.whenMacSleeps === value} onChange={() => setField(key, "whenMacSleeps", value)} />
						<label htmlFor={`agent-sleeps-${value}`}>{label}</label>
					</div>
				))}
				{errors.whenMacSleeps && (
					<small className="agent-error" role="alert">
						{errors.whenMacSleeps}
					</small>
				)}
			</fieldset>
		</Section>
	);
}

/** What it may do: its tools (and the connectors it may use), then what its cards' "Always allow" gave it. */
function MayDoSection({ sheet }: { sheet: Sheet }) {
	const { fields, errors, key } = sheet;
	const settings = sheet.mode === "settings";
	const { data } = useQuery(agentsQuery);
	const set = <K extends keyof Fields>(field: K, value: Fields[K]) => setField(key, field, value);
	// Tools: a chip per extension this deployment offers (GET /agents' `offered`).
	const offered = [...new Set([...((data?.offered as string[] | undefined) ?? []), ...fields.extensions])];
	// Which connectors it may use, once Connectors is on (§18.3): none unless ticked here.
	const servers = [...new Set([...((data?.connectors as string[] | undefined) ?? []), ...(fields.connectors ?? [])])];
	const shellNote = agentShellNote(fields.extensions);
	return (
		<Section title="What it may do">
			<div className="agent-field">
				<span className="agent-field-label">Tools</span>
				<div className="agent-chips" role="group" aria-label="Tools">
					{offered.length === 0 && <small>{sheet.busy ? "Loading…" : "No tools are set up for agents here."}</small>}
					{offered.map((name) => (
						<button key={name} type="button" className="agent-chip" data-tool={name} aria-pressed={fields.extensions.includes(name)} onClick={() => set("extensions", agentToolToggle(fields.extensions, name).extensions)}>
							{extensionLabel(name)}
						</button>
					))}
				</div>
				{fields.extensions.includes("connectors") && (
					<div className="agent-connectors" role="group" aria-label="Connectors it may use">
						{servers.length === 0 && <small>No connectors yet: add them in Settings → Connectors, then give them here.</small>}
						{servers.map((name) => (
							<label key={name} className="agent-check">
								<input
									type="checkbox"
									checked={(fields.connectors ?? []).includes(name)}
									onChange={(event) => set("connectors", event.target.checked ? [...(fields.connectors ?? []), name] : (fields.connectors ?? []).filter((each: string) => each !== name))}
								/>
								<span>{name}</span>
							</label>
						))}
					</div>
				)}
				<small>Sending, posting or pushing asks you first.</small>
				{shellNote && <small className="agent-warning">{shellNote}</small>}
				{/* A narrower tool list set outside the form (by tool name) is cleared by a change here (state.js agentChanges). */}
				{settings && Array.isArray(sheet.record?.tools) && <small>{`Only ${sheet.record.tools.length} of these tools' functions are allowed; changing the tools here allows all of theirs.`}</small>}
				{errors.extensions && (
					<small className="agent-error" role="alert">
						{errors.extensions}
					</small>
				)}
			</div>
			{settings && sheet.id && <Grants id={sheet.id} />}
		</Section>
	);
}

/**
 * "Always allowed" (docs/threads.md §18.7): what its cards' "Always allow" gave it, each with Revoke, which acts at
 * once. Its own only: Main's grants and other agents' never reach it.
 */
function Grants({ id }: { id: string }) {
	const { data, isError } = useQuery(grantsQuery(id));
	// A read that failed with none shown says so; one failing again after a revoke keeps the list it had.
	const failed = isError && data === undefined;
	const note = agentGrantsNote(data, failed);
	return (
		<div className="agent-field agent-grants">
			<span className="agent-field-label">Always allowed</span>
			<small>Anything else asks you first.</small>
			{note && <p className={failed ? "agent-error" : "agent-summary-note"}>{note}</p>}
			{agentGrantRows(data).map((grant) => (
				<GrantRow key={grant.kind} id={id} kind={grant.kind} label={grant.label} />
			))}
		</div>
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

/** An agent's Profile tab (#a/<id>): its name and face, what it's for, its day so far, and Delete last. */
export function ProfileTab({ sheet }: { sheet: Sheet }) {
	return (
		<>
			<NameFaceSection sheet={sheet} />
			<PurposeSection sheet={sheet} />
			<TodaySection sheet={sheet} />
			<FormError sheet={sheet} />
			<DeleteSection sheet={sheet} />
		</>
	);
}

/** An agent's Configure tab (#a/<id>/configure): what it knows, how it runs, and what it may do. */
export function ConfigureTab({ sheet }: { sheet: Sheet }) {
	return (
		<>
			<KnowsSection sheet={sheet} />
			<RunsSection sheet={sheet} />
			<MayDoSection sheet={sheet} />
			<FormError sheet={sheet} />
		</>
	);
}

/**
 * The New agent form (and Main's proposal's), one page: the Profile tab's fields, then Configure's, in their order;
 * `foot`: Cancel and Create agent under them (a computer has them in the page's header).
 */
export function NewAgentForm({ sheet, foot, onCancel }: { sheet: Sheet; foot: boolean; onCancel: () => void }) {
	return (
		<>
			<NameFaceSection sheet={sheet} />
			<PurposeSection sheet={sheet} />
			<KnowsSection sheet={sheet} />
			<RunsSection sheet={sheet} />
			<MayDoSection sheet={sheet} />
			<FormError sheet={sheet} />
			{foot && (
				<div className="agent-actions">
					<span className="actions-gap"></span>
					<AgentFormActions sheet={sheet} onCancel={onCancel} />
				</div>
			)}
		</>
	);
}

/**
 * Main's page (#a/main), one page with only what Main has: its name (empty is "Main") and face, then its model (its
 * chat's, as the model pill sets it). It has no purpose, brief, tools, schedule or limits to set, and no Delete.
 */
export function MainForm({ sheet }: { sheet: Sheet }) {
	const { fields, errors } = sheet;
	const choices = useConv((c) => c.choices);
	const tile = { name: fields.name.trim() || "Main", ...(fields.face ? { face: fields.face } : {}) };
	return (
		<>
			<Section title="Name and face">
				<div className="agent-head">
					<Avatar agent={tile} className="agent-avatar agent-tile" />
					<Field label="Name" error={errors.name}>
						<TextInput sheet={sheet} field="name" invalid={Boolean(errors.name)} maxLength={60} placeholder="Main" autoComplete="off" />
					</Field>
				</div>
				<small className="agent-limits-note">What the app calls it everywhere. Leave it empty for Main. It keeps your memory across all your conversations, and is never paused or deleted.</small>
				<FacePicker face={faceOf(fields)} name={tile.name} letter={avatarText(tile)} error={errors.face} headingId="face-heading" headingClassName="agent-field-label" onPick={(face) => setField(sheet.key, "face", face)} />
			</Section>
			<Section title="How it runs">
				<Field label="Model" error={errors.model} hint="Its chat's model pill changes it too.">
					<Select sheet={sheet} field="model" invalid={Boolean(errors.model)} options={agentModels(choices, fields.model, sheet.record)} />
				</Field>
			</Section>
			<FormError sheet={sheet} />
		</>
	);
}

function FormError({ sheet }: { sheet: Sheet }) {
	if (!sheet.errors.form) return null;
	return (
		<p className="agent-error agent-form-error" role="alert">
			{sheet.errors.form}
		</p>
	);
}

/** The Save pill (common/SavePill.tsx) on an agent's page and Main's: what changed on either tab, Discard, and the one Save. */
export function SaveBar({ sheet }: { sheet: Sheet }) {
	return <SavePill words={changedLine(sheet.fields, sheet.pristine)} busy={sheet.busy} onDiscard={() => discardSheetEdits()} form="agent-form" />;
}

/** The New agent form's Cancel (leaves the page, `onCancel`) and Create agent, which submits #agent-form from wherever it is drawn. */
export function AgentFormActions({ sheet, onCancel }: { sheet: Sheet; onCancel: () => void }) {
	return (
		<>
			<button type="button" className="ghost" onClick={() => onCancel()}>
				Cancel
			</button>
			<button type="submit" form="agent-form" className="primary" disabled={sheet.busy}>
				Create agent
			</button>
		</>
	);
}
