import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { type AgentChange, type Conversation, type ConversationId, type Harness, UsageDoc, watchEvents } from "@earendil-works/pi-durable";
import { HELPER_CAP_USD } from "./extension.ts";

/** How a helper's report starts, in the chat it comes into as a message: framed as not the user's (src/agents/extension.ts `readChat`). */
export const BACKGROUND_REPORT_PREFIX = "[Background helper ";

/**
 * Background helpers: a helper the agent doesn't wait for. It works in an ownerless side conversation (like a
 * scheduled job's), so the chat goes on; when it finishes, its answer comes into the chat that started it (the main
 * chat, or a thread: `deliverTo`, src/conversations/deliver.ts) as a follow-up message, which the agent then answers.
 * Runs are kept in storage and followed again after a restart; the request ids keep the task and the report from being
 * sent twice. Capped like foreground helpers, with more time. Deleting the thread stops its helpers, and their answers
 * are dropped.
 */

const context = BACKGROUND_CONTEXT;

/**
 * `reportAttempts`: how often a finished run's report is put into its chat before it is given up on (the run then
 * stops counting as running, so it frees its place under MAX_BACKGROUND), `reportRetryMs` apart, growing each time.
 */
export const backgroundTiming = { runMs: 20 * 60_000, reportAttempts: 3, reportRetryMs: 2_000 };
export const MAX_BACKGROUND = 3;
const runKey = (id: string) => `helper-run:${id}`;
/** A run's report's requestId: a rerun of the report submits nothing new. */
const reportRequestId = (id: string) => `background-report:${id}`;
/**
 * A thread's background helper's conversation, by its id: the thread it reports to. Kept after the run is done (its
 * conversation holds the task, what it read, and its answer) until the purge takes the conversation, so deleting the
 * thread takes its helpers' conversations too, however long ago they reported.
 */
export const HELPER_THREAD_PREFIX = "helper-thread:";
export const helperThreadKey = (conversationId: number) => `${HELPER_THREAD_PREFIX}${conversationId}`;

/** The conversations of the background helpers a thread started, done or not. */
export function helpersOf(kv: SyncKvStorage, deliverTo: number): number[] {
	return Array.from(kv.list<number>({ prefix: HELPER_THREAD_PREFIX }), ([key, of]) => (of === deliverTo ? Number(key.slice(HELPER_THREAD_PREFIX.length)) : undefined)).filter((id) => id !== undefined);
}

export type BackgroundRun = {
	readonly id: string;
	readonly title: string;
	readonly task: string;
	readonly machine: boolean;
	readonly conversationId: ConversationId;
	readonly startedAt: number;
	/** The thread that started it; none for the main chat (and every run from before threads had helpers). */
	readonly deliverTo?: number;
};

export type BackgroundDeps = {
	readonly kv: SyncKvStorage;
	readonly harness: () => Harness;
	readonly root: () => Conversation;
	/** A thread to report into, or undefined for one deleted since (the answer is dropped). */
	readonly target?: (deliverTo: number) => Promise<Conversation | undefined>;
	/** A report went into a thread: its run needs following (push, index), as a message the user sent does. */
	readonly delivered?: (deliverTo: number) => Promise<void>;
	/** The helper's model and extensions, with or without the machine; `parent` is the chat that starts it (the main chat's for Main). */
	readonly agentFor: (machine: boolean, parent?: ConversationId) => AgentChange;
	/**
	 * Put the report into the chat it goes to: true when it started a run there that `delivered` must follow. Absent:
	 * submitted as a follow-up. An agent's chat gates it (src/agents/caps.ts, which follows a run it starts itself): held
	 * while the agent waits for the Mac, or written down without a run. `helper` is the helper's own conversation.
	 */
	readonly report?: (into: Conversation, deliverTo: number | undefined, report: { readonly content: string; readonly requestId: string; readonly what: string }, helper: ConversationId) => Promise<boolean>;
	/**
	 * A helper is about to start from the run going in `starter` (the main chat or `deliverTo`): its report's
	 * `requestId` takes that run's place in a chain of messages between agents (src/agents/messages.ts `carry`). A
	 * reason means the chain is full: the helper isn't started, and the reason is the tool's error.
	 */
	readonly carry?: (requestId: string, starter: ConversationId) => Promise<string | undefined>;
	/** The helper carried for `requestId` failed to start before its run was kept: its place in the chain goes back. */
	readonly release?: (requestId: string) => void;
	/**
	 * A helper's conversation was made for a chat (`deliverTo`, or the main chat's id): an agent's helper's spend counts
	 * against the agent, and one a run bound by what it answers started is bound too (src/agent-do.ts `attributeHelper`).
	 */
	readonly attribute?: (helper: ConversationId, deliverTo: number) => Promise<void>;
	/** After each of a helper's answers: why it stops now beyond its own limit (its agent's daily limit, src/agents/caps.ts). */
	readonly stopFor?: (helper: ConversationId) => Promise<string | undefined>;
	/** Keep the object awake while runs are going (its alarm). */
	readonly keepAlive: () => Promise<void>;
};

async function spentBy(harness: Harness, id: ConversationId): Promise<number> {
	const usage = await harness.snapshot(UsageDoc, id, context);
	return [...Object.values(usage?.models ?? {}), ...Object.values(usage?.tools ?? {})].reduce((sum, u) => sum + ((u as { cost?: { total?: number } }).cost?.total ?? 0), 0);
}

async function lastAnswer(conversation: Conversation): Promise<string> {
	const page = await conversation.entries({}, 50, undefined, context);
	for (const entry of page.items) {
		if (entry.kind !== "pi.assistant") continue;
		const content = (entry.model?.[0] as { content?: unknown } | undefined)?.content;
		const text = Array.isArray(content) ? content.flatMap((part) => (part?.type === "text" ? [String(part.text)] : [])).join("\n").trim() : "";
		if (text) return text;
	}
	return "";
}

export class BackgroundHelpers {
	private readonly following = new Map<string, Promise<void>>();

	constructor(private readonly deps: BackgroundDeps) {}

	running(): BackgroundRun[] {
		return Array.from(this.deps.kv.list<BackgroundRun>({ prefix: "helper-run:" }), ([, run]) => run).sort((a, b) => a.startedAt - b.startedAt);
	}

	get busy(): boolean {
		return this.following.size > 0;
	}

	/** Start one; resolves once its task is submitted. `id` is the starting tool call's, so a rerun finds the same run. */
	async start(id: string, title: string, task: string, machine: boolean, deliverTo?: number): Promise<BackgroundRun> {
		const existing = this.deps.kv.get<BackgroundRun>(runKey(id));
		if (existing !== undefined) return existing;
		if (this.running().length >= MAX_BACKGROUND) throw new Error(`at most ${MAX_BACKGROUND} background helpers run at once; wait for one to report`);
		const refused = await this.deps.carry?.(reportRequestId(id), deliverTo === undefined ? this.deps.root().id : (deliverTo as unknown as ConversationId));
		if (refused !== undefined) throw new Error(refused);
		let run: BackgroundRun;
		try {
			const conversation = await this.deps.harness().createConversation({ ownership: { kind: "ownerless" }, agent: this.deps.agentFor(machine, deliverTo === undefined ? this.deps.root().id : (deliverTo as unknown as ConversationId)) }, context);
			run = { id, title: title.slice(0, 80), task, machine, conversationId: conversation.id, startedAt: Date.now(), ...(deliverTo === undefined ? {} : { deliverTo }) };
			if (deliverTo !== undefined) this.deps.kv.put(helperThreadKey(conversation.id as unknown as number), deliverTo);
			await this.deps.attribute?.(conversation.id, deliverTo ?? (this.deps.root().id as unknown as number));
		} catch (error) {
			// Not started, and nothing will follow it: the next call has another id, so its chain slot would be lost.
			this.deps.release?.(reportRequestId(id));
			throw error;
		}
		this.deps.kv.put(runKey(id), run);
		await this.deps.keepAlive();
		void this.follow(run);
		return run;
	}

	/**
	 * A thread was deleted: its helpers still running stop, and each one's follower then finds the thread gone and drops
	 * the answer. Returns the conversations of all it started, done or not, which hold the thread's words, for the purge.
	 */
	async cancelFor(deliverTo: number): Promise<ConversationId[]> {
		for (const run of this.running().filter((each) => each.deliverTo === deliverTo)) {
			const conversation = await this.deps.harness().conversation(run.conversationId, context);
			// Not awaited: an abort waits for the helper's tools to stop.
			void conversation?.abort(context).catch((error: unknown) => console.warn(`background helper ${run.id} not stopped: ${String(error)}`));
		}
		return helpersOf(this.deps.kv, deliverTo) as unknown as ConversationId[];
	}

	async reattach(): Promise<void> {
		for (const run of this.running()) void this.follow(run);
	}

	private follow(run: BackgroundRun): Promise<void> {
		const already = this.following.get(run.id);
		if (already !== undefined) return already;
		const followed = (async () => {
			const harness = this.deps.harness();
			const conversation = await harness.conversation(run.conversationId, context);
			// Its thread deleted before it got going (a restart in between): nothing would read the answer.
			if (conversation === undefined || (run.deliverTo !== undefined && (await this.deps.target?.(run.deliverTo)) === undefined)) {
				this.deps.kv.delete(runKey(run.id));
				return;
			}
			let stopped: string | undefined;
			const stop = (why: string) => {
				if (stopped !== undefined) return;
				stopped = why;
				void conversation.abort(context).catch(() => {});
			};
			const timer = setTimeout(() => stop(`it ran longer than ${Math.round(backgroundTiming.runMs / 60_000)} min`), Math.max(0, run.startedAt + backgroundTiming.runMs - Date.now()));
			const stream = await watchEvents(harness, run.conversationId, context);
			stream.start(async (events) => {
				if (!events.some((event) => event.type === "message_end")) return;
				if ((await spentBy(harness, run.conversationId)) >= HELPER_CAP_USD) stop(`it reached the $${HELPER_CAP_USD.toFixed(2)} limit`);
				const why = await this.deps.stopFor?.(run.conversationId).catch(() => undefined);
				if (why !== undefined) stop(why);
			});
			let failure: string | undefined;
			try {
				const submission = await conversation.submit({ type: "input", content: run.task, requestId: `background:${run.id}` }, context);
				await submission.wait(context);
			} catch (error) {
				failure = error instanceof Error ? error.message : String(error);
			} finally {
				clearTimeout(timer);
				await stream.stop().catch(() => {});
			}
			const answer = await lastAnswer(conversation).catch(() => "");
			const spent = await spentBy(harness, run.conversationId).catch(() => 0);
			const outcome = stopped ? `was stopped: ${stopped}` : failure ? `failed: ${failure}` : answer ? "finished" : "finished without an answer";
			const report = [`${BACKGROUND_REPORT_PREFIX}"${run.title}" ${outcome}. Its answer, for you to act on or pass to the user:]`, answer, `(helper spent $${spent.toFixed(4)})`].filter(Boolean).join("\n");
			// A follow-up, so it waits for any run in progress rather than steering it.
			const deliver = async (): Promise<boolean> => {
				const into = run.deliverTo === undefined ? this.deps.root() : await this.deps.target?.(run.deliverTo);
				if (into === undefined) {
					console.warn(`background helper ${run.id}: its answer is dropped, chat ${run.deliverTo} is gone`);
					return false;
				}
				if (this.deps.report !== undefined) return this.deps.report(into, run.deliverTo, { content: report, requestId: reportRequestId(run.id), what: `background helper "${run.title}"'s report` }, run.conversationId);
				await into.submit({ type: "input", content: report, requestId: reportRequestId(run.id), whenBusy: "followUp" }, context);
				return true;
			};
			// Tried again a few times (its request id makes a delivery that did land, then threw, the same one), then given
			// up: a run kept after its report failed would count against MAX_BACKGROUND, listed as running, until a restart.
			let started = false;
			for (let attempt = 1; ; attempt++) {
				try {
					started = await deliver();
					break;
				} catch (error) {
					if (attempt >= backgroundTiming.reportAttempts) {
						console.error(`background helper ${run.id}: its report could not be delivered (${attempt} tries), dropped: ${String(error)}`);
						break;
					}
					console.warn(`background helper ${run.id}: report not delivered (try ${attempt}), trying again: ${String(error)}`);
					await new Promise((resolve) => setTimeout(resolve, backgroundTiming.reportRetryMs * attempt));
				}
			}
			this.deps.kv.delete(runKey(run.id));
			if (started && run.deliverTo !== undefined) await this.deps.delivered?.(run.deliverTo).catch((error: unknown) => console.warn(`background helper ${run.id}: ${String(error)}`));
			await this.deps.keepAlive();
		})()
			.catch((error) => console.error(`background helper ${run.id}: ${String(error)}`))
			.finally(() => this.following.delete(run.id));
		this.following.set(run.id, followed);
		return followed;
	}
}
