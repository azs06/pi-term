import { useId, useState } from "react";
import { ago, eventStatusLine, settingsHash } from "../../state.js";
import { useNow } from "../../lib/time.ts";
import { toast } from "../../lib/toast.ts";
import { goTo } from "../../store/route.ts";
import { Icon } from "../common/Icon.tsx";
import { CHEVRON_DOWN_ICON, GITHUB_ICON, PLUS_ICON, PULSE_ICON } from "../common/icons.ts";
import type { AgentTrigger, EventRecord, TriggersAnswer } from "../settings/types.ts";
import { words } from "./agents.ts";
import { readTriggers, setField, type Sheet, testTrigger } from "./sheet.ts";

const GITHUB = "github";
/** At most this many an agent (src/agents/events.ts TRIGGERS_PER_AGENT). */
const MOST = 10;
const RECENT = 3;

/** What GitHub sends (src/agents/events.ts GITHUB_EVENT_TYPES): in words, and what to do about it until the user says. */
const GITHUB_TYPES: Record<string, { label: string; note: string }> = {
	failed: { label: "A check fails", note: "Read the failing check, find the cause and tell me what needs fixing." },
	passed: { label: "A failed check passes again", note: "Pick up whatever was waiting on this check." },
	changes_requested: { label: "A review asks for changes", note: "Read the review and list what it asks for, with how you would do each." },
	approved: { label: "A review approves", note: "Tell me what is left before this can merge." },
	commented: { label: "A review comments", note: "Read the comment and draft a reply for me." },
	merged: { label: "A pull request is merged", note: "Note what shipped and pick up whatever was waiting on it." },
	closed: { label: "A pull request is closed", note: "Find out why it was closed and tell me if anything is left to do." },
};

const starterNote = (source: string, type: string) => (source === GITHUB ? (GITHUB_TYPES[type]?.note ?? "") : "");
const eventLabel = (source: string, type: string) => (source === GITHUB ? (GITHUB_TYPES[type]?.label ?? type) : type);

/** The events a source is known to send: GitHub's are fixed, another's are the ones it has sent lately. */
const knownTypes = (source: string, answer: TriggersAnswer) => (source === GITHUB ? Object.keys(GITHUB_TYPES) : (answer.types?.[source] ?? []));

/** Events no trigger is on yet, for the + and the empty list's suggestions. */
function unused(answer: TriggersAnswer, rows: readonly AgentTrigger[]): AgentTrigger[] {
	return answer.sources.flatMap(({ id }) =>
		knownTypes(id, answer)
			.filter((type) => !rows.some((row) => row.source === id && row.type === type))
			.map((type) => ({ source: id, type, note: starterNote(id, type) })),
	);
}

/**
 * What wakes an agent besides its schedule and messages (src/agents/events.ts): each trigger is an event and what to do
 * when it arrives. They are fields of the page's form (sheet.ts `triggers`), saved by its Save with the rest.
 */
export function AgentTriggers({ sheet, id }: { sheet: Sheet; id: string }) {
	const { key, events: answer } = sheet;
	const rows = sheet.fields.triggers;
	const [open, setOpen] = useState<number>();
	if (answer === "failed")
		return (
			<div className="agent-field agent-triggers">
				<span className="agent-field-label">Wake on events</span>
				<small role="alert">
					Couldn't read its events.{" "}
					<button type="button" className="link-button" onClick={() => void readTriggers(key, id)}>
						Try again
					</button>
				</small>
			</div>
		);
	if (answer === undefined || rows === undefined) return null;
	const { sources } = answer;
	const put = (next: AgentTrigger[]) => setField(key, "triggers", next);
	const add = (row: AgentTrigger) => {
		put([...rows, row]);
		setOpen(rows.length);
	};
	const free = unused(answer, rows);
	// A source the user added sends whatever it likes: with nothing known left to offer, its event is typed.
	const own = sources.find((each) => each.id !== GITHUB);
	const next = free[0] ?? (own && { source: own.id, type: "", note: "" });
	const paused = sheet.record?.status === "paused";
	const label = `agent-triggers-label-${key}`;
	return (
		<div className="agent-field agent-triggers" role="group" aria-labelledby={label}>
			<div className="agent-field-head">
				<span id={label} className="agent-field-label">
					Wake on events
				</span>
				{next && (
					<button type="button" className="icon-button agent-trigger-add" aria-label="Add an event" title="Add an event" disabled={rows.length >= MOST} onClick={() => add(next)}>
						<Icon path={PLUS_ICON} size={18} />
					</button>
				)}
			</div>
			<small>
				{sources.length === 0
					? "Start a run when something happens elsewhere, such as a payment or a failed build. Nothing is connected to send events yet."
					: "Start a run when something happens. Each counts toward its daily runs, and anything it does outside PiTerm still asks you."}
			</small>
			{sources.length === 0 && (
				<button type="button" className="ghost agent-trigger-setup" onClick={() => goTo(settingsHash("connectors"))}>
					Connect an event source
				</button>
			)}
			{rows.length === 0 && free.length > 0 && (
				<div className="agent-chips agent-trigger-starts" role="group" aria-label="Suggested events">
					{free.slice(0, 4).map((row) => (
						<button key={`${row.source}:${row.type}`} type="button" className="agent-chip" onClick={() => add(row)}>
							<Icon path={PLUS_ICON} size={14} />
							{eventLabel(row.source, row.type)}
						</button>
					))}
				</div>
			)}
			{rows.length > 0 && (
				<ul className="agent-trigger-list">
					{rows.map((row, index) => (
						<TriggerRow
							// Its place is its identity: the rows are only added to at the end, and removing one closes them.
							key={index}
							sheet={sheet}
							id={id}
							answer={answer}
							index={index}
							row={row}
							rows={rows}
							open={open === index}
							onToggle={() => setOpen(open === index ? undefined : index)}
							onChange={(change) => put(rows.map((each, at) => (at === index ? { ...each, ...change } : each)))}
							onRemove={() => {
								put(rows.filter((_, at) => at !== index));
								setOpen(undefined);
							}}
						/>
					))}
				</ul>
			)}
			{paused && rows.length > 0 && <small>While it's paused, events wait for you to resume it. Most expire after a day.</small>}
			{sheet.errors.triggers && (
				<small className="agent-error" role="alert">
					{sheet.errors.triggers}
				</small>
			)}
			<RecentEvents events={answer.events ?? []} />
		</div>
	);
}

function TriggerRow({ sheet, id, answer, index, row, rows, open, onToggle, onChange, onRemove }: { sheet: Sheet; id: string; answer: TriggersAnswer; index: number; row: AgentTrigger; rows: readonly AgentTrigger[]; open: boolean; onToggle: () => void; onChange: (change: Partial<AgentTrigger>) => void; onRemove: () => void }) {
	const [testing, setTesting] = useState(false);
	const ids = useId();
	const { sources } = answer;
	const source = sources.find((each) => each.id === row.source);
	const typeError = sheet.errors[`trigger-${index}-type`];
	const noteError = sheet.errors[`trigger-${index}-note`];
	// A refused one opens, so Save can put focus on what is wrong.
	const shown = open || Boolean(typeError || noteError);
	const github = row.source === GITHUB;
	const saved = answer.triggers.some((each) => JSON.stringify(each) === JSON.stringify(row));
	const paused = sheet.record?.status === "paused";
	const taken = (type: string) => rows.some((each, at) => at !== index && each.source === row.source && each.type === type);
	/** Another event: the suggested words follow it, words of the user's own stay. */
	const pick = (to: { source: string; type: string }) => onChange({ ...to, ...(row.note.trim() === "" || row.note === starterNote(row.source, row.type) ? { note: starterNote(to.source, to.type) } : {}) });
	const pickSource = (to: string) => pick({ source: to, type: knownTypes(to, answer).find((type) => !rows.some((each, at) => at !== index && each.source === to && each.type === type)) ?? "" });
	const test = async () => {
		setTesting(true);
		try {
			await testTrigger(sheet.key, id, row);
			toast("info", "Sent a test event. Its answer comes in the agent's chat.");
		} catch (error) {
			toast("error", `Couldn't send a test: ${words(error)}`);
		} finally {
			setTesting(false);
		}
	};
	return (
		<li className="agent-trigger" data-open={shown ? "" : undefined}>
			<button type="button" className="agent-trigger-head" aria-expanded={shown} aria-controls={shown ? `${ids}-body` : undefined} onClick={onToggle}>
				<Icon path={github ? GITHUB_ICON : PULSE_ICON} size={18} />
				<span className="agent-trigger-words">
					<span>
						{eventLabel(row.source, row.type) || "New event"} <small>{source?.name ?? "Source no longer connected"}</small>
					</span>
					{!shown && <small className="agent-trigger-note">{row.note.trim() || "Nothing said to do yet"}</small>}
				</span>
				<Icon path={CHEVRON_DOWN_ICON} size={16} className="icon agent-trigger-chev" />
			</button>
			{shown && (
				<div id={`${ids}-body`} className="agent-trigger-body">
					<div className="agent-trigger-when">
						<label className="agent-field">
							<span className="agent-field-label">From</span>
							<select value={row.source} onChange={(event) => pickSource(event.target.value)}>
								{!source && <option value={row.source}>No longer connected</option>}
								{sources.map((each) => (
									<option key={each.id} value={each.id}>
										{each.name}
									</option>
								))}
							</select>
						</label>
						<div className="agent-field">
							<label className="agent-field-label" htmlFor={`${ids}-type`}>
								When
							</label>
							{github ? (
								<select id={`${ids}-type`} value={row.type} aria-invalid={typeError ? "true" : undefined} aria-describedby={typeError ? `${ids}-type-error` : undefined} onChange={(event) => pick({ source: row.source, type: event.target.value })}>
									{row.type === "" && <option value="">Pick an event</option>}
									{Object.entries(GITHUB_TYPES).map(([type, { label }]) => (
										<option key={type} value={type} disabled={taken(type)}>
											{label}
										</option>
									))}
								</select>
							) : (
								<>
									<input
										id={`${ids}-type`}
										type="text"
										placeholder="customer.paid"
										value={row.type}
										list={`${ids}-types`}
										autoComplete="off"
										autoCapitalize="off"
										spellCheck={false}
										maxLength={64}
										aria-invalid={typeError ? "true" : undefined}
										aria-describedby={typeError ? `${ids}-type-error` : `${ids}-type-hint`}
										onChange={(event) => onChange({ type: event.target.value.trim().toLowerCase() })}
									/>
									<datalist id={`${ids}-types`}>
										{knownTypes(row.source, answer).map((type) => (
											<option key={type} value={type} />
										))}
									</datalist>
									{!typeError && <small id={`${ids}-type-hint`}>The event's type, as its source sends it.</small>}
								</>
							)}
							{typeError && (
								<small id={`${ids}-type-error`} className="agent-error" role="alert">
									{typeError}
								</small>
							)}
						</div>
					</div>
					<div className="agent-field">
						<label className="agent-field-label" htmlFor={`${ids}-note`}>
							What it should do
						</label>
						<textarea id={`${ids}-note`} rows={2} maxLength={1000} value={row.note} aria-invalid={noteError ? "true" : undefined} aria-describedby={noteError ? `${ids}-note-error` : undefined} onChange={(event) => onChange({ note: event.target.value })} />
						{noteError && (
							<small id={`${ids}-note-error`} className="agent-error" role="alert">
								{noteError}
							</small>
						)}
					</div>
					<div className="agent-trigger-foot">
						<button type="button" className="ghost" disabled={!saved || paused || testing} aria-busy={testing ? "true" : undefined} onClick={() => void test()}>
							Send test
						</button>
						<small>{!saved ? "Save it to send a test." : paused ? "Resume the agent to send a test." : "Starts one run that says what it would do."}</small>
						<button type="button" className="ghost danger" onClick={onRemove}>
							Remove
						</button>
					</div>
				</div>
			)}
		</li>
	);
}

/** Its last events and what became of each, so a trigger that never fires, or waits, can be told from one that works. */
function RecentEvents({ events }: { events: readonly EventRecord[] }) {
	const [all, setAll] = useState(false);
	const now = useNow();
	if (events.length === 0) return null;
	return (
		<div className="agent-events">
			<span className="agent-field-label">Recent events</span>
			<ul>
				{(all ? events : events.slice(0, RECENT)).map((event) => (
					<li key={event.key}>
						<span className="agent-event-title">
							{eventLabel(event.source, event.type)} <small>{(event.subject || event.text).replace(/\s+/g, " ")}</small>
						</span>
						<small className="agent-event-time">{ago(event.at, now)}</small>
						{event.deliveries.map((delivery) => (
							<small key={delivery.agentId} className={delivery.status === "failed" ? "agent-event-state agent-error" : "agent-event-state"}>
								{eventStatusLine(delivery)}
							</small>
						))}
					</li>
				))}
			</ul>
			{events.length > RECENT && (
				<button type="button" className="link-button agent-text-more" aria-expanded={all} onClick={() => setAll(!all)}>
					{all ? "Show less" : `Show all ${events.length}`}
				</button>
			)}
		</div>
	);
}
