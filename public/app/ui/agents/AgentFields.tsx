import { useQuery } from "@tanstack/react-query";
import { type InputHTMLAttributes, type ReactNode, type Ref, useLayoutEffect, useRef } from "react";
import { AGENT_COLOR_NAMES, AGENT_COLORS, agentShellNote, agentTodayLine, agentToolToggle, avatarText, DAY_LETTERS, extensionLabel } from "../../state.js";
import { useConv } from "../../store/hooks.ts";
import { agentsQuery } from "../../store/queries.ts";
import type { SummaryAgent } from "../../state.js";
import { EXPRESSION_WORDS, FACE_EXPRESSIONS, FACE_IDS, FACES, faceLabel, faceOf } from "../common/faces.ts";
import { FaceArt, StatusDot } from "../common/Icon.tsx";
import { agentModels, change, closeSheet, type Fields, setField, type Sheet, showAgentSummary } from "./sheet.ts";

/** The fields that are typed as text. */
type TextField = "name" | "avatar" | "purpose" | "everyCount" | "dailyAt" | "watch" | "dailyUsd" | "runsPerDay";

/** A labelled field: its control, a hint under it, and the field's error when there is one (`after`: what follows it). */
function Field({ label, error, hint, after, children }: { label: string; error?: string; hint?: string; after?: ReactNode; children: ReactNode }) {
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

/**
 * Face (Agent.dc.html): the eight characters as buttons, the one worn pressed (an ink ring), "Use the letter instead",
 * and how the face picked changes with what the agent is doing, on graphite as the sidebar shows it. Saved with the rest
 * of the fields (state.js agentPayload: `face`, or null for the letter).
 */
function FacePicker({ sheet }: { sheet: Sheet }) {
	const { fields, errors, key } = sheet;
	const face = faceOf(fields);
	const name = fields.name.trim() || "this agent";
	const Name = name[0]!.toUpperCase() + name.slice(1);
	return (
		<section className="face-section" aria-labelledby="face-heading">
			<h3 id="face-heading" className="agent-section">
				Face
			</h3>
			<p className="face-note">
				{face ? `${Name} wears ${FACES[face].name} in the sidebar, in its chat and on approval cards.` : `Pick a face for ${name} to wear in the sidebar, in its chat and on approval cards. Without one, it keeps its letter.`}
			</p>
			<div className="face-picks" role="group" aria-label="Choose a face">
				{FACE_IDS.map((id) => (
					<button key={id} type="button" className="face-pick" data-face={id} aria-pressed={face === id} aria-label={faceLabel(id)} title={FACES[id].name} onClick={() => setField(key, "face", id)}>
						<FaceArt face={id} />
					</button>
				))}
			</div>
			{errors.face && (
				<small className="agent-error" role="alert">
					{errors.face}
				</small>
			)}
			{face && (
				<>
					<button type="button" className="link-button face-letter" onClick={() => setField(key, "face", "")}>
						Use the letter {avatarText(fields)} instead
					</button>
					<div className="face-preview" role="group" aria-label={`How ${FACES[face].name} looks with what ${name} is doing`}>
						{FACE_EXPRESSIONS.map((expression) => (
							<div key={expression} className="face-state" data-expression={expression}>
								<span className="face-state-art">
									<FaceArt face={face} expression={expression} />
								</span>
								<span className="face-state-word">
									{expression !== "ready" && <StatusDot tone={EXPRESSION_TONE[expression]} />}
									{EXPRESSION_WORDS[expression].state}
								</span>
								<small>{EXPRESSION_WORDS[expression].does}</small>
							</div>
						))}
					</div>
					<small className="face-quiet">Faces never move on their own. The dot and its words still say what it is doing.</small>
				</>
			)}
		</section>
	);
}

/** The dot beside each expression's word in the preview, as the sidebar puts it beside that state. */
const EXPRESSION_TONE = { working: "working", turn: "turn", asleep: "idle" } as const;

/** The face picker, then (for the letter tile) the colour swatches and the letter, under the tile. */
function Picker({ sheet }: { sheet: Sheet }) {
	const { fields, errors, key } = sheet;
	const color = fields.color ?? "";
	// A colour not in the list (set elsewhere) leaves none checked: the first takes the tab stop.
	const known = AGENT_COLORS.includes(color);
	// A radio group: one tab stop (the colour picked), arrows move and pick, and focus stays on the swatch.
	const pick = (to: string) => setField(key, "color", to);
	const face = faceOf(fields);
	return (
		<div className="agent-picker">
			<FacePicker sheet={sheet} />
			{!face && (
				<>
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
							></button>
						))}
					</div>
					<Field label="Letter or emoji" error={errors.avatar}>
						<TextInput sheet={sheet} field="avatar" invalid={Boolean(errors.avatar)} maxLength={16} placeholder={avatarText({ name: fields.name })} autoComplete="off" />
					</Field>
				</>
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

/** The sheet's fields, as typed: New agent's form, and settings once Edit is tapped. */
export function AgentFields({ sheet }: { sheet: Sheet }) {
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
				<button
					type="button"
					className={faceOf(fields) ? "agent-avatar agent-tile agent-face" : "agent-avatar agent-tile"}
					aria-label="Pick a face, or a colour and letter"
					aria-expanded={sheet.picking}
					data-color={faceOf(fields) ? undefined : fields.color || undefined}
					onClick={() => change(key, (s) => ({ picking: !s.picking }))}
				>
					{faceOf(fields) ? <FaceArt face={faceOf(fields)!} /> : avatarText(fields)}
				</button>
				<Field label="Name" error={errors.name}>
					<TextInput sheet={sheet} field="name" invalid={Boolean(errors.name)} maxLength={60} placeholder="Reddit scout" autoComplete="off" />
				</Field>
			</div>
			{(sheet.picking || errors.avatar || errors.face) && <Picker sheet={sheet} />}
			<Field label="What it's for" error={errors.purpose}>
				<textarea
					rows={3}
					maxLength={2000}
					placeholder="Watch r/SaaS and r/startups for problems people would pay to solve, and send me the best three each day."
					value={fields.purpose}
					aria-invalid={errors.purpose ? "true" : undefined}
					onChange={(event) => set("purpose", event.target.value)}
				/>
			</Field>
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

			{/* Main's proposal comes with its brief, which the agent gets as it is made. */}
			{sheet.proposal ? (
				<details className="agent-proposal-brief">
					<summary>Brief from Main (what it will know)</summary>
					<p>{sheet.proposal.agent?.brief ?? ""}</p>
				</details>
			) : (
				// The New agent form only: Main is asked for a brief once the agent is made (docs/threads.md §18.4).
				!settings && (
					<label className="agent-check">
						<input type="checkbox" checked={fields.briefFromMain !== false} onChange={(event) => set("briefFromMain", event.target.checked)} />
						<span>Main writes it a short brief of what it already knows about this</span>
					</label>
				)
			)}
			<label className="agent-check">
				<input type="checkbox" checked={Boolean(fields.shareUserMd)} onChange={(event) => set("shareUserMd", event.target.checked)} />
				<span>Share my preferences (USER.md)</span>
			</label>

			{/* Limits: behind a disclosure on the form (its defaults are fine to start); in settings, with the day so far. */}
			{settings ? (
				<section className="agent-limits">
					<h3 className="agent-section">Limits</h3>
					{limits}
				</section>
			) : (
				<details className="agent-limits" open={limitsOpen} onToggle={(event) => change(key, { limits: event.currentTarget.open })}>
					<summary>Limits</summary>
					{limits}
				</details>
			)}

			{errors.form && (
				<p className="agent-error agent-form-error" role="alert">
					{errors.form}
				</p>
			)}
			<div className="agent-actions">
				<span className="actions-gap"></span>
				{/* Settings' Cancel goes back to the summary, what was typed dropped; the form's closes it. */}
				<button type="button" className="ghost" onClick={() => (settings ? showAgentSummary(key) : closeSheet())}>
					Cancel
				</button>
				<button type="submit" className="primary" disabled={sheet.busy}>
					{settings ? "Save" : "Create agent"}
				</button>
			</div>
		</>
	);
}
