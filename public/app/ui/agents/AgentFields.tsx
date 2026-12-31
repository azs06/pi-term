import { useQuery } from "@tanstack/react-query";
import { type InputHTMLAttributes, type ReactNode, type Ref, useLayoutEffect, useRef, useState } from "react";
import {
	AGENT_LIMITS,
	agentBriefHead,
	agentConnectorRows,
	agentGrantRows,
	agentGrantsNote,
	AGENT_RUNS_NOTE,
	agentRunsBreakdown,
	agentRunsLine,
	agentShellNote,
	agentTextFolds,
	agentToolToggle,
	changedLine,
	connectorMentionsNote,
	DAY_LETTERS,
	dollars,
	extensionLabel,
	modelsOn,
	normalizeThinkingLevel,
	providerImageInfo,
	settingsHash,
	severalMachines,
	type SummaryAgent,
	textCount,
	THINKING_LEVEL_HINTS,
	THINKING_LEVEL_LABELS,
	thinkingLevelOptions,
	thinkingLevelSummary,
	sandboxSizeLabel,
} from "../../state.js";
import { notesMarkdown } from "../../lib/markdown.ts";
import { useNow } from "../../lib/time.ts";
import { toast } from "../../lib/toast.ts";
import { useConv, useSandbox } from "../../store/hooks.ts";
import { agentsQuery } from "../../store/queries.ts";
import { goTo } from "../../store/route.ts";
import { connectorsQuery, hourlyWords, sandboxQuery, type SkillSummaryItem } from "../settings/types.ts";
import { Icon } from "../common/Icon.tsx";
import { AgentNotesUpkeep, TidyingField } from "./AgentNotes.tsx";
import { AgentTriggers } from "./AgentTriggers.tsx";
import { AgentHealthSection } from "./AgentHealth.tsx";
import { MarkdownEditor } from "../common/MarkdownEditor.tsx";
import { CHEVRON_RIGHT_ICON, PLUS_ICON } from "../common/icons.ts";
import { SavePill } from "../common/SavePill.tsx";
import { type Agent, words } from "./agents.ts";
import { Field } from "../common/Field.tsx";
import { AvatarPicker, type TilePick } from "./AvatarPicker.tsx";
import { placeOptions, wherePlaces } from "../machines/machines.ts";
import { useMainName } from "./main.ts";
import { addGrant, agentLimitAction, agentModels, askBrief, change, confirmAgentDelete, discardSheetEdits, grantOptions, grantsQuery, MAIN_ID, revokeGrant, setExtensionsField, setField, setImageGenField, setModelField, type Sheet } from "./sheet.ts";

type TextField = "name" | "purpose" | "everyCount" | "dailyAt" | "watch" | "dailyUsd" | "runsPerDay";


function TextInput({ sheet, field, invalid = false, ...attributes }: { sheet: Sheet; field: TextField; invalid?: boolean; ref?: Ref<HTMLInputElement> } & Omit<InputHTMLAttributes<HTMLInputElement>, "value" | "onChange">) {
	return (
		<input
			type="text"
			{...attributes}
			value={String(sheet.fields[field] ?? "")}
			aria-invalid={invalid ? "true" : attributes["aria-invalid"]}
			onChange={(event) => setField(sheet.key, field, event.target.value)}
		/>
	);
}

function Select({ sheet, field, options, invalid = false, ...attributes }: { sheet: Sheet; field: "model" | "everyUnit" | "whenMacSleeps" | "sandboxSize" | "place"; options: [string, string, string?][]; invalid?: boolean; disabled?: boolean; "aria-label"?: string; "aria-labelledby"?: string; "aria-describedby"?: string; "aria-invalid"?: boolean }) {
	return (
		<select
			data-field={field}
			{...attributes}
			value={sheet.fields[field]}
			aria-invalid={invalid ? "true" : attributes["aria-invalid"]}
			onChange={(event) => (field === "model" ? setModelField(sheet.key, event.target.value) : setField(sheet.key, field, event.target.value))}
		>
			{options.map(([value, label, title]) => (
				<option key={value} value={value} title={title || undefined}>
					{label}
				</option>
			))}
		</select>
	);
}

function ReasoningField({ sheet }: { sheet: Sheet }) {
	const { fields, errors, key } = sheet;
	const choices = useConv((c) => c.choices);
	const current = normalizeThinkingLevel(fields.thinkingLevel);
	const options = thinkingLevelOptions(choices, fields.model, current);
	const error = errors.thinkingLevel;
	const clamped = sheet.clampedThinking?.model === fields.model ? sheet.clampedThinking : undefined;
	const modelLabel = choices.find((choice) => choice.value === fields.model)?.label ?? fields.model;
	let hint: string;
	if (options.length <= 1) {
		hint = "This model doesn't support configurable reasoning.";
	} else if (clamped) {
		const fromLabel = THINKING_LEVEL_LABELS[clamped.from as keyof typeof THINKING_LEVEL_LABELS] ?? clamped.from;
		const toLabel = clamped.to ? (THINKING_LEVEL_LABELS[clamped.to as keyof typeof THINKING_LEVEL_LABELS] ?? clamped.to) : options[0]!.label;
		hint = `Adjusted from ${fromLabel} to ${toLabel} for ${modelLabel}.`;
	} else if (!current) {
		hint = options[0]?.off ? THINKING_LEVEL_HINTS.off : THINKING_LEVEL_HINTS[""];
	} else {
		hint = THINKING_LEVEL_HINTS[current as keyof typeof THINKING_LEVEL_HINTS] ?? "";
	}
	return (
		<div className="agent-field" data-field="thinkingLevel">
			<span id={`agent-reasoning-label-${key}`} className="agent-field-label">
				Reasoning
			</span>
			{options.length > 1 && (
				<div className="segmented agent-reasoning" role="group" aria-labelledby={`agent-reasoning-label-${key}`} aria-invalid={error ? "true" : undefined}>
					{options.map((option) => (
						<button key={option.value || "default"} type="button" aria-pressed={current === option.value} onClick={() => setField(key, "thinkingLevel", option.value)}>
							{option.label}
						</button>
					))}
				</div>
			)}
			{hint && <small>{hint}</small>}
			{error && (
				<small className="agent-error" role="alert">
					{error}
				</small>
			)}
		</div>
	);
}

function ImageGenField({ sheet }: { sheet: Sheet }) {
	const { fields, errors, key } = sheet;
	const { data } = useQuery(agentsQuery);
	const offered = (data?.offered as string[] | undefined) ?? [];
	const imageModels = (data?.imageModels as string[] | undefined) ?? [];
	const defaultImageModels = (data?.defaultImageModels as string[] | undefined) ?? [];
	const info = providerImageInfo(fields.model);
	if (!info || !offered.includes("images") || !imageModels.includes(info.id)) return null;
	const effectiveOn = fields.imageGen === null ? defaultImageModels.includes(info.id) : Boolean(fields.imageGen);
	const checked = effectiveOn && fields.extensions.includes("images");
	const stateNote = checked
		? `Turn off to disable ${info.label} for this agent.`
		: fields.imageGen === false
			? `Disabled for this agent.`
			: `Currently only used if asked for by name.`;
	return (
		<div className="agent-field" data-field="imageGen">
			<label className="setting agent-image-gen">
				<span className="setting-text">
					<span>{info.title}</span>
					<small>{`Use ${info.label} (${info.cost}) as this agent's default image model. ${stateNote}`}</small>
				</span>
				<input type="checkbox" className="switch" role="switch" checked={checked} onChange={(event) => setImageGenField(key, event.target.checked)} />
			</label>
			{errors.imageGen && (
				<small className="agent-error" role="alert">
					{errors.imageGen}
				</small>
			)}
		</div>
	);
}

/** Which models its pickers offer (its chat's, and Model above): the ones on in Settings, or its own, a chip each. */
function ModelListField({ sheet }: { sheet: Sheet }) {
	const { fields, errors, key } = sheet;
	const choices = useConv((c) => c.choices);
	const own = fields.pickerModels;
	const inSettings = modelsOn(choices).map((choice) => choice.value);
	// In the server's order.
	const pick = (values: readonly string[]) => setField(key, "pickerModels", choices.map((choice) => choice.value).filter((value) => values.includes(value)));
	return (
		<div className="agent-field" data-field="pickerModels">
			<div className="agent-field-head">
				<span id={`agent-model-list-label-${key}`} className="agent-field-label">
					Models to pick from
				</span>
				<button type="button" className="link-button agent-field-action" onClick={() => goTo(settingsHash("models"))}>
					Manage models
				</button>
			</div>
			<div className="segmented" role="group" aria-labelledby={`agent-model-list-label-${key}`}>
				<button type="button" aria-pressed={!own} onClick={() => setField(key, "pickerModels", null)}>
					Same as Settings
				</button>
				{/* A new list starts as what its picker offers now: the ones on in Settings, and the model it is on */}
				<button type="button" aria-pressed={Boolean(own)} onClick={() => own ?? pick(sheet.record?.pickerModels ?? [...inSettings, fields.model])}>
					Its own
				</button>
			</div>
			{own ? (
				<>
					{/* tabIndex: a save refused for having none comes here (sheet.ts focusOn) */}
					<div className="agent-chips" role="group" aria-label="Its own models" aria-invalid={errors.pickerModels ? "true" : undefined} tabIndex={-1}>
						{choices.map(({ value, label }) => (
							<button key={value} type="button" className="agent-chip" aria-pressed={own.includes(value)} onClick={() => pick(own.includes(value) ? own.filter((each) => each !== value) : [...own, value])}>
								{label}
							</button>
						))}
					</div>
					<small>Its model picker offers only the ones selected here, whatever is turned on in Settings.</small>
				</>
			) : (
				<small>Its model picker offers the models turned on in Settings.</small>
			)}
			{errors.pickerModels && (
				<small className="agent-error" role="alert">
					{errors.pickerModels}
				</small>
			)}
		</div>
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
 * A Markdown field under its section's heading, which names it (`label` is the same words for a screen reader).
 * `before`: text written meanwhile on the server. `preview`: opens as it reads, a tap on the pencil from editing. On an
 * agent that exists a long one shows its start only, so the settings after it are near, until it is opened to read or edit.
 */
function LongText({ sheet, field, label, limit, rows, placeholder, before, preview = false }: { sheet: Sheet; field: "brief" | "notes"; label: string; limit: number; rows: number; placeholder?: string; before?: ReactNode; preview?: boolean }) {
	const value = String(sheet.fields[field] ?? "");
	const error = sheet.errors[field];
	const count = textCount(value, limit);
	const [open, setOpen] = useState<"write" | "preview">();
	const long = sheet.mode === "settings" && agentTextFolds(value);
	// A refused one opens, so Save can put focus on what is wrong; one typed in never folds under the caret.
	const box = useRef<HTMLDivElement>(null);
	/** Opened or folded by a press, whose button goes: focus moves to what took its place. */
	const show = (next: "write" | "preview" | undefined) => {
		setOpen(next);
		requestAnimationFrame(() => box.current?.querySelector<HTMLElement>(next === "write" ? "textarea" : next === "preview" ? '[role="tab"][aria-selected="true"]' : ".agent-fold-actions button")?.focus({ preventScroll: next !== undefined }));
	};
	const folded = long && open === undefined && !error && !before && value === String(sheet.pristine?.[field] ?? "");
	return (
		<div className="agent-field" ref={box}>
			{before}
			{folded ? (
				<div className="agent-fold">
					<div className="agent-fold-text body agent-markdown" inert dangerouslySetInnerHTML={{ __html: notesMarkdown(value) }} />
					<div className="agent-fold-actions">
						<button type="button" className="link-button" aria-expanded={false} aria-label={`Show all of ${label.toLowerCase()}`} onClick={() => show("preview")}>
							Show all
						</button>
						<button type="button" className="link-button" aria-label={`Edit ${label.toLowerCase()}`} onClick={() => show("write")}>
							Edit
						</button>
					</div>
				</div>
			) : (
				<MarkdownEditor
					id={`agent-${field}`}
					className="agent-long"
					data-field={field}
					aria-label={label}
					rows={rows}
					placeholder={placeholder}
					initialMode={open ?? (preview ? "preview" : "write")}
					value={value}
					aria-invalid={error ? "true" : undefined}
					onChange={(event) => {
						if (open === undefined) setOpen("write");
						setField(sheet.key, field, event.target.value);
					}}
				/>
			)}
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
			{long && open !== undefined && value === String(sheet.pristine?.[field] ?? "") && (
				<button type="button" className="link-button agent-text-more" aria-expanded={true} aria-label={`Show less of ${label.toLowerCase()}`} onClick={() => show(undefined)}>
					Show less
				</button>
			)}
		</div>
	);
}

const DAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

const RUNS: [value: string, label: string][] = [
	["message", "Manual"],
	["every", "Interval"],
	["daily", "Daily"],
];

/** Its schedule: `schedule: null` (the default) runs it only when messaged. Only the chosen kind's fields are drawn. */
function RunsField({ sheet }: { sheet: Sheet }) {
	const { fields, errors, key } = sheet;
	// An integration's watch has no text to show: the field stays empty, says what it watches, and keeps it unless filled.
	const plugin = fields.watchPlugin;
	const [ticked, setWatching] = useState(false);
	const watching = ticked || Boolean(fields.watch) || Boolean(errors.gate);
	const help = plugin ? `Watches ${plugin.plugin} (${plugin.watch}). Enter a URL or API path to replace it.` : "A web page or a GitHub API path, such as /repos/owner/name/issues. It is checked on the schedule, as often as every 15 minutes, and the agent runs only if it changed.";
	return (
		<div className="agent-field agent-runs">
			<div className="segmented" role="group" aria-label="Schedule">
				{RUNS.map(([value, label]) => (
					<button key={value} type="button" aria-pressed={fields.runs === value} onClick={() => setField(key, "runs", value)}>
						{label}
					</button>
				))}
			</div>
			{fields.runs === "message" && <small>Runs when you or another agent messages it.</small>}
			{fields.runs === "every" && (
				<div className="agent-runs-when">
					<span>Every</span>
					<TextInput sheet={sheet} field="everyCount" invalid={Boolean(errors.schedule)} inputMode="numeric" maxLength={5} className="agent-runs-count" aria-label="How often" />
					<Select
						sheet={sheet}
						field="everyUnit"
						options={[
							["hours", "hours"],
							["minutes", "minutes"],
						]}
						aria-label="Hours or minutes"
					/>
				</div>
			)}
			{fields.runs === "daily" && (
				<div className="agent-runs-when">
					<span>At</span>
					<TextInput sheet={sheet} field="dailyAt" type="time" invalid={Boolean(errors.schedule)} className="agent-runs-time" aria-label="Time of day" />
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
				</div>
			)}
			{errors.schedule && (
				<small className="agent-error" role="alert">
					{errors.schedule}
				</small>
			)}
			{/* The watch: only with a schedule (it is what lets a check run as often as every 15 minutes). */}
			{fields.runs !== "message" && (
				<>
					{!plugin && (
						<label className="agent-check">
							<input
								type="checkbox"
								checked={watching}
								onChange={(event) => {
									setWatching(event.target.checked);
									// What was wrong with it goes with it.
									if (!event.target.checked) change(key, ({ fields: now, errors: { gate: _gate, ...others } }) => ({ fields: { ...now, watch: "" }, errors: others }));
								}}
							/>
							<span>Only when a page has changed</span>
						</label>
					)}
					{(watching || plugin) && (
						<Field label="Page to watch" error={errors.gate} hint={help}>
							<TextInput sheet={sheet} field="watch" invalid={Boolean(errors.gate)} placeholder="https://example.com/news" autoComplete="off" inputMode="url" spellCheck={false} />
						</Field>
					)}
				</>
			)}
		</div>
	);
}


/** `meta` and `action` sit on its heading's line (who set the brief, Ask Main), `hint` under it. */
function Section({ id, title, meta, action, hint, children }: { id?: string; title: string; meta?: ReactNode; action?: ReactNode; hint?: ReactNode; children: ReactNode }) {
	return (
		<section id={id} className="agent-sec">
			<div className="agent-sec-head">
				<h2 className="agent-section" tabIndex={-1}>
					{title}
				</h2>
				{meta && <small>{meta}</small>}
				{action}
				{hint && <p>{hint}</p>}
			</div>
			{children}
		</section>
	);
}

const pickTile = (key: number) => (pick: TilePick) => change(key, (s) => ({ fields: { ...s.fields, ...pick } }));

function HeroIdentitySection({ sheet }: { sheet: Sheet }) {
	const { key, fields, errors } = sheet;
	const purposeValue = String(fields.purpose ?? "");
	const purposeCount = textCount(purposeValue, AGENT_LIMITS.purpose);
	const purposeDescribedBy = errors.purpose ? "agent-purpose-error" : purposeCount ? "agent-purpose-count" : undefined;
	return (
		<section className="agent-sec agent-hero-card">
			<div className="agent-hero">
				<AvatarPicker tile={fields} colors hero open={sheet.picking} error={errors.avatar ?? errors.face} onOpen={(open) => change(key, { picking: open })} onPick={pickTile(key)} />
				<div className="agent-hero-body">
					<div className="agent-hero-name-wrap">
						<TextInput
							sheet={sheet}
							field="name"
							className="agent-hero-name"
							aria-label="Name"
							aria-describedby={errors.name ? "agent-name-error" : undefined}
							invalid={Boolean(errors.name)}
							maxLength={60}
							placeholder="Agent name (e.g. Reddit scout)"
							autoComplete="off"
						/>
						{errors.name && (
							<small id="agent-name-error" className="agent-error" role="alert">
								{errors.name}
							</small>
						)}
					</div>
					<div className="agent-hero-purpose-wrap">
						<textarea
							id="agent-purpose"
							className="agent-long agent-hero-purpose"
							data-field="purpose"
							aria-label="What it's for"
							aria-describedby={purposeDescribedBy}
							rows={2}
							placeholder="Short description (e.g. Report new matches every morning)"
							value={purposeValue}
							aria-invalid={errors.purpose ? "true" : undefined}
							onChange={(event) => setField(key, "purpose", event.target.value)}
						/>
						{errors.purpose && (
							<small id="agent-purpose-error" className="agent-error" role="alert">
								{errors.purpose}
							</small>
						)}
						{purposeCount && !errors.purpose && (
							<small id="agent-purpose-count" className={purposeCount.over ? "agent-error" : "agent-hero-count"} aria-live="polite">
								{purposeCount.text}
							</small>
						)}
					</div>
				</div>
			</div>
		</section>
	);
}

function TodaySection({ sheet, onEditSchedule }: { sheet: Sheet; onEditSchedule?: () => void }) {
	const live = useConv((c) => c.summaries.find((r) => r.agent?.id === sheet.id)?.agent);
	// "next: today 14:00" and "last: 7:58" as the clock moves.
	useNow();
	if (!sheet.record) return null;
	const agent = { ...sheet.record, ...live } as SummaryAgent & Agent;
	const runs = agentRunsLine(agent);
	const breakdown = agentRunsBreakdown(agent);

	const usd = agent.today?.usd ?? 0;
	const dailyUsd = agent.dailyUsd;
	const hasUsdLimit = dailyUsd !== null && dailyUsd !== undefined;
	const usdOver = hasUsdLimit && usd >= dailyUsd;
	const usdPct = hasUsdLimit ? (dailyUsd > 0 ? Math.min(100, Math.round((usd / dailyUsd) * 100)) : 100) : 0;
	const usdBarWidth = hasUsdLimit ? (usdOver ? 100 : usd > 0 ? Math.max(4, usdPct) : 0) : 0;
	const usdTone = usdOver ? "danger" : usdPct >= 80 ? "warn" : "ok";

	const ranCount = agent.today?.runs ?? 0;
	const maxRuns = agent.runsPerDay;
	const hasRunLimit = maxRuns !== null && maxRuns !== undefined;
	const runOver = hasRunLimit && ranCount >= maxRuns;
	const runPct = hasRunLimit ? (maxRuns > 0 ? Math.min(100, Math.round((ranCount / maxRuns) * 100)) : 100) : 0;
	const usePips = hasRunLimit && maxRuns > 0 && maxRuns <= 12;
	const showRunBar = hasRunLimit && (maxRuns > 12 || maxRuns === 0);
	const wakes = sheet.pristine?.triggers?.length ?? 0;

	return (
		<div className="agent-group">
			<h2 className="agent-eyebrow">Today</h2>
			<div className="agent-bento">
				<div className="agent-metric">
					<div className="agent-metric-head">
						<span>Spend</span>
						<span className="agent-metric-badge" data-tone={usdOver ? "danger" : undefined}>
							{hasUsdLimit ? (usdOver ? "Over limit" : `${usdPct}%`) : "No limit"}
						</span>
					</div>
					<div className="agent-metric-val">
						<span>{dollars(usd)}</span>
						<small>{hasUsdLimit ? `/ ${dollars(dailyUsd)}` : "today"}</small>
					</div>
					{hasUsdLimit && (
						<div className="agent-meter" aria-hidden="true">
							<div className="agent-meter-fill" data-tone={usdTone} style={{ width: `${usdBarWidth}%` }}></div>
						</div>
					)}
				</div>

				<div className="agent-metric">
					<div className="agent-metric-head">
						<span>Autonomous runs</span>
						<span className="agent-metric-badge" data-tone={runOver ? "danger" : undefined}>
							{hasRunLimit ? (runOver ? `${ranCount} of ${maxRuns} · Over limit` : `${ranCount} of ${maxRuns}`) : "No limit"}
						</span>
					</div>
					<div className="agent-metric-val">
						<span>{ranCount}</span>
						<small>today</small>
					</div>
					{usePips ? (
						<div className="agent-pips" aria-hidden="true">
							{Array.from({ length: maxRuns }, (_, i) => (
								<span key={i} className={i < ranCount ? (runOver ? "agent-pip on danger" : "agent-pip on") : "agent-pip"}></span>
							))}
						</div>
					) : showRunBar ? (
						<div className="agent-meter" aria-hidden="true">
							<div className="agent-meter-fill" data-tone={runOver ? "danger" : undefined} style={{ width: `${runOver ? 100 : ranCount > 0 ? Math.max(4, runPct) : 0}%` }}></div>
						</div>
					) : null}
					{(breakdown.sources || breakdown.left || breakdown.reset) && (
						<div className="agent-metric-foot" data-runs-breakdown>
							{breakdown.sources && <div>{breakdown.sources}</div>}
							{(breakdown.left || breakdown.reset) && <div>{[breakdown.left, breakdown.reset].filter(Boolean).join(" · ")}</div>}
							{runOver && !usdOver && <div>A higher spend limit won't add runs.</div>}
						</div>
					)}
				</div>

				<div className="agent-metric">
					<div className="agent-metric-head">
						<span>Schedule</span>
						{onEditSchedule && (
							<button type="button" className="link-button agent-metric-edit" onClick={onEditSchedule}>
								Edit <Icon path={CHEVRON_RIGHT_ICON} size={13} />
							</button>
						)}
					</div>
					<div className="agent-metric-schedule">{runs.text}</div>
					{(runs.next || runs.last || wakes > 0) && (
						<div className="agent-metric-foot">
							{wakes > 0 && <div>{`Also wakes on ${wakes} ${wakes === 1 ? "event" : "events"}`}</div>}
							{runs.next && <div>{runs.next}</div>}
							{runs.last && <div>{runs.last}</div>}
						</div>
					)}
				</div>
			</div>
		</div>
	);
}

function GlanceSection({ sheet, onOpenConfigure }: { sheet: Sheet; onOpenConfigure?: (sectionId?: string) => void }) {
	const choices = useConv((c) => c.choices);
	// With several machines of the user's, any of them relays: the words say "your machines", not "the Mac".
	const several = useConv((c) => severalMachines(c.runners));
	const main = useMainName();
	const { data: grants, isPending: grantsPending, isError: grantsError } = useQuery({ ...grantsQuery(sheet.id ?? ""), enabled: Boolean(sheet.id && sheet.record) });
	if (!sheet.record) return null;
	const { fields, record } = sheet;

	const models = agentModels(choices, fields.model, record);
	const modelText = models.find(([value]) => value === fields.model)?.[1] ?? (fields.model || "Default model");
	const reasoning = thinkingLevelSummary(fields.thinkingLevel, choices, fields.model);
	const sleepText = several
		? fields.whenMacSleeps === "wait"
			? "Waits for your machines when asleep"
			: "Uses paid model when your machines sleep"
		: fields.whenMacSleeps === "wait"
			? "Waits for the Mac when asleep"
			: "Uses paid model when Mac sleeps";

	const briefHead = agentBriefHead(record);
	const briefEdited = fields.brief !== undefined && fields.brief !== (record.brief ?? "");
	const briefParts: string[] = [];
	if (record.fixedBrief) briefParts.push("From PiTerm");
	else if (briefEdited) briefParts.push("Unsaved brief edits");
	else if (briefHead.asked) briefParts.push(`${main} is writing it…`);
	else if (briefHead.line) briefParts.push(briefHead.line);
	else if (fields.brief?.trim()) briefParts.push("Custom brief");
	else briefParts.push("No brief yet");
	briefParts.push(fields.shareUserMd ? "USER.md shared" : "USER.md off");
	if (fields.skillMode === "none") briefParts.push("No skills");
	else if (fields.skillMode === "selected") {
		const n = (fields.skills ?? []).length;
		briefParts.push(n === 0 ? "No skills selected" : `${n} ${n === 1 ? "skill" : "skills"}`);
	} else briefParts.push("Shared skills");

	const toolNames = [...(fields.extensions ?? []).map(extensionLabel), ...(fields.extensions?.includes("connectors") ? (fields.connectors ?? []) : [])];
	const visibleTools = toolNames.slice(0, 3);
	const extraTools = toolNames.length - visibleTools.length;
	let toolsSub: string;
	if (grantsError && grants === undefined) {
		toolsSub = "Couldn't read always-allowed permissions";
	} else if (grantsPending && grants === undefined) {
		toolsSub = "Checking always-allowed permissions…";
	} else {
		const grantCount = agentGrantRows(grants).length;
		toolsSub = grantCount > 0 ? `${grantCount} always-allowed · other writes require approval` : "Write actions require approval";
	}

	return (
		<div className="agent-group">
			<h2 className="agent-eyebrow">Setup at a glance</h2>
			<div className="agent-glance">
				<button type="button" className="agent-glance-row" onClick={() => onOpenConfigure?.("agent-sec-runs")}>
					<span className="agent-glance-text">
						<span className="agent-glance-key">Model &amp; reasoning</span>
						<small>{sleepText}</small>
					</span>
					<span className="agent-glance-val">
						<span className="agent-glance-mono">{modelText}</span>
						<span className={reasoning.active ? "tag tag-wide agent-glance-reasoning" : "tag tag-wide tag-fill tag-quiet agent-glance-reasoning"} data-active={reasoning.active ? "true" : undefined}>
							{reasoning.label}
						</span>
						<Icon path={CHEVRON_RIGHT_ICON} size={16} className="icon agent-glance-chev" />
					</span>
				</button>

				<button type="button" className="agent-glance-row" onClick={() => onOpenConfigure?.("agent-sec-knows")}>
					<span className="agent-glance-text">
						<span className="agent-glance-key">Brief &amp; memory</span>
						<small>{briefParts.join(" · ")}</small>
					</span>
					<span className="agent-glance-val">
						<span>{record.fixedBrief ? "View brief" : "Edit brief"}</span>
						<Icon path={CHEVRON_RIGHT_ICON} size={16} className="icon agent-glance-chev" />
					</span>
				</button>

				<button type="button" className="agent-glance-row" onClick={() => onOpenConfigure?.("agent-sec-maydo")}>
					<span className="agent-glance-text">
						<span className="agent-glance-key">Tools &amp; permissions</span>
						<small>{toolsSub}</small>
					</span>
					<span className="agent-glance-val">
						{visibleTools.length > 0 ? (
							<span className="agent-glance-chips">
								{visibleTools.map((label, index) => (
									<span key={`${index}:${label}`} className="tag tag-wide tag-fill agent-glance-chip">
										{label}
									</span>
								))}
								{extraTools > 0 && <span className="tag tag-wide tag-fill agent-glance-chip">{`+${extraTools}`}</span>}
							</span>
						) : (
							<span>None</span>
						)}
						<Icon path={CHEVRON_RIGHT_ICON} size={16} className="icon agent-glance-chev" />
					</span>
				</button>
			</div>
		</div>
	);
}

function DeleteSection({ sheet }: { sheet: Sheet }) {
	const name = sheet.record?.name ?? "this agent";
	return (
		<section className="agent-danger-footer">
			<span className="agent-danger-copy">{`Deleting ${name} removes its chat, notes and schedule permanently.`}</span>
			<button type="button" className="ghost danger agent-delete-button" disabled={!sheet.record} onClick={() => confirmAgentDelete(sheet.id ?? "", name)}>
				Delete agent
			</button>
		</section>
	);
}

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

/** Its brief, with what else it is told: the user's USER.md, and its skills. */
function BriefSection({ sheet }: { sheet: Sheet }) {
	const { fields, key, record } = sheet;
	const main = useMainName();
	const [asking, setAsking] = useState(false);
	const rest = (
		<>
			<label className="setting agent-share">
				<span className="setting-text">
					<span>Share USER.md</span>
					<small>What you've told PiTerm about yourself and how you like things done.</small>
				</span>
				<input type="checkbox" className="switch" role="switch" checked={Boolean(fields.shareUserMd)} onChange={(event) => setField(key, "shareUserMd", event.target.checked)} />
			</label>
			<SkillsField sheet={sheet} />
		</>
	);
	if (record?.fixedBrief)
		return (
			<Section id="agent-sec-knows" title="Brief" hint="PiTerm wrote this one for the integration, so it can't be edited.">
				<div className="agent-field">
					<SheetMarkdown text={record.fixedBrief} open={sheet.briefOpen} toggle={() => change(key, (s) => ({ briefOpen: !s.briefOpen }))} />
				</div>
				{rest}
			</Section>
		);
	const fresh = fields.briefFromMain !== undefined;
	const head = sheet.mode === "settings" && record ? agentBriefHead(record) : undefined;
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
	return (
		<Section
			id="agent-sec-knows"
			title="Brief"
			meta={head?.line}
			action={
				head && (
					<button type="button" className="link-button agent-field-action" disabled={sheet.busy || head.asked || asking} onClick={() => void ask()}>
						{head.asked ? `Asked ${main}…` : record?.brief ? `Ask ${main} to rewrite` : `Ask ${main} for one`}
					</button>
				)
			}
			hint={sheet.proposal ? `${main} proposed this. Edit it before creating the agent if you like.` : "What it should do and how. It reads this at the start of every turn."}
		>
			{fields.brief !== undefined && (
				<LongText
					sheet={sheet}
					field="brief"
					label="Brief"
					limit={AGENT_LIMITS.brief}
					rows={fresh ? 3 : 5}
					placeholder={fresh ? `Write its instructions, or let ${main} draft them.` : head?.asked ? `${main} is writing it…` : undefined}
					before={sheet.theirs?.brief !== undefined && <span className="agent-summary-note agent-notes-theirs">{sheet.theirs.brief || "(It was cleared.)"}</span>}
				/>
			)}
			{/* The New agent form: Main is asked for a brief once the agent is made (docs/threads.md §18.4) only when this is ticked and none is typed. */}
			{fresh && fields.brief?.trim() === "" && (
				<label className="agent-check">
					<input type="checkbox" checked={fields.briefFromMain === true} onChange={(event) => setField(key, "briefFromMain", event.target.checked)} />
					<span>{`Have ${main} draft an initial brief`}</span>
				</label>
			)}
			{rest}
		</Section>
	);
}

function SkillsField({ sheet }: { sheet: Sheet }) {
	const { fields, errors, key } = sheet;
	const { data } = useQuery(agentsQuery);
	const allSkills = (data?.skills as SkillSummaryItem[] | undefined) ?? [];
	const pluginIds = ((data?.plugins as { id?: string }[] | undefined) ?? []).map((p) => p.id).filter(Boolean);
	const scout = fields.extensions.some((ext) => pluginIds.includes(ext)) || Boolean(sheet.record?.fixedBrief);
	const mode: "shared" | "selected" | "none" = scout && fields.skillMode === "shared" ? "none" : (fields.skillMode as "shared" | "selected" | "none");
	const selected = fields.skills ?? [];
	const sharedCount = allSkills.filter((s) => s.shared).length;

	const toggleSkill = (slug: string, checked: boolean) => {
		const next = checked ? [...new Set([...selected, slug])] : selected.filter((s: string) => s !== slug);
		setField(key, "skills", next);
	};

	return (
		<div className="agent-field" data-field="skillMode">
			<div className="agent-field-head">
				<span id={`agent-skills-label-${key}`} className="agent-field-label">
					Skills
				</span>
				<button type="button" className="link-button agent-field-action" onClick={() => goTo(settingsHash("skills"))}>
					Manage skills
				</button>
			</div>
			<div className="segmented" role="group" aria-labelledby={`agent-skills-label-${key}`}>
				<button
					type="button"
					aria-pressed={mode === "shared"}
					disabled={scout}
					title={scout ? "Scouts can only use explicitly selected skills" : undefined}
					onClick={() => setField(key, "skillMode", "shared")}
				>
					Shared
				</button>
				<button type="button" aria-pressed={mode === "selected"} onClick={() => setField(key, "skillMode", "selected")}>
					Selected
				</button>
				<button type="button" aria-pressed={mode === "none"} onClick={() => setField(key, "skillMode", "none")}>
					None
				</button>
			</div>
			{scout && <small>Scouts never receive global shared skills automatically. Pick specific skills or leave set to None.</small>}
			{!scout && mode === "shared" && (
				<small>
					{sharedCount === 0
						? "Receives all shared skills (none saved yet). Create or import skills in Settings → Skills."
						: `Receives all ${sharedCount} shared ${sharedCount === 1 ? "skill" : "skills"} automatically.`}
				</small>
			)}
			{mode === "none" && !scout && <small>This agent will not see or read any skills.</small>}
			{mode === "selected" && (
				<div className="agent-skills-list" role="group" aria-label="Skills assigned to this agent">
					{allSkills.length === 0 && selected.length === 0 ? (
						<small>No skills in your library yet. Create or import them in Settings → Skills.</small>
					) : (
						<>
							{allSkills.map((skill) => (
								<label key={skill.slug} className="agent-skill-choice">
									<input
										type="checkbox"
										checked={selected.includes(skill.slug)}
										onChange={(e) => toggleSkill(skill.slug, e.target.checked)}
									/>
									<span className="agent-skill-choice-body">
										<span className="agent-skill-choice-head">
											<span>{skill.name}</span>
											<code className="skill-slug">{skill.slug}</code>
											{!skill.shared && <span className="tag tag-wide tag-quiet">Selected only</span>}
										</span>
										<small>{skill.description || "No description"}</small>
									</span>
								</label>
							))}
							{selected
								.filter((slug: string) => !allSkills.some((s) => s.slug === slug))
								.map((staleSlug: string) => (
									<label key={staleSlug} className="agent-skill-choice">
										<input
											type="checkbox"
											checked
											onChange={() => toggleSkill(staleSlug, false)}
										/>
										<span className="agent-skill-choice-body">
											<span className="agent-skill-choice-head">
												<code className="skill-slug">{staleSlug}</code>
												<span className="tag tag-wide tag-quiet">Removed skill</span>
											</span>
											<small>Untick to remove this deleted skill reference.</small>
										</span>
									</label>
								))}
						</>
					)}
				</div>
			)}
			{errors.skillMode && (
				<small className="agent-error" role="alert">
					{errors.skillMode}
				</small>
			)}
		</div>
	);
}

/** The agent's own notes (settings only): they open as they read, since the agent writes them and the user mostly looks. */
function NotesSection({ sheet }: { sheet: Sheet }) {
	const [tidying, setTidying] = useState<number | undefined>();
	if (sheet.fields.notes === undefined) return null;
	return (
		<Section title="Notes" hint="What it has learned and wants to remember. It keeps these itself; correct anything that's wrong.">
			<TidyingField since={tidying}>
				<LongText
					key={sheet.record?.notes === undefined ? "unread" : "read"}
					sheet={sheet}
					field="notes"
					label="Notes"
					limit={AGENT_LIMITS.notes}
					rows={4}
					placeholder="None yet."
					preview={Boolean(sheet.record?.notes?.trim())}
					before={sheet.theirs?.notes !== undefined && <span className="agent-summary-note agent-notes-theirs">{sheet.theirs.notes || "(It cleared them.)"}</span>}
				/>
			</TidyingField>
			{sheet.mode === "settings" && <AgentNotesUpkeep sheet={sheet} onTidying={setTidying} />}
		</Section>
	);
}

function WhenSection({ sheet }: { sheet: Sheet }) {
	return (
		<Section id="agent-sec-schedule" title="Schedule">
			<RunsField sheet={sheet} />
		</Section>
	);
}

/** Apart from its schedule: what happens elsewhere starts a run, whatever the time. */
function WakeSection({ sheet }: { sheet: Sheet }) {
	if (sheet.mode !== "settings" || sheet.id === undefined) return null;
	return (
		<Section id="agent-sec-events" title="Wake on events" hint="Starts a run when something happens on GitHub or in another app.">
			<AgentTriggers sheet={sheet} id={sheet.id} />
		</Section>
	);
}

function ModelSection({ sheet }: { sheet: Sheet }) {
	const { fields, errors } = sheet;
	// The open page's models follow the Mac's sign-ins as they change (a runners update), as the top bar's picker does.
	const choices = useConv((c) => c.choices);
	const several = useConv((c) => severalMachines(c.runners));
	return (
		<Section id="agent-sec-runs" title="Model">
			<Field label="Model" error={errors.model} hint={sheet.mode === "settings" ? "The same one its chat's picker sets." : undefined}>
				<Select sheet={sheet} field="model" invalid={Boolean(errors.model)} options={agentModels(choices, fields.model, sheet.record, fields.pickerModels)} />
			</Field>
			<ReasoningField sheet={sheet} />
			<ImageGenField sheet={sheet} />
			<Field label={several ? "While your machines sleep" : "While your Mac sleeps"} error={errors.whenMacSleeps} hint={several ? "For models that run through one of your machines." : "For models that run through your Mac."}>
				<Select
					sheet={sheet}
					field="whenMacSleeps"
					invalid={Boolean(errors.whenMacSleeps)}
					options={[
						["fallback", "Use a paid model"],
						["wait", several ? "Wait for one to wake" : "Wait for it to wake"],
					]}
				/>
			</Field>
			<ModelListField sheet={sheet} />
		</Section>
	);
}

/** Where an agent with files and shell, or Main, runs them; and one with Claude Code, whose machine it says. */
function PlaceSection({ sheet }: { sheet: Sheet }) {
	const { fields, errors } = sheet;
	const runners = useConv((c) => c.runners);
	const sandbox = useSandbox();
	const place = fields.place ?? "";
	// Main always has them.
	if (sheet.id !== MAIN_ID && !fields.extensions.some((each) => each === "coding-tools" || each === "claude-code")) return null;
	return (
		<Section id="agent-sec-place" title="Where it works">
			<Field label="Files and shell" error={errors.place} hint={wherePlaces(runners, undefined, { session: false, place, sandbox })[0]!.detail}>
				<Select
					sheet={sheet}
					field="place"
					invalid={Boolean(errors.place)}
					options={placeOptions(runners, place)}
				/>
			</Field>
		</Section>
	);
}

/** The cloud machine's size for this agent, each with its price; for one with a shell, where there is a machine and a choice. */
function SandboxSection({ sheet }: { sheet: Sheet }) {
	const { fields, errors } = sheet;
	const works = fields.extensions.includes("coding-tools");
	const { data } = useQuery(sandboxQuery(works));
	if (!works || !data?.configured || (data.sizes.length < 2 && !fields.sandboxSize)) return null;
	const options = data.sizes.map(({ id, hourly }): [string, string] => [id, `${sandboxSizeLabel(id)}, ${hourlyWords(hourly)}`]);
	// Set while another provider offered it.
	if (fields.sandboxSize && !options.some(([id]) => id === fields.sandboxSize)) options.push([fields.sandboxSize, sandboxSizeLabel(fields.sandboxSize)]);
	return (
		<Section id="agent-sec-sandbox" title="Sandbox">
			<Field label="Size" error={errors.sandboxSize} hint="What its work starts the sandbox at. Every chat shares it: one already running bigger stays, and a smaller one is replaced once no other chat uses it. With a size set, the agent can't pick another.">
				<Select sheet={sheet} field="sandboxSize" invalid={Boolean(errors.sandboxSize)} options={[["", `The one in Settings (${sandboxSizeLabel(data.size)}), or what a task needs`], ...options]} />
			</Field>
		</Section>
	);
}

function LimitsSection({ sheet }: { sheet: Sheet }) {
	return (
		<Section title="Daily limits">
			<div className="agent-limit-grid">
				<LimitField sheet={sheet} label="Spend" field="dailyUsd" noField="noDailyLimit" placeholder="$0.50" inputMode="decimal" />
				<LimitField sheet={sheet} label="Runs" field="runsPerDay" noField="noRunLimit" placeholder="24" inputMode="numeric" />
			</div>
			<small className="agent-limits-note">{AGENT_RUNS_NOTE}</small>
			{sheet.id !== undefined && sheet.record !== undefined && (
				<label className="setting agent-holds-user">
					<span className="setting-text">
						<span>Hold my messages at the spend limit</span>
					</span>
					<input
						type="checkbox"
						className="switch"
						role="switch"
						checked={(sheet.record.today as { holdsUser?: boolean } | undefined)?.holdsUser === true}
						onChange={(event) => void agentLimitAction(sheet.id!, "holds-user", "PUT", { on: event.currentTarget.checked })}
					/>
				</label>
			)}
		</Section>
	);
}

/** What it is told and may do, beside what it runs on: two columns where there is room, else one after the other. */
function Sections({ sheet }: { sheet: Sheet }) {
	return (
		<div className="agent-config">
			<div className="agent-config-grid">
				<div className="agent-config-col">
					<BriefSection sheet={sheet} />
					<NotesSection sheet={sheet} />
					<WhenSection sheet={sheet} />
					<WakeSection sheet={sheet} />
					<MayDoSection sheet={sheet} />
				</div>
				<div className="agent-config-col">
					<ModelSection sheet={sheet} />
					<PlaceSection sheet={sheet} />
					<SandboxSection sheet={sheet} />
					<LimitsSection sheet={sheet} />
				</div>
			</div>
		</div>
	);
}

function MayDoSection({ sheet }: { sheet: Sheet }) {
	const { fields, errors, key } = sheet;
	const settings = sheet.mode === "settings";
	const { data } = useQuery(agentsQuery);
	// Tools: a chip per extension this deployment offers (GET /agents' `offered`).
	const offered = [...new Set([...((data?.offered as string[] | undefined) ?? []), ...fields.extensions])].filter((name) => name !== "connectors");
	const mentionsNote = connectorMentionsNote(sheet.record?.connectorMentions as { name: string; in: string[] }[] | undefined);
	const shellNote = agentShellNote(fields.extensions);
	return (
		<Section id="agent-sec-maydo" title="Tools & permissions">
			<div className="agent-field">
				<span className="agent-field-label">Tools</span>
				<div className="agent-chips" role="group" aria-label="Tools">
					{offered.length === 0 && <small>{sheet.busy ? "Loading…" : "No tools configured."}</small>}
					{offered.map((name) => (
						<button key={name} type="button" className="agent-chip" data-tool={name} aria-pressed={fields.extensions.includes(name)} onClick={() => setExtensionsField(key, agentToolToggle(fields.extensions, name).extensions)}>
							{extensionLabel(name)}
						</button>
					))}
				</div>
				<small>Write actions (sending, posting, pushing) require approval.</small>
				{mentionsNote && <small className="agent-warning">{mentionsNote}</small>}
				{shellNote && <small className="agent-warning">{shellNote}</small>}
				{/* A narrower tool list set outside the form (by tool name) is cleared by a change here (state.js agentChanges). */}
				{settings && Array.isArray(sheet.record?.tools) && <small>{`${sheet.record.tools.length} specific tool functions enabled; changing tools resets to all functions.`}</small>}
				{errors.extensions && (
					<small className="agent-error" role="alert">
						{errors.extensions}
					</small>
				)}
			</div>
			<ConnectorsField sheet={sheet} />
			{settings && sheet.id && <Grants id={sheet.id} />}
		</Section>
	);
}

/**
 * The connected servers it may use (§18.3), none unless ticked. The `connectors` extension, which gives it the tool they
 * are called with, follows the ticks rather than being a tool of its own to turn on first.
 */
function ConnectorsField({ sheet }: { sheet: Sheet }) {
	const { fields, key } = sheet;
	const { data } = useQuery(agentsQuery);
	const { data: connected } = useQuery(connectorsQuery(true));
	const on = fields.extensions.includes("connectors");
	const chosen = on ? (fields.connectors ?? []) : [];
	const rows = agentConnectorRows(data?.connectors as string[] | undefined, chosen);
	const hosts = new Map((connected?.servers ?? []).map((server) => [server.name, hostOf(server.url)]));
	const put = (next: string[]) => {
		setField(key, "connectors", next);
		if (next.length > 0 !== on) setExtensionsField(key, next.length > 0 ? [...fields.extensions, "connectors"] : fields.extensions.filter((each) => each !== "connectors"));
	};
	return (
		<div className="agent-field agent-second" role="group" aria-labelledby={`agent-connectors-label-${key}`}>
			<div className="agent-field-head">
				<span id={`agent-connectors-label-${key}`} className="agent-field-label">
					Connectors
				</span>
				<button type="button" className="link-button agent-field-action" onClick={() => goTo(settingsHash("connectors"))}>
					Manage connectors
				</button>
			</div>
			<small>{rows.length === 0 ? "Apps and services you connect to PiTerm (MCP servers). None yet." : "Apps and services you connected to PiTerm (MCP servers). It can use only the ones you tick."}</small>
			{rows.length > 0 && (
				<div className="agent-connectors">
					{rows.map(({ name, checked, gone }) =>
						gone ? (
							// Not a tick: it can't use it. Cleared here, or by any save of its connectors.
							<div key={name} className="agent-check agent-connector-gone" data-unavailable>
								<span>{`${name} · no longer connected`}</span>
								<button type="button" className="link-button" onClick={() => put(chosen.filter((each: string) => each !== name))}>
									Clear
								</button>
							</div>
						) : (
							<label key={name} className="agent-check">
								<input type="checkbox" checked={checked} onChange={(event) => put(event.target.checked ? [...chosen, name] : chosen.filter((each: string) => each !== name))} />
								<span className="agent-connector-name">
									{name}
									{hosts.get(name) && <small>{hosts.get(name)}</small>}
								</span>
							</label>
						),
					)}
				</div>
			)}
			{rows.some((each) => each.gone) && <small className="agent-warning">A connector it was set to use is gone, so it can't use it. Connecting one with that name later won't give it back.</small>}
		</div>
	);
}

const hostOf = (url: string | undefined) => {
	try {
		return new URL(url ?? "").host;
	} catch {
		return "";
	}
};

/** "Always allowed" (docs/threads.md §18.7): its own grants only; Main's and other agents' never reach it. */
function Grants({ id }: { id: string }) {
	const { data, isError } = useQuery(grantsQuery(id));
	// A read that failed with none shown says so; one failing again after a revoke keeps the list it had.
	const failed = isError && data === undefined;
	const note = agentGrantsNote(data, failed);
	const [adding, setAdding] = useState(false);
	return (
		<div className="agent-field agent-grants agent-second">
			<div className="agent-field-head">
				<span className="agent-field-label">Always allowed</span>
				{!adding && !failed && (
					<button type="button" className="ghost icon-button agent-field-action" aria-label="Always allow something" onClick={() => setAdding(true)}>
						<Icon path={PLUS_ICON} size={16} />
					</button>
				)}
			</div>
			{adding && <GrantAdd id={id} have={agentGrantRows(data).map((grant) => grant.kind)} onDone={() => setAdding(false)} />}
			{note && !adding && <p className={failed ? "agent-error" : "agent-summary-note"}>{note}</p>}
			{agentGrantRows(data).map((grant) => (
				<GrantRow key={grant.kind} id={id} kind={grant.kind} label={grant.label} />
			))}
		</div>
	);
}

/** Letting it do one thing without asking: what `have` doesn't already hold, of what it has saved tools for. */
function GrantAdd({ id, have, onDone }: { id: string; have: readonly string[]; onDone: () => void }) {
	const { data, isError } = useQuery({ queryKey: ["agent-grant-options", id], queryFn: () => grantOptions(id), staleTime: 0, gcTime: 0, retry: false });
	const [picked, setPicked] = useState("");
	const [repo, setRepo] = useState("");
	const [busy, setBusy] = useState(false);
	const [failure, setFailure] = useState<string>();
	const options = (data?.options ?? []).filter((each) => !have.includes(each.key));
	const none = data !== undefined && options.length === 0 && !data.comments;
	const kind = picked === "github_comment" ? (repo.trim() ? `github_comment:${repo.trim().toLowerCase()}` : "") : picked;
	const add = async () => {
		if (busy || !kind) return;
		setBusy(true);
		setFailure(undefined);
		try {
			await addGrant(id, kind);
			onDone();
		} catch (error) {
			setFailure(words(error));
			setBusy(false);
		}
	};
	return (
		<div className="agent-grant-add">
			{isError ? (
				<small className="agent-error" role="alert">
					Couldn't read what it may be allowed.
				</small>
			) : none ? (
				<small>Nothing to add. Pushes, GitHub comments and most connector tools can be always allowed, once it has those tools and you've saved.</small>
			) : (
				<>
					<Field label="Let it do this without asking" hint="It still asks in a run started by an event or by what it read from other people.">
						<select value={picked} disabled={data === undefined} onChange={(event) => setPicked(event.target.value)}>
							<option value="">{data === undefined ? "Loading…" : "Choose…"}</option>
							{options.map((each) => (
								<option key={each.key} value={each.key}>
									{each.label}
								</option>
							))}
							{data?.comments && <option value="github_comment">Comment on GitHub in one repository</option>}
						</select>
					</Field>
					{picked === "github_comment" && (
						<Field label="Repository">
							<input
								type="text"
								value={repo}
								placeholder="owner/name"
								autoComplete="off"
								autoCapitalize="off"
								spellCheck={false}
								onChange={(event) => setRepo(event.target.value)}
								onKeyDown={(event) => {
									if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
									// The page's own form would save instead.
									event.preventDefault();
									void add();
								}}
							/>
						</Field>
					)}
				</>
			)}
			{failure && (
				<small className="agent-error" role="alert">
					{failure}
				</small>
			)}
			<div className="agent-grant-actions">
				{!none && !isError && (
					<button type="button" disabled={busy || !kind} onClick={() => void add()}>
						Always allow
					</button>
				)}
				<button type="button" className="ghost" onClick={onDone}>
					{none || isError ? "Close" : "Cancel"}
				</button>
			</div>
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
				className="ghost danger"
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

export function ProfileTab({ sheet, onOpenConfigure }: { sheet: Sheet; onOpenConfigure?: (sectionId?: string) => void }) {
	return (
		<>
			<HeroIdentitySection sheet={sheet} />
			<TodaySection sheet={sheet} onEditSchedule={onOpenConfigure ? () => onOpenConfigure("agent-sec-schedule") : undefined} />
			{sheet.mode === "settings" && sheet.id !== undefined && sheet.record && <AgentHealthSection id={sheet.id} stamp={sheet.record.updatedAt} />}
			<GlanceSection sheet={sheet} onOpenConfigure={onOpenConfigure} />
			<FormError sheet={sheet} />
			<DeleteSection sheet={sheet} />
		</>
	);
}

export function ConfigureTab({ sheet }: { sheet: Sheet }) {
	return (
		<>
			<Sections sheet={sheet} />
			<FormError sheet={sheet} />
		</>
	);
}

/** `foot`: Cancel and Create agent under the sections (a computer has them in the page's header). */
export function NewAgentForm({ sheet, foot, onCancel }: { sheet: Sheet; foot: boolean; onCancel: () => void }) {
	return (
		<>
			<HeroIdentitySection sheet={sheet} />
			<Sections sheet={sheet} />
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

/** Main's page: an empty name is "Main"; its model is its chat's, as the model pill sets it. */
export function MainForm({ sheet }: { sheet: Sheet }) {
	const { fields, errors } = sheet;
	const choices = useConv((c) => c.choices);
	const tile = { name: fields.name.trim() || "Main", ...(fields.avatar ? { avatar: fields.avatar } : {}), ...(fields.face ? { face: fields.face } : {}) };
	return (
		<>
			<section className="agent-sec agent-hero-card">
				<div className="agent-hero">
					<AvatarPicker tile={tile} colors={false} main hero open={sheet.picking} error={errors.avatar ?? errors.face} onOpen={(open) => change(sheet.key, { picking: open })} onPick={pickTile(sheet.key)} />
					<div className="agent-hero-body">
						<div className="agent-hero-name-wrap">
							<TextInput
								sheet={sheet}
								field="name"
								className="agent-hero-name"
								aria-label="Name"
								aria-describedby={errors.name ? "agent-main-name-error" : undefined}
								invalid={Boolean(errors.name)}
								maxLength={60}
								placeholder="Main"
								autoComplete="off"
							/>
							{errors.name && (
								<small id="agent-main-name-error" className="agent-error" role="alert">
									{errors.name}
								</small>
							)}
						</div>
						<small className="agent-limits-note">Display name across the app (defaults to Main); never paused or deleted.</small>
					</div>
				</div>
			</section>
			<Section id="agent-sec-runs" title="Model">
				<Field label="Default model" error={errors.model} hint="Synced with the model picker in chat.">
					<Select sheet={sheet} field="model" invalid={Boolean(errors.model)} options={agentModels(choices, fields.model, sheet.record)} />
				</Field>
				<ReasoningField sheet={sheet} />
			</Section>
			<PlaceSection sheet={sheet} />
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

export function SaveBar({ sheet }: { sheet: Sheet }) {
	return <SavePill words={changedLine(sheet.fields, sheet.pristine)} busy={sheet.busy} onDiscard={() => discardSheetEdits()} form="agent-form" />;
}

/** Create agent submits #agent-form from wherever it is drawn. */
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
