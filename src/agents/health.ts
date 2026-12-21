/**
 * How a dedicated agent has been doing over the last week (docs/threads.md §18.3a): what it ran and spent, what it
 * said came of it, and what stands in its way. Two things are kept apart:
 *
 * - **Execution**: its unattended runs that finished, or failed (`ran`, from src/agents/caps.ts as each settles).
 * - **Coverage**: what the agent itself says of a run (`run_outcome`, src/agents/profile.ts): whether it produced
 *   something useful, and whether it could check its sources. A run can finish well and still have seen nothing.
 *
 * What an agent said is an observation, not a fact for good: its newest one replaces the one before (a run that could
 * check its sources clears "the archive was stale"), and any is dropped after `HEALTH_DAYS`.
 */

export const HEALTH_DAYS = 7;
export const HEALTH_MS = HEALTH_DAYS * 24 * 60 * 60_000;
const RUNS_KEPT = 300;
const OUTCOMES_KEPT = 100;
export const OUTCOME_NOTE_CHARS = 300;

export type RunResult = "useful" | "nothing_new" | "blocked";
export type SourcesState = "checked" | "partial" | "unavailable";
/** An unattended run that ended: `ok` false when it failed. `what`: caps' words for it ("a scheduled check", "a message from Main"). */
export type HealthRun = { readonly at: number; readonly ok: boolean; readonly what?: string };
/** What the agent said of a run. */
export type HealthOutcome = { readonly at: number; readonly result: RunResult; readonly sources: SourcesState; readonly note?: string };

const runsKey = (agentId: string) => `agent-health-runs:${agentId}`;
const outcomesKey = (agentId: string) => `agent-health-outcomes:${agentId}`;

type Kv = Pick<SyncKvStorage, "get" | "put" | "delete" | "list">;

/** What stands in an agent's way now, read from its settings and what they depend on: not from what it said. */
export type Dependency = { readonly kind: "connector" | "integration" | "machine" | "paused" | "limit"; readonly text: string };

export type HealthState = "paused" | "on_demand" | "blocked" | "partial" | "failing" | "quiet" | "healthy";

export type AgentHealthView = {
	readonly days: number;
	readonly spendUsd: number;
	/** Unattended runs that ended in the window. */
	readonly runs: { readonly completed: number; readonly failed: number };
	/** What it said of its runs in the window. `unsaid`: completed runs it said nothing of. */
	readonly results: { readonly useful: number; readonly nothingNew: number; readonly blocked: number; readonly unsaid: number };
	readonly lastUseful?: { readonly at: number; readonly note?: string };
	readonly lastSourcesChecked?: number;
	readonly lastRun?: number;
	/** Its newest word on a run, when that was of a problem and is still fresh. */
	readonly observation?: { readonly at: number; readonly kind: "blocked" | "partial" | "unavailable"; readonly note?: string };
	readonly dependencies: readonly Dependency[];
	/** Waiting on the user: its approval cards unanswered. */
	readonly approvalsWaiting: number;
	readonly state: HealthState;
	/** The state in a line, for the page and for Main. */
	readonly text: string;
};

export class AgentHealth {
	constructor(
		private readonly kv: Kv,
		private readonly now: () => number = Date.now,
	) {}

	runs(agentId: string): HealthRun[] {
		const floor = this.now() - HEALTH_MS;
		return (this.kv.get<HealthRun[]>(runsKey(agentId)) ?? []).filter((run) => run.at >= floor);
	}

	outcomes(agentId: string): HealthOutcome[] {
		const floor = this.now() - HEALTH_MS;
		return (this.kv.get<HealthOutcome[]>(outcomesKey(agentId)) ?? []).filter((outcome) => outcome.at >= floor);
	}

	/** An unattended run ended. */
	ran(agentId: string, ok: boolean, what?: string): void {
		this.kv.put(runsKey(agentId), [...this.runs(agentId), { at: this.now(), ok, ...(what === undefined ? {} : { what }) }].slice(-RUNS_KEPT));
	}

	/** The agent's word on the run it is in. */
	said(agentId: string, outcome: Omit<HealthOutcome, "at">): void {
		this.kv.put(outcomesKey(agentId), [...this.outcomes(agentId), { ...outcome, at: this.now() }].slice(-OUTCOMES_KEPT));
	}

	forget(agentId: string): void {
		this.kv.delete(runsKey(agentId));
		this.kv.delete(outcomesKey(agentId));
	}

	/**
	 * The week in one view. `facts`: what only the AgentDO knows of the agent now. Its state is the first of these that
	 * holds: paused by a person (meant, not a fault); something it depends on is missing, or it said it was blocked;
	 * its runs fail; it could only partly check its sources; it has no schedule or trigger (on demand); it ran and
	 * nothing useful came of it all week; else healthy.
	 */
	view(
		agentId: string,
		facts: { readonly name: string; readonly spendUsd: number; readonly dependencies: readonly Dependency[]; readonly approvalsWaiting: number; readonly pausedBy?: "user" | "main"; readonly unattended: boolean },
	): AgentHealthView {
		const runs = this.runs(agentId);
		const outcomes = this.outcomes(agentId);
		const completed = runs.filter((run) => run.ok).length;
		const failed = runs.length - completed;
		const count = (result: RunResult) => outcomes.filter((outcome) => outcome.result === result).length;
		const useful = outcomes.findLast((outcome) => outcome.result === "useful");
		const checked = outcomes.findLast((outcome) => outcome.sources === "checked");
		const newest = outcomes.at(-1);
		const observation =
			newest === undefined
				? undefined
				: newest.result === "blocked"
					? { at: newest.at, kind: "blocked" as const, ...(newest.note === undefined ? {} : { note: newest.note }) }
					: newest.sources !== "checked"
						? { at: newest.at, kind: newest.sources, ...(newest.note === undefined ? {} : { note: newest.note }) }
						: undefined;
		const lastFew = runs.slice(-3);
		const failing = lastFew.length === 3 && lastFew.every((run) => !run.ok);
		const blocking = facts.dependencies;
		let state: HealthState;
		let text: string;
		if (facts.pausedBy !== undefined) {
			state = "paused";
			text = `Paused by ${facts.pausedBy === "main" ? "Main" : "you"}. It runs again once resumed.`;
		} else if (blocking.length > 0) {
			state = "blocked";
			text = `Blocked: ${blocking[0]!.text}${blocking.length > 1 ? `, and ${blocking.length - 1} more` : ""}.`;
		} else if (observation?.kind === "blocked" || observation?.kind === "unavailable") {
			state = "blocked";
			text = `${facts.name} said it ${observation.kind === "blocked" ? "was blocked" : "couldn't reach its sources"}${observation.note ? `: ${observation.note}` : "."}`;
		} else if (failing) {
			state = "failing";
			text = "Its last 3 runs failed.";
		} else if (observation !== undefined) {
			state = "partial";
			text = `${facts.name} said it could only partly check its sources${observation.note ? `: ${observation.note}` : "."}`;
		} else if (!facts.unattended && runs.length === 0) {
			state = "on_demand";
			text = "On demand: it has no schedule or event trigger, and runs when messaged.";
		} else if (completed > 0 && useful === undefined) {
			state = "quiet";
			text = `It ran ${completed} ${completed === 1 ? "time" : "times"} in ${HEALTH_DAYS} days and reported nothing useful.`;
		} else {
			state = "healthy";
			text = useful === undefined ? `Nothing wrong. It hasn't run on its own in ${HEALTH_DAYS} days.` : "Working: it ran and reported something useful.";
		}
		return {
			days: HEALTH_DAYS,
			spendUsd: facts.spendUsd,
			runs: { completed, failed },
			results: { useful: count("useful"), nothingNew: count("nothing_new"), blocked: count("blocked"), unsaid: Math.max(0, completed - outcomes.length) },
			...(useful === undefined ? {} : { lastUseful: { at: useful.at, ...(useful.note === undefined ? {} : { note: useful.note }) } }),
			...(checked === undefined ? {} : { lastSourcesChecked: checked.at }),
			...(runs.length === 0 ? {} : { lastRun: runs.at(-1)!.at }),
			...(observation === undefined ? {} : { observation }),
			dependencies: facts.dependencies,
			approvalsWaiting: facts.approvalsWaiting,
			state,
			text,
		};
	}
}

/** A forget reaches what agents said of their runs. */
export function forgetInHealth(kv: SyncKvStorage, erase: (text: string) => string): number {
	let changed = 0;
	for (const [key, outcomes] of kv.list<HealthOutcome[]>({ prefix: "agent-health-outcomes:" })) {
		if (!Array.isArray(outcomes)) continue;
		const erased = outcomes.map((outcome) => (outcome.note === undefined ? outcome : { ...outcome, note: erase(outcome.note) }));
		if (erased.every((outcome, index) => outcome.note === outcomes[index]!.note)) continue;
		kv.put(key, erased);
		changed++;
	}
	return changed;
}
