import { useQuery } from "@tanstack/react-query";
import { memo, useState } from "react";
import { MEDIA, useMediaQuery } from "../../lib/media.ts";
import { plainWords } from "../../lib/plain.ts";
import { useNow } from "../../lib/time.ts";
import { useApp } from "../../store/hooks.ts";
import { api, qk, sideListsReady } from "../../store/queries.ts";
import { SideHeading, SideRow } from "../common/Icon.tsx";
import { closeMenu, openMenu, type Rect } from "../common/Menu.tsx";

/**
 * A helper running in the background (GET /helpers): what it was asked, where, since when. `where`: with several
 * machines paired, the one its tools use (by name); with one, it reads "Mac", as before.
 */
type Run = { id: string; title: string; task: string; machine: boolean; where?: string; startedAt: number; deliverTo?: number };

/** Where a run's tools are, as its row says it. */
const runWhere = (run: Run): string => (run.machine ? (run.where ?? "Mac") : "cloud");

/**
 * The background runs: asked again when a frame says they may have changed (store/queries.ts refreshSideLists), when
 * the sidebar opens, and when the page comes back. A failed ask keeps the runs last listed.
 */
const helpersQuery = {
	queryKey: qk.helpers,
	queryFn: async () => (await api<{ runs?: Run[] }>("/helpers")).runs ?? [],
	enabled: sideListsReady,
};

/** Which runs' tasks are open, kept across refreshes. */
const runOpen = new Set<string>();

function elapsed(since: number, now: number): string {
	const minutes = Math.max(0, Math.floor((now - since) / 60_000));
	return minutes < 1 ? "just now" : minutes < 60 ? `${minutes}m` : `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

function openRunFlyout(run: Run, now: number, at: Rect): void {
	openMenu(
		<div className="sidebar-flyout" role="presentation">
			<div className="sidebar-flyout-head">
				<span>{run.title}</span>
				<span className="sidebar-flyout-meta">
					{runWhere(run)} · {elapsed(run.startedAt, now)}
				</span>
			</div>
			<button type="button" className="menu-row sidebar-flyout-note" role="menuitem" onClick={closeMenu}>
				<span>{plainWords(run.task)}</span>
			</button>
		</div>,
		at,
		{ closeOnMove: true },
	);
}

/** #background: what the agent runs in the background, in the sidebar. */
export function BackgroundRuns() {
	const { data: runs = [] } = useQuery(helpersQuery);
	const wide = useMediaQuery(MEDIA.wide);
	const sidebarOpen = useApp((s) => s.prefs.sidebarOpen);
	const rail = wide && !sidebarOpen;
	return (
		<section id="background" className="sidebar-section runs" aria-label="Running in the background" hidden={!runs.length}>
			{runs.length ? (
				<>
					<SideHeading text="Background" count={`${runs.length} running`} />
					{runs.map((run) => (
						<RunRow key={run.id} run={run} rail={rail} />
					))}
				</>
			) : null}
		</section>
	);
}

const RunRow = memo(function RunRow({ run, rail }: { run: Run; rail: boolean }) {
	const [open, setOpen] = useState(() => runOpen.has(run.id));
	// The elapsed time moves on while the sidebar is open.
	const now = useNow(30_000);
	return (
		<details
			className="git-repo run"
			open={rail ? false : open}
			onToggle={(event) => {
				if (rail) return;
				const isOpen = event.currentTarget.open;
				if (isOpen) runOpen.add(run.id);
				else runOpen.delete(run.id);
				setOpen(isOpen);
			}}
		>
			<SideRow
				as="summary"
				name={run.title}
				title={plainWords(run.task)}
				data-tip={run.title}
				data-tip-sub={`${runWhere(run)} · ${elapsed(run.startedAt, now)}`}
				onClick={(event) => {
					if (!rail) return;
					event.preventDefault();
					openRunFlyout(run, now, event.currentTarget.getBoundingClientRect());
				}}
				details={[
					["run-where", runWhere(run)],
					["run-time", elapsed(run.startedAt, now)],
				]}
			>
				<span className="run-pulse"></span>
			</SideRow>
			<p className="run-task">{run.task}</p>
		</details>
	);
});
