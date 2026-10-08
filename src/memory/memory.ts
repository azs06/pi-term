import type { Context as ChordContext } from "@earendil-works/chord";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Api, AssistantMessage, Context, Message, Model, Models, ThinkingLevel } from "@earendil-works/pi-ai";
import type { Conversation, EntryRecord, ModelRef } from "@earendil-works/pi-durable";
import { entryToMessages } from "./log.ts";
import { COMPACT, SCALE } from "./prompts.ts";
import { MemoryStore } from "./store.ts";
import { allBuilt, append, bytes, end, firstUnbuilt, fit, type Part, PLACEHOLDER, refold, render, renderBare, renderLine, span, start, viewBefore } from "./view.ts";

export type MemoryOptions = {
	/** Target bytes of one summary line (spec NODE). */
	readonly node: number;
	/** Byte budget of the view (spec VIEW). */
	readonly view: number;
	/** Compactor calls at once (spec JOBS). */
	readonly jobs: number;
	/** Attempts per node to get under `node` (spec TRIES). */
	readonly tries: number;
	/** Wait before retrying a failed node (spec RETRY). Fixed, never exponential: the next turn waits on it. */
	readonly retryMs: number;
	/** Longest a turn waits for its view to be summarized before going ahead with placeholders. */
	readonly settleMs: number;
	/** A compactor that has only failed for this long stops retrying (and keeping the object awake) until new activity. */
	readonly stallMs: number;
	readonly compactor: ModelRef;
	readonly compactorReasoning?: ThinkingLevel;
};

export const DEFAULT_MEMORY_OPTIONS: MemoryOptions = {
	node: 512,
	view: 128_000,
	jobs: 8,
	tries: 5,
	retryMs: 10_000,
	settleMs: 90_000,
	stallMs: 10 * 60_000,
	compactor: { provider: "deepseek", modelId: "deepseek-flash" },
	// Without reasoning, Flash summarized the context instead of the message (a reply tagged as the user's words).
	compactorReasoning: "high",
};

const context = BACKGROUND_CONTEXT;
const nodeKey = (l: number, i: number) => `${l}:${i}`;

/** Cut text to at most `limit` UTF-8 bytes without splitting a character. */
export function cutBytes(text: string, limit: number): string {
	const encoded = new TextEncoder().encode(text);
	if (encoded.byteLength <= limit) return text;
	return new TextDecoder().decode(encoded.slice(0, limit)).replace(/�$/, "");
}

function assistantText(message: AssistantMessage): string {
	return message.content
		.filter((block) => block.type === "text")
		.map((block) => (block as { text: string }).text)
		.join("")
		.trim();
}

export class Memory {
	readonly store: MemoryStore;
	private view: Part[];
	private readonly busy = new Set<string>();
	private readonly reported = new Set<string>();
	private readonly waiters = new Set<() => void>();
	private indexing: Promise<void> = Promise.resolve();
	/** Bumped by `rebuild()`, so compactor calls started before it cannot write into the new tree. */
	private generation = 0;
	/** Compactor spend, for display. */
	private spend = 0;
	private lastProgressAt = Date.now();

	constructor(
		storage: DurableObjectStorage,
		private readonly conversation: () => Conversation,
		private readonly models: () => Models,
		private readonly options: MemoryOptions = DEFAULT_MEMORY_OPTIONS,
		private readonly log: (message: string) => void = (message) => console.log(`[memory] ${message}`),
	) {
		this.store = new MemoryStore(storage);
		this.view = this.store.view() ?? refold(this.store.total, this.store, options.view);
		this.spend = Number(this.store.meta("compactor_spend") ?? 0);
	}

	/**
	 * Begin the log at the transcript's current end on first use, so earlier history is never remembered. Later calls
	 * do nothing.
	 */
	async startFreshIfNew(): Promise<void> {
		if (this.store.meta("last_entry") !== undefined) return;
		const page = await this.conversation().entries({}, 1, undefined, context);
		const startEntry = String((page.items[0]?.id as unknown as number) ?? 0);
		this.store.setMeta("start_entry", startEntry);
		this.store.setMeta("last_entry", startEntry);
	}

	/**
	 * Re-derive the log from the transcript (its source) from where memory started, and summarize it again; for when
	 * the log mapping or the compactor prompt changes. Costs one compactor pass over the log.
	 */
	async rebuild(): Promise<void> {
		await this.indexing;
		const first = this.store.message(0)?.entry;
		const startEntry = Number(this.store.meta("start_entry") ?? (first !== undefined ? first - 1 : 0));
		this.generation++;
		this.busy.clear();
		this.reported.clear();
		this.store.reset(startEntry);
		this.store.setMeta("start_entry", String(startEntry));
		this.view = [];
		this.store.setView(this.view);
		await this.index();
	}

	get total(): number {
		return this.store.total;
	}

	get compactorSpend(): number {
		return this.spend;
	}

	/** Work remains: summaries in progress, or view lines not summarized yet. */
	get busyOrBehind(): boolean {
		return this.busy.size > 0 || !allBuilt(this.view, this.store);
	}

	/**
	 * Whether the object should stay awake for the compactor. Not while it has only failed for a long time (say, the
	 * model provider is down): retrying then would keep the object awake indefinitely. The next wake resumes it.
	 */
	get needsKeepAlive(): boolean {
		return this.busyOrBehind && !this.stalled;
	}

	/** Only failures for a long while (a provider outage): stop retrying, so nothing keeps the object awake. */
	private get stalled(): boolean {
		return this.reported.size > 0 && Date.now() - this.lastProgressAt > this.options.stallMs;
	}

	/** New activity (a message, a turn waiting on its view): give a stalled compactor a fresh window and pump. */
	resume(): void {
		if (this.stalled) this.lastProgressAt = Date.now();
		this.pump();
	}

	/** Bring the log up to date with the transcript (idempotent, serialized), then pump the compactor. */
	index(): Promise<void> {
		this.indexing = this.indexing.then(() => this.indexNow()).catch((error) => this.log(`indexing failed: ${String(error)}`));
		return this.indexing;
	}

	private async indexNow(): Promise<void> {
		await this.startFreshIfNew();
		const last = Number(this.store.meta("last_entry") ?? 0);
		const entries: EntryRecord[] = [];
		let cursor: Parameters<Conversation["entries"]>[2];
		do {
			const page = await this.conversation().entries({ minEntryId: (last + 1) as never }, 200, cursor, context);
			entries.push(...page.items);
			cursor = page.next;
		} while (cursor !== undefined);
		if (entries.length === 0) return;
		entries.sort((a, b) => (a.id as unknown as number) - (b.id as unknown as number));
		const batch = entries.flatMap((entry) =>
			entryToMessages(entry).map((message) => ({
				message,
				entry: entry.id as unknown as number,
				date: (entry.model?.[0] as { timestamp?: number } | undefined)?.timestamp ?? Date.now(),
			})),
		);
		const newest = entries.at(-1)!.id as unknown as number;
		const indexes = this.store.appendMessages(batch, newest);
		for (const index of indexes) this.view = append(this.view, index, this.store, this.options.view);
		if (indexes.length > 0) {
			this.viewChanged();
			this.resume();
		}
	}

	private viewChanged(): void {
		this.store.setView(this.view);
		this.notify();
		this.pump();
	}

	private notify(): void {
		for (const wake of [...this.waiters]) wake();
	}

	/* ---------- Compactor (spec §4) ---------- */

	private ready(l: number, i: number): boolean {
		if (l === 0) return i < this.store.total;
		return this.store.has(l - 1, 2 * i) && this.store.has(l - 1, 2 * i + 1);
	}

	/** Start every node that is unbuilt, idle, has its sources, and whose whole context is summarized (rule 3). */
	pump(): void {
		if (this.stalled) return; // resumed by the next activity, or the next wake (a new instance starts unstalled)
		const generation = this.generation;
		const total = this.store.total;
		const first = firstUnbuilt(this.view, total, this.store);
		for (let l = 0; 2 ** l <= total; l++) {
			for (let i = this.store.firstUnbuiltAt(l); (i + 1) * 2 ** l <= total; i++) {
				if (this.busy.size >= this.options.jobs) return;
				const nodeEnd = l === 0 ? i : (i + 1) * 2 ** l;
				const k = nodeKey(l, i);
				if (this.store.has(l, i) || this.busy.has(k) || !this.ready(l, i) || nodeEnd > first) continue;
				this.busy.add(k);
				// Every step of the job checks it still belongs to the current tree: a rebuild clears `busy`, and a job
				// started before it must not clear the new tree's markers (that let one node be built twice).
				const current = () => generation === this.generation;
				void this.build(l, i).then(
					() => {
						if (!current()) return;
						this.busy.delete(k);
						this.reported.delete(k);
						this.lastProgressAt = Date.now();
						this.view = fit(this.view, this.store.total, this.store, this.options.view);
						this.viewChanged();
					},
					(error) => {
						if (!current()) return;
						if (!this.reported.has(k)) {
							this.reported.add(k);
							this.log(`node ${l}:${i} failed (retrying every ${this.options.retryMs / 1000}s): ${String(error)}`);
						}
						if (this.stalled) {
							this.busy.delete(k); // no timer: a stalled compactor waits for activity
							this.notify();
							return;
						}
						setTimeout(() => {
							if (!current()) return;
							this.busy.delete(k);
							this.pump();
						}, this.options.retryMs);
					},
				);
			}
		}
	}

	/**
	 * The compactor request for node (l, i): its source, and the messages sent for it; no messages when the source
	 * already fits and is its own node, verbatim.
	 */
	private request(l: number, i: number): { source: string; messages?: Message[] } {
		const limit = this.options.node;
		let source: string;
		let step: string;
		if (l === 0) {
			const message = this.store.message(i)!;
			source = `${message.kind}: ${message.text}`;
			// Without the parenthesis, Flash folded neighbors from <chat> into a reply's line, tagging them as the user's.
			step = `Compress this message into one line, in at most ${limit} bytes (your stretch is this message alone; <chat> is context):\n${source}`;
		} else {
			const a = this.store.text(l - 1, 2 * i)!;
			const b = this.store.text(l - 1, 2 * i + 1)!;
			source = `${a}\n${b}`;
			step = `Merge these two lines into one, in at most ${limit} bytes:\n${a.replace(/\s*\n\s*/g, " ")}\n${b.replace(/\s*\n\s*/g, " ")}`;
		}
		// A source that already fits is its own node, verbatim: short user messages stay word for word.
		if (bytes(source) <= limit) return { source };
		// Context: the view up to the node (level 0: messages before it; merge: up to its last message). No ids.
		const contextEnd = l === 0 ? i : (i + 1) * 2 ** l;
		const chat = renderBare(viewBefore(this.view, contextEnd), this.store);
		const messages: Message[] = [
			{
				role: "user",
				content: [
					{ type: "text", text: chat },
					{ type: "text", text: `For scale, this line is exactly ${limit} bytes:\n${SCALE}\n\n${step}` },
				],
				timestamp: Date.now(),
			},
		];
		return { source, messages };
	}

	/** Ask `model` for a node's line, retrying over the byte limit as the spec says; `spent` hears each reply's cost. */
	private async summarize(model: Model<Api>, reasoning: ThinkingLevel | undefined, messages: Message[], spent: (cost: number) => void): Promise<string[]> {
		const limit = this.options.node;
		const tries: string[] = [];
		const conversation = [...messages];
		for (;;) {
			const reply = await this.models().completeSimple(model, { systemPrompt: COMPACT, messages: conversation } satisfies Context, { reasoning });
			if (reply.stopReason === "error" || reply.stopReason === "aborted") throw new Error(reply.errorMessage ?? reply.stopReason);
			spent(reply.usage?.cost?.total ?? 0);
			const line = assistantText(reply);
			if (!line) throw new Error("empty summary");
			tries.push(line);
			const size = bytes(line);
			if (size <= limit || tries.length >= this.options.tries) break;
			conversation.push(reply, {
				role: "user",
				content: `That line is ${size} bytes; the limit is ${limit}. It must end where it is cut here:\n${cutBytes(line, limit)}| ← LIMIT`,
				timestamp: Date.now(),
			});
		}
		return tries;
	}

	private async build(l: number, i: number): Promise<void> {
		const generation = this.generation;
		const put = (text: string) => {
			if (generation === this.generation) this.store.putNode(l, i, text);
		};
		const { source, messages } = this.request(l, i);
		if (messages === undefined) {
			put(source);
			return;
		}
		const tries = await this.summarize(this.compactorModel(), this.options.compactorReasoning, messages, (cost) => this.addSpend(cost));
		const shortest = tries.reduce((a, b) => (bytes(b) < bytes(a) ? b : a));
		put(shortest);
	}

	/**
	 * Re-run the `count` most recent compactor jobs (nodes a model wrote) on each of `candidates`, with the requests
	 * they would send now, and report every line beside the stored one. Writes nothing; for choosing the compactor.
	 */
	async compare(candidates: readonly { model: ModelRef; reasoning?: ThinkingLevel }[], count: number, parallel = 6) {
		await this.index();
		const limit = this.options.node;
		const jobs: { l: number; i: number; end: number }[] = [];
		for (let l = 0; 2 ** l <= this.store.total; l++) {
			for (let i = Math.floor(this.store.total / 2 ** l) - 1; i >= 0; i--) {
				if (!this.store.has(l, i) || this.request(l, i).messages === undefined) continue;
				jobs.push({ l, i, end: (i + 1) * 2 ** l });
			}
		}
		jobs.sort((a, b) => b.end - a.end || a.l - b.l);
		const chosen = jobs.slice(0, count);
		const results: unknown[] = new Array(chosen.length);
		let next = 0;
		const worker = async () => {
			for (let k = next++; k < chosen.length; k = next++) {
				const { l, i } = chosen[k];
				const { source, messages } = this.request(l, i);
				const runs = await Promise.all(
					candidates.map(async ({ model: ref, reasoning }) => {
						const model = this.models().getModel(ref.provider, ref.modelId);
						const started = Date.now();
						let cost = 0;
						try {
							if (model === undefined) throw new Error(`${ref.provider}/${ref.modelId} is not available`);
							const tries = await this.summarize(model, reasoning, messages!, (spent) => (cost += spent));
							const line = tries.reduce((a, b) => (bytes(b) < bytes(a) ? b : a));
							return { model: `${ref.provider}/${ref.modelId}`, reasoning, line, bytes: bytes(line), tries: tries.length, cost, ms: Date.now() - started, fits: bytes(line) <= limit };
						} catch (error) {
							return { model: `${ref.provider}/${ref.modelId}`, reasoning, error: error instanceof Error ? error.message : String(error), cost, ms: Date.now() - started };
						}
					}),
				);
				results[k] = { l, i, kind: l === 0 ? "compress" : "merge", source, stored: this.store.text(l, i), runs };
			}
		};
		await Promise.all(Array.from({ length: Math.min(parallel, chosen.length) }, worker));
		return { limit, jobs: results };
	}

	private compactorModel(): Model<Api> {
		const { provider, modelId } = this.options.compactor;
		const model = this.models().getModel(provider, modelId);
		if (model === undefined) throw new Error(`compactor model ${provider}/${modelId} is not available`);
		return model;
	}

	private addSpend(cost: number): void {
		this.spend += cost;
		this.store.setMeta("compactor_spend", String(this.spend));
	}

	/* ---------- Turns (spec §6, §7) ---------- */

	/**
	 * The view a run sees: the history before its first message, rendered once and reused for every step of the run so
	 * the request prefix stays cacheable. Waits (bounded) until every line is a summary.
	 */
	async runView(run: number, firstEntry: number, signal?: AbortSignal): Promise<string> {
		const stored = this.store.runView(run);
		if (stored !== undefined) return stored;
		await this.index();
		const cut = this.store.firstIndexFromEntry(firstEntry);
		this.resume();
		const settled = await this.settle(cut, signal);
		if (!settled) this.log(`run ${run}: view not fully summarized after ${this.options.settleMs / 1000}s; going ahead`);
		const view = render(viewBefore(this.view, cut), this.store);
		this.store.setRunView(run, view);
		return view;
	}

	/** Resolve true once every line of the view before `cut` is a summary, false on timeout or abort. */
	private settle(cut: number, signal?: AbortSignal): Promise<boolean> {
		const done = () => allBuilt(viewBefore(this.view, cut), this.store);
		if (done()) return Promise.resolve(true);
		this.pump();
		return new Promise((resolve) => {
			const finish = (result: boolean) => {
				clearTimeout(timer);
				this.waiters.delete(check);
				signal?.removeEventListener("abort", aborted);
				resolve(result);
			};
			const check = () => done() && finish(true);
			const aborted = () => finish(false);
			const timer = setTimeout(() => finish(false), this.options.settleMs);
			this.waiters.add(check);
			signal?.addEventListener("abort", aborted, { once: true });
		});
	}

	/** Resolve true once the compactor needs nothing more, false on timeout or abort. Leaves no timer behind. */
	waitForIdle(timeoutMs: number, signal?: AbortSignal): Promise<boolean> {
		if (!this.needsKeepAlive) return Promise.resolve(true);
		return new Promise((resolve) => {
			const finish = (result: boolean) => {
				clearTimeout(timer);
				this.waiters.delete(check);
				signal?.removeEventListener("abort", aborted);
				resolve(result);
			};
			const check = () => !this.needsKeepAlive && finish(true);
			const aborted = () => finish(false);
			const timer = setTimeout(() => finish(false), timeoutMs);
			this.waiters.add(check);
			signal?.addEventListener("abort", aborted, { once: true });
		});
	}

	/* ---------- Tools (spec §7.1) ---------- */

	zoom(id: number, n: number): string {
		const total = this.store.total;
		if (!Number.isInteger(id) || !Number.isInteger(n) || n < 1 || (n & (n - 1)) !== 0 || id % n !== 0 || id + n > total) {
			return `No line ${id}+${n}.`;
		}
		if (n === 1) {
			const message = this.store.message(id)!;
			return `${id}+0|${message.kind}: ${message.text}`;
		}
		const l = Math.log2(n) - 1;
		const left = { l, i: (2 * id) / n };
		const right = { l, i: (2 * id) / n + 1 };
		if (this.store.text(left.l, left.i) === undefined || this.store.text(right.l, right.i) === undefined) {
			// A line in the view always has built children; this is a line not shown.
			return `No line ${id}+${n}.`;
		}
		return `${renderLine(left, this.store)}\n${renderLine(right, this.store)}`;
	}

	date(id: number): string {
		const message = Number.isInteger(id) ? this.store.message(id) : undefined;
		return message ? new Date(message.date).toISOString() : `No message ${id}.`;
	}

	/** For display and debugging: the live view, rendered. */
	renderView(): string {
		return render(this.view, this.store);
	}

	viewStats(): { lines: number; bytes: number; messages: number; unbuilt: number } {
		const unbuilt = this.view.filter((part) => this.store.text(part.l, part.i) === undefined).length;
		const size = this.view.reduce((sum, part) => sum + bytes(this.store.text(part.l, part.i) ?? PLACEHOLDER), 0);
		return { lines: this.view.length, bytes: size, messages: this.store.total, unbuilt };
	}
}

export { end, span, start };
