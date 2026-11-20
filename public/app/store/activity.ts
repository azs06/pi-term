/*
 * GET /activity (src/activity/activity.ts, src/agent-do.ts attention): what happened to the agent's pull requests and
 * scheduled jobs, newest first, for Today's Recent; and what needs the user now, for Today's Needs attention and the
 * count beside Today in the sidebar. Asked again whenever the server says something was recorded (the "activity"
 * frame: queries.ts invalidateFor), with the sidebar's other lists.
 */
import { queryOptions } from "@tanstack/react-query";
import { api, qk, sideListsReady } from "./queries.ts";

export type ActivityOutcome = "merged" | "closed" | "failed" | "passed" | "approved" | "changes_requested" | "commented" | "reported" | "quiet" | "paused";

export type ActivityEvent = {
	id: string;
	at: number;
	kind: "pr" | "ci" | "review" | "job";
	outcome: ActivityOutcome;
	title: string;
	text: string;
	url?: string;
	repo?: string;
	branch?: string;
	pr?: number;
	jobId?: string;
	session?: number;
};

export type AttentionItem = { kind: "pr" | "job"; id: string; title: string; text: string; url?: string; repo?: string; pr?: number; session?: number; jobId?: string; at: number };

export type ActivityAnswer = { events: ActivityEvent[]; attention: AttentionItem[]; timeZone?: string };

/** The days Recent shows. */
export const RECENT_DAYS = 7;

export const activityQuery = queryOptions({
	queryKey: qk.activity,
	queryFn: () => api<ActivityAnswer>(`/activity?days=${RECENT_DAYS}`),
	enabled: sideListsReady,
	staleTime: 60_000,
});
