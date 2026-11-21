/**
 * What happened around the agent's work, for Today's Recent and Needs attention and for Main's `activity` tool: its pull
 * requests' news from GitHub (merged, closed, CI failed or passing again, a review) and its scheduled jobs' runs. Main's
 * chat no longer gets a card for each (they buried the conversation); a coding session still gets its own PR's news in
 * its chat. Kept in the AgentDO's SQLite, keyed by the GitHub delivery or the job run, so a redelivery or a retried
 * run is recorded once; the oldest go past MAX_KEPT or KEPT_MS.
 */

/** What an event is about. */
export type ActivityKind = "pr" | "ci" | "review" | "job";

/**
 * How it went: a PR merged or closed; CI failed, or passes again after failing; a review approved, asked for changes or
 * commented; a job's run reported, was quiet, failed, or paused the job.
 */
export type ActivityOutcome = "merged" | "closed" | "failed" | "passed" | "approved" | "changes_requested" | "commented" | "reported" | "quiet" | "paused";

export type ActivityEvent = {
	readonly id: string;
	readonly at: number;
	readonly kind: ActivityKind;
	readonly outcome: ActivityOutcome;
	/** The card's words: a short title, then the sentence (names and quoted text in a GitHub one are GitHub's). */
	readonly title: string;
	readonly text: string;
	readonly url?: string;
	readonly repo?: string;
	readonly branch?: string;
	readonly pr?: number;
	readonly jobId?: string;
	/** The coding session whose branch or PR it is about, when one is. */
	readonly session?: number;
};

/** Events kept: the newest this many, and none older than KEPT_MS. */
export const MAX_KEPT = 2_000;
export const KEPT_MS = 90 * 24 * 60 * 60_000;
/** What one listing returns at most. */
export const MAX_LISTED = 500;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS pt_activity (
	id TEXT PRIMARY KEY,
	at INTEGER NOT NULL,
	kind TEXT NOT NULL,
	outcome TEXT NOT NULL,
	title TEXT NOT NULL,
	text TEXT NOT NULL,
	url TEXT,
	repo TEXT,
	branch TEXT,
	pr INTEGER,
	job_id TEXT,
	session INTEGER
);
CREATE INDEX IF NOT EXISTS pt_activity_at ON pt_activity (at);
`;

type Row = { id: string; at: number; kind: string; outcome: string; title: string; text: string; url: string | null; repo: string | null; branch: string | null; pr: number | null; job_id: string | null; session: number | null };

const fromRow = (row: Row): ActivityEvent => ({
	id: row.id,
	at: row.at,
	kind: row.kind as ActivityKind,
	outcome: row.outcome as ActivityOutcome,
	title: row.title,
	text: row.text,
	...(row.url ? { url: row.url } : {}),
	...(row.repo ? { repo: row.repo } : {}),
	...(row.branch ? { branch: row.branch } : {}),
	...(row.pr === null ? {} : { pr: row.pr }),
	...(row.job_id ? { jobId: row.job_id } : {}),
	...(row.session === null ? {} : { session: row.session }),
});

export class Activity {
	constructor(
		private readonly storage: DurableObjectStorage,
		private readonly now: () => number = Date.now,
	) {
		storage.sql.exec(SCHEMA);
	}

	/** Record an event once (by its id), and let the oldest go. Whether it was new. */
	record(event: Omit<ActivityEvent, "at"> & { readonly at?: number }): boolean {
		const at = event.at ?? this.now();
		const cursor = this.storage.sql.exec(
			"INSERT OR IGNORE INTO pt_activity (id, at, kind, outcome, title, text, url, repo, branch, pr, job_id, session) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
			event.id,
			at,
			event.kind,
			event.outcome,
			event.title,
			event.text,
			event.url ?? null,
			event.repo ?? null,
			event.branch ?? null,
			event.pr ?? null,
			event.jobId ?? null,
			event.session ?? null,
		);
		const added = cursor.rowsWritten > 0;
		if (added) {
			this.storage.sql.exec("DELETE FROM pt_activity WHERE at < ?", this.now() - KEPT_MS);
			this.storage.sql.exec("DELETE FROM pt_activity WHERE id IN (SELECT id FROM pt_activity ORDER BY at DESC, id DESC LIMIT -1 OFFSET ?)", MAX_KEPT);
		}
		return added;
	}

	/** Events since `since`, newest first, at most `limit`; narrowed to a repo, a PR of it, or a job when asked. */
	list(options: { readonly since?: number; readonly limit?: number; readonly repo?: string; readonly pr?: number; readonly jobId?: string } = {}): ActivityEvent[] {
		const where: string[] = ["at >= ?"];
		const bindings: unknown[] = [options.since ?? 0];
		if (options.repo !== undefined) {
			where.push("lower(repo) = lower(?)");
			bindings.push(options.repo);
		}
		if (options.pr !== undefined) {
			where.push("pr = ?");
			bindings.push(options.pr);
		}
		if (options.jobId !== undefined) {
			where.push("job_id = ?");
			bindings.push(options.jobId);
		}
		const limit = Math.max(1, Math.min(MAX_LISTED, options.limit ?? MAX_LISTED));
		return this.storage.sql
			.exec<Row>(`SELECT * FROM pt_activity WHERE ${where.join(" AND ")} ORDER BY at DESC, id DESC LIMIT ?`, ...bindings, limit)
			.toArray()
			.map(fromRow);
	}
}

/** The outcome a GitHub notice's event has (src/github/webhook.ts), and its kind. */
export function noticeOutcome(notice: { readonly closed?: boolean; readonly merged?: boolean; readonly ci?: { readonly failed: boolean }; readonly review?: "approved" | "changes_requested" | "commented" }): { kind: ActivityKind; outcome: ActivityOutcome } | undefined {
	if (notice.closed) return { kind: "pr", outcome: notice.merged ? "merged" : "closed" };
	if (notice.ci !== undefined) return { kind: "ci", outcome: notice.ci.failed ? "failed" : "passed" };
	if (notice.review !== undefined) return { kind: "review", outcome: notice.review };
	return undefined;
}

/** An event in one line, for Main's `activity` tool: when, what, where, and the link. */
export function activityLine(event: ActivityEvent, timeZone: string): string {
	const when = new Intl.DateTimeFormat("en-GB", { timeZone, year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }).format(event.at);
	const about = event.kind === "job" ? `job ${event.jobId ?? ""}`.trim() : [event.repo, event.pr === undefined ? event.branch : `PR #${event.pr}`].filter(Boolean).join(" ");
	const session = event.session === undefined ? "" : ` (coding session ${event.session})`;
	return `${when} · ${event.outcome} · ${about}${session}: ${event.title} — ${event.text}${event.url ? ` ${event.url}` : ""}`;
}
