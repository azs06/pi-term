import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { AssistantMessage, Models } from "@earendil-works/pi-ai";
import { isContextOverflow } from "@earendil-works/pi-ai/utils/overflow";
import { type AgentEvent, type AgentEventStream, type Conversation, type ConversationId, type Harness, LiveDoc, type ModelRef, watchEvents } from "@earendil-works/pi-durable";
import { type Conversations, shortTitle } from "./conversations.ts";

/**
 * What a thread needs done after each run, which nothing else does for it (docs/threads.md §3.2): the main chat has
 * its own watcher (memory, push), and a thread's sockets come and go. One event stream per thread that is working,
 * started when a message is admitted to it, and at startup for each thread with work in flight; it stops once the
 * thread is idle after a run.
 *
 * At each run's end: the chat moves up the list, its words go into the search corpus, a new chat gets a title (the
 * first message at once, then a few words from the job model), a long one is compacted, calls the live hook missed are
 * reconciled, and the answer is pushed (by `onEvents`, which sees every batch).
 */

const context = BACKGROUND_CONTEXT;

/** Room kept for the answer and the next message: a thread is compacted once its context is above this... */
export const COMPACT_RESERVE_TOKENS = 48_000;
/** ...or above this share of the window, whichever is lower. */
export const COMPACT_SHARE = 0.7;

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
	return shortTitle(line.replace(/^(title:\s*)/i, "").replace(/^[#*\s"'“”‘’`]+|[*\s"'“”‘’`]+$/g, "").replace(/[.。]$/, ""));
}

export type ThreadWatchersDeps = {
	readonly harness: () => Harness;
	readonly conversations: Conversations;
	readonly models: () => Pick<Models, "getModel" | "completeSimple"> | undefined;
	/** The model that names chats (the job model); none, or one this deployment can't serve, skips it. */
	readonly titleModel: () => ModelRef | undefined;
	/** Every batch of a thread's events (push notifications). */
	readonly onEvents: (conversationId: ConversationId, events: readonly AgentEvent[]) => void;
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

	constructor(private readonly deps: ThreadWatchersDeps) {}

	/** Whether a thread's stream is open. */
	watching(id: number): boolean {
		return this.streams.has(id);
	}

	/** Resolves once what runs' ends started (titles, compactions) is done. */
	async settled(): Promise<void> {
		while (this.pending.size > 0) await Promise.allSettled([...this.pending]);
	}

	private track(work: Promise<unknown>): void {
		const tracked = work.catch((error: unknown) => console.warn(`thread: ${String(error)}`)).finally(() => this.pending.delete(tracked));
		this.pending.add(tracked);
	}

	/** At startup: follow every thread with work left in flight by the instance before. */
	async restore(): Promise<void> {
		const inspection = await this.deps.harness().inspect(context);
		const busy = new Set<number>([...inspection.tasks.map((task) => task.record.conversationId as unknown as number), ...inspection.submissions.map((s) => s.conversationId as unknown as number)]);
		for (const id of this.deps.conversations.liveIds()) if (busy.has(id)) await this.watch(id);
	}

	/**
	 * Follow a thread until it is idle after a run. A message admitted to an idle thread starts its run in the same
	 * commit, so a stream opened after it and finding no run means the run is over already: its end is handled at once.
	 */
	watch(id: number): Promise<void> {
		if (this.streams.has(id) || this.deps.conversations.live(id) === undefined) return Promise.resolve();
		const opened = (async () => {
			const harness = this.deps.harness();
			const conversation = await harness.conversation(id as ConversationId, context);
			if (conversation === undefined) return undefined;
			const stream = await watchEvents(harness, conversation.id, context);
			const stop = () => {
				if (this.streams.get(id) === opened) this.streams.delete(id);
				void stream.stop().catch(() => {});
			};
			stream.start(async (events) => {
				this.deps.onEvents(conversation.id, events);
				if (events.some((event) => event.type === "run_start")) this.deps.conversations.changed();
				if (!events.some((event) => event.type === "run_end")) return;
				await this.ended(conversation);
				if ((await harness.snapshot(LiveDoc, conversation.id, context))?.run === undefined) stop();
			});
			this.deps.conversations.changed();
			if (stream.snapshot.run === undefined) {
				await this.ended(conversation);
				stop();
			}
			return stream;
		})().catch((error: unknown) => {
			console.warn(`thread ${id} not watched: ${String(error)}`);
			this.streams.delete(id);
			return undefined;
		});
		this.streams.set(id, opened);
		return opened.then(() => undefined);
	}

	/** One run of the thread ended. */
	private async ended(conversation: Conversation): Promise<void> {
		const id = conversation.id as unknown as number;
		const row = this.deps.conversations.live(id);
		if (row === undefined) return; // deleted meanwhile: nothing of it is kept or shown
		this.deps.conversations.touch(id);
		await this.deps.conversations.indexText(conversation).catch((error: unknown) => console.warn(`thread ${id} not indexed: ${String(error)}`));
		if (row.titleAuto && row.title === "") {
			const first = this.deps.conversations.firstText(id, "user");
			if (first !== undefined && this.deps.conversations.autoTitle(id, first)) this.track(this.nameChat(conversation, first));
		}
		this.track(this.compactIfLong(conversation));
		this.track(this.deps.reconcile(conversation));
		this.deps.conversations.changed();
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
	 * model's window, or one that overflowed it, which then tells the user to send again.
	 */
	private async compactIfLong(conversation: Conversation): Promise<void> {
		const harness = this.deps.harness();
		if ((await harness.snapshot(LiveDoc, conversation.id, context))?.compactions?.length) return;
		const page = await conversation.entries({}, 20, undefined, context);
		const message = page.items.find((entry) => entry.kind === "pi.assistant")?.model?.[0] as AssistantMessage | undefined;
		if (message === undefined) return;
		const agent = await conversation.agent(context);
		const model = agent.model === undefined ? undefined : this.deps.models()?.getModel(agent.model.provider, agent.model.modelId);
		const window = model?.contextWindow ?? 0;
		if (message.stopReason === "error" && isContextOverflow(message, window > 0 ? window : undefined)) {
			const task = await conversation.compact(undefined, context);
			await harness.waitForTask(task, context);
			this.deps.notice(conversation.id, "This chat was condensed to fit the model. Send your message again.");
			return;
		}
		const usage = message.usage;
		const used = (usage?.input ?? 0) + (usage?.cacheRead ?? 0) + (usage?.cacheWrite ?? 0);
		if (window > 0 && used > compactionThreshold(window)) await conversation.compact(undefined, context);
	}
}
