import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Context } from "@earendil-works/chord/context";
import type { SimpleStreamOptions } from "@earendil-works/pi-ai";
import { CompactionTask, type ConversationId, defineExtension, GenerationTask, type Harness, type HookApi, hook, LiveDoc, type ModelRef, ProviderDoc, ToolTask } from "@earendil-works/pi-durable";
import { type AgentEvent } from "../conversations/events.ts";
import { localDay, zonedTime } from "../jobs/schedule.ts";
import { WAITS_FOR_MAC } from "../runner/relay-provider.ts";
import type { AgentRecord, Agents } from "./agents.ts";

/**
 * An agent's daily limits (docs/threads.md §18.3): `daily_usd`, what its conversation and its helpers were billed since
 * local midnight (the deployment's TIMEZONE, as jobs and the usage page count days), and `runs_per_day`, the runs it
 * started on its own. Both count only unattended work: the user's own turns are never refused, and never counted as
 * runs (the user is the one spending), though their spend counts toward the day's.
 *
 * Unattended work is anything that would start a run in an agent's chat with nobody asking (a background
 * helper's report, a message from Main or another agent, a scheduled check). It goes through `deliver`, which refuses it while the
 * agent is paused or over a limit, holds it while the agent waits for a sleeping Mac (`when_mac_sleeps: 'wait'`, up to
 * 6 h, then skips it), and otherwise counts the run, reserves `AGENT_PER_RUN_RESERVE_USD` of the day for it (as jobs
 * reserve `PER_RUN_CAP_USD`, src/jobs/jobs.ts) and submits it as a follow-up. What is refused or skipped isn't lost:
 * it is written into the chat as a note the agent reads on its next turn, without a run. A run is unattended when
 * every input it answers is one `deliver` submitted; a message from the user that joins it makes it the user's.
 *
 * During an unattended run, a `message_end` that takes the day's spend over `daily_usd` (or a request made over it,
 * in a run a restart resumed) aborts it (that run alone: the
 * user's messages queued meanwhile get theirs), with one line in the chat, and the `agent-caps` extension's
 * `beforeTool` blocks its tools from then on, and those of the helpers it started, whose spend watch (and, before each
 * request, `beforeRequest`) stops them too. A run is counted on the day it starts: work admitted before midnight that
 * starts after it takes one of the new day's runs, or is refused with a line if they are full; a run that started
 * before midnight and goes on past it is neither counted again nor refused. Reaching either limit pauses the
 * agent (`paused_reason='cap'`) for the rest of the day; the first look after local midnight resumes it. Three
 * unattended runs failing in a row pause it for `'failures'`, which only the user clears (by resuming it).
 *
 * Either limit can be none (null): that one is never checked (no reserve, no stop, no tool block, no pause for it),
 * while the spend and runs are still counted and shown.
 */

const context = BACKGROUND_CONTEXT;

/** Kept free of the day's limit for each unattended run in flight, so runs at once can't all start just under it. */
export const AGENT_PER_RUN_RESERVE_USD = 0.05;
/** Unattended runs failing in a row before the agent is paused for it. */
export const AGENT_MAX_FAILURES = 3;
/** How long unattended work waits for the Mac, for an agent set to wait while it sleeps (as `mac` jobs wait). */
export const capsTiming = { macWaitMs: 6 * 60 * 60_000 };
/** How soon a failed mend of a reservation (its submit after a crash) is tried again. */
const MEND_RETRY_MS = 60_000;

/** The entry kind of a line pi-term writes into an agent's chat (a stop, a skip, a pause); the model reads it too. */
export const AGENT_NOTICE_KIND = "pt.agent-notice";
export type AgentNoticeData = { readonly text: string; readonly detail?: string };

/**
 * Who asked for an unattended run: the agent's own schedule, Main, another agent, or a background helper reporting
 * back. Each takes one of the day's runs alike; the day's count is kept by these so the app can say where they went.
 */
export type RunSource = "scheduled" | "main" | "agent" | "helper";
const RUN_SOURCES: readonly RunSource[] = ["scheduled", "main", "agent", "helper"];

/**
 * Work that would start a run in an agent's chat with nobody asking: the input, and what it is, for the lines about it.
 * `source`: who asked (`RunSource`), for the day's breakdown; work without one is counted as "other".
 */
export type Unattended = { readonly content: string; readonly requestId: string; readonly what: string; readonly source?: RunSource };

/**
 * What happened to unattended work: a run was started, it waits (for the Mac, or for its failed submit's `retryAt`), or
 * it was written down without a run.
 */
export type Delivered = "submitted" | "held" | "refused";

/**
 * What `deliver` decided for a piece of work, said each time it decides (a held one is said again when it goes on):
 * submitted, with its input's submission; held; or written down without a run, with why, and whether its words are in
 * the agent's chat (`reached`: not when the agent or its chat is gone).
 */
export type DeliveryOutcome = { readonly delivered: "submitted"; readonly submissionId: string } | { readonly delivered: "held" } | { readonly delivered: "refused"; readonly reached: boolean; readonly why: string };

/**
 * An agent's day so far: what it spent (`cost`, real spend), the runs it started on its own, and whether it is over.
 * `limit`: which limit is reached, when one is. `bySource`: the runs by who asked for them (`other`: counted before
 * sources were kept, or with none given). `runsLeft`: under `runs_per_day`, null with no limit. `resetAt`: the next
 * local midnight, in `timeZone` (the deployment's), when both counts start again.
 */
export type Today = {
	readonly usd: number;
	readonly runs: number;
	readonly overLimit: boolean;
	readonly limit?: "runs" | "budget" | "both";
	readonly bySource: Readonly<Record<RunSource | "other", number>>;
	readonly runsLeft: number | null;
	readonly resetAt: number;
	readonly timeZone: string;
	/** The spend limit holds the user's own messages too. */
	readonly holdsUser: boolean;
	/** Over the spend limit: the user's messages are held (`held`), or the next one runs (`once`, "Continue once" was said). */
	readonly held?: true;
	readonly once?: true;
};

/**
 * An unattended run admitted: its input (so a crash before the submit is mended by submitting it), and its submission.
 * `retryAt`: that submit failed (the first, or a mend), and the alarm tries it again then. `seq`: the agent's admission
 * order, strictly increasing (`at` alone ties for work admitted in one millisecond). `day`: the day its run is counted
 * on, moved to the day it starts (`startsToday`). `started`: its run has made its first request, and was counted on
 * that day then; a later request (past midnight, or after a restart) is never counted again. `what`: for the line if it
 * can't. Each is missing on a reservation made before it was.
 */
type Reservation = {
	readonly submissionId?: string;
	readonly at: number;
	readonly content: string;
	readonly retryAt?: number;
	readonly seq?: number;
	readonly day?: string;
	readonly started?: true;
	readonly what?: string;
	readonly source?: RunSource;
};
type Held = Unattended & { readonly agentId: string; readonly heldAt: number };

const runsKey = (agentId: string, day: string) => `agent-runs:${agentId}:${day}`;
/** The day's runs by who asked for them (`RunSource`): a part of `runsKey`'s count, never more than it. */
const sourcesPrefix = (agentId: string) => `agent-run-sources:${agentId}:`;
const sourcesKey = (agentId: string, day: string) => `${sourcesPrefix(agentId)}${day}`;
type Sources = Partial<Record<RunSource, number>>;
const reservePrefix = (agentId: string) => `agent-run:${agentId}:`;
const seqKey = (agentId: string) => `agent-run-seq:${agentId}`;
/** Work admitted (counted) on a day, by its requestId: a replay of it is the same run, counted once, settled or not. */
const admittedPrefix = (agentId: string) => `agent-admitted:${agentId}:`;
const HELD_PREFIX = "agent-held:";
/**
 * Work written down without a run (refused, or skipped after its wait), by its requestId: a replay of its deliver (a
 * message's call rerun after the receiver resumed) is told the same again, and submits nothing. Kept a week, and while
 * a record under that requestId is (src/agents/messages.ts keeps a message's while its call may rerun).
 */
const outcomePrefix = (agentId: string) => `agent-outcome:${agentId}:`;
const OUTCOME_KEEP_MS = 7 * 24 * 3_600_000;
type Outcome = { readonly text: string; readonly note: string; readonly at: number };
const failuresKey = (agentId: string) => `agent-failures:${agentId}`;
const capDayKey = (agentId: string) => `agent-cap-day:${agentId}`;
/** The user said "Continue once" over the day's spend limit: the day it was said on. Their next message uses it up. */
const onceKey = (agentId: string) => `agent-once:${agentId}`;

/** The user set this agent's spend limit to hold their own messages too. Off until they do: its default limit isn't one they chose. */
const holdsUserKey = (agentId: string) => `agent-holds-user:${agentId}`;

/** A message of the user's not taken: the agent is over its day's spend limit, and the user hasn't said to go on. */
export class OverLimit extends Error {
	constructor(
		message: string,
		readonly agentId: string,
	) {
		super(message);
	}
}
/** The agent a helper's conversation works for (its spend counts against that agent, §18.11), until the purge takes it. */
export const conversationAgentKey = (conversationId: number) => `conversation-agent:${conversationId}`;
/**
 * A helper's agent, and whether the run that started it was one the agent started on its own (its limits hold it too).
 * `reader`: the conversation is an `ask_main` reader (src/agents/profile.ts), the only kind that may read Main's memory
 * besides Main (`memoryReader`, docs/threads.md §18.4). Only the server writes this record, when it makes the reader.
 */
type Attribution = { readonly agentId: string; readonly unattended?: true; readonly reader?: true };

const usd = (value: number) => `$${value.toFixed(2)}`;

/**
 * Forget (docs/threads.md §18.10) reaching the words unattended work carries until it runs: a message, a helper's
 * report, held for the Mac (`agent-held:`) or admitted and not settled yet (`agent-run:`), each with `erase` applied to
 * its content. The copy in the agent's chat is forgotten with its entries (src/memory/erase.ts). How many changed.
 */
export function forgetInWork(kv: SyncKvStorage, erase: (text: string) => string): number {
	let changed = 0;
	for (const prefix of [HELD_PREFIX, "agent-run:"]) {
		for (const [key, work] of kv.list<{ readonly content?: unknown }>({ prefix })) {
			if (typeof work?.content !== "string") continue;
			const content = erase(work.content);
			if (content === work.content) continue;
			kv.put(key, { ...work, content });
			changed++;
		}
	}
	return changed;
}

type SpendCapped = AgentRecord & { readonly dailyUsd: number };
const spentOver = (record: AgentRecord, spent: number): record is SpendCapped => record.dailyUsd !== null && spent >= record.dailyUsd;

export type CapsDeps = {
	/** An unattended run ended, well or not (one stopped by a person, or waiting for the Mac, is neither): for its health (src/agents/health.ts). */
	readonly ran?: (agentId: string, ok: boolean, what?: string) => void;
	readonly kv: SyncKvStorage;
	readonly agents: Agents;
	readonly spent: (agentId: string, since: number) => number;
	readonly harness: () => Harness;
	/** The agent whose own conversation this is; none for any other. */
	readonly agentOf: (conversationId: ConversationId | number) => string | undefined;
	readonly timeZone: string;
	/**
	 * Whether a model is relayed through the user's own machines (the Mac's login, before several machines), and whether
	 * any machine that may relay serves it now.
	 */
	readonly relayed: (model: ModelRef) => boolean;
	readonly relayServes: (model: ModelRef) => boolean;
	/** Whether the user's primary machine is too old to be used, awake or not. */
	readonly macNeedsUpdate: () => boolean;
	/** A run was started in an agent's chat: follow it (push, index, and these caps' watch). */
	readonly started: (conversationId: ConversationId) => Promise<void>;
	/** An agent's pause or day changed: the sidebar's rows. */
	readonly changed: () => void;
	readonly alarmBy: (at: number) => Promise<void>;
	/** What became of work `deliver` was given, by its requestId: a message's handoff follows it (src/agents/handoffs.ts). */
	readonly outcome?: (requestId: string, outcome: DeliveryOutcome) => void;
	readonly now?: () => number;
};

export class AgentCaps {
	/** Unattended runs being stopped for the limit, by task: each is stopped, and its line written, once. */
	private readonly stopping = new Set<string>();
	/** Whether the request of a provider session (`options.sessionId`) waits for the Mac (`relayWaits`). */
	private readonly waiting = new Map<string, boolean>();

	constructor(private readonly deps: CapsDeps) {}

	private now(): number {
		return this.deps.now?.() ?? Date.now();
	}

	private day(at = this.now()): string {
		return localDay(at, this.deps.timeZone);
	}

	dayStart(at = this.now()): number {
		const [year, month, date] = this.day(at).split("-").map(Number);
		return zonedTime(year, month, date, 0, 0, this.deps.timeZone);
	}

	/** The next local midnight after `at` (a day is 23 to 25 hours, so 30 after the last one is always the next day). */
	nextMidnight(at = this.now()): number {
		const [year, month, date] = this.day(this.dayStart(at) + 30 * 3_600_000).split("-").map(Number);
		return zonedTime(year, month, date, 0, 0, this.deps.timeZone);
	}

	/** `overLimit`: over a limit the agent has (a limit of none is never reached). */
	today(record: AgentRecord): Today {
		const spent = this.deps.spent(record.id, this.dayStart());
		const runs = this.deps.kv.get<number>(runsKey(record.id, this.day())) ?? 0;
		const counted = this.deps.kv.get<Sources>(sourcesKey(record.id, this.day())) ?? {};
		const by = Object.fromEntries(RUN_SOURCES.map((source) => [source, Math.max(0, Math.floor(Number(counted[source]) || 0))])) as Record<RunSource, number>;
		const known = RUN_SOURCES.reduce((sum, source) => sum + by[source], 0);
		const budgetOver = spentOver(record, spent);
		const runsOver = record.runsPerDay !== null && runs >= record.runsPerDay;
		return {
			usd: spent,
			runs,
			overLimit: budgetOver || runsOver,
			...(budgetOver || runsOver ? { limit: budgetOver && runsOver ? ("both" as const) : runsOver ? ("runs" as const) : ("budget" as const) } : {}),
			bySource: { ...by, other: Math.max(0, runs - known) },
			runsLeft: record.runsPerDay === null ? null : Math.max(0, record.runsPerDay - runs),
			resetAt: this.nextMidnight(),
			timeZone: this.deps.timeZone,
			holdsUser: this.holdsUser(record.id),
			...(budgetOver && this.holdsUser(record.id) && { [this.deps.kv.get<string>(onceKey(record.id)) === this.day() ? "once" : "held"]: true as const }),
		};
	}

	/**
	 * A message of the user's about to start a run in a chat: an agent over its day's spend limit takes none (an
	 * `OverLimit`, which the app shows with its two ways on) until the user says "Continue once" or raises the limit.
	 * Let through by a "once", it returns what uses that up, to call when the message is in (one that fails on its way
	 * uses none). The limit on runs is for what the agent starts on its own, and never holds the user.
	 */
	userTurn(conversationId: ConversationId | number): (() => void) | undefined {
		const agentId = this.deps.agentOf(conversationId as ConversationId);
		const record = agentId === undefined ? undefined : this.deps.agents.live(agentId);
		if (record === undefined || !this.holdsUser(record.id) || !spentOver(record, this.deps.spent(record.id, this.dayStart()))) return undefined;
		if (this.deps.kv.get<string>(onceKey(record.id)) === this.day()) {
			return () => {
				this.deps.kv.delete(onceKey(record.id));
				this.deps.changed();
			};
		}
		throw new OverLimit(`${record.name} reached its ${usd(record.dailyUsd)} daily limit.`, record.id);
	}

	/** Whether the agent's spend limit holds the user's own messages too (their choice; off until made). */
	holdsUser(agentId: string): boolean {
		return this.deps.kv.get<boolean>(holdsUserKey(agentId)) === true;
	}

	setHoldsUser(agentId: string, on: boolean): void {
		if (on) this.deps.kv.put(holdsUserKey(agentId), true);
		else this.deps.kv.delete(holdsUserKey(agentId));
	}

	/** "Continue once": the user's next message to this agent today runs though it is over its spend limit. */
	continueOnce(agentId: string): void {
		this.deps.kv.put(onceKey(agentId), this.day());
	}

	/**
	 * Why the agent takes no unattended work for the rest of today, for whoever asked it to (a sender's refusal): the
	 * limit that is reached, by name, with what counts toward it and when it starts again. It never suggests raising the
	 * limit that isn't the one reached. Undefined when it is under both.
	 */
	overWhy(record: AgentRecord): string | undefined {
		const today = this.today(record);
		if (today.limit === undefined) return undefined;
		const until = `until midnight (${today.timeZone})`;
		const ran = `${record.name} has used its ${record.runsPerDay} run${record.runsPerDay === 1 ? "" : "s"} for today: its scheduled checks and requests from Main or other agents each take one (the user's own messages don't)`;
		const spent = `${record.name} has reached its ${usd(record.dailyUsd ?? 0)} daily spending limit`;
		if (today.limit === "runs") return `${ran}. It takes no more ${until}. A higher spending limit wouldn't help: only more runs a day would.`;
		if (today.limit === "budget") return `${spent}. It takes no more ${until}. More runs a day wouldn't help: only a higher spending limit would.`;
		return `${ran}, and it has reached its ${usd(record.dailyUsd ?? 0)} daily spending limit too. It takes no more ${until}; it would need both limits raised.`;
	}

	/** One more of today's runs, asked for by `source`. */
	private count(agentId: string, day: string, source: RunSource | undefined, by = 1): void {
		const kv = this.deps.kv;
		kv.put(runsKey(agentId, day), (kv.get<number>(runsKey(agentId, day)) ?? 0) + by);
		if (source === undefined) return;
		const counted = kv.get<Sources>(sourcesKey(agentId, day)) ?? {};
		kv.put(sourcesKey(agentId, day), { ...counted, [source]: (Number(counted[source]) || 0) + by } satisfies Sources);
	}

	/**
	 * The record as it stands now: a pause for the limit is lifted first once its day is gone by, or once the limits
	 * allow a run again (the user raised them).
	 */
	current(record: AgentRecord): AgentRecord {
		if (record.pausedReason !== "cap") return record;
		if (this.deps.kv.get<string>(capDayKey(record.id)) === this.day() && this.refusal(record)?.day === true) return record;
		this.deps.kv.delete(capDayKey(record.id));
		const resumed = this.deps.agents.setPause(record.id, "active", undefined) ?? record;
		this.deps.changed();
		return resumed;
	}

	/**
	 * Why unattended work can't start a run now, by the limits; undefined when it can. `day`: the day's limit is reached
	 * (for the rest of it), not only for the runs in flight now, whose reserves free up as they end. A limit of none is
	 * skipped, its reserve too.
	 */
	private refusal(record: AgentRecord): { readonly why: string; readonly day: boolean } | undefined {
		const today = this.today(record);
		if (record.runsPerDay !== null && today.runs >= record.runsPerDay) return { why: `${record.name} reached its ${record.runsPerDay} runs for today`, day: true };
		if (record.dailyUsd === null) return undefined;
		if (today.usd + AGENT_PER_RUN_RESERVE_USD > record.dailyUsd) return { why: `${record.name} reached its ${usd(record.dailyUsd)} daily limit`, day: true };
		const reserved = Array.from(this.deps.kv.list({ prefix: reservePrefix(record.id) })).length * AGENT_PER_RUN_RESERVE_USD;
		if (today.usd + reserved + AGENT_PER_RUN_RESERVE_USD > record.dailyUsd) return { why: `${record.name} is near its ${usd(record.dailyUsd)} daily limit with other work of its running`, day: false };
		return undefined;
	}

	private async capReached(record: AgentRecord): Promise<void> {
		if (record.status === "paused" && record.pausedReason !== "cap") return;
		const fresh = this.deps.kv.get<string>(capDayKey(record.id)) !== this.day();
		this.deps.kv.put(capDayKey(record.id), this.day());
		if (record.status === "active") this.deps.agents.setPause(record.id, "paused", "cap");
		if (fresh || record.status === "active") {
			this.deps.changed();
			await this.deps.alarmBy(this.nextMidnight());
		}
	}

	/**
	 * Unattended work for an agent's chat (see the top of this file). `heldAt`: it has waited for the Mac since then.
	 * Resolves once a run is submitted, the work is held, or it is written down without a run.
	 */
	async deliver(record: AgentRecord, work: Unattended, heldAt?: number): Promise<Delivered> {
		const kv = this.deps.kv;
		const heldKey = `${HELD_PREFIX}${work.requestId}`;
		const conversation = await this.deps.harness().conversation(record.conversationId as unknown as ConversationId, context);
		// Read after the lookup: a pause, or a lower limit, the user set meanwhile holds.
		const live = this.deps.agents.live(record.id);
		if (conversation === undefined || live === undefined) {
			kv.delete(heldKey);
			this.deps.outcome?.(work.requestId, { delivered: "refused", reached: false, why: `${record.name} is no longer there.` });
			return "refused";
		}
		const agent = this.current(live);
		const reserveKey = `${reservePrefix(agent.id)}${work.requestId}`;
		// Admitted already (a rerun after a crash, settled or not): the submit's requestId makes it the same run, counted once.
		if (kv.get(`${admittedPrefix(agent.id)}${work.requestId}`) === undefined) {
			// Written down without a run before (a replay): the same again, whatever its pause or limit say now. Its note
			// again too, deduped by its requestId, in case the replay is of a crash before it was written.
			const outcomeKey = `${outcomePrefix(agent.id)}${work.requestId}`;
			const settled = kv.get<Outcome>(outcomeKey);
			if (settled !== undefined) {
				await this.note(agent, settled.text, settled.note, work.content);
				kv.delete(heldKey);
				this.deps.outcome?.(work.requestId, { delivered: "refused", reached: true, why: settled.text });
				return "refused";
			}
			// Paused for the limit, the limit is why (`current` lifted it if it no longer holds).
			const refused = agent.status === "paused" && agent.pausedReason !== "cap" ? { why: `${agent.name} is paused`, day: false } : this.refusal(agent);
			if (refused !== undefined) {
				if (agent.status === "active" && refused.day) await this.capReached(agent);
				const why = `${refused.why}, so ${work.what} came in without starting a run.`;
				await this.writtenDown(agent, outcomeKey, why, `agent-refused:${work.requestId}`, work.content);
				kv.delete(heldKey);
				this.deps.outcome?.(work.requestId, { delivered: "refused", reached: true, why });
				return "refused";
			}
			// Held past its wait: skipped, even if the Mac is back now (an alarm late, or cut short, didn't skip it in time).
			const held = heldAt ?? kv.get<Held>(heldKey)?.heldAt;
			if (held !== undefined && this.now() - held >= capsTiming.macWaitMs) {
				const why = `Skipped: ${agent.name} waited ${capsTiming.macWaitMs / 3_600_000} h for the Mac, which ${this.deps.macNeedsUpdate() ? "needs an update (run `pt update` on it)" : "stayed asleep"}, so ${work.what} didn't start a run.`;
				await this.writtenDown(agent, outcomeKey, why, `agent-skipped:${work.requestId}`, work.content);
				kv.delete(heldKey);
				this.deps.outcome?.(work.requestId, { delivered: "refused", reached: true, why });
				return "refused";
			}
			if (agent.whenMacSleeps === "wait" && this.deps.relayed(agent.model) && !this.deps.relayServes(agent.model)) {
				const since = held ?? this.now();
				if (kv.get(heldKey) === undefined) {
					kv.put(heldKey, { ...work, agentId: agent.id, heldAt: since } satisfies Held);
					await this.deps.alarmBy(since + capsTiming.macWaitMs);
				}
				this.deps.outcome?.(work.requestId, { delivered: "held" });
				return "held";
			}
			// Counted and reserved before the submit: a crash in between counts a run that never was, never the reverse.
			const day = this.day();
			const yesterday = this.day(this.dayStart() - 1);
			for (const [key] of kv.list({ prefix: `agent-runs:${agent.id}:` })) if (key !== runsKey(agent.id, day)) kv.delete(key);
			for (const [key] of kv.list({ prefix: sourcesPrefix(agent.id) })) if (key !== sourcesKey(agent.id, day)) kv.delete(key);
			for (const [key, admitted] of kv.list<string>({ prefix: admittedPrefix(agent.id) })) if (admitted < yesterday) kv.delete(key);
			this.count(agent.id, day, work.source);
			kv.put(`${admittedPrefix(agent.id)}${work.requestId}`, day);
			const seq = (kv.get<number>(seqKey(agent.id)) ?? 0) + 1;
			kv.put(seqKey(agent.id), seq);
			kv.put(reserveKey, { at: this.now(), seq, day, what: work.what, content: work.content, ...(work.source === undefined ? {} : { source: work.source }) } satisfies Reservation);
		}
		// Admitted, and its submit failed: tried again when its retryAt is due (the alarm's), not by an early look (a sweep's
		// release of held work, the Mac saying hello), as `mended` leaves it. Held work stays held until then.
		const admitted = kv.get<Reservation>(reserveKey);
		if (admitted !== undefined && admitted.submissionId === undefined && admitted.retryAt !== undefined && admitted.retryAt > this.now()) return "held";
		let submission: Awaited<ReturnType<typeof conversation.submit>>;
		try {
			// A follow-up: it waits for the user's turn in progress rather than steering it.
			submission = await conversation.submit({ type: "input", content: work.content, requestId: work.requestId, whenBusy: "followUp" }, context);
		} catch (error) {
			// Admitted: the alarm tries it again, as a failed mend, or nothing might look until the next work comes in.
			await this.retryLater(agent.id, reserveKey);
			throw error;
		}
		const reserved = kv.get<Reservation>(reserveKey);
		if (reserved !== undefined && reserved.submissionId === undefined) kv.put(reserveKey, { ...reserved, submissionId: String(submission.id) } satisfies Reservation);
		// Held work goes only once it is submitted: a failed submit leaves it for the next look.
		kv.delete(heldKey);
		this.deps.outcome?.(work.requestId, { delivered: "submitted", submissionId: String(submission.id) });
		await this.deps.started(conversation.id);
		return "submitted";
	}

	/**
	 * Work held for the Mac is dropped before it starts (its sender's handoff was cancelled, or expired): whether it was.
	 * Not once it is admitted: its run is counted and its input may be in the chat already.
	 */
	drop(agentId: string, requestId: string): boolean {
		const kv = this.deps.kv;
		if (kv.get(`${reservePrefix(agentId)}${requestId}`) !== undefined || kv.get(`${admittedPrefix(agentId)}${requestId}`) !== undefined) return false;
		return kv.delete(`${HELD_PREFIX}${requestId}`);
	}

	/** Work refused or skipped: its outcome recorded before its note, so a replay finds it (`Outcome`), and old ones go. */
	private async writtenDown(record: AgentRecord, outcomeKey: string, text: string, note: string, detail: string): Promise<void> {
		const kv = this.deps.kv;
		const now = this.now();
		const prefix = outcomePrefix(record.id);
		for (const [key, outcome] of kv.list<Outcome>({ prefix })) if ((outcome?.at ?? 0) < now - OUTCOME_KEEP_MS && kv.get(key.slice(prefix.length)) === undefined) kv.delete(key);
		kv.put(outcomeKey, { text, note, at: now } satisfies Outcome);
		await this.note(record, text, note, detail);
	}

	pending(agentId: string, requestId: string): boolean {
		return this.deps.kv.get(`${HELD_PREFIX}${requestId}`) !== undefined || this.deps.kv.get(`${reservePrefix(agentId)}${requestId}`) !== undefined;
	}

	/**
	 * A line in the agent's chat, without a run: shown as pi-term's, and in the model's context as a message that isn't
	 * the user's, so the agent knows on its next turn (with `detail`, the work that came in, so nothing is lost).
	 */
	private async note(record: AgentRecord, text: string, requestId: string, detail?: string): Promise<void> {
		const conversation = await this.deps.harness().conversation(record.conversationId as unknown as ConversationId, context);
		if (conversation === undefined) return;
		const data: AgentNoticeData = { text, ...(detail === undefined ? {} : { detail }) };
		const said = `[pi-term, not the user: ${text}]${detail === undefined ? "" : `\n\n${detail}`}`;
		await conversation.submit({ type: "write", entry: { kind: AGENT_NOTICE_KIND, data, model: [{ role: "user", content: said, timestamp: this.now() }] }, requestId }, context);
	}

	/**
	 * The unattended runs in flight for an agent, by the submission each answers, in the order they were admitted (which
	 * is the order they run, as follow-ups): settled in it, the failures in a row are counted as they happened. By `seq`;
	 * one made before `seq` was goes first (it was admitted before any that has one), and those by `at`, then key.
	 */
	private reservations(agentId: string): [key: string, reservation: Reservation][] {
		return Array.from(this.deps.kv.list<Reservation>({ prefix: reservePrefix(agentId) })).sort(
			([aKey, a], [bKey, b]) => (a.seq ?? 0) - (b.seq ?? 0) || a.at - b.at || (aKey < bKey ? -1 : aKey > bKey ? 1 : 0),
		);
	}

	async unattendedRun(conversationId: ConversationId, ctx: Context = context): Promise<boolean> {
		const agentId = this.deps.agentOf(conversationId);
		if (agentId === undefined) return false;
		const inputs = (await this.deps.harness().snapshot(LiveDoc, conversationId, ctx))?.run?.inputs ?? [];
		if (inputs.length === 0) return false;
		const reservations = this.reservations(agentId);
		const ours = new Set(reservations.flatMap(([, reservation]) => (reservation.submissionId === undefined ? [] : [reservation.submissionId])));
		const others = inputs.filter((input) => !ours.has(String(input)));
		// Admitted, but its submission not recorded yet (a crash between the submit and that, or the submit in progress):
		// told by the submission's requestId, and recorded now.
		const pending = new Map(reservations.filter(([, reservation]) => reservation.submissionId === undefined));
		for (const input of others) {
			if (pending.size === 0) return false;
			const requestId = (await (await this.deps.harness().submission(input, ctx))?.status(ctx))?.requestId;
			const key = `${reservePrefix(agentId)}${requestId}`;
			const reservation = this.deps.kv.get<Reservation>(key);
			if (requestId === undefined || !pending.has(key) || reservation === undefined) return false;
			if (reservation.submissionId === undefined) this.deps.kv.put(key, { ...reservation, submissionId: String(input) } satisfies Reservation);
		}
		return true;
	}

	async onEvents(conversationId: ConversationId, events: readonly AgentEvent[]): Promise<void> {
		const agentId = this.deps.agentOf(conversationId);
		if (agentId === undefined) return;
		for (const event of events) if (event.type === "run_end") await this.ended(agentId, event.inputs.map(String));
		if (events.some((event) => event.type === "message_end" || event.type === "run_start")) await this.checkSpend(conversationId, agentId);
	}

	/**
	 * After each answer (and as a run starts, for work queued before the limit was reached): over the day's limit, the
	 * agent is paused for the day, and an unattended run is stopped with one line. A single answer can still go over by
	 * its own cost; the reserve bounds runs at once.
	 */
	private async checkSpend(conversationId: ConversationId, agentId: string): Promise<void> {
		const record = this.deps.agents.live(agentId);
		if (record === undefined || !spentOver(record, this.today(record).usd)) return;
		await this.capReached(record);
		const run = (await this.deps.harness().snapshot(LiveDoc, conversationId, context))?.run;
		if (run === undefined || this.stopping.has(String(run.taskId)) || !(await this.unattendedRun(conversationId))) return;
		this.stopping.add(String(run.taskId));
		// This run only: a conversation's abort would withdraw the user's messages queued meanwhile, which get their run.
		// The line once it has ended: written while it is busy, it would wait for a boundary the stopped run never reaches.
		if ((await this.deps.harness().abortTask(run.taskId, context)) === "marked") await this.deps.harness().waitForTask(run.taskId, context);
		await this.note(record, `Stopped: ${record.name} reached its ${usd(record.dailyUsd)} daily limit.`, `agent-stopped:${run.taskId}`);
	}

	private async ended(agentId: string, inputs: readonly string[]): Promise<void> {
		for (const [key, reservation] of this.reservations(agentId)) {
			const admitted = await this.mended(agentId, key, reservation);
			if (admitted?.submissionId !== undefined && inputs.includes(admitted.submissionId)) await this.settle(agentId, key, admitted);
		}
	}

	/**
	 * A reservation with its submission: recorded already, or mended (`submitted`). A submit that fails (a storage
	 * hiccup) is tried again by the alarm (`retryAt`), so the work and its reserve aren't left until something else wakes
	 * us, and not before then: each look trying it early would push the alarm on, round after round.
	 */
	private async mended(agentId: string, key: string, reservation: Reservation): Promise<Reservation | undefined> {
		if (reservation.submissionId !== undefined) return reservation;
		if (reservation.retryAt !== undefined && reservation.retryAt > this.now()) return undefined;
		try {
			return await this.submitted(agentId, key, reservation);
		} catch (error) {
			console.warn(`agent ${agentId}: run not submitted: ${String(error)}`);
			await this.retryLater(agentId, key);
			const now = this.deps.kv.get<Reservation>(key);
			return now?.submissionId === undefined ? undefined : now;
		}
	}

	/** A reservation's submit failed: the alarm tries it again in a minute (`nextDue`), unless it was submitted meanwhile. */
	private async retryLater(agentId: string, key: string): Promise<void> {
		const now = this.deps.kv.get<Reservation>(key);
		if (now === undefined || now.submissionId !== undefined) return;
		const retryAt = this.now() + MEND_RETRY_MS;
		this.deps.kv.put(key, { ...now, retryAt } satisfies Reservation);
		await this.deps.alarmBy(retryAt);
	}

	/**
	 * A reservation whose submission wasn't recorded (a crash after admitting it): submitted again under its requestId,
	 * which finds the submission if there was one and makes it if not (the run was counted for it), and recorded.
	 */
	private async submitted(agentId: string, key: string, reservation: Reservation): Promise<Reservation> {
		const record = this.deps.agents.get(agentId);
		const conversation = record === undefined || record.deletedAt !== undefined ? undefined : await this.deps.harness().conversation(record.conversationId as unknown as ConversationId, context);
		if (conversation === undefined) {
			this.deps.kv.delete(key);
			return reservation;
		}
		const submission = await conversation.submit({ type: "input", content: reservation.content, requestId: key.slice(reservePrefix(agentId).length), whenBusy: "followUp" }, context);
		const now = this.deps.kv.get<Reservation>(key);
		if (now === undefined) return reservation;
		const mended = { ...now, submissionId: String(submission.id) } satisfies Reservation;
		this.deps.kv.put(key, mended);
		this.deps.outcome?.(key.slice(reservePrefix(agentId).length), { delivered: "submitted", submissionId: String(submission.id) });
		await this.deps.started(conversation.id);
		return mended;
	}

	/**
	 * An unattended run's input settled: its reservation goes. Answered, the failures count starts again; unanswered for
	 * anything but an abort (the user's, a limit's, a delete) or a Mac the agent waits for (that is the Mac asleep, not
	 * the agent failing), it counts; the third in a row pauses the agent, with a line. Not settled yet: kept.
	 */
	private async settle(agentId: string, key: string, reservation: Reservation): Promise<void> {
		const kv = this.deps.kv;
		if (reservation.submissionId === undefined) return;
		const submission = await this.deps.harness().submission(reservation.submissionId as never, context);
		const status = await submission?.status(context);
		if (status !== undefined && (status.status === "queued" || status.status === "placed")) return;
		// Settled meanwhile by another look (the alarm's and the run's end at once): counted there, once.
		if (kv.get(key) === undefined) return;
		kv.delete(key);
		if (status === undefined) return;
		if (status.status === "done") {
			kv.delete(failuresKey(agentId));
			this.deps.ran?.(agentId, true, reservation.what);
			return;
		}
		if (status.status !== "unanswered" || status.reason === "aborted" || JSON.stringify(status.detail ?? "").includes(WAITS_FOR_MAC)) return;
		this.deps.ran?.(agentId, false, reservation.what);
		const failures = (kv.get<number>(failuresKey(agentId)) ?? 0) + 1;
		kv.put(failuresKey(agentId), failures);
		const record = this.deps.agents.live(agentId);
		if (failures < AGENT_MAX_FAILURES || record === undefined || (record.status === "paused" && record.pausedReason !== "cap")) return;
		kv.delete(failuresKey(agentId));
		kv.delete(capDayKey(agentId));
		const paused = this.deps.agents.setPause(agentId, "paused", "failures");
		this.deps.changed();
		if (paused !== undefined) await this.note(paused, `Paused: the last ${AGENT_MAX_FAILURES} runs ${paused.name} started on its own failed (${status.reason}). Resume it to try again.`, `agent-failures:${submission!.id}`);
	}

	/**
	 * Its scheduled checks went wrong too many times in a row (src/jobs/jobs.ts counts them: a gate that can't be read
	 * fails before any run): paused for `failures`, as failed runs pause it, with a line in its chat. Not when it is
	 * paused for anything but its limit already (its runs' own count may have paused it for the same checks).
	 */
	async checksFailed(agentId: string, why: string): Promise<void> {
		const record = this.deps.agents.live(agentId);
		if (record === undefined || (record.status === "paused" && record.pausedReason !== "cap")) return;
		this.deps.kv.delete(failuresKey(agentId));
		this.deps.kv.delete(capDayKey(agentId));
		const paused = this.deps.agents.setPause(agentId, "paused", "failures");
		this.deps.changed();
		if (paused !== undefined) await this.note(paused, `Paused: the last ${AGENT_MAX_FAILURES} scheduled checks of ${paused.name} went wrong (${why}). Resume it to try again.`, `agent-check-failures:${agentId}:${this.now()}`);
	}

	/**
	 * From the alarm and at startup: pauses for a limit from a day gone by are lifted, held work goes on (the Mac is
	 * back) or is skipped (it waited too long), and runs that ended unseen (a restart) are settled.
	 */
	async sweep(): Promise<void> {
		for (const record of this.deps.agents.list()) {
			this.current(record);
			for (const [key, reservation] of this.reservations(record.id)) {
				await (async () => {
					const admitted = await this.mended(record.id, key, reservation);
					if (admitted !== undefined) await this.settle(record.id, key, admitted);
				})().catch((error: unknown) => console.warn(`agent ${record.id}: run not settled: ${String(error)}`));
			}
		}
		await this.releaseHeld();
	}

	/** A machine that may relay said hello, or relays more models now: what waited for one goes on. */
	machineConnected(): Promise<void> {
		return this.releaseHeld();
	}

	/** `machineConnected`'s name from when only the Mac relayed. */
	macConnected(): Promise<void> {
		return this.machineConnected();
	}

	private async releaseHeld(): Promise<void> {
		for (const [key, held] of Array.from(this.deps.kv.list<Held>({ prefix: HELD_PREFIX }))) {
			const record = this.deps.agents.live(held.agentId);
			if (record === undefined) {
				this.deps.kv.delete(key);
				continue;
			}
			await this.deliver(record, held, held.heldAt).catch((error: unknown) => console.warn(`agent ${held.agentId}: held work not delivered: ${String(error)}`));
		}
	}

	/** When a pause for a limit next lifts (local midnight), held work is skipped, or a failed mend is tried again. */
	nextDue(): number | undefined {
		// Held work already admitted whose submit failed waits for its retryAt (pushed below), not its Mac-wait deadline: that
		// one, once past, would bring the alarm back at once until the retry.
		const times: number[] = [];
		for (const [, held] of this.deps.kv.list<Held>({ prefix: HELD_PREFIX })) {
			const admitted = this.deps.kv.get<Reservation>(`${reservePrefix(held.agentId)}${held.requestId}`);
			if (admitted?.submissionId === undefined && admitted?.retryAt !== undefined) continue;
			times.push(held.heldAt + capsTiming.macWaitMs);
		}
		const records = this.deps.agents.list();
		if (records.some((record) => record.pausedReason === "cap")) times.push(this.nextMidnight());
		for (const record of records) for (const [, reservation] of this.reservations(record.id)) if (reservation.submissionId === undefined && reservation.retryAt !== undefined) times.push(reservation.retryAt);
		return times.length === 0 ? undefined : Math.min(...times);
	}

	/** An agent was deleted: what these kept for it goes (its held work is dropped; its helpers' records go with the purge). */
	forget(agentId: string): void {
		const kv = this.deps.kv;
		for (const prefix of [`agent-runs:${agentId}:`, sourcesPrefix(agentId), reservePrefix(agentId), admittedPrefix(agentId), outcomePrefix(agentId)]) for (const [key] of kv.list({ prefix })) kv.delete(key);
		kv.delete(seqKey(agentId));
		for (const [key, held] of kv.list<Held>({ prefix: HELD_PREFIX })) if (held.agentId === agentId) kv.delete(key);
		kv.delete(failuresKey(agentId));
		kv.delete(capDayKey(agentId));
		kv.delete(onceKey(agentId));
		kv.delete(holdsUserKey(agentId));
	}

	/**
	 * A helper's conversation was made for one of the user's (from the run in it that called for the helper): if that is
	 * an agent's, it is that agent's too, and work the agent started on its own when that run was.
	 */
	async attribute(helper: ConversationId | number, parent: ConversationId | number, ctx: Context = context, options: { readonly reader?: boolean } = {}): Promise<void> {
		const agentId = this.agentFor(parent);
		if (agentId === undefined) return;
		const unattended = this.deps.agentOf(parent) !== undefined && (await this.unattendedRun(parent as unknown as ConversationId, ctx));
		this.deps.kv.put(conversationAgentKey(helper as unknown as number), { agentId, ...(unattended ? { unattended: true } : {}), ...(options.reader === true ? { reader: true } : {}) } satisfies Attribution);
	}

	/** The agent an `ask_main` reader answers for; none for any other conversation (an agent's own is never one). */
	readerFor(conversationId: ConversationId | number): string | undefined {
		if (this.deps.agentOf(conversationId) !== undefined) return undefined;
		const attributed = this.deps.kv.get<Attribution>(conversationAgentKey(conversationId as unknown as number));
		return attributed?.reader === true ? attributed.agentId : undefined;
	}

	agentFor(conversationId: ConversationId | number): string | undefined {
		return this.deps.agentOf(conversationId) ?? this.deps.kv.get<Attribution>(conversationAgentKey(conversationId as unknown as number))?.agentId;
	}

	/** The agent over its daily limit whose unattended run started this helper; none for any other conversation. */
	private overHelper(conversationId: ConversationId | number): SpendCapped | undefined {
		const attributed = this.deps.kv.get<Attribution>(conversationAgentKey(conversationId as unknown as number));
		const record = attributed?.unattended === true ? this.deps.agents.live(attributed.agentId) : undefined;
		return record !== undefined && spentOver(record, this.today(record).usd) ? record : undefined;
	}

	/**
	 * For a helper's spend watch (after each of its answers): why it stops now, when an unattended run of an agent over
	 * its daily limit started it (the agent is paused for the day too). A helper the user's turn started runs on.
	 */
	async helperStop(conversationId: ConversationId | number): Promise<string | undefined> {
		const record = this.overHelper(conversationId);
		if (record === undefined) return undefined;
		await this.capReached(record);
		return `${record.name} reached its ${usd(record.dailyUsd)} daily limit`;
	}

	/** Why a tool can't run now: an unattended run of an agent over its daily limit, or a helper that run started. */
	private async blocked(conversationId: ConversationId, ctx: Context): Promise<string | undefined> {
		const helping = this.overHelper(conversationId);
		if (helping !== undefined) return `${helping.name}, which this work is for, reached its ${usd(helping.dailyUsd)} daily limit: tools don't run until midnight. Stop here, and say so in one line.`;
		const agentId = this.deps.agentOf(conversationId);
		const record = agentId === undefined ? undefined : this.deps.agents.live(agentId);
		if (record === undefined || !spentOver(record, this.today(record).usd) || !(await this.unattendedRun(conversationId, ctx))) return undefined;
		return `${record.name} reached its ${usd(record.dailyUsd)} daily limit: tools don't run in work it started on its own until midnight. Stop here, and say so in one line.`;
	}

	/**
	 * Before each request of an agent's or a helper's: why its task is stopped before the request is made, or undefined.
	 * A helper an agent's unattended run started, once that agent is over its daily limit (its spend watch acts only
	 * after an answer, and its tool block only on a tool: a helper a restart resumed, or one whose sibling just took the
	 * agent over, would make one more paid request). An agent's unattended run, when its work was counted on a day gone
	 * by and today's runs are full (`startsToday`).
	 */
	private async stopsBefore(api: HookApi, ctx: Context): Promise<string | undefined> {
		const agentId = this.deps.agentOf(api.conversationId);
		if (agentId === undefined) {
			const helping = this.overHelper(api.conversationId);
			if (helping === undefined) return undefined;
			await this.capReached(helping);
			const why = `${helping.name} reached its ${usd(helping.dailyUsd)} daily limit`;
			return (await this.stopTask(api)) ? why : undefined;
		}
		const record = this.deps.agents.live(agentId);
		if (record === undefined || !(await this.unattendedRun(api.conversationId, ctx))) return undefined;
		const refused = await this.startsToday(record, api.conversationId, ctx);
		if (refused.length === 0) return undefined;
		await this.capReached(record);
		const why = `${record.name} reached its ${record.runsPerDay} runs for today`;
		const lines = async () => {
			for (const each of refused) await this.note(record, `${why}, so ${each.what} came in without starting a run.`, `agent-refused:${each.requestId}`, each.content);
		};
		return (await this.stopTask(api, lines)) ? why : undefined;
	}

	/**
	 * An unattended run starting (its first request): its work is counted on today, the day it runs, not only the day it
	 * was admitted (a follow-up that waited past midnight behind the user's turn, or a reservation submitted again after
	 * midnight by a mend). Moved to today, each takes one of today's runs. With too few left for all the run answers
	 * (one run can answer several), none is moved and the whole run is refused, as `deliver` refuses work, rather than
	 * kept for tomorrow: a line for each has it for the agent's next turn. What it refuses. Only at the first request:
	 * started then (`started`, kept through a restart), a run's later requests, past midnight too, are neither counted
	 * again nor refused for the runs (its spend is still watched).
	 */
	private async startsToday(record: AgentRecord, conversationId: ConversationId, ctx: Context): Promise<{ readonly what: string; readonly content: string; readonly requestId: string }[]> {
		const kv = this.deps.kv;
		const inputs = new Set(((await this.deps.harness().snapshot(LiveDoc, conversationId, ctx))?.run?.inputs ?? []).map(String));
		const today = this.day();
		const answered = this.reservations(record.id).filter(([, reservation]) => reservation.submissionId !== undefined && inputs.has(reservation.submissionId));
		// Started already (an earlier request of this run): counted then.
		if (answered.some(([, reservation]) => reservation.started === true)) {
			for (const [key, reservation] of answered) if (reservation.started !== true) kv.put(key, { ...reservation, started: true } satisfies Reservation);
			return [];
		}
		const stale = answered.flatMap(([key, reservation]) => {
			const requestId = key.slice(reservePrefix(record.id).length);
			const admittedKey = `${admittedPrefix(record.id)}${requestId}`;
			return (reservation.day ?? kv.get<string>(admittedKey) ?? this.day(reservation.at)) === today ? [] : [{ key, reservation, requestId, admittedKey }];
		});
		const runs = kv.get<number>(runsKey(record.id, today)) ?? 0;
		if (record.runsPerDay !== null && stale.length > 0 && runs + stale.length > record.runsPerDay) {
			return stale.map(({ reservation, requestId }) => ({ what: reservation.what ?? "work it took on before midnight", content: reservation.content, requestId }));
		}
		// Each by who asked for it, as it was admitted: today's breakdown adds up to today's runs.
		for (const { reservation } of stale) this.count(record.id, today, reservation.source);
		for (const { admittedKey } of stale) kv.put(admittedKey, today);
		for (const [key, reservation] of answered) kv.put(key, { ...reservation, day: today, started: true } satisfies Reservation);
		return [];
	}

	private stopTask(api: HookApi, then?: () => Promise<void>): Promise<boolean> {
		return stopBeforeRequest(this.deps.harness(), api, then);
	}

	/**
	 * Before each request of an agent's: an unattended run over the limit is stopped (one a restart resumed after the
	 * answer that took it over, before its watch saw it: `checkSpend`), and whether it waits for the Mac, by its provider
	 * session (`relayWaits`).
	 */
	private async noteSession(api: HookApi, ctx: Context): Promise<void> {
		const agentId = this.deps.agentOf(api.conversationId);
		const record = agentId === undefined ? undefined : this.deps.agents.live(agentId);
		if (record === undefined) return;
		// Not waited for: the stop waits for this run's end, which this request is part of. Its abort cancels the request.
		if (spentOver(record, this.today(record).usd)) void this.checkSpend(api.conversationId, record.id).catch((error: unknown) => console.warn(`agent caps: ${String(error)}`));
		// Made at a conversation's first request, after this hook: that one request falls back (the default).
		const session = (await api.snapshot(ProviderDoc, api.conversationId, ctx))?.sessionId;
		if (session === undefined) return;
		this.waiting.set(session, record.whenMacSleeps === "wait" && (await this.unattendedRun(api.conversationId, ctx)));
	}

	/** For `relayProvider` (`RelayTarget.waits`): this request is an agent's set to wait, in a run it started on its own. */
	relayWaits(options?: SimpleStreamOptions): boolean {
		return options?.sessionId !== undefined && this.waiting.get(options.sessionId) === true;
	}

	/**
	 * Every agent's, and every helper's (a no-op but for one an agent's unattended run started): the tool block over the
	 * limit, the stop before a request (`stopsBefore`), and the relay's wait. None can fail a call by accident: a throw
	 * would block it, so the only one is the request's stop, once its task is aborted.
	 */
	extension() {
		return defineExtension({
			name: "agent-caps",
			hooks: [
				hook(ToolTask, {
					beforeTool: async (_call, api, ctx) => {
						try {
							const why = await this.blocked(api.conversationId, ctx);
							return why === undefined ? undefined : { block: why };
						} catch (error) {
							console.warn(`agent caps: ${String(error)}`);
							return undefined;
						}
					},
				}),
				hook(GenerationTask, {
					beforeRequest: async (_request, api, ctx) => {
						const stopped = await this.stopsBefore(api, ctx).catch((error: unknown) => {
							console.warn(`agent caps: ${String(error)}`);
							return undefined;
						});
						// Only once its task is signalled: the throw then ends the invocation (before that, it would be reported, and the request made).
						if (stopped !== undefined) throw new Error(`Stopped before the request: ${stopped}.`);
						await this.noteSession(api, ctx).catch((error: unknown) => console.warn(`agent caps: ${String(error)}`));
						return undefined;
					},
				}),
				// A compaction asks the model too, often before its run's first request: it waits, or not, as that run does.
				hook(CompactionTask, {
					beforeCompact: async (_compaction, api, ctx) => {
						await this.noteSession(api, ctx).catch((error: unknown) => console.warn(`agent caps: ${String(error)}`));
						return undefined;
					},
				}),
			],
		});
	}
}

/**
 * A request's task stopped before the request goes out (a `beforeRequest` hook's): its abort isn't waited for (it joins
 * this invocation, which the hook is part of), only its signal, after which the hook's throw ends the invocation without
 * the request. `then`, once the task has ended (a line written while it ran would wait for a boundary it never
 * reaches). Whether it was signalled; if not, the request goes, and the abort cancels it.
 */
export async function stopBeforeRequest(harness: Harness, api: HookApi, then?: () => Promise<void>): Promise<boolean> {
	const abort = harness.abortTask(api.taskId, context);
	void abort
		.then(async (result) => {
			if (result === "marked") await harness.waitForTask(api.taskId, context);
			await then?.();
		})
		.catch((error: unknown) => console.warn(`agent caps: ${String(error)}`));
	// The task's runtime, which the hook gets as its api.
	const signal = (api as HookApi & { readonly signal?: AbortSignal }).signal;
	if (signal === undefined) return false;
	const signalled = new Promise<void>((resolve) => (signal.aborted ? resolve() : signal.addEventListener("abort", () => resolve(), { once: true })));
	await Promise.race([signalled, abort.then(() => undefined, () => undefined)]);
	return signal.aborted;
}
