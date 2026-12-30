import { expect, it } from "vitest";
import { agenda, byDay, clock, dayHeading, dayLabel, daysFrom, fromNow, type JobLine, jobColumns, jobDetail, jobLine, reminderText, runningLine, splitRunning, wallTime, when } from "../../public/app/ui/pages/when.ts";

// Thu 12 Nov 2026, 15:12 in Dhaka (UTC+6).
const now = Date.UTC(2026, 10, 12, 9, 12);
const zone = "Asia/Dhaka";

it("writes a time on Today one way: the time alone today, else the weekday and date too, in the user's locale", () => {
	expect(when(Date.UTC(2026, 10, 12, 9, 12), zone, now, "en-US")).toBe("3:12 PM");
	expect(when(Date.UTC(2026, 10, 13, 3, 0), zone, now, "en-US")).toBe("Fri, Nov 13, 9:00 AM");
	expect(when(Date.UTC(2026, 10, 13, 3, 0), zone, now, "en-GB")).toMatch(/^Fri,? 13 Nov,? 0?9:00$/);
	// Today is the agent's zone's day: 23:30 UTC on the 12th is already the 13th in Dhaka.
	expect(when(Date.UTC(2026, 10, 12, 23, 30), zone, Date.UTC(2026, 10, 13, 1, 0), "en-US")).toBe("5:30 AM");
});

it("draws a job's line from its fields, not the server's own times", () => {
	const job = {
		id: "j1",
		title: "Kyoto daily weather brief",
		summary: 'j1: "Kyoto daily weather brief", daily at 08:00, runs every time; web and GitHub only; next Fri 13 Nov 08:00; last ok Thu 12 Nov 08:00 ($0.0021)',
		status: "active",
		nextAt: Date.UTC(2026, 10, 13, 2, 0),
		last: { at: Date.UTC(2026, 10, 12, 2, 0), outcome: "ok" },
	};
	expect(jobLine(job, zone, now, "en-US")).toBe("daily at 08:00, runs every time · web and GitHub only · next Fri, Nov 13, 8:00 AM · last ok 8:00 AM");
	expect(jobLine({ ...job, status: "paused", last: undefined }, zone, now, "en-US")).toBe("daily at 08:00, runs every time · web and GitHub only · paused");
	// A summary in another shape is shown as it came, past its id.
	expect(jobLine({ ...job, summary: "j1: something else" }, zone, now, "en-US")).toBe("something else");
	// Today's list shows the time in its own column and paused jobs under Paused: neither is said again.
	expect(jobDetail(job, zone, now, "en-US")).toBe("daily at 08:00, runs every time · web and GitHub only · last ok 8:00 AM");
	expect(jobDetail({ ...job, status: "paused" }, zone, now, "en-US")).toBe("daily at 08:00, runs every time · web and GitHub only · last ok 8:00 AM");
	expect(jobDetail({ ...job, running: true }, zone, now, "en-US")).toBe("daily at 08:00, runs every time · web and GitHub only · running now · last ok 8:00 AM");
	// A wide row: the last run in a column of its own, the rest under the title.
	expect(jobColumns({ ...job, running: true }, zone, now, "en-US")).toEqual({ detail: "daily at 08:00, runs every time · web and GitHub only · running now", last: "Last ok 8:00 AM", failed: false });
	expect(jobColumns({ ...job, last: { at: Date.UTC(2026, 10, 12, 2, 0), outcome: "failed" } }, zone, now, "en-US").failed).toBe(true);
	// Cleared, the row no longer says it.
	const cleared = { ...job, last: { at: Date.UTC(2026, 10, 12, 2, 0), outcome: "failed", cleared: true } };
	expect(jobColumns(cleared, zone, now, "en-US")).toEqual({ detail: "daily at 08:00, runs every time · web and GitHub only", last: "", failed: false });
	expect(jobDetail(cleared, zone, now, "en-US")).toBe("daily at 08:00, runs every time · web and GitHub only");
	expect(jobColumns({ ...job, last: undefined }, zone, now, "en-US")).toEqual({ detail: "daily at 08:00, runs every time · web and GitHub only", last: "", failed: false });
	expect(jobColumns({ ...job, summary: "j1: something else" }, zone, now, "en-US")).toEqual({ detail: "something else", last: "", failed: false });
});

it("says when Next up comes in words: minutes and hours while close, then the day and the time", () => {
	const at = (h: number, m = 0) => now + h * 3_600_000 + m * 60_000;
	expect(fromNow(now - 60_000, zone, now, "en-US")).toBe("now");
	expect(fromNow(now + 10_000, zone, now, "en-US")).toBe("now");
	expect(fromNow(at(0, 1), zone, now, "en-US")).toBe("in 1 minute");
	expect(fromNow(at(0, 25), zone, now, "en-US")).toBe("in 25 minutes");
	expect(fromNow(at(1), zone, now, "en-US")).toBe("in 1 hour");
	expect(fromNow(at(2, 3), zone, now, "en-US")).toBe("in 2 hours");
	// Later today (15:12 now): the time itself.
	expect(fromNow(at(6, 18), zone, now, "en-US")).toBe("today 9:30 PM");
	// Tomorrow is the next calendar day in the agent's zone, not 24 hours on: 9:00 tomorrow is under 18 hours away.
	expect(fromNow(Date.UTC(2026, 10, 13, 3, 0), zone, now, "en-US")).toBe("tomorrow 9:00 AM");
	expect(fromNow(Date.UTC(2026, 10, 13, 3, 0), zone, now, "en-GB")).toMatch(/^tomorrow 0?9:00$/);
	// Just after midnight, a few hours on is still counted in hours.
	expect(fromNow(Date.UTC(2026, 10, 12, 19, 0), zone, Date.UTC(2026, 10, 12, 17, 0), "en-US")).toBe("in 2 hours");
	expect(fromNow(Date.UTC(2026, 10, 18, 13, 0), zone, now, "en-US")).toBe("Wednesday 7:00 PM");
	expect(fromNow(Date.UTC(2026, 10, 25, 3, 0), zone, now, "en-US")).toBe("Nov 25, 9:00 AM");
});

it("heads Today with the date, and names each day of the list", () => {
	expect(dayHeading(zone, now, "en-US")).toBe("Thursday, November 12");
	// 23:30 UTC on the 12th is already Friday the 13th in Dhaka.
	expect(dayHeading(zone, Date.UTC(2026, 10, 12, 23, 30), "en-US")).toBe("Friday, November 13");
	expect(dayLabel(now + 3_600_000, zone, now, "en-US")).toBe("Today");
	expect(dayLabel(now - 3_600_000, zone, now, "en-US")).toBe("Today");
	expect(dayLabel(Date.UTC(2026, 10, 12, 19, 0), zone, now, "en-US")).toBe("Tomorrow");
	expect(dayLabel(Date.UTC(2026, 10, 18, 13, 0), zone, now, "en-US")).toBe("Wednesday, Nov 18");
	expect(daysFrom(Date.UTC(2026, 11, 1, 3, 0), zone, now)).toBe(19);
	expect(clock(Date.UTC(2026, 10, 13, 3, 0), zone, "en-US")).toBe("9:00 AM");
});

it("orders reminders and jobs' next runs into one list, with running jobs first and paused ones apart", () => {
	const job = (id: string, extra: Partial<JobLine>): JobLine => ({ id, title: id, summary: "", status: "active", ...extra });
	const reminders = [
		{ id: "r1", text: "later", at: now + 5 * 3_600_000 },
		{ id: "r2", text: "soon", at: now + 600_000 },
	];
	const jobs = [
		job("tomorrow", { nextAt: now + 20 * 3_600_000 }),
		job("paused", { status: "paused", nextAt: now + 60_000 }),
		job("running", { running: true, nextAt: now + 6 * 3_600_000 }),
		job("waiting", { waitingSince: now - 600_000, nextAt: now - 900_000 }),
		job("unscheduled", {}),
	];
	const { upcoming, idle } = agenda(reminders, jobs, now);
	expect(upcoming.map((item) => (item.kind === "job" ? item.job.id : item.reminder.id))).toEqual(["waiting", "running", "r2", "r1", "tomorrow"]);
	expect(idle.map((j) => j.id)).toEqual(["paused", "unscheduled"]);
	expect(agenda([], [], now)).toEqual({ upcoming: [], idle: [] });
	const days = byDay(upcoming, zone, now, "en-US");
	expect(days.map((d) => [d.label, d.items.length])).toEqual([
		["Today", 4],
		["Tomorrow", 1],
	]);
});

it("shows a job in the running block only while it runs: one waiting for the Mac stays in the list", () => {
	const job = (id: string, extra: Partial<JobLine>): JobLine => ({ id, title: id, summary: "", status: "active", ...extra });
	const jobs = [job("running", { running: true, nextAt: now + 3_600_000 }), job("waiting", { waitingSince: now - 60_000, nextAt: now - 120_000 }), job("later", { nextAt: now + 7_200_000 })];
	const { upcoming } = agenda([{ id: "r1", text: "soon", at: now + 600_000 }], jobs, now);
	const { running, rest } = splitRunning(upcoming);
	expect(running.map((j) => j.id)).toEqual(["running"]);
	expect(rest.map((item) => (item.kind === "job" ? item.job.id : item.reminder.id))).toEqual(["waiting", "r1", "later"]);
	expect(splitRunning([])).toEqual({ running: [], rest: [] });
});

it("says Running now first in the running block, then what the job does and how it last went", () => {
	const job: JobLine = {
		id: "j3",
		title: "Check flight prices to Osaka",
		summary: 'j3: "Check flight prices to Osaka", every 6 hours, runs every time; web only; next',
		status: "active",
		running: true,
		nextAt: now + 4 * 3_600_000,
		last: { at: Date.UTC(2026, 10, 12, 7, 42), outcome: "ok" },
	};
	expect(runningLine(job, zone, now, "en-US")).toBe("Running now · every 6 hours, runs every time · web only · last ok 1:42 PM");
	expect(runningLine({ ...job, summary: "j3: something else" }, zone, now, "en-US")).toBe("Running now · something else");
});

it("names the day a reminder's tomorrow is until the day it is sent", () => {
	const reminder = { id: "r1", text: "Tomorrow (Thu 19 Nov): report cards, 10am", at: Date.UTC(2026, 10, 18, 14, 0) };
	const shown = (text: string, at = now) => reminderText({ ...reminder, text }, zone, at, "en-US");
	expect(shown(reminder.text)).toBe("Thu 19 Nov: report cards, 10am");
	expect(shown("Report cards tomorrow, pack tonight")).toBe("Report cards Thu, Nov 19, pack Wed, Nov 18 night");
	expect(shown("Call the bank (it closes at 4)")).toBe("Call the bank (it closes at 4)");
	expect(shown(reminder.text, Date.UTC(2026, 10, 18, 3, 0))).toBe(reminder.text);
	expect(wallTime(reminder.at, zone)).toBe("2026-11-18T20:00");
	expect(wallTime(Date.UTC(2026, 10, 18, 18, 5), zone)).toBe("2026-11-19T00:05");
});
