/*
 * When something happens or happened, in one way across Today's lists (reminders, jobs, notes): in the user's own
 * locale and in the agent's time zone, the time alone for today, else the weekday, date and time ("Fri, Nov 13,
 * 9:00 AM" in en-US, "Fri 13 Nov, 9:00" in en-GB). Jobs' and reminders' server lines carry times of their own in
 * another format; Today shows these instead.
 */

/** The calendar day `at` falls on in `timeZone` ("2026-11-13"). */
function dayIn(at: number, timeZone: string | undefined): string {
	return new Date(at).toLocaleDateString("en-CA", { timeZone });
}

/** `at` for a list on Today; `now` and `locale` are for tests. */
export function when(at: number, timeZone?: string, now = Date.now(), locale?: string): string {
	const sameDay = dayIn(at, timeZone) === dayIn(now, timeZone);
	return new Date(at).toLocaleString(locale ? [locale] : [], {
		timeZone,
		...(sameDay ? {} : { weekday: "short", day: "numeric", month: "short" }),
		hour: "numeric",
		minute: "2-digit",
	});
}

/** The days from `now`'s calendar day to `at`'s, in `timeZone` (0 today, 1 tomorrow, -1 yesterday). */
export function daysFrom(at: number, timeZone: string | undefined, now = Date.now()): number {
	const day = (t: number) => {
		const [y = 0, m = 1, d = 1] = dayIn(t, timeZone).split("-").map(Number);
		return Date.UTC(y, m - 1, d) / 86_400_000;
	};
	return Math.round(day(at) - day(now));
}

export function clock(at: number, timeZone?: string, locale?: string): string {
	return new Date(at).toLocaleTimeString(locale ? [locale] : [], { timeZone, hour: "numeric", minute: "2-digit" });
}

export function dayHeading(timeZone?: string, now = Date.now(), locale?: string): string {
	return new Date(now).toLocaleDateString(locale ? [locale] : [], { timeZone, weekday: "long", month: "long", day: "numeric" });
}

export function dayLabel(at: number, timeZone?: string, now = Date.now(), locale?: string): string {
	const days = daysFrom(at, timeZone, now);
	if (days <= 0) return "Today";
	if (days === 1) return "Tomorrow";
	return new Date(at).toLocaleDateString(locale ? [locale] : [], { timeZone, weekday: "long", month: "short", day: "numeric" });
}

/**
 * When something comes, in words, for Today's Next up: "in 25 minutes" and "in 2 hours" while it is close, then the day
 * in words and the time ("today 9:30 PM", "tomorrow 9:00 AM", "Wednesday 7:00 PM"), the date past a week. Due or past
 * (a reminder about to go, a job waiting for the Mac): "now".
 */
export function fromNow(at: number, timeZone?: string, now = Date.now(), locale?: string): string {
	const ms = at - now;
	if (ms < 30_000) return "now";
	const minutes = Math.round(ms / 60_000);
	if (minutes < 60) return minutes <= 1 ? "in 1 minute" : `in ${minutes} minutes`;
	const days = daysFrom(at, timeZone, now);
	const hours = Math.round(ms / 3_600_000);
	if (hours < 6 && days <= 1) return hours === 1 ? "in 1 hour" : `in ${hours} hours`;
	const time = clock(at, timeZone, locale);
	if (days <= 0) return `today ${time}`;
	if (days === 1) return `tomorrow ${time}`;
	if (days < 7) return `${new Date(at).toLocaleDateString(locale ? [locale] : [], { timeZone, weekday: "long" })} ${time}`;
	return `${new Date(at).toLocaleDateString(locale ? [locale] : [], { timeZone, month: "short", day: "numeric" })}, ${time}`;
}

export type JobLine = {
	id: string;
	title: string;
	summary: string;
	status: string;
	nextAt?: number;
	running?: boolean;
	waitingSince?: number;
	/** `cleared`: its failure was cleared, so the row no longer says how it went. */
	last?: { at: number; outcome: string; text?: string; cleared?: boolean };
	/** What it asks each run (empty for an agent's scheduled checks). */
	prompt?: string;
	pausedReason?: string;
};

/**
 * The line under a job's title: what it does and where it may act (from the server's summary, without the id and the
 * title the row already shows), then whether it is paused or running, or when it runs next, and how its last run went,
 * those times in when()'s format. A summary not in the expected shape is shown as it came, past its id.
 */
export function jobLine(job: JobLine, timeZone?: string, now = Date.now(), locale?: string): string {
	return describeJob(job, timeZone, now, locale, true);
}

/**
 * jobLine without its next run or "paused", for Today's list, which shows the time in a column of its own and paused
 * jobs under Paused: what it does, where it may act, whether it is running or waiting, and how its last run went.
 */
export function jobDetail(job: JobLine, timeZone?: string, now = Date.now(), locale?: string): string {
	return describeJob(job, timeZone, now, locale, false);
}

export function runningLine(job: JobLine, timeZone?: string, now = Date.now(), locale?: string): string {
	const rest = describeJob({ ...job, running: false, waitingSince: undefined }, timeZone, now, locale, false);
	return rest ? `Running now · ${rest}` : "Running now";
}

/**
 * Today's list split for its running block: the jobs running at this moment (`running`, the only ones that show
 * green), and everything else in its order (`rest`), a job waiting for the Mac among them: it is not running yet.
 */
export function splitRunning(upcoming: AgendaItem[]): { running: JobLine[]; rest: AgendaItem[] } {
	const running: JobLine[] = [];
	const rest: AgendaItem[] = [];
	for (const item of upcoming) {
		if (item.kind === "job" && item.job.running && item.job.waitingSince === undefined) running.push(item.job);
		else rest.push(item);
	}
	return { running, rest };
}

/**
 * jobDetail in two parts, for a row wide enough to give how the last run went a column of its own: `detail` (what the
 * job does, where it may act, whether it is running or waiting) and `last` ("Last reported 8:00"), empty when it hasn't
 * run, `failed` when that run failed. A summary not in the expected shape is all `detail`.
 */
export function jobColumns(job: JobLine, timeZone?: string, now = Date.now(), locale?: string): { detail: string; last: string; failed: boolean } {
	const parts = jobParts(job, timeZone, now, locale, false);
	const failed = job.last?.outcome === "failed" && !job.last.cleared;
	if (typeof parts === "string") return { detail: parts, last: "", failed };
	const { what, where, state, last } = parts;
	return { detail: [what, where, state].filter(Boolean).join(" · "), last: last ? last.charAt(0).toUpperCase() + last.slice(1) : "", failed };
}

function describeJob(job: JobLine, timeZone: string | undefined, now: number, locale: string | undefined, next: boolean): string {
	const parts = jobParts(job, timeZone, now, locale, next);
	return typeof parts === "string" ? parts : [parts.what, parts.where, parts.state, parts.last].filter(Boolean).join(" · ");
}

function jobParts(job: JobLine, timeZone: string | undefined, now: number, locale: string | undefined, next: boolean): string | { what: string; where: string; state: string; last: string } {
	let rest = job.summary.startsWith(`${job.id}: `) ? job.summary.slice(job.id.length + 2) : job.summary;
	const quoted = `"${job.title}", `;
	if (!rest.startsWith(quoted)) return rest;
	rest = rest.slice(quoted.length);
	// "<schedule, gate>; <where>; <state>[; last …]": the state and last are drawn again from the job's own fields.
	const [what = "", where = ""] = rest.split("; ");
	const state =
		job.status === "paused"
			? next
				? "paused"
				: ""
			: job.waitingSince !== undefined
				? "waiting for the Mac"
				: job.running
					? "running now"
					: job.nextAt && next
						? `next ${when(job.nextAt, timeZone, now, locale)}`
						: "";
	const last = job.last && !job.last.cleared ? `last ${job.last.outcome} ${when(job.last.at, timeZone, now, locale)}` : "";
	return { what, where, state, last };
}

export type Reminder = { id: string; text: string; at: number };

/** `at` as a datetime-local field has it, in `timeZone`: "2027-01-13T20:00". */
export function wallTime(at: number, timeZone?: string): string {
	return `${dayIn(at, timeZone)}T${new Date(at).toLocaleTimeString("en-GB", { timeZone, hour: "2-digit", minute: "2-digit" })}`;
}

/**
 * A reminder's words before the day it is sent: they are written for that day, so its "tomorrow" is a day named here,
 * the one written beside it ("Tomorrow (Thu 14 Jan)") or the one it comes to.
 */
export function reminderText(reminder: Reminder, timeZone?: string, now = Date.now(), locale?: string): string {
	if (daysFrom(reminder.at, timeZone, now) <= 0) return reminder.text;
	return reminder.text.replace(/\b(today|tonight|tomorrow)\b(?:\s*\(([^()]*\d[^()]*)\))?/gi, (_, word: string, written?: string) => {
		if (written !== undefined) return written;
		const day = new Date(reminder.at + (word.toLowerCase() === "tomorrow" ? 86_400_000 : 0));
		const name = day.toLocaleDateString(locale ? [locale] : [], { timeZone, weekday: "short", day: "numeric", month: "short" });
		return word.toLowerCase() === "tonight" ? `${name} night` : name;
	});
}

/** One thing on Today's list, by when it comes: a reminder, or a job's next run (now, for one running or waiting). */
export type AgendaItem = { kind: "reminder"; at: number; reminder: Reminder } | { kind: "job"; at: number; job: JobLine };

/**
 * Today's list: reminders and jobs' next runs in one order, soonest first, the first of them Next up. A job running or
 * waiting for the Mac is happening now, so it comes first. Paused jobs, and any with no next run, have no place in time:
 * they are listed apart (`idle`), in the server's order.
 */
export function agenda(reminders: Reminder[], jobs: JobLine[], now = Date.now()): { upcoming: AgendaItem[]; idle: JobLine[] } {
	const upcoming: AgendaItem[] = reminders.map((reminder) => ({ kind: "reminder", at: reminder.at, reminder }));
	const idle: JobLine[] = [];
	for (const job of jobs) {
		if (job.status === "paused") idle.push(job);
		else if (job.running || job.waitingSince !== undefined) upcoming.push({ kind: "job", at: Math.min(now, job.nextAt ?? now), job });
		else if (job.nextAt) upcoming.push({ kind: "job", at: job.nextAt, job });
		else idle.push(job);
	}
	upcoming.sort((a, b) => a.at - b.at);
	return { upcoming, idle };
}

export function byDay(items: AgendaItem[], timeZone?: string, now = Date.now(), locale?: string): { label: string; items: AgendaItem[] }[] {
	const days: { label: string; items: AgendaItem[] }[] = [];
	for (const item of items) {
		const label = dayLabel(item.at, timeZone, now, locale);
		const last = days.at(-1);
		if (last?.label === label) last.items.push(item);
		else days.push({ label, items: [item] });
	}
	return days;
}
