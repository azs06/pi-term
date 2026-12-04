import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { AssistantMessage, Models } from "@earendil-works/pi-ai";
import { isContextOverflow } from "@earendil-works/pi-ai/utils/overflow";
import { type Conversation, type ConversationId, type Harness, LiveDoc, type ModelRef } from "@earendil-works/pi-durable";
import { type AgentEvent, type AgentEventStream, watchEvents } from "./events.ts";
import { type Conversations, plainText, shortTitle } from "./conversations.ts";

/**
 * What a thread needs done after each run, which nothing else does for it (docs/threads.md §3.2): the main chat has
 * its own watcher (memory, push), and a thread's sockets come and go. One event stream per thread that is working,
 * started when a message is admitted to it, and at startup for each thread with work in flight or a run whose end was
 * never handled; it stops once the thread is idle after a run.
 *
 * At each run's end: the chat moves up the list, its words go into the search corpus, a new chat gets a title (the
 * first message at once, then a few words from the job model), a long one is compacted, calls the live hook missed are
 * reconciled, and the answer is pushed (`onAnswer`). Each run's end is bounded by the run's last entry, so a run that
 * starts meanwhile has none of its words taken for the one that ended. `handled_to` records the last run end whose work
 * was all done (or started, for a compaction, which the harness resumes itself): a thread with words past it had a run
 * end that nobody saw or that a restart cut short, and the answer pushed is the last one past it.
 */

const context = BACKGROUND_CONTEXT;

/** Room kept for the answer and the next message: a thread is compacted once its context is above this... */
export const COMPACT_RESERVE_TOKENS = 48_000;
/** ...or above this share of the window, whichever is lower. */
export const COMPACT_SHARE = 0.7;
/** What a compaction keeps word for word, at most (pi-durable's default)... */
export const KEEP_RECENT_TOKENS = 20_000;
/** ...and at most this share of the window, so a small model's compaction has something to summarize. */
export const KEEP_SHARE = 0.25;

/** The context size, in tokens, above which a thread is compacted after a run. */
export function compactionThreshold(contextWindow: number): number {
	const share = COMPACT_SHARE * contextWindow;
	// A window smaller than the reserve itself (a small local model) would compact after every run: use the share alone.
	return contextWindow > COMPACT_RESERVE_TOKENS ? Math.min(contextWindow - COMPACT_RESERVE_TOKENS, share) : share;
}

const TITLE_PROMPT =
	"You name chats. Reply with a title for the chat below: 3 to 6 words, in the language of the chat, plain text, no quotes, no final period. Reply with the title only.";

/** A model's title, cleaned: its first line without quotes, markup, or a final period. */
export function cleanTitle(text: string): string {
	const line = text.split("\n").map((l) => l.trim()).find(Boolean) ?? "";
	// Markdown the model wrote anyway (`**Trip** plans`, a link) as its words.
	return shortTitle(plainText(line.replace(/^(title:\s*)/i, "")).replace(/^[#*\s"'“”‘’`]+|[*\s"'“”‘’`]+$/g, "").replace(/[.。]$/, ""));
}

/** The run whose answer `onAnswer` hands on: its inputs when its end was seen, and the entries its end covers. */
export type AnsweredRun = { readonly inputs?: readonly string[]; readonly after: number; readonly upTo: number };

export type ThreadWatchersDeps = {
	readonly harness: () => Harness;
	readonly conversations: Conversations;
	readonly models: () => Pick<Models, "getModel" | "completeSimple"> | undefined;
	/** The model that names chats (the job model); none, or one this deployment can't serve, skips it. */
	readonly titleModel: () => ModelRef | undefined;
	/** Every batch of a thread's events (push notifications of entries). */
	readonly onEvents: (conversationId: ConversationId, events: readonly AgentEvent[]) => void;
	/**
	 * A run's end was handled: its last answer, for a push. `run.inputs`: the submissions the run answered, when its
	 * `run_end` was seen (an end found unhandled after a restart or an overflow has none); `after` and `upTo`: the
	 * entries the run's end covers, whose words say what it answered when its inputs are unknown.
	 */
	readonly onAnswer: (conversationId: ConversationId, text: string, run: AnsweredRun) => Promise<void>;
	/** Read the thread's transcript for calls the usage hook missed. */
	readonly reconcile: (conversation: Conversation) => Promise<void>;
	/** The title call's spend, for the usage ledger. */
	readonly recordCall: (reply: AssistantMessage, conversationId: ConversationId) => void;
	/** Tell whoever watches the thread something (a compaction after an overflow). */
	readonly notice: (conversationId: ConversationId, message: string) => void;
};

export class ThreadWatchers {
	private readonly streams = new Map<number, Promise<AgentEventStream | undefined>>();
	/** Work in progress after runs (titles, compactions), for tests and an orderly wait. */
	private readonly pending = new Set<Promise<unknown>>();
	/** Threads a watch was asked for while their stream was open: one that stops looks again, for a run started meanwhile. */
	private readonly again = new Set<number>();
	/** Each thread's run end being handled, so two never overlap (they would index and push the same answer). */
	private readonly ending = new Map<number, Promise<void>>();
	/** What each compaction in progress keeps word for word (`keepRecentTokens`). */
	private readonly keeping = new Set<{ readonly tokens: number }>();
	/** Threads with a compaction being started or in progress: never a second one beside it. */
	private readonly compacting = new Set<number>();
	/** Runs' ends wait on this: at startup, until every watcher (the main chat's too) is attached (`release`). */
	private gate: Promise<void> = Promise.resolve();
	private open: () => void = () => {};

	constructor(private readonly deps: ThreadWatchersDeps) {}

	/** Whether a thread's stream is open. */
	watching(id: number): boolean {
		return this.streams.has(id);
	}

	/** Resolves once runs' ends being handled, and what they started (titles, compactions), are done. */
	async settled(): Promise<void> {
		while (this.pending.size > 0 || this.ending.size > 0) await Promise.allSettled([...this.pending, ...this.ending.values()]);
	}

	/**
	 * Startup is over: every watcher is attached, so the runs' ends that `restore` found can be handled. Until then a
	 * compaction they start would resume the harness's scheduler, and the main chat's tasks could end unseen.
	 */
	release(): void {
		this.open();
	}

	/**
	 * The harness's `compaction.keepRecentTokens`, which is one setting for every conversation: the smallest that a
	 * compaction in progress asked for. Only threads compact (it is off for the rest), so nothing else reads it.
	 */
	keepRecentTokens(): number {
		return Math.min(KEEP_RECENT_TOKENS, ...[...this.keeping].map((keep) => keep.tokens));
	}

	private track(work: Promise<unknown>): void {
		const tracked = work.catch((error: unknown) => console.warn(`thread: ${String(error)}`)).finally(() => this.pending.delete(tracked));
		this.pending.add(tracked);
	}

	/**
	 * At startup, before the harness resumes its tasks: follow every thread with work left in flight by the instance
	 * before, then every one whose last run's end was never handled in full (it ended, but the instance stopped first).
	 * Their ends are handled once `release` is called.
	 */
	async restore(): Promise<void> {
		this.gate = new Promise((resolve) => {
			this.open = resolve;
		});
		const inspection = await this.deps.harness().inspect(context);
		const busy = new Set<number>([...inspection.tasks.map((task) => task.record.conversationId as unknown as number), ...inspection.submissions.map((s) => s.conversationId as unknown as number)]);
		const ids = this.deps.conversations.liveIds();
		for (const id of ids) if (busy.has(id)) await this.watch(id);
		for (const id of ids) if (busy.has(id)) await this.keepForResumed(id);
		for (const id of ids) {
			if (busy.has(id)) continue;
			const conversation = await this.deps.harness().conversation(id as ConversationId, context);
			if (conversation !== undefined && (await this.deps.conversations.unhandled(conversation))) await this.watch(id);
		}
	}

	/**
	 * Follow a thread until it is idle after a run. A message admitted to an idle thread starts its run in the same
	 * commit, so a stream opened after it and finding no run means the run is over already: its end is handled at once,
	 * if nobody handled it. Resolves once the stream is open.
	 */
	watch(id: number): Promise<void> {
		const open = this.streams.get(id);
		if (open !== undefined) {
			this.again.add(id);
			return open.then(() => undefined);
		}
		if (this.deps.conversations.live(id) === undefined) return Promise.resolve();
		this.again.delete(id);
		const opened = (async () => {
			const harness = this.deps.harness();
			const conversation = await harness.conversation(id as ConversationId, context);
			if (conversation === undefined) return undefined;
			const stream = await watchEvents(harness, conversation.id, context);
			// The newest entry seen: at a run's end, that run's last (carried explicitly by `tail` even if the window is empty).
			let seen = Math.max(lastEntry(stream.snapshot.entries), Number(stream.snapshot.tail ?? 0));
			let stopped = false;
			// Only once the thread is idle; a watch asked for while it closed may be for a run that started meanwhile.
			const stopIfIdle = async () => {
				if (stopped || (await harness.snapshot(LiveDoc, conversation.id, context))?.run !== undefined || stopped) return;
				stopped = true;
				if (this.streams.get(id) === opened) this.streams.delete(id);
				void stream.stop().catch(() => {});
				if (this.again.delete(id)) void this.watch(id);
			};
			// What came before the stream opened, as the message that started this run: the sidebar's last thing said.
			this.deps.onEvents(conversation.id, [stream.snapshot]);
			stream.start(async (events) => {
				this.deps.onEvents(conversation.id, events);
				if (events.some((event) => event.type === "run_start")) this.deps.conversations.changed();
				for (const event of events) {
					if (event.type === "message_end" || event.type === "entry_appended") seen = Math.max(seen, event.entry.id as unknown as number);
					else if (event.type === "tool_execution_end" && event.entry !== undefined) seen = Math.max(seen, event.entry.id as unknown as number);
					else if (event.type === "snapshot") seen = Math.max(seen, lastEntry(event.entries), Number(event.tail ?? 0));
					// Not awaited: the stream goes on (pushes of the next run's entries) while the end is handled.
					// A snapshot (an overflow) may hide a run's end: one with no run handles what is unhandled.
					if (event.type === "run_end" || (event.type === "snapshot" && event.run === undefined)) this.track(this.ended(conversation, seen, event.type === "run_end" ? event.inputs.map(String) : undefined).then(stopIfIdle));
				}
			});
			// A stream that gave up (a read failed while its events were made) would never tell of the run's end: the
			// thread is watched again, and a run that ended meanwhile is found unhandled by the new stream's snapshot.
			void stream.closed.then((end) => {
				if (end.kind !== "listener_error" || stopped) return;
				stopped = true;
				if (this.streams.get(id) === opened) this.streams.delete(id);
				void this.watch(id);
			});
			this.deps.conversations.changed();
			if (stream.snapshot.run === undefined) {
				const upTo = seen;
				this.track(
					(async () => {
						if (await this.deps.conversations.unhandled(conversation)) await this.ended(conversation, upTo);
						await stopIfIdle();
					})(),
				);
			}
			return stream;
		})().catch((error: unknown) => {
			console.warn(`thread ${id} not watched: ${String(error)}`);
			if (this.streams.get(id) === opened) this.streams.delete(id);
			return undefined;
		});
		this.streams.set(id, opened);
		return opened.then(() => undefined);
	}

	/** One run of the thread ended, at entry `upTo`, answering `inputs`: handled after any end of it still being handled. */
	private ended(conversation: Conversation, upTo: number, inputs?: readonly string[]): Promise<void> {
		const id = conversation.id as unknown as number;
		const next = (this.ending.get(id) ?? Promise.resolve()).then(() => this.gate).then(() => this.handleEnd(conversation, upTo, inputs));
		const settled = next.catch(() => {});
		this.ending.set(id, settled);
		void settled.then(() => {
			if (this.ending.get(id) === settled) this.ending.delete(id);
		});
		return next;
	}

	/**
	 * The run that ended at entry `upTo`: its words indexed, its answer pushed, then its title, compaction and reconcile,
	 * and only once those are done (or failed) is it marked handled, so a restart in between handles it again.
	 */
	private async handleEnd(conversation: Conversation, upTo: number, inputs?: readonly string[]): Promise<void> {
		const id = conversation.id as unknown as number;
		const row = this.deps.conversations.live(id);
		if (row === undefined) return; // deleted meanwhile: nothing of it is kept or shown
		if (upTo <= row.handledTo) return this.deps.conversations.changed(); // handled already (a restart, a snapshot)
		this.deps.conversations.touch(id);
		await this.deps.conversations.indexText(conversation, upTo).catch((error: unknown) => console.warn(`thread ${id} not indexed: ${String(error)}`));
		if (this.deps.conversations.live(id) === undefined) return; // deleted while it was indexed
		// A temporary chat has no search corpus, and its push says only that it answered (`onAnswer` with no words).
		const temp = row.kind === "temp";
		const answer = temp
			? (await this.deps.conversations.answered(conversation, row.handledTo, upTo).catch(() => false))
				? ""
				: undefined
			: this.deps.conversations.lastText(id, "assistant", row.handledTo, upTo);
		const work: Promise<unknown>[] = [];
		// Delivered before the run counts as handled, so a restart before the push sends it then.
		if (answer !== undefined) work.push(this.deps.onAnswer(conversation.id, answer, { inputs, after: row.handledTo, upTo }));
		// The first run's end (handled again, after a restart cut it short: named again), or the first since a temporary
		// chat with nothing said was kept. A temporary chat gets no title.
		if (!temp && row.titleAuto && (row.handledTo === 0 || row.title === "")) {
			const first = this.deps.conversations.firstText(id, "user");
			if (first !== undefined && this.deps.conversations.autoTitle(id, first)) work.push(this.nameChat(conversation, first));
		}
		work.push(this.compactIfLong(conversation), this.deps.reconcile(conversation));
		for (const result of await Promise.allSettled(work)) if (result.status === "rejected") console.warn(`thread ${id}: ${String(result.reason)}`);
		this.deps.conversations.setHandledTo(id, upTo);
		this.deps.conversations.changed();
	}

	/**
	 * A temporary chat kept as a thread: named as a thread is after its first run (its first message at once, then a
	 * few words from the title model), unless the user named it. Resolves once the name is set.
	 */
	nameKept(conversation: Conversation): Promise<void> {
		const id = conversation.id as unknown as number;
		const row = this.deps.conversations.live(id);
		const first = this.deps.conversations.firstText(id, "user");
		if ((row?.kind !== "thread" && row?.kind !== "session") || !row.titleAuto || first === undefined || !this.deps.conversations.autoTitle(id, first)) return Promise.resolve();
		this.deps.conversations.changed();
		const naming = this.nameChat(conversation, first);
		this.track(naming);
		return naming.catch(() => {});
	}

	/** A few words for a new chat from the title model, once its first answer is in; the user's own title stays. */
	private async nameChat(conversation: Conversation, asked: string): Promise<void> {
		const id = conversation.id as unknown as number;
		const ref = this.deps.titleModel();
		const models = this.deps.models();
		const model = ref === undefined ? undefined : models?.getModel(ref.provider, ref.modelId);
		if (models === undefined || model === undefined) return;
		const answer = this.deps.conversations.firstText(id, "assistant") ?? "";
		const chat = `User: ${asked.slice(0, 1500)}${answer ? `\n\nAssistant: ${answer.slice(0, 1500)}` : ""}`;
		const reply = await models.completeSimple(model, { systemPrompt: TITLE_PROMPT, messages: [{ role: "user", content: chat, timestamp: Date.now() }] }, { maxTokens: 40 });
		this.deps.recordCall(reply, conversation.id);
		if (reply.stopReason === "error") throw new Error(`no title: ${reply.errorMessage ?? "the model failed"}`);
		const title = cleanTitle(reply.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n"));
		if (title !== "" && this.deps.conversations.autoTitle(id, title)) this.deps.conversations.changed();
	}

	/**
	 * Threads have no OptChat view, and the harness's own compaction is off for every conversation (the main chat's view
	 * replaces it), so a thread is compacted by hand (docs/threads.md §6): after a run whose last request was near the
	 * model's window, or one that overflowed it, which then tells the user to send again. Not again over a request a
	 * compaction already followed (a run's end handled twice, after a restart), nor beside one being started or in
	 * progress. Resolves once the compaction is started (the harness resumes it after a restart); it is waited for apart.
	 */
	private async compactIfLong(conversation: Conversation): Promise<void> {
		const id = conversation.id as unknown as number;
		if (this.compacting.has(id)) return;
		this.compacting.add(id);
		let started = false;
		try {
			started = await this.startCompaction(conversation);
		} finally {
			if (!started) this.compacting.delete(id);
		}
	}

	/** `compactIfLong`'s check and start; true when a compaction started (its wait then clears `compacting`). */
	private async startCompaction(conversation: Conversation): Promise<boolean> {
		const harness = this.deps.harness();
		if ((await harness.snapshot(LiveDoc, conversation.id, context))?.compactions?.length) return false;
		const page = await conversation.entries({}, 20, undefined, context);
		const last = page.items.findIndex((entry) => entry.kind === "pi.assistant");
		const message = page.items[last]?.model?.[0] as AssistantMessage | undefined;
		if (message === undefined || page.items.slice(0, last).some((entry) => entry.kind === "pi.compaction")) return false;
		const window = await this.windowOf(conversation);
		if (message.stopReason === "error" && isContextOverflow(message, window > 0 ? window : undefined)) {
			await this.compact(conversation, window, () => this.deps.notice(conversation.id, "This chat was condensed to fit the model. Send your message again."));
			return true;
		}
		const usage = message.usage;
		const used = (usage?.input ?? 0) + (usage?.cacheRead ?? 0) + (usage?.cacheWrite ?? 0);
		if (!(window > 0 && used > compactionThreshold(window))) return false;
		await this.compact(conversation, window);
		return true;
	}

	/** The context window of the thread's model; 0 when the registry doesn't know it. */
	private async windowOf(conversation: Conversation): Promise<number> {
		const agent = await conversation.agent(context);
		const model = agent.model === undefined ? undefined : this.deps.models()?.getModel(agent.model.provider, agent.model.modelId);
		return model?.contextWindow ?? 0;
	}

	/**
	 * A compaction the instance before started is resumed by the harness, which reads `keepRecentTokens` when it picks
	 * the cut: ask again for what fits this thread's window until it settles, as `compact` did when it started it.
	 */
	private async keepForResumed(id: number): Promise<void> {
		const harness = this.deps.harness();
		const compactions = (await harness.snapshot(LiveDoc, id as ConversationId, context))?.compactions ?? [];
		if (!compactions.length) return;
		const conversation = await harness.conversation(id as ConversationId, context);
		if (conversation === undefined) return;
		const window = await this.windowOf(conversation);
		if (!(window > 0)) return;
		this.compacting.add(id);
		const keeps = compactions.map(() => ({ tokens: Math.floor(KEEP_SHARE * window) }));
		for (const keep of keeps) this.keeping.add(keep);
		// Waited for once startup is over (`release`): a wait resumes the harness's tasks, the main chat's with them.
		this.track(
			this.gate
				.then(() => Promise.allSettled(compactions.map((compaction) => harness.waitForTask(compaction.taskId, context))))
				.finally(() => {
					for (const keep of keeps) this.keeping.delete(keep);
					this.compacting.delete(id);
				}),
		);
	}

	/**
	 * Start compacting the thread, keeping word for word what fits its window (`keepRecentTokens`); once started, it is
	 * waited for apart (then `done`), and the thread leaves `compacting`.
	 */
	private async compact(conversation: Conversation, window: number, done?: () => void): Promise<void> {
		const id = conversation.id as unknown as number;
		const keep = { tokens: window > 0 ? Math.floor(KEEP_SHARE * window) : KEEP_RECENT_TOKENS };
		this.keeping.add(keep);
		let task: Awaited<ReturnType<Conversation["compact"]>>;
		try {
			task = await conversation.compact(undefined, context);
		} catch (error) {
			this.keeping.delete(keep);
			throw error;
		}
		this.track(
			(async () => {
				try {
					await this.deps.harness().waitForTask(task, context);
					done?.();
				} finally {
					this.keeping.delete(keep);
					this.compacting.delete(id);
				}
			})(),
		);
	}
}

/** The newest of these entries' ids; 0 for none. */
function lastEntry(entries: readonly { readonly id: unknown }[]): number {
	return entries.reduce((last, entry) => Math.max(last, entry.id as number), 0);
}
