import { useQuery } from "@tanstack/react-query";
import { type InputHTMLAttributes, type ReactNode, type Ref, useLayoutEffect, useRef } from "react";
import { AGENT_COLOR_NAMES, AGENT_COLORS, AGENT_LIMITS, agentPageHash, agentShellNote, agentTodayLine, agentToolToggle, avatarText, DAY_LETTERS, extensionLabel, textCount } from "../../state.js";
import { useConv } from "../../store/hooks.ts";
import { agentsQuery } from "../../store/queries.ts";
import { goBack } from "../../store/route.ts";
import type { SummaryAgent } from "../../state.js";
import { faceOf } from "../common/faces.ts";
import { Avatar } from "../common/Icon.tsx";
import { FacePicker } from "./FacePicker.tsx";
import { useMainName } from "./main.ts";
import { agentModels, change, type Fields, setField, type Sheet } from "./sheet.ts";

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
	return <FacePicker face={faceOf(fields)} name={fields.name.trim() || "this agent"} letter={avatarText(fields)} error={errors.face} headingId="face-heading" headingClassName="agent-section" onPick={(face) => setField(key, "face", face)} />;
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
 * count shows only near its limit or over it (state.js textCount); `before`: what shows between the label and the box.
 */
function LongText({ sheet, field, label, limit, rows, placeholder, hint, before }: { sheet: Sheet; field: "purpose" | "brief" | "notes"; label: string; limit: number; rows: number; placeholder?: string; hint?: ReactNode; before?: ReactNode }) {
	const value = String(sheet.fields[field] ?? "");
	const error = sheet.errors[field];
	const count = textCount(value, limit);
	return (
		<Field
			label={label}
			error={error}
			hint={hint}
			after={
				count && !error ? (
					<small className={count.over ? "agent-error" : undefined} aria-live="polite">
						{count.text}
					</small>
				) : undefined
			}
		>
			{before}
			<textarea
				className="agent-long"
				data-field={field}
				rows={rows}
				placeholder={placeholder}
				value={value}
				aria-invalid={error ? "true" : undefined}
				onChange={(event) => setField(sheet.key, field, event.target.value)}
			/>
		</Field>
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

/**
 * The brief, in the form (markdown, what the agent gets in its prompt): an agent's to rewrite, Main's proposal's to edit
 * before it is made, or on the New agent form one to write or leave to Main ("Main writes it a short brief", offered
 * while none is typed). One of pi-term's scouts has pi-term's, which isn't the user's to write: said so, with no field.
 */
function BriefField({ sheet }: { sheet: Sheet }) {
	const { fields, key } = sheet;
	const main = useMainName();
	if (fields.brief === undefined)
		return (
			<div className="agent-field">
				<span className="agent-field-label">Brief</span>
				<small>pi-term writes this one, from the integrations it has.</small>
			</div>
		);
	const fresh = fields.briefFromMain !== undefined;
	const hint = sheet.proposal ? `${main}'s, from its proposal: what it will know. Change it if you like.` : fresh ? undefined : "What it needs to know for its work, in markdown. It sees it at its next turn.";
	return (
		<>
			<LongText
				sheet={sheet}
				field="brief"
				label="Brief"
				limit={AGENT_LIMITS.brief}
				rows={fresh ? 3 : 5}
				placeholder={fresh ? `What it needs to know for its work, in markdown. Or leave it to ${main}.` : undefined}
				hint={hint}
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

/** The fields, as typed: New agent's form, and an agent's settings once Edit is tapped; `foot`: Cancel and Save under them. */
export function AgentFields({ sheet, foot, onCancel }: { sheet: Sheet; foot: boolean; onCancel: () => void }) {
	const { key, fields, errors } = sheet;
	const settings = sheet.mode === "settings";
	// The open sheet's models follow the Mac's sign-ins as they change (a runners update), as the top bar's picker does.
	const choices = useConv((c) => c.choices);
	const live = useConv((c) => (settings ? c.summaries.find((r) => r.agent?.id === sheet.id)?.agent : undefined));
	const { data } = useQuery(agentsQuery);
	const set = <K extends keyof Fields>(field: K, value: Fields[K]) => setField(key, field, value);

	// Tools: a chip per extension this deployment offers (GET /agents' `offered`).
	const offered = [...new Set([...((data?.offered as string[] | undefined) ?? []), ...fields.extensions])];
	// Which connectors it may use, once Connectors is on (§18.3): none unless ticked here.
	const servers = [...new Set([...((data?.connectors as string[] | undefined) ?? []), ...(fields.connectors ?? [])])];
	const shellNote = agentShellNote(fields.extensions);
	const limitsOpen = sheet.limits || Boolean(errors.dailyUsd || errors.runsPerDay || errors.whenMacSleeps);
	const limits = (
		<>
			<div className="agent-limit-grid">
				<LimitField sheet={sheet} label="A day, at most" field="dailyUsd" noField="noDailyLimit" placeholder="$0.50" inputMode="decimal" />
				<LimitField sheet={sheet} label="Runs a day" field="runsPerDay" noField="noRunLimit" placeholder="24" inputMode="numeric" />
				<Field label="When the Mac sleeps" error={errors.whenMacSleeps}>
					<Select
						sheet={sheet}
						field="whenMacSleeps"
						invalid={Boolean(errors.whenMacSleeps)}
						options={[
							["fallback", "Use the paid model"],
							["wait", "Wait for the Mac"],
						]}
					/>
				</Field>
			</div>
			<small className="agent-limits-note">Runs are the ones it starts on its own; your messages never count, and always get an answer.</small>
			{settings && sheet.record && <p className="agent-today">Today: {agentTodayLine((live ?? sheet.record) as SummaryAgent)}</p>}
		</>
	);

	return (
		<>
			{/* The tile (its face, or its colour and letter, picked under it), then the name beside it. */}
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
			<LongText sheet={sheet} field="purpose" label="What it's for" limit={AGENT_LIMITS.purpose} rows={3} placeholder="Watch r/SaaS and r/startups for problems people would pay to solve, and send me the best three each day." />
			<BriefField sheet={sheet} />
			{fields.notes !== undefined && (
				<LongText
					sheet={sheet}
					field="notes"
					label="Its notes"
					limit={AGENT_LIMITS.notes}
					rows={4}
					hint="It keeps these as it works: what it learned, decided and already did."
					before={sheet.theirs?.notes !== undefined && <span className="agent-summary-note agent-notes-theirs">{sheet.theirs.notes || "(It cleared them.)"}</span>}
				/>
			)}
			<Field label="Preferred model" error={errors.model} hint={settings ? "Its chat's model pill changes it too." : undefined}>
				<Select sheet={sheet} field="model" invalid={Boolean(errors.model)} options={agentModels(choices, fields.model, sheet.record)} />
			</Field>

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
			<RunsField sheet={sheet} />

			{/* Limits: behind a disclosure on the form (its defaults are fine to start); in settings, with the day so far. */}
			{settings ? (
				<section className="agent-limits">
					<h2 className="agent-section">Limits</h2>
					{limits}
				</section>
			) : (
				<details className="agent-limits" open={limitsOpen} onToggle={(event) => change(key, { limits: event.currentTarget.open })}>
					<summary>Limits</summary>
					{limits}
				</details>
			)}
			<section className="agent-limits agent-preferences">
				<h2 className="agent-section">Preferences</h2>
				<label className="agent-check">
					<input type="checkbox" checked={Boolean(fields.shareUserMd)} onChange={(event) => set("shareUserMd", event.target.checked)} />
					<span>Share my preferences (USER.md)</span>
				</label>
			</section>

			{errors.form && (
				<p className="agent-error agent-form-error" role="alert">
					{errors.form}
				</p>
			)}
			{/* On a phone, Cancel and Save at the form's foot, after what they save (a computer has them in the page's header). */}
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
 * Main's edit (#a/main/edit), in an agent's form's order with only what Main has: its name (empty is "Main") and face,
 * then its model (its chat's, as the model pill sets it). It has no purpose, brief, tools, schedule or limits to set.
 */
export function MainFields({ sheet, foot, onCancel }: { sheet: Sheet; foot: boolean; onCancel: () => void }) {
	const { fields, errors } = sheet;
	const choices = useConv((c) => c.choices);
	const tile = { name: fields.name.trim() || "Main", ...(fields.face ? { face: fields.face } : {}) };
	return (
		<>
			<div className="agent-head">
				<Avatar agent={tile} className="agent-avatar agent-tile" />
				<Field label="Name" error={errors.name}>
					<TextInput sheet={sheet} field="name" invalid={Boolean(errors.name)} maxLength={60} placeholder="Main" autoComplete="off" />
				</Field>
			</div>
			<small className="agent-limits-note">What the app calls it everywhere. Leave it empty for Main.</small>
			<FacePicker face={faceOf(fields)} name={tile.name} letter={avatarText(tile)} error={errors.face} headingId="face-heading" headingClassName="agent-section" onPick={(face) => setField(sheet.key, "face", face)} />
			<Field label="Preferred model" error={errors.model} hint="Its chat's model pill changes it too.">
				<Select sheet={sheet} field="model" invalid={Boolean(errors.model)} options={agentModels(choices, fields.model, sheet.record)} />
			</Field>
			{errors.form && (
				<p className="agent-error agent-form-error" role="alert">
					{errors.form}
				</p>
			)}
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
 * Cancel and Save (Create agent on the form): settings' Cancel goes back to its summary (the URL off its edit, so with
 * anything typed the leave guard asks first, and Discard drops it); the form's leaves the page (`onCancel`). Save
 * submits #agent-form from wherever it is drawn (the header's is outside it).
 */
export function AgentFormActions({ sheet, onCancel }: { sheet: Sheet; onCancel: () => void }) {
	const settings = sheet.mode === "settings";
	return (
		<>
			<button type="button" className="ghost" onClick={() => (settings ? goBack(agentPageHash({ id: sheet.id ?? "" })) : onCancel())}>
				Cancel
			</button>
			<button type="submit" form="agent-form" className="primary" disabled={sheet.busy}>
				{settings ? "Save" : "Create agent"}
			</button>
		</>
	);
}
