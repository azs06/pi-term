import { useQuery } from "@tanstack/react-query";
import { type ReactNode, useState } from "react";
import { useNow } from "../../lib/time.ts";
import { notify } from "../../store/conversation.ts";
import { useApp, useShownAgain, useTab } from "../../store/hooks.ts";
import { api, qk, queryClient } from "../../store/queries.ts";
import { Icon } from "../common/Icon.tsx";
import { askToConfirm } from "../common/confirm.ts";
import { closeMenu, MenuRow, openMenu, type Rect } from "../common/Menu.tsx";
import { askMain } from "./ask.ts";
import { PageHead } from "./PageHead.tsx";
import { type AgendaItem, agenda, byDay, clock, dayHeading, fromNow, type JobLine, jobDetail, type Reminder, when } from "./when.ts";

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

const BELL_ICON = "M6 8.5a4 4 0 0 1 8 0c0 3.5 1.5 5 1.5 5h-11S6 12 6 8.5ZM8.5 16a1.6 1.6 0 0 0 3 0";
const REPEAT_ICON = "M4.5 9.5V8a2.5 2.5 0 0 1 2.5-2.5h8.5M13 3l2.5 2.5L13 8M15.5 10.5V12a2.5 2.5 0 0 1-2.5 2.5H4.5M7 17l-2.5-2.5L7 12";
const NOTE_ICON = "M5.5 3.5h9a1 1 0 0 1 1 1v8l-4 4h-6a1 1 0 0 1-1-1v-11a1 1 0 0 1 1-1ZM15.5 12.5h-3a1 1 0 0 0-1 1v3M7.5 7.5h5M7.5 10h3";
const RUN_ICON = "M7 5.2v9.6a.6.6 0 0 0 .9.5l7.4-4.8a.6.6 0 0 0 0-1L7.9 4.7a.6.6 0 0 0-.9.5Z";
const PAUSE_ICON = "M7 5v10M13 5v10";
const CANCEL_ICON = "M6 6l8 8M14 6l-8 8";

/** The lists again, once something on them changed. */
const reloadToday = () => queryClient.invalidateQueries({ queryKey: qk.today });

/**
 * A row's action: its icon and word (the word alone names it on a phone's 44px button, as its label), off while it runs
 * and the lists load again; a failure is a notice.
 */
function Action({ label, name, icon, run }: { label: string; name: string; icon: string; run: () => Promise<unknown> }) {
	const [busy, setBusy] = useState(false);
	return (
		<button
			type="button"
			className="ghost today-action"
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
			<span className="today-action-label">{label}</span>
		</button>
	);
}

/** Cancel a reminder, once confirmed: it won't be sent. */
function cancelReminder(reminder: Reminder, zone: string | undefined): void {
	askToConfirm({
		title: "Cancel this reminder?",
		body: `“${reminder.text}” won't be sent (${when(reminder.at, zone)}).`,
		action: "Cancel reminder",
		keep: "Keep it",
		run: async () => {
			await api(`/reminders/${reminder.id}`, { method: "DELETE" });
			await reloadToday();
		},
	});
}

/** A job's actions: Run and Pause, or Resume while it is paused. */
function JobActions({ job }: { job: JobLine }) {
	const paused = job.status === "paused";
	return (
		<>
			{!paused && <Action label="Run" name={job.title} icon={RUN_ICON} run={() => api(`/jobs/${job.id}/run`, { method: "POST" })} />}
			<Action key={paused ? "resume" : "pause"} label={paused ? "Resume" : "Pause"} name={job.title} icon={paused ? RUN_ICON : PAUSE_ICON} run={() => api(`/jobs/${job.id}/${paused ? "resume" : "pause"}`, { method: "POST" })} />
		</>
	);
}

function ReminderActions({ reminder, zone }: { reminder: Reminder; zone: string | undefined }) {
	return (
		<button type="button" className="ghost today-action" aria-label={`Cancel ${reminder.text}`} title="Cancel" onClick={() => cancelReminder(reminder, zone)}>
			<Icon path={CANCEL_ICON} />
			<span className="today-action-label">Cancel</span>
		</button>
	);
}

/** What an item is, under its words: a reminder, or a job's schedule and how its last run went. */
function itemDetail(item: AgendaItem, zone: string | undefined, now: number): string {
	return item.kind === "reminder" ? "Reminder" : jobDetail(item.job, zone, now);
}

/** When an item comes, in Next up's words; a job running or waiting says so instead. */
function itemWhen(item: AgendaItem, zone: string | undefined, now: number): string {
	if (item.kind === "job" && item.job.waitingSince !== undefined) return "Waiting for the Mac";
	if (item.kind === "job" && item.job.running) return "Running now";
	const words = fromNow(item.at, zone, now);
	return words.charAt(0).toUpperCase() + words.slice(1);
}

/** The first thing coming: when, in words, then what, with its actions. */
function NextUp({ item, zone, now }: { item: AgendaItem; zone: string | undefined; now: number }) {
	const text = item.kind === "reminder" ? item.reminder.text : item.job.title;
	const words = itemWhen(item, zone, now);
	// The time itself beside the words, unless the words already say it ("tomorrow 9:00 AM").
	const time = clock(item.at, zone);
	const showTime = item.kind === "reminder" || !(item.job.running || item.job.waitingSince !== undefined);
	return (
		<div className="today-next-item">
			<p className="today-next-when">
				<span>{words}</span>
				{showTime && !words.endsWith(time) && <span className="today-next-time">{time}</span>}
			</p>
			<p className="today-next-text">
				<Icon path={item.kind === "reminder" ? BELL_ICON : REPEAT_ICON} />
				<span>{text}</span>
			</p>
			<p className="today-next-detail">{itemDetail(item, zone, now)}</p>
			<div className="today-next-actions">{item.kind === "reminder" ? <ReminderActions reminder={item.reminder} zone={zone} /> : <JobActions job={item.job} />}</div>
		</div>
	);
}

/** A row of the list after Next up: its time, what it is, its actions. */
function Row({ icon, time, quiet = false, main, sub, children }: { icon: string; time: string; quiet?: boolean; main: string; sub?: string; children?: ReactNode }) {
	return (
		<li className="today-row">
			{/* quiet: a state in the time's place (Paused), not a time. */}
			<span className={quiet ? "today-time quiet" : "today-time"}>{time}</span>
			<span className="today-kind">
				<Icon path={icon} />
			</span>
			<div className="today-text">
				<span>{main}</span>
				{sub ? <small>{sub}</small> : null}
			</div>
			{children ? <div className="today-actions">{children}</div> : null}
		</li>
	);
}

function ItemRow({ item, zone, now }: { item: AgendaItem; zone: string | undefined; now: number }) {
	if (item.kind === "reminder")
		return (
			<Row icon={BELL_ICON} time={clock(item.at, zone)} main={item.reminder.text} sub="Reminder">
				<ReminderActions reminder={item.reminder} zone={zone} />
			</Row>
		);
	const live = item.job.running || item.job.waitingSince !== undefined;
	return (
		<Row icon={REPEAT_ICON} time={live ? "Now" : clock(item.at, zone)} main={item.job.title} sub={itemDetail(item, zone, now)}>
			<JobActions job={item.job} />
		</Row>
	);
}

const PLUS_ICON = "M10 4.5v11M4.5 10h11";

/** The header's +: a reminder or a job, each asked of Main in its chat, as the empty list's buttons do. */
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

/** Main's chat, its composer started with the words: what fills an empty list. */
function AskButton({ label, ask }: { label: string; ask: string }) {
	return (
		<button type="button" className="ghost" onClick={() => askMain(ask)}>
			{label}
		</button>
	);
}

/**
 * #today: the date, Next up (the soonest reminder or job run, when in words), then the rest by day, soonest first, and
 * paused jobs; beside them on a wide screen (under them on a phone), notes waiting in the inbox.
 */
export function TodayPage() {
	const shown = useTab() === "today";
	// Asked for once the socket is open: before the token is entered it would be a 401, kept as the page's answer.
	const connected = useApp((s) => s.session.connected);
	// Listed afresh each time the page shows: the agent may have set reminders since.
	const { data } = useQuery({ ...todayQuery, enabled: shown && connected });
	useShownAgain("today", () => void queryClient.refetchQueries({ queryKey: qk.today }, { cancelRefetch: false }));
	// "In 25 minutes" stays true while the page is open.
	const now = useNow(30_000);
	const zone = data?.reminders?.timeZone ?? data?.jobs?.timeZone;
	const queued = data?.inbox?.queued ?? [];
	const { upcoming, idle } = agenda(data?.reminders?.reminders ?? [], data?.jobs?.jobs ?? [], now);
	const [next, ...rest] = upcoming;
	const failed = data ? [!data.reminders && "reminders", !data.jobs && "scheduled jobs"].filter(Boolean) : [];
	return (
		<section id="today" className="page-view today-page" aria-label="Today" hidden={!shown}>
			{/* The bar names the page; the date is its summary, then Add (Main sets reminders and jobs: it asks there). */}
			<PageHead shown={shown} summary={dayHeading(zone, now)}>
				<button type="button" className="ghost page-icon-button" aria-label="Set a reminder or schedule a job" aria-haspopup="menu" title="Set a reminder or schedule a job" onClick={(event) => openAddMenu(event.currentTarget.getBoundingClientRect())}>
					<Icon path={PLUS_ICON} />
				</button>
			</PageHead>
			{data && (
				<div className="today-layout page-grid">
					<div className="today-main page-lead">
						<section className="today-next" aria-labelledby="today-next-title">
							<h2 id="today-next-title" className="today-next-label">
								Next up
							</h2>
							{next ? (
								<NextUp item={next} zone={zone} now={now} />
							) : (
								<div className="today-next-empty">
									<p className="today-next-when">{failed.length === 2 ? "Couldn't load reminders or jobs" : "Nothing coming up"}</p>
									<p>{failed.length === 2 ? "They'll show here once the server answers." : "Reminders Main sets for you, and jobs it runs on a schedule, show here, soonest first."}</p>
									{failed.length < 2 && (
										<div className="today-next-actions">
											<AskButton label="Set a reminder" ask="Remind me at 5pm to " />
											<AskButton label="Schedule a job" ask="Every weekday at 8am, " />
										</div>
									)}
								</div>
							)}
						</section>
						{failed.length === 1 && <p className="today-failed">Couldn't load {failed[0]}.</p>}
						{rest.length > 0 && (
							<section className="today-later" aria-labelledby="today-later-title">
								<h2 id="today-later-title" className="visually-hidden">
									Later
								</h2>
								{byDay(rest, zone, now).map((day) => (
									<div key={day.label} className="today-day">
										<h3 className="today-day-name">{day.label}</h3>
										<ul className="today-list">
											{day.items.map((item) => (
												<ItemRow key={item.kind === "job" ? `j:${item.job.id}` : `r:${item.reminder.id}`} item={item} zone={zone} now={now} />
											))}
										</ul>
									</div>
								))}
							</section>
						)}
						{idle.length > 0 && (
							// No time to file them under: a group of their own after the days, the time's column saying why.
							<section className="today-day today-idle" aria-labelledby="today-paused-title">
								<h2 id="today-paused-title" className="visually-hidden">
									Paused and unscheduled jobs
								</h2>
								<ul className="today-list">
									{idle.map((job) => (
										<Row key={job.id} icon={REPEAT_ICON} time={job.status === "paused" ? "Paused" : "No time"} quiet main={job.title} sub={jobDetail(job, zone, now)}>
											<JobActions job={job} />
										</Row>
									))}
								</ul>
							</section>
						)}
					</div>
					<aside className="today-side page-rail" aria-labelledby="today-inbox-title">
						<h2 id="today-inbox-title" className="today-side-head">
							Inbox <small>workspace/inbox.md</small>
						</h2>
						{!data.inbox ? (
							<p className="today-side-note">Couldn't load the inbox.</p>
						) : queued.length ? (
							<ul id="today-inbox" className="today-notes">
								{queued.map((c, i) => (
									<li key={`${c.at}:${i}`}>
										<Icon path={NOTE_ICON} />
										<div className="today-text">
											<span>{c.text}</span>
											<small>{when(c.at, zone, now)}</small>
										</div>
									</li>
								))}
							</ul>
						) : (
							<div className="today-side-note">
								<p>Notes you save from the chat (+, then Save as note, or a voice note) wait here for Main.</p>
								<AskButton label="Write a note" ask="" />
							</div>
						)}
					</aside>
				</div>
			)}
		</section>
	);
}
