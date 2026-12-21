import { peek } from "./text.ts";

export const RUN_MIN = 3;

export type GitHubCardStatus = { tone: "failed" | "passed" | "merged"; label: string; subject: string };

const CI_FAILED_PREFIX = /^CI failed(?::\s*|$)/i;
const CI_PASSED_PREFIX = /^CI (?:passes again|passed)(?::\s*|$)/i;
const PR_MERGED_TITLE = /^PR #\d+\s+merged$/i;
const PR_MERGED_SUFFIX = /(?:^|\s+)merged$/i;

/**
 * A GitHub card's status pill and subject (CI failed/passed or PR merged). Uses the server's `event` outcome when
 * present and falls back to the webhook title format for older entries written before `event` was stored. Other GitHub
 * cards return undefined and keep their title unchanged.
 */
export function githubCardStatus(item: { readonly kind: string; readonly title?: string; readonly event?: string }): GitHubCardStatus | undefined {
	if (item.kind !== "github") return undefined;
	const title = item.title ?? "";
	if (item.event === "failed" || (item.event === undefined && CI_FAILED_PREFIX.test(title))) {
		return { tone: "failed", label: "CI failed", subject: title.replace(CI_FAILED_PREFIX, "").trim() };
	}
	if (item.event === "passed" || (item.event === undefined && CI_PASSED_PREFIX.test(title))) {
		return { tone: "passed", label: "CI passed", subject: title.replace(CI_PASSED_PREFIX, "").trim() };
	}
	if (item.event === "merged" || (item.event === undefined && PR_MERGED_TITLE.test(title))) {
		return { tone: "merged", label: "Merged", subject: title.replace(PR_MERGED_SUFFIX, "").trim() };
	}
	return undefined;
}

/** A job's report, not a reminder: a reminder is a nudge meant to be seen, so it never folds away. */
export function isReport(item: { kind: string; title?: string } | undefined): boolean {
	return item?.kind === "job" && item.title !== "Reminder";
}

/**
 * Which rows are job reports, one character a row ("r" a report, "." anything else): a string, cheap to build on every
 * frame of a streaming reply and equal while nothing that folds has changed, so the runs are worked out again only then.
 */
export function reportMask(ids: readonly string[], get: (id: string) => { kind: string; title?: string } | undefined): string {
	let mask = "";
	for (const id of ids) mask += isReport(get(id)) ? "r" : ".";
	return mask;
}

/**
 * Each stretch of RUN_MIN or more job reports with nothing between them (`mask`, reportMask's, for `ids`): its first
 * row draws the run (holding all of their ids in order) and the later rows aren't drawn. Anything else (a message, a
 * reminder, a note, pi-term's request to Main) ends a stretch. A stretch holding an id in `pinned` (a report on its
 * own the reader has open or is in) waits, so it never closes and vanishes under them; it folds once they leave it.
 */
export function cardRuns(ids: readonly string[], mask: string, pinned?: ReadonlySet<string>): { merged: Map<string, string[]>; hidden: Set<string> } {
	const merged = new Map<string, string[]>();
	const hidden = new Set<string>();
	let current: string[] = [];
	const flush = () => {
		if (current.length >= RUN_MIN && !(pinned && current.some((id) => pinned.has(id)))) {
			merged.set(current[0] as string, current);
			for (const id of current.slice(1)) hidden.add(id);
		}
		current = [];
	};
	ids.forEach((id, i) => {
		if (mask[i] === "r") current.push(id);
		else flush();
	});
	flush();
	return { merged, hidden };
}

/** ECMAScript Date's maximum representable epoch millisecond value (±8.64e15). */
const MAX_EPOCH_MS = 8_640_000_000_000_000;

export function validTimestamp(at: unknown): at is number {
	return typeof at === "number" && Number.isFinite(at) && at > 0 && at <= MAX_EPOCH_MS;
}

/** The year of `date` in `locale`'s calendar and local time zone, matching the formatter used to display it. */
function yearIn(date: Date, locale?: string): string {
	return new Intl.DateTimeFormat(locale, { year: "numeric" }).format(date);
}

const day = (at: number, year: boolean, locale?: string) =>
	new Date(at).toLocaleDateString(locale ? [locale] : [], { day: "numeric", month: "short", ...(year ? { year: "numeric" } : {}) });
const clock = (at: number, locale?: string) => new Date(at).toLocaleTimeString(locale ? [locale] : [], { hour: "2-digit", minute: "2-digit" });

/**
 * When a card came, on its right edge: always the day and time ("23 Nov 08:00"), including today so every card shows
 * its date, and the year too when it falls in another calendar year than `now`.
 */
export function cardWhen(at: number | undefined, now = Date.now(), locale?: string): string {
	if (!validTimestamp(at)) return "";
	const otherYear = yearIn(new Date(at), locale) !== yearIn(new Date(now), locale);
	return `${day(at, otherYear, locale)} ${clock(at, locale)}`;
}

/**
 * The days a run spans in the reader's own way of writing a range ("19–21 Nov", "Nov 19 – 21"), with the year when it
 * spans across years or falls outside `now`'s year. "" with no valid times.
 */
export function runRange(times: readonly (number | undefined)[], locale?: string, now = Date.now()): string {
	const known = times.filter(validTimestamp);
	if (known.length === 0) return "";
	const first = new Date(Math.min(...known));
	const last = new Date(Math.max(...known));
	const currentYear = yearIn(new Date(now), locale);
	const firstYear = yearIn(first, locale);
	const lastYear = yearIn(last, locale);
	const showYear = firstYear !== lastYear || firstYear !== currentYear || lastYear !== currentYear;
	const format = new Intl.DateTimeFormat(locale, { day: "numeric", month: "short", ...(showYear ? { year: "numeric" } : {}) });
	return first.toDateString() === last.toDateString() ? format.format(first) : format.formatRange(first, last);
}

/**
 * A folded run's two lines: "5 scheduled runs" with the days it spans, and what is in it: each job once with how many
 * times it ran, in the order they first came, then the newest report's first line.
 */
export function runDigest(reports: readonly { title?: string; text: string; at?: number }[], now = Date.now()): { title: string; range: string; mix: string } {
	const counts = new Map<string, number>();
	for (const report of reports) {
		const title = report.title || "Scheduled job";
		counts.set(title, (counts.get(title) ?? 0) + 1);
	}
	const jobs = [...counts].map(([title, n]) => (n > 1 ? `${title} ×${n}` : title)).join(", ");
	const latest = peek(reports.at(-1)?.text ?? "");
	return {
		title: `${reports.length} scheduled runs`,
		range: runRange(reports.map((r) => r.at), undefined, now),
		mix: latest ? `${jobs} · latest: ${latest}` : jobs,
	};
}
