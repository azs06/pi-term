import type { Context as ChordContext } from "@earendil-works/chord";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Api, AssistantMessage, Context, Message, Model, Models, ThinkingLevel } from "@earendil-works/pi-ai";
import type { Conversation, EntryRecord, ModelRef } from "@earendil-works/pi-durable";
import { entryToMessages } from "./log.ts";
import { entryStrings, eraseEntries, FORGOTTEN } from "./erase.ts";
import { COMPACT, SCALE } from "./prompts.ts";
import { MemoryStore } from "./store.ts";
import { allBuilt, append, bytes, end, firstUnbuilt, fit, type Part, PLACEHOLDER, refold, render, renderBare, renderLine, span, splitUnbuilt, start, viewBefore } from "./view.ts";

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

/** A forget that would also take more quoting messages than this is refused, so a common text cannot sweep memory. */
const MAX_CASCADE = 50;

export type ForgetResult = {
	/** Transcript entries erased, including those that quoted the forgotten text. */
	readonly entries: number;
	/** Log messages blanked. */
	readonly messages: number;
	/** Of the entries, how many were later messages quoting the forgotten text. */
	readonly quoting: number;
	/** Dates of the first and last message forgotten (ms). */
	readonly first: number;
	readonly last: number;
	/** Rows rewritten in pi-durable's tables. */
	readonly rows: number;
};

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
		private readonly storage: DurableObjectStorage,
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

	private async build(l: number, i: number): Promise<void> {
		const generation = this.generation;
		const put = (text: string) => {
			if (generation === this.generation) this.store.putNode(l, i, text);
		};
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
		if (bytes(source) <= limit) {
			put(source);
			return;
		}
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
		const model = this.compactorModel();
		const tries: string[] = [];
		for (;;) {
			const reply = await this.models().completeSimple(model, { systemPrompt: COMPACT, messages } satisfies Context, {
				reasoning: this.options.compactorReasoning,
			});
			if (reply.stopReason === "error" || reply.stopReason === "aborted") throw new Error(reply.errorMessage ?? reply.stopReason);
			this.addSpend(reply);
			const line = assistantText(reply);
			if (!line) throw new Error("empty summary");
			tries.push(line);
			const size = bytes(line);
			if (size <= limit || tries.length >= this.options.tries) break;
			messages.push(reply, {
				role: "user",
				content: `That line is ${size} bytes; the limit is ${limit}. It must end where it is cut here:\n${cutBytes(line, limit)}| ← LIMIT`,
				timestamp: Date.now(),
			});
		}
		const shortest = tries.reduce((a, b) => (bytes(b) < bytes(a) ? b : a));
		put(shortest);
	}

	private compactorModel(): Model<Api> {
		const { provider, modelId } = this.options.compactor;
		const model = this.models().getModel(provider, modelId);
		if (model === undefined) throw new Error(`compactor model ${provider}/${modelId} is not available`);
		return model;
	}

	private addSpend(reply: AssistantMessage): void {
		this.spend += reply.usage?.cost?.total ?? 0;
		this.store.setMeta("compactor_spend", String(this.spend));
	}

	/* ---------- Forgetting and correcting (a deliberate exception to spec §2's append-only log) ---------- */

	/**
	 * Forget log messages from..from+n-1, everywhere pi-term keeps them: the transcript entries they came from are
	 * redacted in place (erase.ts), their long content strings are replaced wherever pi-durable holds another copy, their
	 * log messages are blanked, and the summaries over them are dropped and rebuilt by the compactor. A later message
	 * that quoted the forgotten text is forgotten with it. Whole entries go: an assistant entry's reply and tool calls
	 * together. Entries at or after `liveFrom` (the run in progress, which the model sees raw) are refused.
	 */
	async forget(from: number, n: number, by: "user" | "agent", liveFrom?: number): Promise<ForgetResult> {
		await this.index();
		if (!Number.isInteger(from) || !Number.isInteger(n) || from < 0 || n < 1 || from + n > this.store.total) {
			throw new Error(`no messages ${from}..${from + n - 1}: memory holds messages 0..${this.store.total - 1}`);
		}
		const live = (entry: number) => liveFrom !== undefined && entry >= liveFrom;
		const entries = this.store.entriesInRange(from, from + n);
		if (entries.some(live)) throw new Error("those messages belong to the turn in progress; they can be forgotten once it ends");
		const strings = entryStrings(this.storage, entries);
		const quoting = new Set<number>();
		for (const text of strings) for (const entry of this.store.entriesQuoting(text)) if (!entries.includes(entry) && !live(entry)) quoting.add(entry);
		if (quoting.size > MAX_CASCADE) {
			throw new Error(`that text is quoted in ${quoting.size} other messages; forget a narrower stretch, or those lines first`);
		}
		const all = [...entries, ...quoting].sort((a, b) => a - b);
		const allStrings = [...new Set([...strings, ...entryStrings(this.storage, [...quoting])])];
		const rows = eraseEntries(this.storage, all, allStrings);
		const messages = this.store.messagesOfEntries(all);
		// Jobs in flight may be summarizing what is being forgotten: their results must not land.
		this.generation++;
		this.busy.clear();
		this.reported.clear();
		const dates = messages.map((i) => this.store.message(i)?.date ?? 0);
		this.store.blankMessages(messages, FORGOTTEN);
		for (const i of messages) this.unbuildUp(0, i);
		for (const text of allStrings) for (const { l, i } of this.store.nodesQuoting(text)) this.unbuildUp(l, i);
		this.store.clearRunViews();
		this.view = splitUnbuilt(this.view, this.store);
		const result: ForgetResult = {
			entries: all.length,
			messages: messages.length,
			quoting: quoting.size,
			first: Math.min(...dates),
			last: Math.max(...dates),
			rows,
		};
		this.store.audit("forget", by, { from, n, ...result });
		this.viewChanged();
		this.resume();
		return result;
	}

	/**
	 * Replace the summary line id+n (n a power of 2, id a multiple of n) with `text`; the lines above it are rebuilt from
	 * it. Memory's `rebuild()` summarizes everything again from the transcript and drops corrections.
	 */
	correct(id: number, n: number, text: string, by: "user" | "agent"): void {
		const l = Math.log2(n);
		if (!Number.isInteger(l) || !Number.isInteger(id) || id < 0 || id % n !== 0) throw new Error(`${id}+${n} is not a line: n must be a power of 2 and id a multiple of n`);
		const i = id / n;
		if (!this.store.has(l, i)) throw new Error(`line ${id}+${n} is not built`);
		const line = text.replace(/\s*\n\s*/g, " ").trim();
		if (line === "") throw new Error("the corrected line is empty");
		if (bytes(line) > this.options.node) throw new Error(`the corrected line is ${bytes(line)} bytes; the limit is ${this.options.node}`);
		this.generation++;
		this.busy.clear();
		this.reported.clear();
		this.store.putNode(l, i, line);
		this.unbuildUp(l + 1, i >> 1);
		this.store.clearRunViews();
		this.view = splitUnbuilt(this.view, this.store);
		this.store.audit("correct", by, { id, n });
		this.viewChanged();
		this.resume();
	}

	/** What was forgotten or corrected, and when (never the content). */
	auditLog() {
		return this.store.auditLog();
	}

	/** Drop node (l, i) and every node above it. */
	private unbuildUp(l: number, i: number): void {
		for (let level = l, index = i; 2 ** level <= Math.max(this.store.total, 1); level++, index >>= 1) this.store.unbuild(level, index);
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
