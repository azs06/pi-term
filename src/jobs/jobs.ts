import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { type AgentChange, type Conversation, type ConversationId, type Harness, type SubmissionId, type SubmissionRecord, UsageDoc } from "@earendil-works/pi-durable";
import { watchEvents } from "../conversations/events.ts";
import { failureReason } from "../failures.ts";
import { WAITS_FOR_MAC } from "../runner/relay-provider.ts";
import { framed } from "../web/extension.ts";
import { describeGate, type Gate, type GateDeps, type GateReading, gateProblem, isPluginGate, readGate } from "./gate.ts";
import { describeSchedule, localDay, localTime, nextRun, rezonedNext, type Schedule, scheduleProblem } from "./schedule.ts";

/**
 * Scheduled jobs: prompts that run on their own on a schedule, each in its own side conversation (never the main
 * chat, whose memory view would make every run expensive), on a cheap model. A gate in front (src/jobs/gate.ts) skips
 * the model when nothing changed. The run ends with a `job_report`; only a report that asks to notify reaches the main
 * chat, as a `pt.job-report` entry. Spend is capped per run and per day.
 *
 * A job can instead target a dedicated agent (`agentId`, docs/threads.md §18.6): its schedule and gate are the agent's
 * "When it runs". Its tick goes into the agent's own conversation, which is never reset (no job conversation is made,
 * and none is configured): the tick from `input` is delivered as the agent's unattended work (`AgentTicks.deliver`,
 * src/agents/caps.ts), a follow-up behind the user's turn on the agent's model, under the agent's limits rather than
 * the jobs' ledger and per-run stop. Its run's end is the agent's thread watcher's to see (`runEnded`, from
 * `ThreadWatchers`' events); `finished` counts failures from it. Nothing of it is written into the main chat.
 */

const context = BACKGROUND_CONTEXT;

/**
 * Where a job's tools may run: none (web and GitHub only), any machine (the user's computer, or the cloud machine while
 * it sleeps), or only the machine with this runner id ("mac" among them).
 */
export type Machine = "none" | "any" | (string & {});

/** `answered`: an agent's tick its run answered (its answer is in the agent's chat, its report). */
export type Outcome = "reported" | "quiet" | "no-report" | "failed" | "over-budget" | "timed-out" | "skipped" | "answered";

export type Job = {
	readonly id: string;
	readonly title: string;
	readonly prompt: string;
	readonly schedule: Schedule;
	readonly gate?: Gate;
	readonly machine: Machine;
	readonly status: "active" | "paused";
	readonly pausedReason?: string;
	readonly createdAt: number;
	readonly createdBy: "user" | "agent";
	readonly nextAt: number;
	readonly conversationId?: ConversationId;
	/** Runs started, which numbers each run's request id. */
	readonly runs: number;
	/** Runs in a row that went wrong; MAX_FAILURES pauses the job. */
	readonly failures: number;
	/** The hash of what the gate saw at the last run that finished well. */
	readonly gateHash?: string;
	/** An integration's watch: where that run left it, so the next look reads only what is newer. */
	readonly gateCursor?: string;
	readonly lastCheckAt?: number;
	/** `cleared`: the user cleared its failure from Today; the next run's outcome replaces it whole. */
	readonly last?: { readonly at: number; readonly outcome: Outcome; readonly cost: number; readonly text?: string; readonly cleared?: true };
	/** A job for one machine that came due while it was asleep: it runs when the machine connects, or is skipped after macWaitMs. */
	readonly waitingSince?: number;
	/** The dedicated agent whose scheduled checks this is (one job an agent); its title is the agent's name, its prompt empty. */
	readonly agentId?: string;
	/**
	 * Bumped each time its settings are saved (`store`): a check that read the job before an await goes on only while
	 * the job is still this revision, so a schedule removed or replaced meanwhile isn't written back, nor ticked.
	 */
	readonly revision?: number;
};

/** What the user or the agent asks for; `id` replaces an existing job's settings. */
export type JobDraft = {
	readonly id?: string;
	readonly title: string;
	readonly prompt: string;
	readonly schedule: Schedule;
	readonly gate?: Gate;
	readonly machine?: Machine;
	readonly agentId?: string;
};

/** A run in progress, stored so a restarted object follows it to the end. */
type ActiveRun = {
	readonly jobId: string;
	readonly conversationId: ConversationId;
	readonly requestId: string;
	readonly input: string;
	readonly startedAt: number;
	/** The conversation's spend before the run, to tell the run's own spend. */
	readonly usageAtStart: number;
	readonly submissionId?: string;
	/** What the gate saw; it becomes the job's baseline once the run finishes well. */
	readonly reading?: GateReading;
	/** The gate it was read through: one changed while the run went on starts its baseline again (`baseline`). */
	readonly gate?: Gate;
	/** An agent's tick: in the agent's own conversation, followed by its thread watcher (`runEnded`), not by `follow`. */
	readonly agentId?: string;
};

type Report = { readonly run: string; readonly notify: boolean; readonly message: string };

type Proposal = { readonly code: string; readonly draft: JobDraft; readonly at: number };

/** The entry kind of a report in the main chat; memory reads it as pi-term's own words (src/memory/log.ts). */
export const JOB_REPORT_KIND = "pt.job-report";
export type JobReportData = { readonly jobId: string; readonly title: string; readonly text: string; readonly at: number };

/** An agent's tick's requestId starts so (`tick:<job>:<n>`), and its input so (shown as pi-term's, not the user's). */
export const TICK_PREFIX = "tick:";
export const TICK_INPUT_PREFIX = "[pi-term, not the user: scheduled check";

export const MAX_JOBS = 20;
/** A job's prompt. */
export const JOB_PROMPT_CHARS = 4000;
export const MAX_FAILURES = 3;
/** A run is stopped past this spend or this long, whichever comes first. */
export const PER_RUN_CAP_USD = 0.05;
export const jobTiming = { runMs: 10 * 60_000, macWaitMs: 6 * 60 * 60_000 };
const PROPOSAL_TTL_MS = 60 * 60_000;
/** How many answered request IDs are remembered, so a resent message cannot answer a second proposal. */
const ANSWERED_KEPT = 50;
const CODE_ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789";

export type JobsDeps = {
	readonly kv: SyncKvStorage;
	readonly harness: () => Harness;
	readonly root: () => Conversation;
	/**
	 * A plain job's run ended (reported, quiet, failed, or pausing the job), for the activity Today shows
	 * (src/activity/activity.ts); `id` is the run's, so a retry records it once. An agent's ticks aren't: they are its chat's.
	 */
	readonly ran?: (job: Job, run: { readonly id: string; readonly outcome: "reported" | "quiet" | "failed" | "paused"; readonly text: string }) => void;
	/** The agent a job's conversation runs with: model and extensions for its machine. */
	readonly agentFor: (job: Job) => AgentChange;
	/** A job's conversation was reset for a run: what an earlier run read is gone from it. */
	readonly reset?: (conversationId: ConversationId, job: Job) => void;
	readonly online: (runnerId: string) => boolean;
	/** Whether a machine is not online because its runner is too old: waking it wouldn't help. */
	readonly needsUpdate: (runnerId: string) => boolean;
	/** Whether a machine with this runner id is paired: a job for a removed one waits, saying why. */
	readonly paired: (runnerId: string) => boolean;
	readonly gate: GateDeps;
	readonly timeZone: string;
	readonly dailyCapUsd: number;
	/** What one web search costs (Brave bills per request), added to a run's spend. */
	readonly searchCostUsd: number;
	readonly alarmBy: (at: number) => Promise<void>;
	/** Called when the proposals waiting for the user change, so the app can redraw its Approve buttons. */
	readonly onProposals?: () => void;
	/** Called when an agent's job changes (next check, a check in flight, its last): its sidebar row and settings show these. */
	readonly onAgentChanged?: () => void;
	/** Dedicated agents, for jobs that target one; none, and such a job is dropped when it comes due. */
	readonly agents?: AgentTicks;
	readonly now?: () => number;
};

/** What a job targeting a dedicated agent needs of it (src/agent-do.ts, over `Agents` and `AgentCaps`). */
export type AgentTicks = {
	/** The live agent, its pause as it stands now; none once it is deleted. */
	readonly live: (agentId: string) => { readonly id: string; readonly name: string; readonly conversationId: number; readonly status: "active" | "paused" } | undefined;
	/** The tick as the agent's unattended work (`AgentCaps.deliver`): a run started, held for the Mac, or refused with a line. */
	readonly deliver: (agentId: string, work: { readonly content: string; readonly requestId: string; readonly what: string }) => Promise<"submitted" | "held" | "refused">;
	/** Whether the tick is held for the Mac, or admitted and not yet settled (`AgentCaps.pending`). */
	readonly pending: (agentId: string, requestId: string) => boolean;
	/** Its ticks went wrong MAX_FAILURES times in a row: the agent is paused for it, with a line in its chat. */
	readonly failed: (agentId: string, why: string) => Promise<void>;
};

const jobKey = (id: string) => `job:${id}`;
const runKey = (id: string) => `job-run:${id}`;
const reportKey = (id: string) => `job-report:${id}`;
const excerptKey = (id: string) => `job-excerpt:${id}`;
const conversationKey = (id: ConversationId) => `job-conversation:${id}`;
const spendKey = (day: string) => `jobs-spend:${day}`;

/**
 * Forget (src/memory/erase.ts) reaching the copies jobs keep to put in a later run's input, plain jobs' and agents'
 * alike: the gate's last excerpt (the next change's "Before"), a run's input and reading while it waits or runs, the
 * report a run filed, and the last report a job's next input repeats. Each has `erase` applied to its text, as the
 * forgotten strings are erased elsewhere; the copy in a job's or agent's conversation goes with its entries. How many
 * changed. A gate's hash stays: the next look compares the page as before, only the text shown from it is gone.
 */
export function forgetInJobs(kv: SyncKvStorage, erase: (text: string) => string): number {
	let changed = 0;
	const put = (key: string, before: unknown, after: unknown) => {
		if (JSON.stringify(after) === JSON.stringify(before)) return;
		kv.put(key, after);
		changed++;
	};
	for (const [key, excerpt] of kv.list<string>({ prefix: "job-excerpt:" })) if (typeof excerpt === "string") put(key, excerpt, erase(excerpt));
	for (const [key, run] of kv.list<ActiveRun>({ prefix: "job-run:" })) {
		if (run === undefined) continue;
		put(key, run, { ...run, input: erase(run.input), ...(run.reading === undefined ? {} : { reading: { ...run.reading, excerpt: erase(run.reading.excerpt) } }) });
	}
	for (const [key, report] of kv.list<Report>({ prefix: "job-report:" })) if (report !== undefined) put(key, report, { ...report, message: erase(report.message) });
	for (const [key, job] of kv.list<Job>({ prefix: "job:" })) if (job?.last?.text !== undefined) put(key, job, { ...job, last: { ...job.last, text: erase(job.last.text) } });
	return changed;
}

function code(): string {
	return [...crypto.getRandomValues(new Uint8Array(6))].map((b) => CODE_ALPHABET[b % CODE_ALPHABET.length]).join("");
}

function money(usd: number): string {
	return `$${usd < 0.01 ? usd.toFixed(4) : usd.toFixed(2)}`;
}

export class Jobs {
	/** Runs this instance is following, by job id, each until its outcome is recorded. */
	private readonly following = new Map<string, Promise<void>>();
	/** Agents' ticks being handed to `deliver` now, by job id: no submission to find yet, and not refused either. */
	private readonly delivering = new Set<string>();

	constructor(private readonly deps: JobsDeps) {}

	private now(): number {
		return this.deps.now?.() ?? Date.now();
	}

	list(): Job[] {
		return Array.from(this.deps.kv.list<Job>({ prefix: "job:" }), ([, job]) => job).sort((a, b) => a.createdAt - b.createdAt);
	}

	get(id: string): Job | undefined {
		return this.deps.kv.get<Job>(jobKey(id));
	}

	/** The jobs the `schedule` tool and `/jobs` manage: not agents' (those are their agents' "When it runs"). */
	plain(): Job[] {
		return this.list().filter((job) => job.agentId === undefined);
	}

	ofAgent(agentId: string): Job | undefined {
		return this.list().find((job) => job.agentId === agentId);
	}

	private put(job: Job): Job {
		this.deps.kv.put(jobKey(job.id), job);
		if (job.agentId !== undefined) this.deps.onAgentChanged?.();
		return job;
	}

	/** The job as stored now, if it is still the one `job` was read as: not removed, nor its settings saved again since. */
	private still(job: Job): Job | undefined {
		const now = this.get(job.id);
		return now !== undefined && (now.revision ?? 0) === (job.revision ?? 0) ? now : undefined;
	}

	ofConversation(conversationId: ConversationId): Job | undefined {
		const id = this.deps.kv.get<string>(conversationKey(conversationId));
		return id === undefined ? undefined : this.get(id);
	}

	running(id: string): boolean {
		return this.deps.kv.get<ActiveRun>(runKey(id)) !== undefined;
	}

	/**
	 * Runs in progress, each counted at its full allowance until it finishes, so jobs due together can't pass the cap.
	 * Agents' ticks aren't: they spend against their agent's limits.
	 */
	private reserved(): number {
		return Array.from(this.deps.kv.list<ActiveRun>({ prefix: "job-run:" })).filter(([, run]) => run.agentId === undefined).length * PER_RUN_CAP_USD;
	}

	/** Whether a run is still being followed here: the object must stay awake until its outcome is recorded. */
	get busy(): boolean {
		return this.following.size > 0;
	}

	async idle(): Promise<void> {
		while (this.following.size > 0) await Promise.allSettled([...this.following.values()]);
	}

	spentToday(): number {
		return this.deps.kv.get<number>(spendKey(localDay(this.now(), this.deps.timeZone))) ?? 0;
	}

	private addSpend(usd: number): void {
		const day = localDay(this.now(), this.deps.timeZone);
		for (const [key] of this.deps.kv.list({ prefix: "jobs-spend:" })) if (key !== spendKey(day)) this.deps.kv.delete(key);
		this.deps.kv.put(spendKey(day), this.spentToday() + usd);
	}

	problem(draft: JobDraft, github: GateDeps["github"]): string | undefined {
		if (typeof draft.title !== "string" || draft.title.trim() === "" || draft.title.length > 80) return "title must be 1-80 characters";
		// An agent's checks have no prompt: the agent knows what it is for.
		if (draft.agentId === undefined && (typeof draft.prompt !== "string" || draft.prompt.trim() === "")) return `prompt must be 1-${JOB_PROMPT_CHARS} characters`;
		if (draft.agentId === undefined && draft.prompt.length > JOB_PROMPT_CHARS) return `prompt must be 1-${JOB_PROMPT_CHARS} characters and this is ${draft.prompt.length}: cut at least ${draft.prompt.length - JOB_PROMPT_CHARS}`;
		if (draft.machine !== undefined && !this.machineOk(draft.machine)) return 'machine must be "none", "any", or the id of a machine (such as "mac")';
		if (draft.gate !== undefined) {
			const problem = gateProblem(draft.gate, github(), { plugins: this.deps.gate.plugins?.(), schedule: draft.schedule });
			if (problem !== undefined) return problem;
			// What a watch brings is other people's words, and its run sends searches out: it gets no machine to read from.
			if (isPluginGate(draft.gate) && (draft.machine ?? "none") !== "none") return 'a job an integration\'s watch wakes runs with machine "none": it reads other people\'s words and can send searches out, so it gets no files or shell';
		}
		const problem = scheduleProblem(draft.schedule, draft.gate !== undefined);
		if (problem !== undefined) return problem;
		const existing = draft.id === undefined ? undefined : this.get(draft.id);
		if (draft.id !== undefined && (existing === undefined || existing.agentId !== draft.agentId)) return `there is no job ${draft.id}`;
		if (draft.id === undefined && draft.agentId === undefined && this.plain().length >= MAX_JOBS) return `there are already ${MAX_JOBS} jobs; delete one first`;
		return undefined;
	}

	describe(draft: JobDraft | Job): string {
		const machine = draft.machine ?? "none";
		const where = isPluginGate(draft.gate)
			? "web and its integration's reads only"
			: machine === "none"
				? "web and GitHub only"
				: machine === "any"
					? "may use the Mac's or the sandbox's files and shell"
					: machine === "mac"
						? "may use the Mac's files and shell"
						: `may use the files and shell of the machine "${machine}"`;
		return `"${draft.title}", ${describeSchedule(draft.schedule)}, ${describeGate(draft.gate)}; ${where}`;
	}

	proposals(): Proposal[] {
		return (this.deps.kv.get<Proposal[]>("job-proposals") ?? []).filter((p) => this.now() - p.at < PROPOSAL_TTL_MS);
	}

	proposalLine(proposal: Proposal): string {
		const what = proposal.draft.id === undefined ? "" : ` (new settings for job ${proposal.draft.id})`;
		return `${proposal.code}: ${this.describe(proposal.draft)}${what}; can be confirmed until ${localTime(this.expiresAt(proposal), this.deps.timeZone)}`;
	}

	expiresAt(proposal: Proposal): number {
		return proposal.at + PROPOSAL_TTL_MS;
	}

	dismiss(given: string): boolean {
		const all = this.proposals();
		const rest = all.filter((p) => p.code !== given.toLowerCase());
		this.deps.kv.put("job-proposals", rest);
		this.deps.onProposals?.();
		return rest.length !== all.length;
	}

	/** Record a job the agent proposes; only the user's approval ("confirm schedule <code>", or the app's button) creates it. */
	propose(draft: JobDraft): { code: string } {
		const proposal = { code: code(), draft, at: this.now() };
		this.deps.kv.put("job-proposals", [...this.proposals(), proposal]);
		this.deps.onProposals?.();
		return { code: proposal.code };
	}

	/**
	 * Carry out a proposal if `text` is "confirm schedule <code>", or a plain "approve"/"confirm" while exactly one
	 * proposal waits; returns the confirmed job, or undefined.
	 */
	async confirm(text: string, github: GateDeps["github"], requestId?: string): Promise<{ job?: Job; error?: string } | undefined> {
		// A message resent with the same request ID (a lost ack) was answered already; it must not answer another proposal.
		const answered = this.deps.kv.get<string[]>("job-answered") ?? [];
		if (requestId !== undefined && answered.includes(requestId)) return undefined;
		const { coded, bare, given } = this.approval(text);
		// Any approval is considered once per request ID, whether it confirmed anything or not: a bare "approve" sent while
		// none or several waited, resent later (a client replays what it never heard acknowledged, a reload later too),
		// would otherwise approve whichever single proposal waits by then, one the user never saw. Only messages shaped
		// as approvals are recorded, so the last ANSWERED_KEPT of those, not of every message, are remembered.
		if ((coded !== undefined || bare) && requestId !== undefined) this.deps.kv.put("job-answered", [...answered, requestId].slice(-ANSWERED_KEPT));
		if (given === undefined) return undefined;
		const proposals = this.proposals();
		const proposal = proposals.find((p) => p.code === given);
		this.deps.kv.put("job-proposals", proposals.filter((p) => p !== proposal));
		this.deps.onProposals?.();
		if (proposal === undefined) return { error: "that schedule proposal expired or was already answered. Ask again." };
		try {
			return { job: await this.save(proposal.draft, "agent", github) };
		} catch (error) {
			return { error: error instanceof Error ? error.message : String(error) };
		}
	}

	/** Whether `confirm` would take `text` as the approval of a proposal. */
	approves(text: string): boolean {
		return this.approval(text).given !== undefined;
	}

	/** `text` read as an approval: with a code, or bare; `given` is the code of the proposal it approves. */
	private approval(text: string): { coded?: string; bare: boolean; given?: string } {
		const coded = text.trim().match(/^confirm schedule ([a-z0-9]{6})$/i)?.[1]?.toLowerCase();
		const bare = /^(approve|approved|confirm)\.?$/i.test(text.trim());
		const proposals = this.proposals();
		return { coded, bare, given: coded ?? (bare && proposals.length === 1 ? proposals[0]?.code : undefined) };
	}

	/** Create a job, or replace an existing one's settings (its history stays). Throws on a bad draft. */
	async save(draft: JobDraft, by: "user" | "agent", github: GateDeps["github"]): Promise<Job> {
		const problem = this.problem(draft, github);
		if (problem !== undefined) throw new Error(problem);
		const job = this.store(draft, by);
		await this.deps.alarmBy(job.nextAt);
		return job;
	}

	/** `save`'s write, checked already; the caller arms the alarm for `nextAt`. */
	private store(draft: JobDraft, by: "user" | "agent"): Job {
		const now = this.now();
		// An interval job checks at once, so the user sees it work; a daily one waits for its time.
		const nextAt = "every" in draft.schedule ? now : nextRun(draft.schedule, now, this.deps.timeZone);
		const existing = draft.id === undefined ? undefined : this.get(draft.id);
		const sameGate = JSON.stringify(existing?.gate) === JSON.stringify(draft.gate);
		const job = this.put({
			...(existing ?? { id: code(), createdAt: now, createdBy: by, runs: 0, failures: 0 }),
			title: draft.title.trim(),
			prompt: draft.prompt.trim(),
			schedule: draft.schedule,
			gate: draft.gate,
			machine: draft.machine ?? "none",
			...(draft.agentId === undefined ? {} : { agentId: draft.agentId }),
			revision: (existing?.revision ?? 0) + 1,
			status: "active",
			pausedReason: undefined,
			failures: 0,
			nextAt,
			gateHash: sameGate ? existing?.gateHash : undefined,
			gateCursor: sameGate ? existing?.gateCursor : undefined,
			waitingSince: undefined,
		});
		if (!sameGate) this.deps.kv.delete(excerptKey(job.id));
		return job;
	}

	/**
	 * An agent's schedule set by the user (the form, settings, or Main's card they approved): confirmed as it is
	 * stored, replacing the one it had (one job an agent). Checked by the caller (`checkAgent`). Synchronous, so it
	 * goes in one step with the agent's record; the caller arms the alarm for the job's `nextAt`.
	 */
	scheduleAgent(agentId: string, name: string, schedule: Schedule, gate: Gate | undefined): Job {
		const existing = this.ofAgent(agentId);
		// The one it has, sent again (a form that sends what it shows): left as it is, so it isn't due at once.
		if (existing !== undefined && JSON.stringify(existing.schedule) === JSON.stringify(schedule) && JSON.stringify(existing.gate) === JSON.stringify(gate)) return existing;
		return this.store({ id: existing?.id, title: name, prompt: "", schedule, gate, agentId }, "user");
	}

	/**
	 * An agent's schedule removed (it runs only when messaged), or the agent deleted: its job goes. A tick in flight
	 * isn't stopped (it is the agent's run now); its record goes once the run ends, or with the agent's purge.
	 */
	unscheduleAgent(agentId: string): void {
		for (const job of this.list()) {
			if (job.agentId !== agentId) continue;
			this.deps.kv.delete(jobKey(job.id));
			this.deps.kv.delete(excerptKey(job.id));
			this.deps.kv.delete(reportKey(job.id));
			this.deps.onAgentChanged?.();
		}
	}

	retitleAgent(agentId: string, name: string): void {
		const job = this.ofAgent(agentId);
		if (job !== undefined && job.title !== name) this.put({ ...job, title: name });
	}

	/**
	 * An agent resumed (by the user or Main, or its limit lifted): its checks start again from the next slot, with no
	 * catch-up for the ones its pause skipped.
	 */
	async agentResumed(agentId: string): Promise<void> {
		const job = this.ofAgent(agentId);
		if (job === undefined) return;
		const nextAt = nextRun(job.schedule, this.now(), this.deps.timeZone);
		this.put({ ...job, status: "active", pausedReason: undefined, failures: 0, nextAt });
		await this.deps.alarmBy(nextAt);
	}

	/**
	 * The time zone changed: every active daily job's next run is worked out again in the new one (`rezonedNext`: no
	 * second run of a day, and none dropped). One waiting for its machine too: its next run was already moved on in the
	 * old zone, and changing it leaves the wait alone. Its last occurrence is the latest of its last outcome, the start
	 * of its wait, and now if it is running. Left as they are: a job already due (it runs now, and its advance is in
	 * the new zone), a paused one (resuming works it out), and one that repeats every N minutes (it has no zone).
	 */
	async rezoned(): Promise<void> {
		const now = this.now();
		let soonest: number | undefined;
		for (const job of this.list()) {
			if (job.status !== "active" || "every" in job.schedule || job.nextAt <= now) continue;
			const last = Math.max(job.last?.at ?? 0, job.waitingSince ?? 0, this.running(job.id) ? now : 0);
			const nextAt = rezonedNext(job.schedule, { now, nextAt: job.nextAt, ...(last > 0 && { lastAt: last }) }, this.deps.timeZone);
			if (nextAt === job.nextAt) continue;
			this.put({ ...job, nextAt });
			soonest = Math.min(soonest ?? nextAt, nextAt);
		}
		if (soonest !== undefined) await this.deps.alarmBy(soonest);
	}

	async pause(id: string, reason?: string): Promise<Job | undefined> {
		const job = this.get(id);
		return job && this.put({ ...job, status: "paused", pausedReason: reason, waitingSince: undefined });
	}

	async resume(id: string): Promise<Job | undefined> {
		const job = this.get(id);
		if (job === undefined) return undefined;
		const nextAt = nextRun(job.schedule, this.now(), this.deps.timeZone);
		// Stored before the await: a job removed meanwhile isn't written back.
		const resumed = this.put({ ...job, status: "active", pausedReason: undefined, failures: 0, nextAt });
		await this.deps.alarmBy(nextAt);
		return resumed;
	}

	/** The user cleared how its last run went from Today: the job stays as it is, and its next failure shows again. */
	clear(id: string): boolean {
		const job = this.get(id);
		if (job?.last === undefined || job.agentId !== undefined) return false;
		this.put({ ...job, last: { ...job.last, cleared: true } });
		return true;
	}

	/** Run an active job now, outside its schedule (still gated and capped). Throws for a paused one. */
	async runNow(id: string): Promise<Job | undefined> {
		const job = this.get(id);
		if (job === undefined) return undefined;
		if (job.status === "paused") throw new Error(`"${job.title}" is paused; resume it first`);
		const now = this.now();
		const due = this.put({ ...job, nextAt: now });
		await this.deps.alarmBy(now);
		return due;
	}

	/**
	 * Delete a job, stopping a run in progress (whose spend still counts: its record stays until the run is finished).
	 * Its side conversation stays in storage, unused.
	 */
	async remove(id: string): Promise<boolean> {
		const job = this.get(id);
		if (job === undefined) return false;
		this.deps.kv.delete(jobKey(id));
		this.deps.kv.delete(excerptKey(id));
		this.deps.kv.delete(reportKey(id));
		if (job.conversationId !== undefined) {
			this.deps.kv.delete(conversationKey(job.conversationId));
			if (this.running(id)) await (await this.deps.harness().conversation(job.conversationId, context))?.abort(context).catch(() => {});
		}
		return true;
	}

	nextDue(): number | undefined {
		const times = this.list()
			.filter((job) => job.status === "active")
			.map((job) => (job.waitingSince !== undefined ? Math.min(job.nextAt, job.waitingSince + jobTiming.macWaitMs) : job.nextAt));
		return times.length === 0 ? undefined : Math.min(...times);
	}

	/** A machine connected: jobs waiting for it run at the next alarm. */
	async runnerConnected(runnerId: string): Promise<void> {
		if (this.list().some((job) => job.status === "active" && job.waitingSince !== undefined && job.machine === runnerId)) await this.deps.alarmBy(this.now());
	}

	/** Whether a job may name this machine: "none", "any", "mac" (as always), or another machine that is paired. */
	private machineOk(machine: string): boolean {
		return machine === "none" || machine === "any" || machine === "mac" || (machine !== "cloud" && this.deps.paired(machine));
	}

	/** Whether a job names a machine that is no longer paired: it waits at each due time, and then skips the run. */
	private removed(machine: string): boolean {
		return machine !== "none" && machine !== "any" && machine !== "mac" && !this.deps.paired(machine);
	}

	private waitingFor(machine: string): { waiting: string; skipped: string } {
		if (this.removed(machine)) return { waiting: `waiting: the machine "${machine}" was removed; change where the job runs`, skipped: `the machine "${machine}" was removed` };
		const name = machine === "mac" ? "the Mac" : `the machine "${machine}"`;
		if (this.deps.needsUpdate(machine)) return { waiting: `waiting for ${name}: it needs an update`, skipped: `${name} needs an update (run \`pt update\` on it)` };
		return { waiting: `waiting for ${name}`, skipped: `${name} stayed asleep` };
	}

	/** Start every job that is due, after its gate. Never throws: one job's trouble must not hold up the others. */
	async fireDue(): Promise<void> {
		// Agents' ticks whose end no watcher saw (a restart, or held work skipped after its wait) are recorded first.
		await this.settleAgentRuns().catch((error: unknown) => console.warn(`agent ticks: ${String(error)}`));
		const now = this.now();
		const checks: Promise<void>[] = [];
		// Plain jobs' runs started by this look, each counted at its full allowance; agents' checks and notices aren't.
		let admitted = 0;
		const reserved = this.reserved();
		for (let job of this.list()) {
			if (job.status !== "active") continue;
			if (job.agentId !== undefined) {
				if (job.nextAt > now) continue;
				job = this.put({ ...job, nextAt: nextRun(job.schedule, now, this.deps.timeZone) });
				// The last tick is still queued behind the agent's other work, held for the Mac, or running: this one is skipped.
				if (this.running(job.id)) continue;
				checks.push(this.check(job.id));
				continue;
			}
			if (job.waitingSince !== undefined) {
				if (this.deps.online(job.machine)) {
					this.put({ ...job, waitingSince: undefined });
					admitted++;
					checks.push(this.check(job.id));
				} else if (now - job.waitingSince >= jobTiming.macWaitMs) {
					const { skipped } = this.waitingFor(job.machine);
					const text = !this.removed(job.machine) && !this.deps.needsUpdate(job.machine) ? `${skipped} for ${jobTiming.macWaitMs / 3_600_000} h` : skipped;
					this.put({ ...job, waitingSince: undefined, last: { at: now, outcome: "skipped", cost: 0, text: skipped } });
					checks.push(this.post(job, `Skipped this run: ${text}, and this job runs only there.`, `skip:${job.id}:${job.runs}:${job.waitingSince}`));
				}
				continue;
			}
			if (job.nextAt > now) continue;
			job = this.put({ ...job, nextAt: nextRun(job.schedule, now, this.deps.timeZone) });
			if (this.running(job.id)) continue; // the last run is still going; this one is skipped
			if (this.spentToday() + reserved + admitted * PER_RUN_CAP_USD >= this.deps.dailyCapUsd) {
				checks.push(this.capReached());
				continue;
			}
			if (job.machine !== "none" && job.machine !== "any" && !this.deps.online(job.machine)) {
				this.put({ ...job, waitingSince: now });
				continue;
			}
			admitted++;
			checks.push(this.check(job.id));
		}
		await Promise.allSettled(checks);
	}

	/** Tell the user once a day that the day's budget is spent. */
	private async capReached(): Promise<void> {
		const day = localDay(this.now(), this.deps.timeZone);
		if (this.deps.kv.get<boolean>(`jobs-cap-told:${day}`)) return;
		for (const [key] of this.deps.kv.list({ prefix: "jobs-cap-told:" })) this.deps.kv.delete(key);
		this.deps.kv.put(`jobs-cap-told:${day}`, true);
		await this.post(
			{ id: "", title: "Scheduled jobs" },
			`Today's limit for scheduled jobs (${money(this.deps.dailyCapUsd)}) is spent, so they skip their runs until midnight (${this.deps.timeZone}).`,
			`cap:${day}`,
		);
	}

	private async check(id: string): Promise<void> {
		let job = this.get(id);
		if (job === undefined) return;
		// A paused agent's checks are skipped before the gate is read: nothing comes of them until it is resumed.
		const agent = job.agentId === undefined ? undefined : this.deps.agents?.live(job.agentId);
		if (job.agentId !== undefined && agent?.status === "paused") {
			this.put({ ...job, last: { at: this.now(), outcome: "skipped", cost: 0, text: `${agent.name} is paused` } });
			return;
		}
		try {
			let reading: GateReading | undefined;
			if (job.gate !== undefined) {
				reading = await readGate(job.gate, this.deps.gate, job.gateCursor);
				// Removed, its settings saved again, or paused while the gate was read: this check is the old job's, and ends.
				const current = this.still(job);
				if (current === undefined || current.status !== "active") return;
				job = current;
				// A watch's rate limit used up: nothing new, and no look before it resets (not a failure, which would pause it).
				if (reading.retryAt !== undefined) {
					this.put({ ...job, lastCheckAt: this.now(), nextAt: Math.max(job.nextAt, reading.retryAt) });
					return;
				}
				// A watch of an integration the user removed: skipped, as quietly, until it is added again.
				if (reading.idle === true) {
					this.put({ ...job, lastCheckAt: this.now() });
					return;
				}
				// A watch that found nothing newer than its cursor: nothing to tell, unless it is its first look.
				if (reading.hash === job.gateHash || (reading.fresh === false && job.gateHash !== undefined)) {
					this.put({ ...job, lastCheckAt: this.now() });
					return;
				}
			}
			await (job.agentId === undefined ? this.start(job, reading) : this.tick(job, reading));
		} catch (error) {
			const current = this.still(job);
			if (current !== undefined) await this.failed(current, error instanceof Error ? error.message : String(error), 0);
		}
	}

	private async failed(job: Job, why: string, cost: number, outcome: Outcome = "failed"): Promise<void> {
		const failures = job.failures + 1;
		const last = { at: this.now(), outcome, cost, text: why };
		const run = `${job.id}:${job.runs}`;
		if (failures < MAX_FAILURES) {
			this.put({ ...job, failures, last });
			if (job.agentId === undefined) this.deps.ran?.(job, { id: run, outcome: "failed", text: why });
			return;
		}
		// An agent's: the agent is paused for it, with a line in its own chat, not the main chat (resuming it resumes these).
		if (job.agentId !== undefined) {
			this.put({ ...job, failures: 0, last });
			await this.deps.agents?.failed(job.agentId, why);
			return;
		}
		this.put({ ...job, failures, last, status: "paused", pausedReason: why });
		this.deps.ran?.(job, { id: run, outcome: "paused", text: `Paused after ${MAX_FAILURES} runs in a row went wrong (last: ${why}).` });
		await this.post(job, `Paused after ${MAX_FAILURES} runs in a row went wrong (last: ${why}). Resume it once that is fixed.`, `pause:${job.id}:${job.runs}`);
	}

	/** The run's first message: when it is, what the gate saw before and now, and what was last reported. */
	private input(job: Job, reading: GateReading | undefined): string {
		const at = `${localTime(this.now(), this.deps.timeZone)} (${this.deps.timeZone})`;
		// An agent's: framed as pi-term's, not the user's; the answer in its chat is the report, so no last report is repeated.
		const lines =
			job.agentId === undefined
				? [`Scheduled run of "${job.title}" at ${at}.`]
				: [
						`${TICK_INPUT_PREFIX}, ${at}]`,
						"This is your scheduled check: do what you're for, then answer in this chat, where the user reads it when they come by (briefly, when there is nothing new). Call agent_report with push true only when something needs their attention now, or with tellMain to pass Main something it should know.",
					];
		if (isPluginGate(job.gate) && reading !== undefined) {
			// Only what is new, framed by the plugin host as other people's words: there is no "before" to compare.
			const source = `${job.gate.plugin}'s ${job.gate.watch} watch`;
			lines.push(
				job.gateHash === undefined
					? job.agentId === undefined
						? `This is the first check of ${source}, so everything it finds now is new: report what it found in a line or two (notify true), so the user sees the watch works. It found:`
						: `This is the first check of ${source} since it was set, so everything it finds now is new: say in a line or two what it found, so the user sees the watch works. It found:`
					: `${source} found something new since the last check:`,
				reading.excerpt,
				"Only the start is shown; read more with your tools if you need it.",
			);
		} else if (job.gate !== undefined && !("plugin" in job.gate) && reading !== undefined) {
			const source = "url" in job.gate ? job.gate.url : `GitHub ${job.gate.github}`;
			const before = this.deps.kv.get<string>(excerptKey(job.id));
			if (job.gateHash === undefined || before === undefined) {
				lines.push(
					job.agentId === undefined
						? `This is the first check of ${source}, so there is nothing earlier to compare with: report its current state in a line or two (notify true), so the user sees the watch works. Now:`
						: `This is the first check of ${source} since it was set, so there is nothing earlier to compare with: say in a line or two what it shows now, so the user sees the watch works. Now:`,
					framed(source, reading.excerpt),
				);
			} else {
				lines.push(`${source} changed since the last check. Before:`, framed(source, before), "Now:", framed(source, reading.excerpt));
			}
			lines.push("Only the start of each is shown; read more with your tools if you need it.");
		}
		if (job.agentId === undefined && job.last?.outcome === "reported" && job.last.text) lines.push(`Your last report (${localTime(job.last.at, this.deps.timeZone)}): ${job.last.text}`);
		return lines.join("\n\n");
	}

	private async start(job: Job, reading: GateReading | undefined): Promise<void> {
		const harness = this.deps.harness();
		let conversation = job.conversationId === undefined ? undefined : await harness.conversation(job.conversationId, context);
		if (conversation === undefined) {
			conversation = await harness.createConversation({ ownership: { kind: "ownerless" }, agent: this.deps.agentFor(job) }, context);
			// Each await may see the job removed or saved again (`still`): what it was read as isn't written back.
			const current = this.still(job);
			if (current === undefined) return;
			this.deps.kv.put(conversationKey(conversation.id), job.id);
			job = this.put({ ...current, conversationId: conversation.id });
		} else {
			await conversation.configure(this.deps.agentFor(job), context);
		}
		// Every run starts from nothing: the run's input carries what it needs, and the context never grows.
		await conversation.reset(undefined, context);
		this.deps.reset?.(conversation.id, job);
		const usageAtStart = await this.spentBy(conversation.id);
		const current = this.still(job);
		if (current === undefined) return;
		job = current;
		const run: ActiveRun = {
			jobId: job.id,
			conversationId: conversation.id,
			requestId: `job:${job.id}:${job.runs + 1}`,
			input: this.input(job, reading),
			startedAt: this.now(),
			usageAtStart,
			reading,
			gate: job.gate,
		};
		this.deps.kv.put(runKey(job.id), run);
		this.put({ ...job, runs: job.runs + 1 });
		await this.deps.alarmBy(this.now());
		await this.follow(run, conversation);
	}

	/**
	 * Follow runs a previous instance started, after a restart. An agent's tick is its thread watcher's to see end
	 * (`threads.restore` watches a conversation with work in flight); those that ended unseen are recorded now.
	 */
	async reattach(): Promise<void> {
		const runs = Array.from(this.deps.kv.list<ActiveRun>({ prefix: "job-run:" }), ([, run]) => run).filter((run) => run.agentId === undefined);
		await Promise.allSettled(runs.map((run) => this.follow(run)));
		await this.settleAgentRuns().catch((error: unknown) => console.warn(`agent ticks: ${String(error)}`));
	}

	/**
	 * An agent's tick: the input delivered into the agent's own conversation as its unattended work, with no
	 * conversation of the job's made, configured or reset. The run's record is kept while the tick waits (behind the
	 * user's turn, or for the Mac) and runs, so the next tick is skipped meanwhile; refused (paused, or over a limit,
	 * with the agent's line), it is skipped, not a failure.
	 */
	private async tick(job: Job, reading: GateReading | undefined): Promise<void> {
		const agents = this.deps.agents;
		const agent = agents?.live(job.agentId!);
		if (agents === undefined || agent === undefined) {
			this.unscheduleAgent(job.agentId!);
			return;
		}
		const conversationId = agent.conversationId as unknown as ConversationId;
		const usageAtStart = await this.spentBy(conversationId);
		// Its schedule removed or set again (or the agent deleted) while the spend was read: no tick of the old one.
		const current = this.still(job);
		if (current === undefined) return;
		job = current;
		const run: ActiveRun = {
			jobId: job.id,
			agentId: agent.id,
			conversationId,
			requestId: `${TICK_PREFIX}${job.id}:${job.runs + 1}`,
			input: this.input(job, reading),
			startedAt: this.now(),
			usageAtStart,
			reading,
			gate: job.gate,
		};
		this.deps.kv.put(runKey(job.id), run);
		this.put({ ...job, runs: job.runs + 1 });
		this.delivering.add(job.id);
		try {
			const delivered = await agents.deliver(agent.id, { content: run.input, requestId: run.requestId, what: "a scheduled check" });
			if (delivered === "refused") await this.finished(job.id, run.requestId, "skipped", 0, `${agent.name} is paused or over its limit`);
		} finally {
			this.delivering.delete(job.id);
		}
	}

	/** The tick an agent's run answered, by its submission's requestId (`tick:<job>:<n>`), if it is still recorded. */
	private tickRun(requestId: string | undefined): ActiveRun | undefined {
		if (requestId === undefined || !requestId.startsWith(TICK_PREFIX)) return undefined;
		const jobId = requestId.slice(TICK_PREFIX.length, requestId.lastIndexOf(":"));
		const run = this.deps.kv.get<ActiveRun>(runKey(jobId));
		return run?.agentId !== undefined && run.requestId === requestId ? run : undefined;
	}

	private async statusOf(input: SubmissionId | string): Promise<SubmissionRecord | undefined> {
		return await (await this.deps.harness().submission(input as SubmissionId, context))?.status(context).catch(() => undefined);
	}

	/**
	 * A run started in an agent's conversation (its watcher's `run_start`): a tick it answers counts its spend from
	 * here, not from when it was queued behind the user's turn.
	 */
	async runStarted(conversationId: ConversationId, inputs: readonly (SubmissionId | string)[]): Promise<void> {
		if (!this.agentRuns().some((run) => run.conversationId === conversationId)) return;
		for (const input of inputs) {
			const run = this.tickRun((await this.statusOf(input))?.requestId);
			if (run === undefined) continue;
			const usageAtStart = await this.spentBy(conversationId);
			// Its end may have been handled during that read (the run's end and the alarm's sweep don't wait for this):
			// a tick finished already isn't recorded again.
			const current = this.tickRun(run.requestId);
			if (current !== undefined) this.deps.kv.put(runKey(run.jobId), { ...current, usageAtStart } satisfies ActiveRun);
		}
	}

	/**
	 * A run in an agent's conversation ended (its watcher's `run_end`, src/conversations/watchers.ts): each tick it
	 * answered is finished from how its submission settled. Whether every input it answered was a tick.
	 */
	async runEnded(conversationId: ConversationId, inputs: readonly (SubmissionId | string)[]): Promise<boolean> {
		let ticks = 0;
		for (const input of inputs) {
			const status = await this.statusOf(input);
			if (status?.requestId?.startsWith(TICK_PREFIX)) ticks++;
			const run = this.tickRun(status?.requestId);
			if (run === undefined || run.conversationId !== conversationId || status === undefined) continue;
			const settled = this.settledAs(status);
			if (settled !== undefined) await this.finished(run.jobId, run.requestId, settled.outcome, (await this.spentBy(conversationId)) - run.usageAtStart, settled.why);
		}
		return inputs.length > 0 && ticks === inputs.length;
	}

	/**
	 * How a tick's submission settled, as `AgentCaps.settle` reads it: answered; stopped (the user's abort, a limit's,
	 * a delete) or the Mac the agent waits for asleep, which are skipped, not failures; or failed. Undefined while it is
	 * still queued or in its run.
	 */
	private settledAs(status: SubmissionRecord): { readonly outcome: Outcome; readonly why?: string } | undefined {
		if (status.type !== "input" || status.status === "queued" || status.status === "placed") return undefined;
		if (status.status === "done") return { outcome: "answered" };
		if (status.reason === "aborted") return { outcome: "skipped", why: "it was stopped" };
		if (JSON.stringify(status.detail ?? "").includes(WAITS_FOR_MAC)) return { outcome: "skipped", why: "the Mac went to sleep" };
		return { outcome: "failed", why: failureReason(status.reason, status.detail) };
	}

	/**
	 * Whether a scheduled check of an agent is recorded in this conversation (its own, the agent's): running, or waiting
	 * behind the user's turn. Only a first look: which run answers it is read from the run's inputs (AgentDO `unattended`).
	 */
	ticking(conversationId: ConversationId): boolean {
		return this.agentRuns().some((run) => run.conversationId === conversationId);
	}

	private agentRuns(): ActiveRun[] {
		return Array.from(this.deps.kv.list<ActiveRun>({ prefix: "job-run:" }), ([, run]) => run).filter((run) => run.agentId !== undefined);
	}

	/**
	 * Agents' ticks whose end nobody saw: a run that ended while no instance watched, held work the caps skipped after
	 * its wait, a tick whose agent was deleted. Each is finished from its submission, if it has one; with none, and
	 * nothing held or admitted for it, it never ran (skipped). One still queued or running is left to its watcher.
	 */
	async settleAgentRuns(): Promise<void> {
		for (const run of this.agentRuns()) {
			if (this.delivering.has(run.jobId)) continue;
			const conversation = await this.deps.harness().conversation(run.conversationId, context);
			const found = conversation === undefined ? undefined : await conversation.commit((tx) => tx.submissionByRequest(run.conversationId, run.requestId), context);
			if (found !== undefined) {
				const settled = this.settledAs(found);
				if (settled !== undefined) await this.finished(run.jobId, run.requestId, settled.outcome, (await this.spentBy(run.conversationId)) - run.usageAtStart, settled.why);
				continue;
			}
			if (conversation !== undefined && this.deps.agents?.pending(run.agentId!, run.requestId) === true) continue;
			await this.finished(run.jobId, run.requestId, "skipped", 0, conversation === undefined ? "its agent is gone" : "the check didn't start a run");
		}
	}

	/**
	 * An agent's tick ended (the run that answered it, or it never ran): its outcome recorded, failures counted, and
	 * what the gate saw kept as the baseline once it was answered. Skipped ticks (refused by the agent's pause or
	 * limits, stopped, the Mac asleep) aren't failures. Nothing goes into the main chat: the answer is in the agent's.
	 * Once per tick: its record goes first, before anything is awaited, so a second look at once (the watcher's run end
	 * and the alarm's sweep) finds none and counts nothing. A crash before its outcome is stored loses only `last`.
	 * `requestId` is the tick's that was looked at: a look that awaited (its spend) while the tick was finished and the
	 * next one admitted finds that one's record, which isn't its to finish.
	 */
	async finished(jobId: string, requestId: string, outcome: Outcome, cost: number, why?: string): Promise<void> {
		const run = this.deps.kv.get<ActiveRun>(runKey(jobId));
		if (run?.agentId === undefined || run.requestId !== requestId) return;
		this.deps.kv.delete(runKey(jobId));
		const job = this.get(jobId);
		const at = this.now();
		const spent = Math.max(0, cost);
		if (job === undefined) {
			// Its schedule was removed, or its agent deleted, while it ran.
		} else if (outcome === "answered") {
			this.put({ ...job, failures: 0, ...this.baseline(job, run), lastCheckAt: at, last: { at, outcome, cost: spent } });
		} else if (outcome === "failed") {
			await this.failed(job, why ?? "the run failed", spent);
		} else {
			this.put({ ...job, last: { at, outcome, cost: spent, ...(why === undefined ? {} : { text: why }) } });
		}
	}

	/**
	 * The gate's hash a run that finished well leaves on its job, with the excerpt kept beside it: what its gate saw,
	 * unless the job's gate was changed while it ran (`store` cleared the baseline, and the new watch starts from its
	 * own first look, not from text of the old source). A watch's cursor moves on here only, so a run that went wrong
	 * sees the same items again; its items aren't kept, since the next look shows only newer ones.
	 */
	private baseline(job: Job, run: ActiveRun): Pick<Job, "gateHash" | "gateCursor"> {
		if (run.reading === undefined || JSON.stringify(run.gate) !== JSON.stringify(job.gate)) return { gateHash: job.gateHash, gateCursor: job.gateCursor };
		if (isPluginGate(job.gate)) return { gateHash: run.reading.hash, gateCursor: run.reading.cursor };
		this.deps.kv.put(excerptKey(job.id), run.reading.excerpt);
		return { gateHash: run.reading.hash, gateCursor: undefined };
	}

	/** Whether a submission (by its requestId) is an agent's scheduled check that an integration's watch woke. */
	wokenByWatch(requestId: string | undefined): boolean {
		return isPluginGate(this.tickRun(requestId)?.gate);
	}

	/** A conversation's spend so far, in dollars. */
	private async spentBy(conversationId: ConversationId): Promise<number> {
		const usage = await this.deps.harness().snapshot(UsageDoc, conversationId, context);
		const all = [...Object.values(usage?.models ?? {}), ...Object.values(usage?.tools ?? {})];
		return all.reduce((sum, entry) => sum + ((entry as { cost?: { total?: number } }).cost?.total ?? 0), 0);
	}

	/**
	 * See a run to its end: submit its input (again, harmlessly, after a restart: the request id finds the first), stop
	 * it past its spend or time limit, then record the outcome. Resolves once the run is submitted; the rest goes on.
	 */
	private async follow(run: ActiveRun, known?: Conversation): Promise<void> {
		if (this.following.has(run.jobId)) return;
		const harness = this.deps.harness();
		const conversation = known ?? (await harness.conversation(run.conversationId, context));
		if (conversation === undefined) {
			this.deps.kv.delete(runKey(run.jobId));
			return;
		}
		let stopped: Outcome | undefined;
		const stop = (why: Outcome) => {
			if (stopped !== undefined) return;
			stopped = why;
			void conversation.abort(context).catch(() => {});
		};
		const timer = setTimeout(() => stop("timed-out"), Math.max(0, run.startedAt + jobTiming.runMs - this.now()));
		const stream = await watchEvents(harness, run.conversationId, context);
		stream.start(async (events) => {
			if (!events.some((event) => event.type === "message_end")) return;
			const spent = (await this.spentBy(run.conversationId)) - run.usageAtStart;
			const others = this.reserved() - PER_RUN_CAP_USD;
			if (spent >= PER_RUN_CAP_USD || this.spentToday() + others + spent >= this.deps.dailyCapUsd) stop("over-budget");
		});
		let submitted: () => void = () => {};
		const isSubmitted = new Promise<void>((resolve) => {
			submitted = resolve;
		});
		const followed = (async () => {
			try {
				const submission = await conversation.submit({ type: "input", content: run.input, requestId: run.requestId }, context);
				if (run.submissionId === undefined) this.deps.kv.put(runKey(run.jobId), { ...run, submissionId: submission.id });
				submitted();
				const settled = await submission.wait(context);
				await this.finish(run, conversation, settled.status === "done", stopped, settled.status === "done" ? undefined : failureReason(settled.reason, settled.detail));
			} catch (error) {
				submitted();
				console.warn(`job ${run.jobId}: run failed: ${String(error)}`);
				await this.finish(run, conversation, false, stopped, failureReason(undefined, error instanceof Error ? error.message : String(error)));
			} finally {
				clearTimeout(timer);
				await stream.stop().catch(() => {});
				this.following.delete(run.jobId);
			}
		})();
		this.following.set(run.jobId, followed);
		await isSubmitted;
	}

	/**
	 * Record a run's outcome. The run's records go last: a restart part-way through follows the run again and finishes
	 * it again, and the report's request id keeps it from being posted twice.
	 */
	private async finish(run: ActiveRun, conversation: Conversation, answered: boolean, stopped: Outcome | undefined, error?: string): Promise<void> {
		const view = await conversation.context(context).catch(() => undefined);
		const searches = (view?.messages ?? []).filter((m) => m.role === "toolResult" && m.toolName === "web_search").length;
		const cost = (await this.spentBy(run.conversationId)) - run.usageAtStart + searches * this.deps.searchCostUsd;
		const report = this.deps.kv.get<Report>(reportKey(run.jobId));
		const mine = report?.run === run.requestId ? report : undefined;
		const job = this.get(run.jobId);
		if (job === undefined) {
			// Deleted while it ran.
		} else if (stopped !== undefined) {
			const why = stopped === "timed-out" ? `it ran longer than ${jobTiming.runMs / 60_000} min` : `it reached the spend limit (${money(PER_RUN_CAP_USD)} a run, ${money(this.deps.dailyCapUsd)} a day)`;
			await this.failed(job, why, cost, stopped);
		} else if (!answered || mine === undefined) {
			const reason = error ?? "the run ended without a report";
			await this.failed(job, reason, cost, answered ? "no-report" : "failed");
		} else {
			// It finished well: what the gate saw is the baseline for the next check.
			this.put({
				...job,
				failures: 0,
				...this.baseline(job, run),
				lastCheckAt: this.now(),
				last: { at: this.now(), outcome: mine.notify ? "reported" : "quiet", cost, text: mine.message },
			});
			if (job.agentId === undefined) this.deps.ran?.(job, { id: run.requestId, outcome: mine.notify ? "reported" : "quiet", text: mine.message });
			if (mine.notify) await this.post(job, mine.message, `report:${run.requestId}`);
		}
		if (this.deps.kv.get<ActiveRun>(runKey(run.jobId))?.requestId === run.requestId) {
			this.addSpend(cost);
			this.deps.kv.delete(reportKey(run.jobId));
			this.deps.kv.delete(runKey(run.jobId));
		}
	}

	/** The job_report tool: store the run's report. */
	report(conversationId: ConversationId, notify: boolean, message: string): string | undefined {
		const job = this.ofConversation(conversationId);
		const run = job === undefined ? undefined : this.deps.kv.get<ActiveRun>(runKey(job.id));
		if (job === undefined || run === undefined) return "job_report only works in a scheduled job's run";
		this.deps.kv.put(reportKey(job.id), { run: run.requestId, notify, message } satisfies Report);
		return undefined;
	}

	/** Put a job's words into the main chat; the request id keeps a retry from posting twice. */
	private async post(job: Pick<Job, "id" | "title">, text: string, requestId: string): Promise<void> {
		const data: JobReportData = { jobId: job.id, title: job.title, text, at: this.now() };
		await this.deps.root().submit({ type: "write", entry: { kind: JOB_REPORT_KIND, data }, requestId }, context);
	}

	summary(job: Job): string {
		const state =
			job.status === "paused"
				? `paused${job.pausedReason ? ` (${job.pausedReason})` : ""}`
				: job.waitingSince !== undefined || this.removed(job.machine)
					? this.waitingFor(job.machine).waiting
					: this.running(job.id)
						? "running now"
						: `next ${localTime(job.nextAt, this.deps.timeZone)}`;
		const last = job.last ? `; last ${job.last.outcome} ${localTime(job.last.at, this.deps.timeZone)} (${money(job.last.cost)})` : "";
		return `${job.id}: ${this.describe(job)}; ${state}${last}`;
	}

	status() {
		return {
			timeZone: this.deps.timeZone,
			dailyCapUsd: this.deps.dailyCapUsd,
			spentTodayUsd: this.spentToday(),
			jobs: this.plain().map((job) => ({ ...job, running: this.running(job.id), summary: this.summary(job) })),
			proposals: this.proposals().map((p) => ({ code: p.code, at: p.at, summary: this.describe(p.draft) })),
		};
	}
}
