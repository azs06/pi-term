import { useQuery } from "@tanstack/react-query";
import { memo, useState } from "react";
import { useNow } from "../../lib/time.ts";
import { api, qk, sideListsReady } from "../../store/queries.ts";
import { SideHeading, SideRow } from "../common/Icon.tsx";

/** A helper running in the background (GET /helpers): what it was asked, where, since when. */
type Run = { id: string; title: string; task: string; machine: boolean; startedAt: number; deliverTo?: number };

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

/** #background: what the agent runs in the background, in the sidebar. */
export function BackgroundRuns() {
	const { data: runs = [] } = useQuery(helpersQuery);
	return (
		<section id="background" className="sidebar-section runs" aria-label="Running in the background" hidden={!runs.length}>
			{runs.length ? (
				<>
					<SideHeading text="Background" count={`${runs.length} running`} />
					{runs.map((run) => (
						<RunRow key={run.id} run={run} />
					))}
				</>
			) : null}
		</section>
	);
}

const RunRow = memo(function RunRow({ run }: { run: Run }) {
	const [open, setOpen] = useState(() => runOpen.has(run.id));
	// The elapsed time moves on while the sidebar is open.
	const now = useNow(30_000);
	return (
		<details
			className="git-repo run"
			open={open}
			onToggle={(event) => {
				const isOpen = event.currentTarget.open;
				if (isOpen) runOpen.add(run.id);
				else runOpen.delete(run.id);
				setOpen(isOpen);
			}}
		>
			<SideRow
				as="summary"
				name={run.title}
				title={run.task}
				details={[
					["run-where", run.machine ? "Mac" : "cloud"],
					["run-time", elapsed(run.startedAt, now)],
				]}
			>
				<span className="run-pulse"></span>
			</SideRow>
			<p className="run-task">{run.task}</p>
		</details>
	);
});
