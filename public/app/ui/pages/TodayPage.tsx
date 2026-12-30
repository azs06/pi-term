import { PageSkeleton } from "./PageSkeleton.tsx";
import { EmptyIllustration } from "./EmptyIllustration.tsx";
import { mainLabel, sessionHash } from "../../state.js";
import { type ActivityEvent, activityQuery, type AttentionItem } from "../../store/activity.ts";
import { useQuery } from "@tanstack/react-query";
import { type ReactNode, useId, useState } from "react";
import { useNow } from "../../lib/time.ts";
import { notify } from "../../store/conversation.ts";
import { useApp, useShownAgain, useTab } from "../../store/hooks.ts";
import { api, qk, queryClient } from "../../store/queries.ts";
import { Icon, StatusDot, StatusIcon } from "../common/Icon.tsx";
import {
	BELL_ICON,
	CHEVRON_RIGHT_ICON as CHEVRON_ICON,
	CLOSE_ICON as CANCEL_ICON,
	EXTERNAL_ICON as OUT_ICON,
	PAUSE_ICON,
	PLAY_ICON as RUN_ICON,
	PENCIL_ICON,
	PLUS_ICON,
	REPEAT_ICON,
	RUN_NOW_ICON,
	TRASH_ICON,
} from "../common/icons.ts";
import { outcomeTone, recentDays, type RecentRow } from "./recent.ts";
import { askToConfirm } from "../common/confirm.ts";
import { closeMenu, MenuRow, openMenu, type Rect } from "../common/Menu.tsx";
import { askMain } from "./ask.ts";
import { PageHead } from "./PageHead.tsx";
import { type AgendaItem, agenda, byDay, clock, dayHeading, fromNow, type JobLine, jobColumns, jobDetail, type Reminder, reminderText, runningLine, splitRunning, when } from "./when.ts";
import { editReminder, ReminderDialog } from "./ReminderDialog.tsx";
import { KeepWords } from "../common/KeepWords.tsx";
import { Quoted } from "../common/Quoted.tsx";
import { plainWords } from "../../lib/plain.ts";

type Capture = { text: string; at: number };
/** Each list as GET /reminders, /jobs and /capture answered it; one that failed is missing. */
type Today = {
	reminders?: { reminders?: Reminder[]; timeZone?: string };
	jobs?: { jobs?: JobLine[]; timeZone?: string };
	inbox?: { queued?: Capture[] };
};

const todayQuery = {
	queryKey: qk.today,
	queryFn: async (): Promise<Today> => {
		const [reminders, jobs, inbox] = await Promise.all([api<Today["reminders"]>("/reminders").catch(() => undefined), api<Today["jobs"]>("/jobs").catch(() => undefined), api<Today["inbox"]>("/capture").catch(() => undefined)]);
		return { reminders, jobs, inbox };
	},
};

/** What needs attention with it: a job resumed or deleted leaves that too. */
const reloadToday = () => Promise.all([qk.today, qk.activity].map((queryKey) => queryClient.invalidateQueries({ queryKey })));

/**
 * A row's action: its icon and word (the word alone names it on a phone's 44px button, as its label), off while it runs
 * and the lists load again; a failure is a notice. `quiet`: the icon alone, beside a line of text.
 */
function Action({ label, name, icon, quiet = false, run }: { label: string; name: string; icon: string; quiet?: boolean; run: () => Promise<unknown> }) {
	const [busy, setBusy] = useState(false);
	return (
		<button
			type="button"
			className={quiet ? "icon-button today-clear" : "ghost today-action"}
			aria-label={`${label} ${name}`}
			title={label}
			disabled={busy}
			onClick={async () => {
				setBusy(true);
				try {
					await run();
				} catch (error) {
					notify("error", (error as Error).message ?? String(error));
				}
				await reloadToday();
				setBusy(false);
			}}
		>
			<Icon path={icon} />
			{!quiet && <span className="today-action-label">{label}</span>}
		</button>
	);
}

/** `id` as Needs attention has it: gone from there, and from the job's row, until it goes wrong again. */
const clearFailure = (id: string) => api(`/activity?id=${encodeURIComponent(id)}`, { method: "DELETE" });

function DeleteJob({ id, title }: { id: string; title: string }) {
	const ask = () =>
		askToConfirm({
			title: `Delete ${title}?`,
			body: "This can't be undone.",
			action: "Delete",
			run: async () => {
				await api(`/jobs/${id}`, { method: "DELETE" });
				await reloadToday();
			},
		});
	return (
		<button type="button" className="ghost today-action" aria-label={`Delete ${title}`} title="Delete" onClick={ask}>
			<Icon path={TRASH_ICON} />
			<span className="today-action-label">Delete</span>
		</button>
	);
}

function cancelReminder(reminder: Reminder, zone: string | undefined): void {
	askToConfirm({
		title: "Cancel this reminder?",
		body: `“${reminderText(reminder, zone)}” won't be sent (${when(reminder.at, zone)}).`,
		action: "Cancel reminder",
		keep: "Keep it",
		run: async () => {
			await api(`/reminders/${reminder.id}`, { method: "DELETE" });
			await reloadToday();
		},
	});
}

/** Running, only Pause: there is no stopping a run */
function JobActions({ job }: { job: JobLine }) {
	const paused = job.status === "paused";
	return (
		<>
			{!paused && !job.running && <Action label="Run now" name={job.title} icon={RUN_NOW_ICON} run={() => api(`/jobs/${job.id}/run`, { method: "POST" })} />}
			<Action key={paused ? "resume" : "pause"} label={paused ? "Resume" : "Pause"} name={job.title} icon={paused ? RUN_ICON : PAUSE_ICON} run={() => api(`/jobs/${job.id}/${paused ? "resume" : "pause"}`, { method: "POST" })} />
			{paused && <DeleteJob id={job.id} title={job.title} />}
		</>
	);
}

function ReminderActions({ reminder, zone }: { reminder: Reminder; zone: string | undefined }) {
	const text = reminderText(reminder, zone);
	return (
		<>
			<button type="button" className="ghost today-action" aria-label={`Edit ${text}`} title="Edit" onClick={() => editReminder(reminder)}>
				<Icon path={PENCIL_ICON} />
				<span className="today-action-label">Edit</span>
			</button>
			<button type="button" className="ghost today-action" aria-label={`Cancel ${text}`} title="Cancel" onClick={() => cancelReminder(reminder, zone)}>
				<Icon path={CANCEL_ICON} />
				<span className="today-action-label">Cancel</span>
			</button>
		</>
	);
}

function itemDetail(item: AgendaItem, zone: string | undefined, now: number): string {
	return item.kind === "reminder" ? "Reminder" : jobDetail(item.job, zone, now);
}

function itemWhen(item: AgendaItem, zone: string | undefined, now: number): string {
	if (item.kind === "job" && item.job.waitingSince !== undefined) return "Waiting for the Mac";
	const words = fromNow(item.at, zone, now);
	return words.charAt(0).toUpperCase() + words.slice(1);
}

/** Pause stops its later runs; this one finishes */
function Running({ job, zone, now }: { job: JobLine; zone: string | undefined; now: number }) {
	const [state, ...rest] = runningLine(job, zone, now).split(" · ");
	const [open, setOpen] = useState(false);
	const detailsId = useId();
	return (
		<section className="today-now surface-graphite" aria-label={`Running now: ${job.title}`}>
			<div className="today-now-text">
				<p className="today-now-state">
					<StatusDot tone="working" />
					{state}
				</p>
				<p className="today-now-title">{hasDetails(job) ? <OpenTitle text={job.title} open={open} controls={detailsId} onToggle={() => setOpen((was) => !was)} /> : job.title}</p>
				{rest.length > 0 && <p className="today-now-detail">{rest.join(" · ")}</p>}
			</div>
			<div className="today-now-actions">
				<JobActions job={job} />
			</div>
			{open && <JobDetails id={detailsId} job={job} zone={zone} now={now} />}
		</section>
	);
}

function NextUp({ item, zone, now }: { item: AgendaItem; zone: string | undefined; now: number }) {
	const text = item.kind === "reminder" ? reminderText(item.reminder, zone, now) : item.job.title;
	const words = itemWhen(item, zone, now);
	// The time itself in the row, unless the job waits for the Mac (no time to give); the words don't say it again.
	const time = clock(item.at, zone);
	const showTime = item.kind === "reminder" || item.job.waitingSince === undefined;
	const said = showTime && words.endsWith(time) ? words.slice(0, -time.length).replace(/[,\s]+$/, "") : words;
	return (
		<div className="today-next-item">
			<p className="today-next-when">{said}</p>
			<ul className="today-list">
				{/* Keyed by what it is, so a job opened here doesn't stay open for the next one that takes its place. */}
				<Row key={item.kind === "job" ? `j:${item.job.id}` : `r:${item.reminder.id}`} time={showTime ? time : ""} main={text} sub={itemDetail(item, zone, now)} columns={columnsOf(item, zone, now)} job={item.kind === "job" ? item.job : undefined} zone={zone} now={now}>
					{item.kind === "reminder" ? <ReminderActions reminder={item.reminder} zone={zone} /> : <JobActions job={item.job} />}
				</Row>
			</ul>
		</div>
	);
}

/**
 * A row of the list after Next up: its time (or its state, `quiet`), what it is, its actions. A job's row also has its
 * line in two parts (`columns`): where the list is wide, how its last run went is a column of its own, before the
 * actions, and the line under the title keeps the rest; narrower, the one line says it all (CSS shows one or the other).
 * A failed run is said apart at every width, under the title where it has no column, with the button that clears it.
 */
function Row({ time, quiet = false, paused = false, main, sub, columns, job, zone, now, children }: { time: string; quiet?: boolean; paused?: boolean; main: string; sub?: string; columns?: { detail: string; last: string; failed: boolean }; job?: JobLine; zone?: string; now?: number; children?: ReactNode }) {
	const [open, setOpen] = useState(false);
	const detailsId = useId();
	const details = job && hasDetails(job);
	const failed = job && columns?.failed && columns.last;
	return (
		<li className={open ? "today-row open" : "today-row"}>
			<span className={quiet ? "today-time quiet" : "today-time"}>
				{paused && <StatusDot tone="idle" />}
				{time}
			</span>
			<div className="today-text">
				{details ? (
					<OpenTitle text={main} open={open} controls={detailsId} onToggle={() => setOpen((was) => !was)} />
				) : (
					<span>
						<KeepWords text={main} />
					</span>
				)}
				{sub && !failed ? <small className={columns ? "today-sub today-sub-narrow" : "today-sub"}>{sub}</small> : null}
				{columns?.detail ? <small className={failed ? "today-sub" : "today-sub today-sub-wide"}>{columns.detail}</small> : null}
			</div>
			{failed ? (
				<span className="today-last failed">
					{columns.last}
					<Action quiet label="Clear" name={`${job.title}: ${columns.last}`} icon={CANCEL_ICON} run={() => clearFailure(`job:${job.id}`)} />
				</span>
			) : (
				<span className="today-last">{columns?.last}</span>
			)}
			{children ? <div className="today-actions">{children}</div> : null}
			{details && open && <JobDetails id={detailsId} job={job} zone={zone} now={now ?? Date.now()} />}
		</li>
	);
}

/**
 * A job's title as the button that opens its details: the title in one span (so it wraps as one run of words, and
 * underlines whole on hover), then the chevron. It names the panel it opens only while that panel is there.
 */
function OpenTitle({ text, open, controls, onToggle }: { text: string; open: boolean; controls: string; onToggle: () => void }) {
	return (
		<button type="button" className="today-open" aria-expanded={open} aria-controls={open ? controls : undefined} onClick={onToggle}>
			<span className="today-open-title">
				<KeepWords text={text} />
			</span>
			<Icon path={CHEVRON_ICON} />
		</button>
	);
}

const hasDetails = (job: JobLine) => Boolean(job.last?.text?.trim() || job.prompt?.trim() || job.pausedReason);

function JobDetails({ id, job, zone, now }: { id: string; job: JobLine; zone: string | undefined; now: number }) {
	const report = job.last?.text?.trim();
	const prompt = job.prompt?.trim();
	// A job that paused itself says why in its last run's words too: said once, there.
	const reason = job.pausedReason && job.pausedReason.trim() !== report ? job.pausedReason : undefined;
	return (
		<div id={id} className="today-details">
			{reason && (
				<section>
					<h3>Paused reason</h3>
					<Quoted className="body today-detail-text" text={reason} />
				</section>
			)}
			{report && job.last && (
				<section>
					<h3>
						{job.last.outcome === "reported" ? "Last report" : `Last run (${job.last.outcome})`} · {when(job.last.at, zone, now)}
					</h3>
					{/* Its report as the chat's card draws it: its Markdown, never `**` and `- `. */}
					<Quoted className={job.last.outcome === "failed" ? "body today-detail-text failed" : "body today-detail-text"} text={report} />
				</section>
			)}
			{prompt && (
				<section>
					<h3>Prompt</h3>
					<Quoted className="body today-detail-text" text={prompt} />
				</section>
			)}
		</div>
	);
}

const columnsOf = (item: AgendaItem, zone: string | undefined, now: number) => (item.kind === "job" ? jobColumns(item.job, zone, now) : undefined);

function ItemRow({ item, zone, now }: { item: AgendaItem; zone: string | undefined; now: number }) {
	if (item.kind === "reminder")
		return (
			<Row time={clock(item.at, zone)} main={reminderText(item.reminder, zone, now)} sub={itemDetail(item, zone, now)}>
				<ReminderActions reminder={item.reminder} zone={zone} />
			</Row>
		);
	// Waiting for the Mac: it came due, so its time is now, said in words; its line says why it waits.
	const waiting = item.job.waitingSince !== undefined;
	return (
		<Row time={waiting ? "Waiting" : clock(item.at, zone)} quiet={waiting} main={item.job.title} sub={itemDetail(item, zone, now)} columns={columnsOf(item, zone, now)} job={item.job} zone={zone} now={now}>
			<JobActions job={item.job} />
		</Row>
	);
}

function Opens({ session, url, label }: { session?: number; url?: string; label: string }) {
	if (session !== undefined)
		return (
			<a className="today-link" href={sessionHash(session)} aria-label={`Open the session: ${label}`}>
				Session
			</a>
		);
	if (!url) return null;
	return (
		<a className="today-link" href={url} target="_blank" rel="noopener noreferrer" aria-label={`${label}, on GitHub (opens in a new tab)`}>
			GitHub
			<Icon path={OUT_ICON} />
		</a>
	);
}

/**
 * Needs attention, at the top of Today while anything does (src/agent-do.ts attention): an open PR of the agent's with
 * checks failing or changes asked for, a job that paused itself. Each goes when it is fixed or cleared, not when it is
 * read; a job cleared is still under Paused.
 */
function NeedsAttention({ items }: { items: readonly AttentionItem[] }) {
	if (items.length === 0) return null;
	return (
		<section className="today-attention" aria-labelledby="today-attention-title">
			<h2 id="today-attention-title" className="page-sec-head">
				Needs attention
			</h2>
			<ul className="today-list">
				{items.map((item) => (
					<li key={item.id} className="today-row today-event">
						<span className="today-time quiet">
							<StatusIcon tone={item.kind === "job" || /failing/.test(item.text) ? "fail" : "wait"} />
						</span>
						<div className="today-text">
							<span>
								<KeepWords text={item.title} />
							</span>
							<small>{item.repo ? `${item.repo} · ${plainWords(item.text)}` : plainWords(item.text)}</small>
						</div>
						<span className="today-last"></span>
						<div className="today-actions">
							{item.kind === "job" && item.jobId ? (
								<Action label="Resume" name={item.title} icon={RUN_ICON} run={() => api(`/jobs/${item.jobId}/resume`, { method: "POST" })} />
							) : (
								<Opens session={item.session} url={item.url} label={item.title} />
							)}
							<Action label="Clear" name={item.title} icon={CANCEL_ICON} run={() => clearFailure(item.id)} />
							{item.kind === "job" && item.jobId && <DeleteJob id={item.jobId} title={item.title} />}
						</div>
					</li>
				))}
			</ul>
		</section>
	);
}

function EventRow({ event, zone }: { event: ActivityEvent; zone: string | undefined }) {
	const tone = outcomeTone(event);
	return (
		<li className="today-row today-event">
			<span className="today-time">{clock(event.at, zone)}</span>
			<div className="today-text">
				<span className="today-event-title">
					{tone ? <StatusIcon tone={tone} /> : <span className="check-icon" aria-hidden="true"></span>}
					<KeepWords text={event.title} />
				</span>
				<small>{plainWords(event.text)}</small>
			</div>
			<span className="today-last"></span>
			<div className="today-actions">
				<Opens session={event.session} url={event.url} label={event.title} />
			</div>
		</li>
	);
}

function RecentLine({ row, zone }: { row: RecentRow; zone: string | undefined }) {
	if (row.kind === "event") return <EventRow event={row.event} zone={zone} />;
	return (
		<li className="today-fold">
			<details>
				<summary>
					<span className="today-time">{clock(row.events[0]!.at, zone)}</span>
					<span className="today-event-title">
						<StatusIcon tone="ok" />
						{row.title}
					</span>
				</summary>
				<ul className="today-list">
					{row.events.map((event) => (
						<EventRow key={event.id} event={event} zone={zone} />
					))}
				</ul>
			</details>
		</li>
	);
}

function Recent({ events, zone, now }: { events: readonly ActivityEvent[]; zone: string | undefined; now: number }) {
	const days = recentDays(events, zone, now);
	return (
		<section className="today-recent" aria-labelledby="today-recent-title">
			<h2 id="today-recent-title" className="page-sec-head">
				Recent
			</h2>
			{days.length === 0 ? (
				<p className="today-quiet-empty">PR updates, checks, reviews, and job reports appear here.</p>
			) : (
				days.map((day) => (
					<section key={day.label} className="today-day" aria-label={`Recent: ${day.label}`}>
						<h3 className="today-recent-day">{day.label}</h3>
						<ul className="today-list">
							{day.rows.map((row) => (
								<RecentLine key={row.kind === "event" ? row.event.id : row.key} row={row} zone={zone} />
							))}
						</ul>
					</section>
				))
			)}
		</section>
	);
}

function openAddMenu(at: Rect): void {
	const ask = (text: string) => () => {
		closeMenu();
		askMain(text);
	};
	openMenu(
		<>
			<MenuRow icon={BELL_ICON} label="Set a reminder" onClick={ask("Remind me at 5pm to ")} />
			<MenuRow icon={REPEAT_ICON} label="Schedule a job" onClick={ask("Every weekday at 8am, ")} />
		</>,
		at,
	);
}

function AskButton({ label, ask, variant = "ghost", icon }: { label: string; ask: string; variant?: "primary" | "ghost"; icon?: string }) {
	return (
		<button type="button" className={variant} onClick={() => askMain(ask)}>
			{icon && <Icon path={icon} size={15} />}
			{label}
		</button>
	);
}

export function TodayPage() {
	const shown = useTab() === "today";
	// Asked for once the socket is open: before the token is entered it would be a 401, kept as the page's answer.
	const connected = useApp((s) => s.session.connected);
	// Listed afresh each time the page shows: the agent may have set reminders since.
	const { data, isFetching, error } = useQuery({ ...todayQuery, enabled: shown && connected });
	useShownAgain("today", () => void queryClient.refetchQueries({ queryKey: qk.today }, { cancelRefetch: false }));
	// "In 25 minutes" stays true while the page is open.
	const now = useNow(30_000);
	const zone = data?.reminders?.timeZone ?? data?.jobs?.timeZone;
	const queued = data?.inbox?.queued ?? [];
	const { upcoming, idle } = agenda(data?.reminders?.reminders ?? [], data?.jobs?.jobs ?? [], now);
	const { running, rest: coming } = splitRunning(upcoming);
	const [next, ...rest] = coming;
	const failed = data ? [!data.reminders && "reminders", !data.jobs && "scheduled jobs"].filter(Boolean) : [];
	const allPaused = idle.every((job) => job.status === "paused");
	// What happened to the agent's PRs and jobs, and what needs the user (GET /activity): asked again on each record.
	const { data: activity } = useQuery(activityQuery);
	return (
		<section id="today" className="page-view today-page" aria-label="Today" hidden={!shown}>
			<PageHead shown={shown} summary={dayHeading(zone, now)}>
				<button type="button" className="primary today-head-add" aria-label="Set a reminder or schedule a job" aria-haspopup="menu" title="Set a reminder or schedule a job" onClick={(event) => openAddMenu(event.currentTarget.getBoundingClientRect())}>
					<Icon path={PLUS_ICON} size={15} />
					<span>New</span>
				</button>
			</PageHead>
			{!data && isFetching && <PageSkeleton layout="today" label="Loading today’s schedule" />}
			{!data && error && <p className="sheet-note" role="alert">Could not load today’s schedule.</p>}
			{data && (
				// The rail only with notes in it: without any, the column keeps the page's width and the hint sits at its foot.
				<div className="today-main page-lead" data-notes={queued.length ? "" : undefined}>
					<div className="today-schedule">
						<NeedsAttention items={activity?.attention ?? []} />
						{running.map((job) => (
							<Running key={job.id} job={job} zone={zone} now={now} />
						))}
						{next ? (
							<section className="today-next" aria-labelledby="today-next-title">
								<h2 id="today-next-title" className="page-sec-head">
									Next up
								</h2>
								<NextUp item={next} zone={zone} now={now} />
							</section>
						) : (
							<section className="today-next today-next-empty" aria-labelledby="today-next-title">
								{failed.length === 2 ? (
									<span className="today-empty-icon" aria-hidden="true"><Icon path={BELL_ICON} size={20} /></span>
								) : <EmptyIllustration kind="today" />}
								<h2 id="today-next-title" className="today-empty-title">
									{failed.length === 2 ? "Couldn't load reminders or jobs" : running.length ? "Nothing else coming up" : "Nothing scheduled"}
								</h2>
								<p className="today-empty-copy">
									{failed.length === 2 ? "They'll appear here once the server reconnects." : "Reminders and scheduled jobs appear here, soonest first."}
								</p>
								{failed.length < 2 && (
									<div className="today-empty-actions">
										<AskButton label="Set a reminder" ask="Remind me at 5pm to " variant="primary" icon={BELL_ICON} />
										<AskButton label="Schedule a job" ask="Every weekday at 8am, " icon={REPEAT_ICON} />
									</div>
								)}
							</section>
						)}
						{failed.length === 1 && <p className="today-failed">Couldn't load {failed[0]}.</p>}
						{rest.length > 0 &&
							byDay(rest, zone, now).map((day) => (
								<section key={day.label} className="today-day" aria-label={day.label}>
									<h2 className="page-sec-head">{day.label}</h2>
									<ul className="today-list">
										{day.items.map((item) => (
											<ItemRow key={item.kind === "job" ? `j:${item.job.id}` : `r:${item.reminder.id}`} item={item} zone={zone} now={now} />
										))}
									</ul>
								</section>
							))}
						{idle.length > 0 && (
							// No time to file them under: a group of their own after the days, the time's column saying why.
							<section className="today-day today-idle" aria-labelledby="today-paused-title">
								<h2 id="today-paused-title" className="page-sec-head">
									{allPaused ? "Paused" : "Paused or not scheduled"}
								</h2>
								<ul className="today-list">
									{idle.map((job) => (
										<Row key={job.id} time={job.status === "paused" ? "Paused" : "No time"} quiet paused={job.status === "paused"} main={job.title} sub={jobDetail(job, zone, now)} columns={jobColumns(job, zone, now)} job={job} zone={zone} now={now}>
											<JobActions job={job} />
										</Row>
									))}
								</ul>
							</section>
						)}
						<Recent events={activity?.events ?? []} zone={zone ?? activity?.timeZone} now={now} />
					</div>
					<section className="today-side" aria-labelledby="today-inbox-title">
						<div className="today-side-head">
							<h2 id="today-inbox-title" className="page-sec-head">
								Saved notes
								{queued.length > 0 && <span className="today-side-count">{queued.length}</span>}
							</h2>
							{data.inbox && queued.length === 0 && <AskButton label="Write a note" ask="" />}
						</div>
						{!data.inbox ? (
							<p className="today-side-note">Couldn't load saved notes.</p>
						) : queued.length ? (
							<>
								<ul id="today-inbox" className="today-notes">
									{queued.map((c, i) => (
										<li key={`${c.at}:${i}`}>
											<span>{c.text}</span>
											<small>{when(c.at, zone, now)}</small>
										</li>
									))}
								</ul>
								<AskButton label="Write a note" ask="" />
							</>
						) : (
							<p className="today-quiet-empty">Notes saved from chat wait here for {mainLabel()}.</p>
						)}
					</section>
				</div>
			)}
			<ReminderDialog zone={zone} onSaved={reloadToday} />
		</section>
	);
}
