import { useEffect, useState } from "react";
import { plainWords } from "../../lib/plain.ts";
import { send } from "../../store/connection.ts";
import { useConv } from "../../store/hooks.ts";
import type { TaskCard as Task } from "../../store/types.ts";
import { Icon } from "../common/Icon.tsx";
import { useArmed } from "../common/Menu.tsx";
import { CHECK, CHEVRON_DOWN } from "./text.ts";

/**
 * The chat's task contract (src/contracts/), pinned above it: the goal, the checks that say it is done with their
 * evidence, where it stands, and Stop. Its words are the model's (and may quote a page), so they are text only.
 */
export function TaskCard() {
	const task = useConv((c) => c.task);
	const busy = useConv((c) => c.busy);
	if (!task) return null;
	return <Card key={task.id} task={task} busy={busy} />;
}

/** The state in a few words. A working task with no run going is paused: held back (the note says why), or a run failed. */
export function taskLabel(task: Pick<Task, "state" | "waitingFor">, busy: boolean): { text: string; tone: "live" | "muted" | "danger" | "final" } {
	if (task.state === "done") return { text: "Done", tone: "final" };
	if (task.state === "review") return { text: "Ready for review", tone: "final" };
	if (task.state === "blocked") return { text: "Blocked", tone: "danger" };
	if (task.state === "waiting") {
		const whom = { approval: "your approval", helper: "a helper", machine: "a machine", user: "you" }[task.waitingFor ?? "user"] ?? "you";
		return { text: `Waiting for ${whom}`, tone: "muted" };
	}
	return busy ? { text: "Working", tone: "live" } : { text: "Paused", tone: "muted" };
}

function Card({ task, busy }: { task: Task; busy: boolean }) {
	// On a phone the card starts as one line, so the chat keeps the screen.
	const [folded, setFolded] = useState(() => window.matchMedia?.("(max-width: 600px)").matches === true);
	const label = taskLabel(task, busy);
	const met = task.checks.filter((check) => check.met).length;
	const open = task.state !== "done";
	// Nothing to push on while it waits for an approval or a helper (they bring their own message), or a run is going.
	const stuck = !busy && (task.state === "blocked" || (task.state === "waiting" && task.waitingFor !== "approval" && task.waitingFor !== "helper") || (task.state === "working" && !task.note));
	const foldLabel = folded ? "Show the whole card" : "Fold to one line";
	const act = (action: "stop" | "accept" | "continue" | "dismiss") => send({ type: "task_action", id: task.id, action, requestId: crypto.randomUUID() });
	return (
		<section className="task-cards" aria-label="Task">
			<article className="task-card" data-tone={label.tone}>
				<div className="task-head">
					<span className="tag tag-quiet task-badge">{label.text}</span>
					<span className="task-count">
						{met}/{task.checks.length} checks{task.turns > 0 && open ? ` · automatic turn ${task.turns} of ${task.maxTurns}` : ""}
					</span>
					<button type="button" className="icon-button task-fold" aria-expanded={!folded} aria-label={foldLabel} title={foldLabel} onClick={() => setFolded(!folded)}>
						<Icon path={CHEVRON_DOWN} size={18} />
					</button>
					{open && <StopButton onStop={() => act("stop")} />}
				</div>
				<h3 className="task-goal">{plainWords(task.goal)}</h3>
				{!folded && (
					<div className="task-body">
						<ul className="task-checks">
							{task.checks.map((check, i) => (
								<li key={i} data-met={check.met ? "" : undefined}>
									<span className="task-mark" role="img" aria-label={check.met ? "Met" : "Open"}>
										{check.met && <Icon path={CHECK} size={14} />}
									</span>
									<span className="task-check">
										{plainWords(check.text)}
										{check.by === "user" && !check.met && <span className="task-yours"> · you review this</span>}
										{check.evidence && <span className="task-evidence">{plainWords(check.evidence)}</span>}
									</span>
								</li>
							))}
						</ul>
						{open && task.note && <p className="task-line">{plainWords(task.note)}</p>}
						{open && task.progress && <p className="task-line">Done so far: {plainWords(task.progress)}</p>}
						{open && task.next && <p className="task-line">Next: {plainWords(task.next)}</p>}
						{task.files && task.files.length > 0 && <p className="task-line task-files">{task.files.map(plainWords).join(", ")}</p>}
					</div>
				)}
				{(task.state === "review" || task.state === "done" || stuck) && (
					<div className="task-actions">
						{task.state === "review" && (
							<button type="button" className="ghost" onClick={() => act("accept")}>
								Looks good
							</button>
						)}
						{stuck && (
							<button type="button" className="ghost" onClick={() => act("continue")}>
								Continue
							</button>
						)}
						{task.state === "done" && (
							<button type="button" className="ghost" onClick={() => act("dismiss")}>
								Dismiss
							</button>
						)}
					</div>
				)}
			</article>
		</section>
	);
}

/** Stopping takes a second tap within a few seconds: it ends the task for good. */
function StopButton({ onStop }: { onStop: () => void }) {
	const [armed, arm, disarm] = useArmed();
	const [stopping, setStopping] = useState(false);
	// Still here a while after: the frame that removes the card was lost, so it can be pressed again.
	useEffect(() => {
		if (!stopping) return;
		const timer = setTimeout(() => setStopping(false), 5000);
		return () => clearTimeout(timer);
	}, [stopping]);
	return (
		<button
			type="button"
			className={armed ? "ghost task-stop task-armed" : "ghost task-stop"}
			disabled={stopping}
			onClick={() => {
				if (!armed) return arm();
				disarm();
				setStopping(true);
				onStop();
			}}
		>
			{armed ? "Stop task?" : "Stop"}
		</button>
	);
}
