import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { type AgentChange, type Conversation, type ConversationId, type Harness, UsageDoc, watchEvents } from "@earendil-works/pi-durable";
import { framed } from "../web/extension.ts";
import { describeGate, type Gate, type GateDeps, type GateReading, gateProblem, readGate } from "./gate.ts";
import { describeSchedule, localDay, localTime, nextRun, type Schedule, scheduleProblem } from "./schedule.ts";

/**
 * Scheduled jobs: prompts that run on their own on a schedule, each in its own side conversation (never the main
 * chat, whose memory view would make every run expensive), on a cheap model. A gate in front (src/jobs/gate.ts) skips
 * the model when nothing changed. The run ends with a `job_report`; only a report that asks to notify reaches the main
 * chat, as a `pt.job-report` entry. Spend is capped per run and per day.
 */

const context = BACKGROUND_CONTEXT;

/**
 * Where a job's tools may run: none (web and GitHub only), any machine (the user's computer, or the cloud machine while
 * it sleeps), or only the machine with this runner id ("mac" among them).
 */
export type Machine = "none" | "any" | (string & {});

export type Outcome = "reported" | "quiet" | "no-report" | "failed" | "over-budget" | "timed-out" | "skipped";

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
	readonly lastCheckAt?: number;
	readonly last?: { readonly at: number; readonly outcome: Outcome; readonly cost: number; readonly text?: string };
	/** A job for one machine that came due while it was asleep: it runs when the machine connects, or is skipped after macWaitMs. */
	readonly waitingSince?: number;
};

/** What the user or the agent asks for; `id` replaces an existing job's settings. */
export type JobDraft = {
	readonly id?: string;
	readonly title: string;
	readonly prompt: string;
	readonly schedule: Schedule;
	readonly gate?: Gate;
	readonly machine?: Machine;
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
};

type Report = { readonly run: string; readonly notify: boolean; readonly message: string };

type Proposal = { readonly code: string; readonly draft: JobDraft; readonly at: number };

/** The entry kind of a report in the main chat; memory reads it as pi-term's own words (src/memory/log.ts). */
export const JOB_REPORT_KIND = "pt.job-report";
export type JobReportData = { readonly jobId: string; readonly title: string; readonly text: string; readonly at: number };

export const MAX_JOBS = 20;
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
	/** The agent a job's conversation runs with: model and extensions for its machine. */
	readonly agentFor: (job: Job) => AgentChange;
	/** Whether the machine with this runner id is connected. */
	readonly online: (runnerId: string) => boolean;
	/** Whether a machine with this runner id is paired: a job for a removed one waits, saying why. */
	readonly paired: (runnerId: string) => boolean;
	readonly gate: GateDeps;
	readonly timeZone: string;
	readonly dailyCapUsd: number;
	/** What one web search costs (Brave bills per request), added to a run's spend. */
	readonly searchCostUsd: number;
	/** Make the object's alarm fire by `at`. */
	readonly alarmBy: (at: number) => Promise<void>;
	/** Called when the proposals waiting for the user change, so the app can redraw its Approve buttons. */
	readonly onProposals?: () => void;
	readonly now?: () => number;
};

const jobKey = (id: string) => `job:${id}`;
const runKey = (id: string) => `job-run:${id}`;
const reportKey = (id: string) => `job-report:${id}`;
const excerptKey = (id: string) => `job-excerpt:${id}`;
const conversationKey = (id: ConversationId) => `job-conversation:${id}`;
const spendKey = (day: string) => `jobs-spend:${day}`;

function code(): string {
	return [...crypto.getRandomValues(new Uint8Array(6))].map((b) => CODE_ALPHABET[b % CODE_ALPHABET.length]).join("");
}

function money(usd: number): string {
	return `$${usd < 0.01 ? usd.toFixed(4) : usd.toFixed(2)}`;
}

export class Jobs {
	/** Runs this instance is following, by job id, each until its outcome is recorded. */
	private readonly following = new Map<string, Promise<void>>();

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

	private put(job: Job): Job {
		this.deps.kv.put(jobKey(job.id), job);
		return job;
	}

	/** The job a side conversation runs, if it is one. */
	ofConversation(conversationId: ConversationId): Job | undefined {
		const id = this.deps.kv.get<string>(conversationKey(conversationId));
		return id === undefined ? undefined : this.get(id);
	}

	running(id: string): boolean {
		return this.deps.kv.get<ActiveRun>(runKey(id)) !== undefined;
	}

	/** Runs in progress, each counted at its full allowance until it finishes, so jobs due together can't pass the cap. */
	private reserved(): number {
		return Array.from(this.deps.kv.list({ prefix: "job-run:" })).length * PER_RUN_CAP_USD;
	}

	/** Whether a run is still being followed here: the object must stay awake until its outcome is recorded. */
	get busy(): boolean {
		return this.following.size > 0;
	}

	/** Resolves once every run followed now has its outcome recorded. */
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

	/** Why a draft is refused, or undefined. */
	problem(draft: JobDraft, github: GateDeps["github"]): string | undefined {
		if (typeof draft.title !== "string" || draft.title.trim() === "" || draft.title.length > 80) return "title must be 1-80 characters";
		if (typeof draft.prompt !== "string" || draft.prompt.trim() === "" || draft.prompt.length > 4000) return "prompt must be 1-4000 characters";
		if (draft.machine !== undefined && !this.machineOk(draft.machine)) return 'machine must be "none", "any", or the id of a paired machine (such as "mac")';
		if (draft.gate !== undefined) {
			const problem = gateProblem(draft.gate, github());
			if (problem !== undefined) return problem;
		}
		const problem = scheduleProblem(draft.schedule, draft.gate !== undefined);
		if (problem !== undefined) return problem;
		if (draft.id !== undefined && this.get(draft.id) === undefined) return `there is no job ${draft.id}`;
		if (draft.id === undefined && this.list().length >= MAX_JOBS) return `there are already ${MAX_JOBS} jobs; delete one first`;
		return undefined;
	}

	describe(draft: JobDraft | Job): string {
		const machine = draft.machine ?? "none";
		const where =
			machine === "none"
				? "web and GitHub only"
				: machine === "any"
					? "may use the Mac's or the cloud machine's files and shell"
					: machine === "mac"
						? "may use the Mac's files and shell"
						: `may use the files and shell of the machine "${machine}"`;
		return `"${draft.title}", ${describeSchedule(draft.schedule)}, ${describeGate(draft.gate)}; ${where}`;
	}

	/** The proposals still waiting for the user, oldest first. */
	proposals(): Proposal[] {
		return (this.deps.kv.get<Proposal[]>("job-proposals") ?? []).filter((p) => this.now() - p.at < PROPOSAL_TTL_MS);
	}

	/** When a proposal stops being accepted. */
	expiresAt(proposal: Proposal): number {
		return proposal.at + PROPOSAL_TTL_MS;
	}

	/** Drop a waiting proposal; false when there is none with that code. */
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
		const trimmed = text.trim();
		// A message resent with the same request ID (a lost ack) was answered already; it must not answer another proposal.
		const answered = this.deps.kv.get<string[]>("job-answered") ?? [];
		if (requestId !== undefined && answered.includes(requestId)) return undefined;
		const proposals = this.proposals();
		let given = trimmed.match(/^confirm schedule ([a-z0-9]{6})$/i)?.[1]?.toLowerCase();
		if (given === undefined && /^(approve|approved|confirm)\.?$/i.test(trimmed) && proposals.length === 1) given = proposals[0]?.code;
		if (given === undefined) return undefined;
		if (requestId !== undefined) this.deps.kv.put("job-answered", [...answered, requestId].slice(-ANSWERED_KEPT));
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

	/** Create a job, or replace an existing one's settings (its history stays). Throws on a bad draft. */
	async save(draft: JobDraft, by: "user" | "agent", github: GateDeps["github"]): Promise<Job> {
		const problem = this.problem(draft, github);
		if (problem !== undefined) throw new Error(problem);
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
			status: "active",
			pausedReason: undefined,
			failures: 0,
			nextAt,
			gateHash: sameGate ? existing?.gateHash : undefined,
			waitingSince: undefined,
		});
		if (!sameGate) this.deps.kv.delete(excerptKey(job.id));
		await this.deps.alarmBy(nextAt);
		return job;
	}

	async pause(id: string, reason?: string): Promise<Job | undefined> {
		const job = this.get(id);
		return job && this.put({ ...job, status: "paused", pausedReason: reason, waitingSince: undefined });
	}

	async resume(id: string): Promise<Job | undefined> {
		const job = this.get(id);
		if (job === undefined) return undefined;
		const nextAt = nextRun(job.schedule, this.now(), this.deps.timeZone);
		await this.deps.alarmBy(nextAt);
		return this.put({ ...job, status: "active", pausedReason: undefined, failures: 0, nextAt });
	}

	/** Run an active job now, outside its schedule (still gated and capped). Throws for a paused one. */
	async runNow(id: string): Promise<Job | undefined> {
		const job = this.get(id);
		if (job === undefined) return undefined;
		if (job.status === "paused") throw new Error(`"${job.title}" is paused; resume it first`);
		const now = this.now();
		await this.deps.alarmBy(now);
		return this.put({ ...job, nextAt: now });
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

	/** When the alarm must fire next for jobs, if ever. */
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

	/** Why a job for one machine is waiting, for its summary and its skip notice. */
	private waitingFor(machine: string): { waiting: string; skipped: string } {
		if (machine === "mac") return { waiting: "waiting for the Mac", skipped: "the Mac stayed asleep" };
		if (this.removed(machine)) return { waiting: `waiting: the machine "${machine}" was removed; change the job's machine`, skipped: `the machine "${machine}" was removed` };
		return { waiting: `waiting for the machine "${machine}"`, skipped: `the machine "${machine}" stayed asleep` };
	}

	/** Start every job that is due, after its gate. Never throws: one job's trouble must not hold up the others. */
	async fireDue(): Promise<void> {
		const now = this.now();
		const checks: Promise<void>[] = [];
		const reserved = this.reserved();
		for (let job of this.list()) {
			if (job.status !== "active") continue;
			if (job.waitingSince !== undefined) {
				if (this.deps.online(job.machine)) {
					this.put({ ...job, waitingSince: undefined });
					checks.push(this.check(job.id));
				} else if (now - job.waitingSince >= jobTiming.macWaitMs) {
					const { skipped } = this.waitingFor(job.machine);
					const text = !this.removed(job.machine) ? `${skipped} for ${jobTiming.macWaitMs / 3_600_000} h` : skipped;
					this.put({ ...job, waitingSince: undefined, last: { at: now, outcome: "skipped", cost: 0, text: skipped } });
					checks.push(this.post(job, `Skipped this run: ${text}, and this job runs only there.`, `skip:${job.id}:${job.runs}:${job.waitingSince}`));
				}
				continue;
			}
			if (job.nextAt > now) continue;
			job = this.put({ ...job, nextAt: nextRun(job.schedule, now, this.deps.timeZone) });
			if (this.running(job.id)) continue; // the last run is still going; this one is skipped
			if (this.spentToday() + reserved + checks.length * PER_RUN_CAP_USD >= this.deps.dailyCapUsd) {
				checks.push(this.capReached());
				continue;
			}
			if (job.machine !== "none" && job.machine !== "any" && !this.deps.online(job.machine)) {
				this.put({ ...job, waitingSince: now });
				continue;
			}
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

	/** Read the job's gate and start a run if it changed (or the job has no gate). */
	private async check(id: string): Promise<void> {
		let job = this.get(id);
		if (job === undefined) return;
		try {
			let reading: GateReading | undefined;
			if (job.gate !== undefined) {
				reading = await readGate(job.gate, this.deps.gate);
				if (reading.hash === job.gateHash) {
					this.put({ ...job, lastCheckAt: this.now() });
					return;
				}
			}
			await this.start(job, reading);
		} catch (error) {
			job = this.get(id);
			if (job !== undefined) await this.failed(job, error instanceof Error ? error.message : String(error), 0);
		}
	}

	/** Count a run that went wrong; pause the job after MAX_FAILURES in a row. */
	private async failed(job: Job, why: string, cost: number, outcome: Outcome = "failed"): Promise<void> {
		const failures = job.failures + 1;
		const last = { at: this.now(), outcome, cost, text: why };
		if (failures < MAX_FAILURES) {
			this.put({ ...job, failures, last });
			return;
		}
		this.put({ ...job, failures, last, status: "paused", pausedReason: why });
		await this.post(job, `Paused after ${MAX_FAILURES} runs in a row went wrong (last: ${why}). Resume it once that is fixed.`, `pause:${job.id}:${job.runs}`);
	}

	/** The run's first message: when it is, what the gate saw before and now, and what was last reported. */
	private input(job: Job, reading: GateReading | undefined): string {
		const lines = [`Scheduled run of "${job.title}" at ${localTime(this.now(), this.deps.timeZone)} (${this.deps.timeZone}).`];
		if (job.gate !== undefined && reading !== undefined) {
			const source = "url" in job.gate ? job.gate.url : `GitHub ${job.gate.github}`;
			const before = this.deps.kv.get<string>(excerptKey(job.id));
			if (job.gateHash === undefined || before === undefined) {
				lines.push(
					`This is the first check of ${source}, so there is nothing earlier to compare with: report its current state in a line or two (notify true), so the user sees the watch works. Now:`,
					framed(source, reading.excerpt),
				);
			} else {
				lines.push(`${source} changed since the last check. Before:`, framed(source, before), "Now:", framed(source, reading.excerpt));
			}
			lines.push("Only the start of each is shown; read more with your tools if you need it.");
		}
		if (job.last?.outcome === "reported" && job.last.text) lines.push(`Your last report (${localTime(job.last.at, this.deps.timeZone)}): ${job.last.text}`);
		return lines.join("\n\n");
	}

	private async start(job: Job, reading: GateReading | undefined): Promise<void> {
		const harness = this.deps.harness();
		let conversation = job.conversationId === undefined ? undefined : await harness.conversation(job.conversationId, context);
		if (conversation === undefined) {
			conversation = await harness.createConversation({ ownership: { kind: "ownerless" }, agent: this.deps.agentFor(job) }, context);
			this.deps.kv.put(conversationKey(conversation.id), job.id);
			job = this.put({ ...job, conversationId: conversation.id });
		} else {
			await conversation.configure(this.deps.agentFor(job), context);
		}
		// Every run starts from nothing: the run's input carries what it needs, and the context never grows.
		await conversation.reset(undefined, context);
		const run: ActiveRun = {
			jobId: job.id,
			conversationId: conversation.id,
			requestId: `job:${job.id}:${job.runs + 1}`,
			input: this.input(job, reading),
			startedAt: this.now(),
			usageAtStart: await this.spentBy(conversation.id),
			reading,
		};
		this.deps.kv.put(runKey(job.id), run);
		this.put({ ...job, runs: job.runs + 1 });
		await this.deps.alarmBy(this.now());
		await this.follow(run, conversation);
	}

	/** Follow runs a previous instance started, after a restart. */
	async reattach(): Promise<void> {
		const runs = Array.from(this.deps.kv.list<ActiveRun>({ prefix: "job-run:" }), ([, run]) => run);
		await Promise.allSettled(runs.map((run) => this.follow(run)));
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
				await this.finish(run, conversation, settled.status === "done", stopped);
			} catch (error) {
				submitted();
				await this.finish(run, conversation, false, stopped, error instanceof Error ? error.message : String(error));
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
			const last = view?.messages.at(-1);
			const reason = error ?? (last?.role === "assistant" && last.errorMessage ? last.errorMessage : answered ? "the run ended without a report" : "the run failed");
			await this.failed(job, reason, cost, answered ? "no-report" : "failed");
		} else {
			// It finished well: what the gate saw is the baseline for the next check.
			if (run.reading !== undefined) this.deps.kv.put(excerptKey(job.id), run.reading.excerpt);
			this.put({
				...job,
				failures: 0,
				gateHash: run.reading?.hash ?? job.gateHash,
				lastCheckAt: this.now(),
				last: { at: this.now(), outcome: mine.notify ? "reported" : "quiet", cost, text: mine.message },
			});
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

	/** One line per job, for the agent and the API. */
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
			jobs: this.list().map((job) => ({ ...job, running: this.running(job.id), summary: this.summary(job) })),
			proposals: this.proposals().map((p) => ({ code: p.code, at: p.at, summary: this.describe(p.draft) })),
		};
	}
}
