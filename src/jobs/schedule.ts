/**
 * When scheduled jobs run: every N minutes, or daily at a local time on chosen weekdays. Times are wall-clock in the
 * install's time zone (src/time-zone.ts), turned into UTC instants with Intl, so a DST change shifts nothing.
 */

/** Every `every` minutes from the last run, or daily at `daily` ("HH:MM") on `days` (0 = Sunday; absent: every day). */
export type Schedule = { readonly every: number } | { readonly daily: string; readonly days?: readonly number[] };

/** The shortest interval for a job whose gate keeps most runs from calling a model, and for one without a gate. */
export const MIN_GATED_MINUTES = 15;
export const MIN_UNGATED_MINUTES = 60;

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

type Local = { readonly year: number; readonly month: number; readonly day: number; readonly hour: number; readonly minute: number };

function localParts(at: number, timeZone: string): Local {
	const parts = new Intl.DateTimeFormat("en-US", {
		timeZone,
		hourCycle: "h23",
		year: "numeric",
		month: "2-digit",
		day: "2-digit",
		hour: "2-digit",
		minute: "2-digit",
		second: "2-digit",
	}).formatToParts(at);
	const get = (type: string) => Number(parts.find((part) => part.type === type)?.value);
	return { year: get("year"), month: get("month"), day: get("day"), hour: get("hour"), minute: get("minute") };
}

const DAY_MS = 24 * 60 * 60_000;

/** How far the zone's wall clock is ahead of UTC at `at` (zone offsets are whole minutes). */
function offsetMs(at: number, timeZone: string): number {
	const local = localParts(at, timeZone);
	return Date.UTC(local.year, local.month - 1, local.day, local.hour, local.minute) - Math.floor(at / 60_000) * 60_000;
}

/**
 * The UTC instant of a wall-clock time in the zone: in a DST overlap the earlier one; in a gap, just after it. The
 * offsets a day either side are tried too: probing only near the time missed Amman's first midnight on 2021-10-29, when
 * clocks went back from 01:00 to 00:00 and both probes landed after the change.
 */
export function zonedTime(year: number, month: number, day: number, hour: number, minute: number, timeZone: string): number {
	const asUtc = Date.UTC(year, month - 1, day, hour, minute);
	const first = asUtc - offsetMs(asUtc, timeZone);
	const candidates = [first, asUtc - offsetMs(first, timeZone), asUtc - offsetMs(asUtc - DAY_MS, timeZone), asUtc - offsetMs(asUtc + DAY_MS, timeZone)];
	const exact = candidates.filter((at) => {
		const local = localParts(at, timeZone);
		return local.year === year && local.month === month && local.day === day && local.hour === hour && local.minute === minute;
	});
	return exact.length > 0 ? Math.min(...exact) : Math.max(...candidates);
}

/** The zone's calendar day of `at`, as YYYY-MM-DD: the key of a day's spend. */
export function localDay(at: number, timeZone: string): string {
	const { year, month, day } = localParts(at, timeZone);
	return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

const DAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

/** The zone's calendar day of `at` with its weekday, for prompts: "Saturday 2026-10-10". */
export function localDate(at: number, timeZone: string): string {
	const day = localDay(at, timeZone);
	return `${DAY_NAMES[new Date(`${day}T00:00:00Z`).getUTCDay()]} ${day}`;
}

/** `at` as the zone's wall clock, for messages: "2026-10-10 09:00". */
export function localTime(at: number, timeZone: string): string {
	const { hour, minute } = localParts(at, timeZone);
	return `${localDay(at, timeZone)} ${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
}

/** `at` exactly, as the zone's wall clock with its offset then: "2026-10-10T09:00:05.250+06:00". */
export function localIso(at: number, timeZone: string): string {
	const offset = offsetMs(at, timeZone);
	const minutes = Math.abs(offset) / 60_000;
	const sign = offset < 0 ? "-" : "+";
	return `${new Date(at + offset).toISOString().slice(0, 23)}${sign}${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;
}

export function nextMidnight(at: number, timeZone: string): number {
	const { year, month, day } = localParts(at, timeZone);
	const next = new Date(Date.UTC(year, month - 1, day + 1));
	return zonedTime(next.getUTCFullYear(), next.getUTCMonth() + 1, next.getUTCDate(), 0, 0, timeZone);
}

function parseTime(daily: string): { hour: number; minute: number } | undefined {
	const match = daily.match(/^(\d{1,2}):(\d{2})$/);
	if (match === null) return undefined;
	const hour = Number(match[1]);
	const minute = Number(match[2]);
	return hour < 24 && minute < 60 ? { hour, minute } : undefined;
}

/** The first run strictly after `after`. */
export function nextRun(schedule: Schedule, after: number, timeZone: string): number {
	if ("every" in schedule) return after + schedule.every * 60_000;
	const time = parseTime(schedule.daily);
	if (time === undefined) throw new Error(`bad time ${schedule.daily}`);
	const today = localParts(after, timeZone);
	for (let offset = 0; offset <= 8; offset++) {
		const date = new Date(Date.UTC(today.year, today.month - 1, today.day + offset));
		if (schedule.days !== undefined && !schedule.days.includes(date.getUTCDay())) continue;
		const at = zonedTime(date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate(), time.hour, time.minute, timeZone);
		if (at > after) return at;
	}
	throw new Error("no weekday selected");
}

/**
 * Why a schedule is refused, or undefined when it is fine. `names`: what the fields are called where it was given (the
 * `schedule` tool's arguments by default; an agent's form says `every` and `daily`, src/agents/agents.ts).
 */
export function scheduleProblem(schedule: Schedule, gated: boolean, names = { every: "every_minutes", daily: "daily_at", ungated: "a job without watch_url or watch_github" }): string | undefined {
	if ("every" in schedule) {
		const least = gated ? MIN_GATED_MINUTES : MIN_UNGATED_MINUTES;
		if (!Number.isInteger(schedule.every) || schedule.every < least) {
			return `${names.every} must be a whole number of at least ${least}${gated ? "" : ` for ${names.ungated}`}`;
		}
		if (schedule.every > 7 * 24 * 60) return `${names.every} can be at most a week (10080)`;
		return undefined;
	}
	if (parseTime(schedule.daily) === undefined) return `${names.daily} must be a 24-hour time like "09:00"`;
	if (schedule.days !== undefined) {
		if (schedule.days.length === 0) return "days must name at least one weekday";
		if (schedule.days.some((day) => !Number.isInteger(day) || day < 0 || day > 6)) return "days are 0 (Sunday) to 6 (Saturday)";
	}
	return undefined;
}

/** "every 30 min" or "daily at 09:00 (Mon, Tue)". */
export function describeSchedule(schedule: Schedule): string {
	if ("every" in schedule) return schedule.every % 60 === 0 ? `every ${schedule.every / 60} h` : `every ${schedule.every} min`;
	const days = schedule.days === undefined || schedule.days.length === 7 ? "" : ` (${[...schedule.days].sort((a, b) => a - b).map((day) => WEEKDAYS[day]).join(", ")})`;
	return `daily at ${schedule.daily}${days}`;
}

const HOUR_MS = 3_600_000;

/**
 * A daily schedule's next run after the time zone changed to `timeZone`. `nextAt` is the one worked out in the old
 * zone, `lastAt` when its last occurrence came up (ran, was skipped, or began waiting), if it ever did.
 *
 * It is the first run in the new zone after `now`, but never a second run of one day nor a run dropped:
 * - less than 12 h after the last occurrence, it is the occurrence after that one;
 * - when the old next run was within 24 h and the new one would be more than 24 h after it (a Monday-only job that
 *   would wait a week), the old one stands for that one run, and the advance after it is in the new zone.
 */
export function rezonedNext(schedule: Schedule, at: { readonly now: number; readonly nextAt: number; readonly lastAt?: number }, timeZone: string): number {
	if ("every" in schedule) return at.nextAt;
	let next = nextRun(schedule, at.now, timeZone);
	if (at.lastAt !== undefined && next - at.lastAt < 12 * HOUR_MS) next = nextRun(schedule, next, timeZone);
	return at.nextAt - at.now <= 24 * HOUR_MS && next - at.nextAt > 24 * HOUR_MS ? at.nextAt : next;
}
