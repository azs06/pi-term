import { useQuery } from "@tanstack/react-query";
import { type ReactNode, useState } from "react";
import { notify } from "../../store/conversation.ts";
import { useApp, useShownAgain, useTab } from "../../store/hooks.ts";
import { api, qk, queryClient } from "../../store/queries.ts";

type Reminder = { id: string; text: string; at: number };
type Job = { id: string; title: string; summary: string; status: string };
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

function localWhen(at: number, timeZone?: string): string {
	const date = new Date(at);
	const sameDay = date.toDateString() === new Date().toDateString();
	return date.toLocaleString([], { timeZone, ...(sameDay ? {} : { weekday: "short", day: "numeric", month: "short" }), hour: "2-digit", minute: "2-digit" });
}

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

/** A row's button: off while it runs and the lists load again; a failure is a notice. */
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
				await queryClient.invalidateQueries({ queryKey: qk.today });
				setBusy(false);
			}}
		>
			{label}
		</button>
	);
}

const Empty = ({ text }: { text: string }) => <li className="today-empty">{text}</li>;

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
								<Row key={r.id} main={r.text} sub={localWhen(r.at, zone)}>
									<Action label="Cancel" run={() => api(`/reminders/${r.id}`, { method: "DELETE" })} />
								</Row>
							))
						) : (
							<Empty text="Nothing pending. Ask: remind me at 5 to…" />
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
									<Row key={job.id} main={job.title} sub={job.summary.slice(job.summary.indexOf(":") + 1).trim()}>
										{!paused && <Action label="Run" run={() => api(`/jobs/${job.id}/run`, { method: "POST" })} />}
										<Action key={paused ? "resume" : "pause"} label={paused ? "Resume" : "Pause"} run={() => api(`/jobs/${job.id}/${paused ? "resume" : "pause"}`, { method: "POST" })} />
									</Row>
								);
							})
						) : (
							<Empty text="No scheduled jobs. Ask for a morning brief or a page watch." />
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
							queued.map((c, i) => <Row key={`${c.at}:${i}`} main={c.text} sub={localWhen(c.at, zone)} />)
						) : (
							<Empty text="Notes you save with + → Save as note, or as a voice note, land in workspace/inbox.md." />
						))}
				</ul>
			</section>
		</section>
	);
}
