import { useTab } from "../../store/hooks.ts";

/** #today: reminders, scheduled jobs, notes waiting for the Mac. Stub: the region's static markup from index.html until it is ported. */
export function TodayPage() {
	const tab = useTab();
	return (
		<section id="today" className="page-view" aria-label="Today" hidden={tab !== "today"}>
			<section aria-labelledby="today-reminders-title">
				<h3 id="today-reminders-title" className="settings-head">Reminders</h3>
				<ul id="today-reminders" className="settings-card page-list"></ul>
			</section>
			<section aria-labelledby="today-jobs-title">
				<h3 id="today-jobs-title" className="settings-head">Scheduled jobs</h3>
				<ul id="today-jobs" className="settings-card page-list"></ul>
			</section>
			<section aria-labelledby="today-inbox-title">
				<h3 id="today-inbox-title" className="settings-head">Inbox <small>workspace/inbox.md</small></h3>
				<ul id="today-inbox" className="settings-card page-list"></ul>
			</section>
		</section>
	);
}
