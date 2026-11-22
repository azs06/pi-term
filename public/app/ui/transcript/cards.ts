/*
 * Folded cards in a chat: scheduled job reports that come one after another fold into one run (Rows.tsx CardRun),
 * so a week of morning briefs is one line between messages instead of a wall of cards.
 */
import { peek } from "./text.ts";

/** How many job reports in a row it takes to fold them into one run. */
export const RUN_MIN = 3;

/** A transcript row as cardRuns reads it: a report is a "job" whose title isn't "Reminder". */
export type CardRow = { id: string; kind: string | undefined; title?: string };

/** A job's report, not a reminder: a reminder is a nudge meant to be seen, so it never folds away. */
function isReport(row: CardRow): boolean {
	return row.kind === "job" && row.title !== "Reminder";
}

/**
 * Each stretch of RUN_MIN or more job reports with nothing between them: its first row draws the run (holding all of
 * their ids in order) and the later rows aren't drawn. Anything else (a message, a reminder, a note, pi-term's request
 * to Main) ends a stretch.
 */
export function cardRuns(rows: readonly CardRow[]): { merged: Map<string, string[]>; hidden: Set<string> } {
	const merged = new Map<string, string[]>();
	const hidden = new Set<string>();
	let current: string[] = [];
	const flush = () => {
		if (current.length >= RUN_MIN) {
			merged.set(current[0] as string, current);
			for (const id of current.slice(1)) hidden.add(id);
		}
		current = [];
	};
	for (const row of rows) {
		if (isReport(row)) current.push(row.id);
		else flush();
	}
	flush();
	return { merged, hidden };
}

const day = (at: number) => new Date(at).toLocaleDateString([], { day: "numeric", month: "short" });
const clock = (at: number) => new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

/** When a card came, on its right edge: the time alone today, else the day and time ("19 Nov 08:00"). */
export function cardWhen(at: number | undefined, now = Date.now()): string {
	if (!at) return "";
	return new Date(at).toDateString() === new Date(now).toDateString() ? clock(at) : `${day(at)} ${clock(at)}`;
}

/** The days a run spans: "21 Nov", "19–21 Nov", or "30 Nov – 2 Dec" across months. "" with no times. */
export function runRange(times: readonly (number | undefined)[]): string {
	const known = times.filter((at): at is number => typeof at === "number" && at > 0);
	if (known.length === 0) return "";
	const first = new Date(Math.min(...known));
	const last = new Date(Math.max(...known));
	if (first.toDateString() === last.toDateString()) return day(first.getTime());
	if (first.getMonth() === last.getMonth() && first.getFullYear() === last.getFullYear()) {
		return `${first.getDate()}–${day(last.getTime())}`;
	}
	return `${day(first.getTime())} – ${day(last.getTime())}`;
}

/**
 * A folded run's two lines: "5 scheduled runs" with the days it spans, and what is in it: each job once with how many
 * times it ran, in the order they first came, then the newest report's first line.
 */
export function runDigest(reports: readonly { title?: string; text: string; at?: number }[]): { title: string; range: string; mix: string } {
	const counts = new Map<string, number>();
	for (const report of reports) {
		const title = report.title || "Scheduled job";
		counts.set(title, (counts.get(title) ?? 0) + 1);
	}
	const jobs = [...counts].map(([title, n]) => (n > 1 ? `${title} ×${n}` : title)).join(", ");
	const latest = peek(reports.at(-1)?.text ?? "");
	return {
		title: `${reports.length} scheduled runs`,
		range: runRange(reports.map((r) => r.at)),
		mix: latest ? `${jobs} · latest: ${latest}` : jobs,
	};
}
