import { useQuery } from "@tanstack/react-query";
import { type ReactNode, useState } from "react";
import { notify } from "../../store/conversation.ts";
import { useApp, useShownAgain, useTab } from "../../store/hooks.ts";
import { api, qk, queryClient } from "../../store/queries.ts";
import { askToConfirm } from "../common/confirm.ts";
import { askMain } from "./ask.ts";
import { type JobLine, jobLine, when } from "./when.ts";

type Reminder = { id: string; text: string; at: number };
type Job = JobLine;
type Capture = { text: string; at: number };
/** Each list as GET /reminders, /jobs and /capture answered it; one that failed is missing. */
type Today = {
	reminders?: { reminders?: Reminder[]; timeZone?: string };
	jobs?: { jobs?: Job[]; timeZone?: string };
	inbox?: { queued?: Capture[] };
};

const todayQuery = {
	queryKey: qk.today,
	queryFn: async (): Promise<Today> => {
		const [reminders, jobs, inbox] = await Promise.all([api<Today["reminders"]>("/reminders").catch(() => undefined), api<Today["jobs"]>("/jobs").catch(() => undefined), api<Today["inbox"]>("/capture").catch(() => undefined)]);
		return { reminders, jobs, inbox };
	},
};

function Row({ main, sub, children }: { main: string; sub?: string; children?: ReactNode }) {
	return (
		<li>
			<div className="today-text">
				<span>{main}</span>
				{sub ? <small>{sub}</small> : null}
			</div>
			{children}
		</li>
	);
}

/** The lists again, once something on them changed. */
const reloadToday = () => queryClient.invalidateQueries({ queryKey: qk.today });

/** A row's button (the outline one, a step lower than a form's): off while it runs and the lists load again; a failure is a notice. */
function Action({ label, run }: { label: string; run: () => Promise<unknown> }) {
	const [busy, setBusy] = useState(false);
	return (
		<button
			type="button"
			className="ghost"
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
			{label}
		</button>
	);
}

/**
 * A list with nothing in it: what it is for, and the one thing that fills it (Main's chat, its composer started with
 * the words). A list that failed to load says so, with nothing to do.
 */
function Empty({ text, action, ask }: { text: string; action?: string; ask?: string }) {
	return (
		<li className="today-empty">
			<span>{text}</span>
			{action !== undefined && ask !== undefined && (
				<button type="button" className="ghost" onClick={() => askMain(ask)}>
					{action}
				</button>
			)}
		</li>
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

/** #today: reminders, scheduled jobs, notes waiting for the Mac. */
export function TodayPage() {
	const shown = useTab() === "today";
	// Asked for once the socket is open: before the token is entered it would be a 401, kept as the page's answer.
	const connected = useApp((s) => s.session.connected);
	// Listed afresh each time the page shows: the agent may have set reminders since.
	const { data } = useQuery({ ...todayQuery, enabled: shown && connected });
	useShownAgain("today", () => void queryClient.refetchQueries({ queryKey: qk.today }, { cancelRefetch: false }));
	const zone = data?.reminders?.timeZone ?? data?.jobs?.timeZone;
	const pending = data?.reminders?.reminders ?? [];
	const list = data?.jobs?.jobs ?? [];
	const queued = data?.inbox?.queued ?? [];
	return (
		<section id="today" className="page-view" aria-label="Today" hidden={!shown}>
			<section aria-labelledby="today-reminders-title">
				<h3 id="today-reminders-title" className="settings-head">Reminders</h3>
				<ul id="today-reminders" className="settings-card page-list">
					{data &&
						(!data.reminders ? (
							<Empty text="Couldn't load reminders." />
						) : pending.length ? (
							pending.map((r) => (
								<Row key={r.id} main={r.text} sub={when(r.at, zone)}>
									<button type="button" className="ghost" onClick={() => cancelReminder(r, zone)}>
										Cancel
									</button>
								</Row>
							))
						) : (
							<Empty text="Reminders Main sets for you wait here until they're due." action="Set a reminder" ask="Remind me at 5pm to " />
						))}
				</ul>
			</section>
			<section aria-labelledby="today-jobs-title">
				<h3 id="today-jobs-title" className="settings-head">Scheduled jobs</h3>
				<ul id="today-jobs" className="settings-card page-list">
					{data &&
						(!data.jobs ? (
							<Empty text="Couldn't load scheduled jobs." />
						) : list.length ? (
							list.map((job) => {
								const paused = job.status === "paused";
								return (
									<Row key={job.id} main={job.title} sub={jobLine(job, zone)}>
										{!paused && <Action label="Run" run={() => api(`/jobs/${job.id}/run`, { method: "POST" })} />}
										<Action key={paused ? "resume" : "pause"} label={paused ? "Resume" : "Pause"} run={() => api(`/jobs/${job.id}/${paused ? "resume" : "pause"}`, { method: "POST" })} />
									</Row>
								);
							})
						) : (
							<Empty text="Jobs Main runs on a schedule show here, like a morning brief or a page it watches." action="Schedule a job" ask="Every weekday at 8am, " />
						))}
				</ul>
			</section>
			<section aria-labelledby="today-inbox-title">
				<h3 id="today-inbox-title" className="settings-head">Inbox <small>workspace/inbox.md</small></h3>
				<ul id="today-inbox" className="settings-card page-list">
					{data &&
						(!data.inbox ? (
							<Empty text="Couldn't load the inbox." />
						) : queued.length ? (
							queued.map((c, i) => <Row key={`${c.at}:${i}`} main={c.text} sub={when(c.at, zone)} />)
						) : (
							<Empty text="Notes you save from the chat (+, then Save as note, or a voice note) wait here." action="Write a note" ask="" />
						))}
				</ul>
			</section>
		</section>
	);
}
