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

/** GET /jobs's job, as much of it as Today reads. */
export type JobLine = {
	id: string;
	title: string;
	summary: string;
	status: string;
	nextAt?: number;
	running?: boolean;
	waitingSince?: number;
	last?: { at: number; outcome: string };
};

/**
 * The line under a job's title: what it does and where it may act (from the server's summary, without the id and the
 * title the row already shows), then whether it is paused or running, or when it runs next, and how its last run went,
 * those times in when()'s format. A summary not in the expected shape is shown as it came, past its id.
 */
export function jobLine(job: JobLine, timeZone?: string, now = Date.now(), locale?: string): string {
	let rest = job.summary.startsWith(`${job.id}: `) ? job.summary.slice(job.id.length + 2) : job.summary;
	const quoted = `"${job.title}", `;
	if (!rest.startsWith(quoted)) return rest;
	rest = rest.slice(quoted.length);
	// "<schedule, gate>; <where>; <state>[; last …]": the state and last are drawn again from the job's own fields.
	const [what = "", where = ""] = rest.split("; ");
	const state =
		job.status === "paused"
			? "paused"
			: job.waitingSince !== undefined
				? "waiting for the Mac"
				: job.running
					? "running now"
					: job.nextAt
						? `next ${when(job.nextAt, timeZone, now, locale)}`
						: "";
	const last = job.last ? `last ${job.last.outcome} ${when(job.last.at, timeZone, now, locale)}` : "";
	return [what, where, state, last].filter(Boolean).join(" · ");
}
