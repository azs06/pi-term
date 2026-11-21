/*
 * Today's Recent, as data: what happened to the agent's PRs and jobs (GET /activity), by day in the agent's zone, newest
 * first. A job's quiet run isn't news (its row on Today shows its last run); a day's PRs merged or closed in one repo
 * fold into one line ("pi-term · 8 PRs merged") when there are two or more. Kept out of the component for the tests.
 */
import type { ActivityEvent } from "../../store/activity.ts";
import type { CheckTone } from "../common/Icon.tsx";
import { daysFrom } from "./when.ts";

export type RecentRow = { kind: "event"; event: ActivityEvent } | { kind: "fold"; key: string; repo: string; title: string; events: ActivityEvent[] };
export type RecentDay = { label: string; rows: RecentRow[] };

/** A past day's name: Today, Yesterday, then the weekday and date ("Wednesday, Nov 18"). */
export function pastDayLabel(at: number, timeZone?: string, now = Date.now(), locale?: string): string {
	const days = daysFrom(at, timeZone, now);
	if (days >= 0) return "Today";
	if (days === -1) return "Yesterday";
	return new Date(at).toLocaleDateString(locale ? [locale] : [], { timeZone, weekday: "long", month: "short", day: "numeric" });
}

/** An event's outcome as its mark: passed, approved, reported and merged a tick; failed and paused a cross; changes asked a ring. */
export function outcomeTone(event: ActivityEvent): CheckTone | undefined {
	switch (event.outcome) {
		case "merged":
		case "passed":
		case "approved":
		case "reported":
			return "ok";
		case "failed":
		case "paused":
			return "fail";
		case "changes_requested":
			return "wait";
		default:
			return undefined;
	}
}

const ended = (event: ActivityEvent) => event.kind === "pr" && (event.outcome === "merged" || event.outcome === "closed");

/** The events (newest first) as Recent's days and rows. */
export function recentDays(events: readonly ActivityEvent[], timeZone?: string, now = Date.now(), locale?: string): RecentDay[] {
	const days: RecentDay[] = [];
	for (const event of events) {
		if (event.kind === "job" && event.outcome === "quiet") continue;
		const label = pastDayLabel(event.at, timeZone, now, locale);
		let day = days.at(-1);
		if (day?.label !== label) days.push((day = { label, rows: [] }));
		day.rows.push({ kind: "event", event });
	}
	// A day's merges and closes in one repo, two or more: one line where the newest of them was.
	for (const day of days) {
		const byRepo = new Map<string, ActivityEvent[]>();
		for (const row of day.rows) if (row.kind === "event" && ended(row.event)) byRepo.set(row.event.repo ?? "", [...(byRepo.get(row.event.repo ?? "") ?? []), row.event]);
		const rows: RecentRow[] = [];
		const folded = new Set<string>();
		for (const row of day.rows) {
			const repo = row.kind === "event" && ended(row.event) ? (row.event.repo ?? "") : undefined;
			const group = repo === undefined ? undefined : byRepo.get(repo);
			if (repo === undefined || group === undefined || group.length < 2) {
				rows.push(row);
				continue;
			}
			if (folded.has(repo)) continue;
			folded.add(repo);
			const merged = group.filter((event) => event.outcome === "merged").length;
			const closed = group.length - merged;
			const what = [merged ? `${merged} PR${merged === 1 ? "" : "s"} merged` : "", closed ? `${closed} closed` : ""].filter(Boolean).join(", ");
			rows.push({ kind: "fold", key: `${day.label}:${repo}`, repo, title: `${repo.split("/").at(-1) || repo} · ${what}`, events: group });
		}
		day.rows = rows;
	}
	return days;
}
