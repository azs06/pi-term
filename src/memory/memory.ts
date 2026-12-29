import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { AssistantMessage, Context, Models, ThinkingLevel } from "@earendil-works/pi-ai";
import type { Conversation, EntryRecord, ModelRef } from "@earendil-works/pi-durable";
import { entryToMessages, type LogKind } from "./log.ts";
import { COMPACT, compactRequest } from "./prompts.ts";
import { localIso, localTime, zonedTime } from "../jobs/schedule.ts";
import { MemoryStore } from "./store.ts";
import { allBuilt, append, bytes, end, firstUnbuilt, fit, type Part, PLACEHOLDER, refold, render, renderBare, renderLine, renderSplit, span, splitUnbuilt, start, viewBefore } from "./view.ts";

/** A model that summarizes when the ones before it fail. */
export type CompactorFallback = ModelRef & { readonly reasoning?: ThinkingLevel; readonly sessionId?: string };

/** What the app warns of (the `memory_alert` frame): a provider that refuses the account, and the one used instead. */
export type MemoryAlert = { readonly provider: string; readonly reason: "credit" | "key"; readonly using?: string };

/** Why a provider refused, when it is the account's doing: trying again soon gives the same answer. */
export function accountRefusal(error: string): MemoryAlert["reason"] | undefined {
	if (/^\W*402\b|insufficient[ _](balance|credit|funds|quota)|credit balance|out of credit|exceeded your current quota/i.test(error)) return "credit";
	if (/^\W*40[13]\b|invalid[ _]api[ _]key|api key not valid|unauthorized/i.test(error)) return "key";
	return undefined;
}

export type MemoryOptions = {
	/** Target bytes of one summary line (spec NODE). */
	readonly node: number;
	/** Byte budget of the view (spec VIEW). */
	readonly view: number;
	/**
	 * What the view folds down to once over budget. Between folds it only grows at its end, so the lines before stay
	 * cached; the gap is how much it grows before the next fold.
	 */
	readonly floor: number;
	/** Bytes of the view the compactor sees before its stretch, newest lines first (default: all of it). */
	readonly context?: number;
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
	/** The session id each compactor call carries, for a provider that takes none without one (OpenCode Go). */
	readonly compactorSessionId?: string;
	/** Tried in order, at once, when the compactor's call fails. */
	readonly compactorFallbacks?: readonly CompactorFallback[];
	/** How long a model that failed is passed over, and one whose provider refused the account. */
	readonly downMs: number;
	readonly refusedMs: number;
	/** Reasoning for one more try when a line is still over `node` after `tries` (none: keep the shortest). */
	readonly lastTryReasoning?: ThinkingLevel;
	/** The integration a tool is from, by its name: its results are logged as a count, not kept (src/memory/log.ts). */
	readonly pluginSource?: (toolName: string) => string | undefined;
	/** The zone `date` answers in: the deployment's (TIMEZONE); UTC if unset. */
	readonly timeZone?: string;
};

/**
 * What `date` answers: the zone's wall clock, which today's date in the prompt is in too (in UTC it was the day before
 * until 6am in Dhaka), to the millisecond and with the offset, so recall's since or until takes it as it is and finds
 * the message's own moment, even in an hour that came twice.
 */
export function messageDate(at: number, timeZone: string): string {
	return localIso(at, timeZone);
}

export const DEFAULT_MEMORY_OPTIONS: MemoryOptions = {
	node: 512,
	// Every turn sends the view: at 128 KB, ~35K tokens a message. Folding to 24 KB, the 8 KB above are the new lines
	// sent uncached between folds.
	view: 32_000,
	floor: 24_000,
	jobs: 8,
	tries: 3,
	retryMs: 10_000,
	settleMs: 90_000,
	stallMs: 10 * 60_000,
	downMs: 60_000,
	refusedMs: 10 * 60_000,
	// Checked 2026-10-12 on 53 real stretches (docs/compactor-eval.md): with the <stretch> tags, the filler scale line and
	// 8 KB of context, Flash without reasoning wrote as few false lines as at high (once it summarized the context
	// instead of the message), at a seventh of the cost. It overshoots the size more often, hence the last try at high.
	context: 8_000,
	compactor: { provider: "deepseek", modelId: "deepseek-flash" },
	lastTryReasoning: "high",
};

/** Messages recall lists by default and at most, and the bytes of its lines at most (a hit is cut to a snippet). */
const RECALL_LIMIT = 10;
const RECALL_MAX = 30;
const RECALL_BYTES = 8_000;
/** Words a recall takes at most: each is a bound value, and a query takes at most 100. */
const RECALL_WORDS = 20;
/** Characters of a hit kept before and after the first word found; a shorter message is shown whole. */
const SNIPPET_BEFORE = 120;
const SNIPPET_AFTER = 280;
/**
 * A date, or a date and time to the minute, second or fraction of one (the user's time zone unless it ends in Z or an
 * offset), for recall's since and until.
 */
const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?(?:(Z)|([+-])(\d{2}):?(\d{2}))?)?$/;

/**
 * The moment a since or until names, or NaN when it isn't a date: a day's first moment or a wall-clock time in
 * `timeZone` (the zone every date the agent is shown is in), or the exact moment when the text carries Z or an offset,
 * as `date` gives it. Stored dates are moments (epoch ms), so the same messages are found whatever zone they are asked
 * for in. A fraction finer than a millisecond is cut to one, as stored dates are.
 */
export function recallMoment(value: string, timeZone: string): number {
	const match = ISO_DATE.exec(value);
	if (match === null) return Number.NaN;
	const [, year, month, day, hour = "0", minute = "0", second = "0", fraction = "", zulu, sign, offsetHour = "0", offsetMinute = "0"] = match.map((part) => part as string | undefined);
	// A day that doesn't exist (02-30) would roll over into the next month.
	if (new Date(Date.UTC(+year!, +month! - 1, +day!)).toISOString().slice(0, 10) !== value.slice(0, 10)) return Number.NaN;
	if (+hour > 23 || +minute > 59 || +second > 59 || +offsetHour > 23 || +offsetMinute > 59) return Number.NaN;
	const within = +second * 1000 + +fraction.slice(0, 3).padEnd(3, "0");
	if (zulu !== undefined || sign !== undefined) {
		const offset = (sign === "-" ? -1 : 1) * (+offsetHour * 60 + +offsetMinute) * 60_000;
		return Date.UTC(+year!, +month! - 1, +day!, +hour, +minute) + within - offset;
	}
	// Zone offsets are whole minutes, so the seconds add on; where the minute came twice, it is the first.
	return zonedTime(+year!, +month!, +day!, +hour, +minute, timeZone) + within;
}

/** A message's text on one line, cut to the stretch around the first of `words` it holds (ASCII case ignored). */
export function snippet(text: string, words: readonly string[]): string {
	const flat = text.replace(/\s+/g, " ").trim();
	if (flat.length <= SNIPPET_BEFORE + SNIPPET_AFTER) return flat;
	// ASCII case only, as the search: folding other letters can change the text's length and shift the cut.
	const fold = (value: string) => value.replace(/[A-Z]/g, (c) => c.toLowerCase());
	const lower = fold(flat);
	const found = words.map((word) => lower.indexOf(fold(word.replace(/\s+/g, " ")))).filter((at) => at >= 0);
	const at = found.length > 0 ? Math.min(...found) : 0;
	const from = Math.max(0, at - SNIPPET_BEFORE);
	const to = Math.min(flat.length, from + SNIPPET_BEFORE + SNIPPET_AFTER);
	return `${from > 0 ? "…" : ""}${flat.slice(from, to)}${to < flat.length ? "…" : ""}`;
}

const context = BACKGROUND_CONTEXT;
const nodeKey = (l: number, i: number) => `${l}:${i}`;
const modelKey = ({ provider, modelId }: ModelRef) => `${provider}/${modelId}`;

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
	private spend = 0;
	private lastProgressAt = Date.now();
	/** Models that failed, by `modelKey`, until they next answer. In memory only: a new instance tries each again. */
	private readonly down = new Map<string, { readonly until: number; readonly refused: boolean }>();
	/** The refusals the app was told of, kept so that a restart doesn't hide them. */
	private refusals: Record<string, MemoryAlert["reason"]>;

	constructor(
		storage: DurableObjectStorage,
		private readonly conversation: () => Conversation,
		private readonly models: () => Models,
		private readonly options: MemoryOptions = DEFAULT_MEMORY_OPTIONS,
		private readonly log: (message: string) => void = (message) => console.log(`[memory] ${message}`),
	) {
		this.store = new MemoryStore(storage);
		this.view = this.store.view() ?? refold(this.store.total, this.store, options.view, options.floor);
		this.spend = Number(this.store.meta("compactor_spend") ?? 0);
		this.refusals = JSON.parse(this.store.meta("compactor_refusals") ?? "{}") as Record<string, MemoryAlert["reason"]>;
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
			entryToMessages(entry, this.options.pluginSource).map((message) => ({
				message,
				entry: entry.id as unknown as number,
				date: (entry.model?.[0] as { timestamp?: number } | undefined)?.timestamp ?? Date.now(),
			})),
		);
		const newest = entries.at(-1)!.id as unknown as number;
		const indexes = this.store.appendMessages(batch, newest);
		for (const index of indexes) this.view = append(this.view, index, this.store, this.options.view, this.options.floor);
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
						this.view = fit(this.view, this.store.total, this.store, this.options.view, this.options.floor);
						this.viewChanged();
					},
					(error) => {
						if (!current()) return;
						if (!this.reported.has(k)) {
							this.reported.add(k);
							this.log(`node ${l}:${i} failed (retrying every ${this.options.retryMs / 1000}s): ${String(error)}`);
						}
						if (this.allRefused) this.notify(); // a turn waiting on its view goes ahead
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
		const lines = l === 0 ? undefined : ([this.store.text(l - 1, 2 * i)!, this.store.text(l - 1, 2 * i + 1)!] as const);
		const message = l === 0 ? this.store.message(i)! : undefined;
		const source = lines ? `${lines[0]}\n${lines[1]}` : `${message!.kind}: ${message!.text}`;
		// A source that already fits is its own node, verbatim: short user messages stay word for word.
		if (bytes(source) <= limit) {
			put(source);
			return;
		}
		// Context: the view up to the node (level 0: messages before it; merge: up to its last message). No ids.
		const contextEnd = l === 0 ? i : (i + 1) * 2 ** l;
		const chat = renderBare(viewBefore(this.view, contextEnd), this.store, this.options.context);
		const messages = compactRequest(lines ?? source, chat, limit);
		let failure: unknown;
		for (const compactor of this.compactorsToTry()) {
			if (generation !== this.generation) return;
			try {
				put(await this.summarize(compactor, [...messages], limit));
				return;
			} catch (error) {
				failure = error;
			}
		}
		throw failure;
	}

	/** One line from one model, the shortest of its tries. */
	private async summarize(compactor: CompactorFallback, messages: Context["messages"], limit: number): Promise<string> {
		const model = this.models().getModel(compactor.provider, compactor.modelId);
		if (model === undefined) throw this.failed(compactor, `compactor model ${modelKey(compactor)} is not available`);
		const tries: string[] = [];
		const { tries: most, lastTryReasoning } = this.options;
		for (;;) {
			const last = tries.length === most;
			let reply: AssistantMessage;
			try {
				reply = await this.models().completeSimple(model, { systemPrompt: COMPACT, messages } satisfies Context, {
					reasoning: last ? lastTryReasoning : compactor.reasoning,
					sessionId: compactor.sessionId,
				});
			} catch (error) {
				throw this.failed(compactor, error instanceof Error ? error.message : String(error));
			}
			if (reply.stopReason === "error" || reply.stopReason === "aborted") throw this.failed(compactor, reply.errorMessage ?? reply.stopReason);
			this.answered(compactor);
			this.addSpend(reply);
			const line = assistantText(reply);
			if (!line) throw new Error("empty summary");
			tries.push(line);
			const size = bytes(line);
			if (size <= limit || tries.length > most || (tries.length === most && lastTryReasoning === undefined)) break;
			messages.push(reply, {
				role: "user",
				content: `That line is ${size} bytes; the limit is ${limit}. It must end where it is cut here:\n${cutBytes(line, limit)}| ← LIMIT`,
				timestamp: Date.now(),
			});
		}
		return tries.reduce((a, b) => (bytes(b) < bytes(a) ? b : a));
	}

	/** The compactor, then what stands in for it. */
	private get compactors(): readonly CompactorFallback[] {
		const { compactor, compactorReasoning, compactorSessionId, compactorFallbacks = [] } = this.options;
		return [{ ...compactor, reasoning: compactorReasoning, sessionId: compactorSessionId }, ...compactorFallbacks];
	}

	/** Those not passed over just now; all of them when that leaves none. */
	private compactorsToTry(): readonly CompactorFallback[] {
		const up = this.compactors.filter((each) => (this.down.get(modelKey(each))?.until ?? 0) <= Date.now());
		return up.length > 0 ? up : this.compactors;
	}

	/** Every provider refused the account when last asked: waiting for a summary is no use. */
	private get allRefused(): boolean {
		return this.compactors.every((each) => this.down.get(modelKey(each))?.refused === true);
	}

	private failed(compactor: CompactorFallback, message: string): Error {
		const key = modelKey(compactor);
		const reason = accountRefusal(message);
		const wait = reason === undefined ? this.options.downMs : this.options.refusedMs;
		if (!this.down.has(key)) this.log(`${key} failed, passed over for ${wait / 1000}s: ${message}`);
		this.down.set(key, { until: Date.now() + wait, refused: reason !== undefined });
		if (reason !== undefined && this.refusals[key] !== reason) this.setRefusals({ ...this.refusals, [key]: reason });
		return new Error(message);
	}

	private answered(compactor: CompactorFallback): void {
		const key = modelKey(compactor);
		this.down.delete(key);
		if (this.refusals[key] === undefined) return;
		const { [key]: _, ...rest } = this.refusals;
		this.setRefusals(rest);
	}

	private setRefusals(refusals: Record<string, MemoryAlert["reason"]>): void {
		this.refusals = refusals;
		this.store.setMeta("compactor_refusals", JSON.stringify(refusals));
		this.onAlert();
	}

	/** The first provider in the order that refuses the account, until it answers again. */
	get alert(): MemoryAlert | undefined {
		const refused = this.compactors.find((each) => this.refusals[modelKey(each)] !== undefined);
		if (refused === undefined) return undefined;
		const using = this.compactors.find((each) => this.refusals[modelKey(each)] === undefined)?.provider;
		return { provider: refused.provider, reason: this.refusals[modelKey(refused)]!, ...(using !== undefined && { using }) };
	}

	/** Called when `alert` may have changed (the AgentDO tells the app). */
	onAlert: () => void = () => {};

	private addSpend(reply: AssistantMessage): void {
		this.spend += reply.usage?.cost?.total ?? 0;
		this.store.setMeta("compactor_spend", String(this.spend));
		this.onCall(reply);
		this.onSpend();
	}

	/** Called with each compactor reply that was paid for (the AgentDO files it in the usage ledger). */
	onCall: (reply: AssistantMessage) => void = () => {};

	/** Called after each compactor call is paid for (the AgentDO tells the app). */
	onSpend: () => void = () => {};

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
		this.store.unbuildUp(l + 1, i >> 1);
		this.store.clearRunViews();
		this.view = splitUnbuilt(this.view, this.store);
		this.store.audit("correct", by, { id, n });
		this.viewChanged();
		this.resume();
	}

	auditLog() {
		return this.store.auditLog();
	}

	/**
	 * The view a run sees: the history before its first message, rendered once and reused for every step of the run so
	 * the request prefix stays cacheable. Waits (bounded) until every line is a summary. Two text blocks once the view
	 * has folded: the settled lines, unchanged from run to run until the next fold, then the rest.
	 */
	async runView(run: number, firstEntry: number, signal?: AbortSignal): Promise<string[]> {
		const stored = this.store.runView(run);
		if (stored !== undefined) return stored;
		await this.index();
		const cut = this.store.firstIndexFromEntry(firstEntry);
		this.resume();
		const settled = await this.settle(cut, signal);
		if (!settled) this.log(`run ${run}: view not fully summarized; going ahead`);
		const view = renderSplit(viewBefore(this.view, cut), this.store, this.store.settled());
		this.store.setRunView(run, view);
		return view;
	}

	/** Resolve true once every line of the view before `cut` is a summary, false on timeout or abort. */
	private settle(cut: number, signal?: AbortSignal): Promise<boolean> {
		const done = () => allBuilt(viewBefore(this.view, cut), this.store);
		if (done()) return Promise.resolve(true);
		this.pump();
		if (this.allRefused) return Promise.resolve(false);
		return new Promise((resolve) => {
			const finish = (result: boolean) => {
				clearTimeout(timer);
				this.waiters.delete(check);
				signal?.removeEventListener("abort", aborted);
				resolve(result);
			};
			const check = () => {
				if (done()) finish(true);
				else if (this.allRefused) finish(false);
			};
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

	/** The zone every date shown to the agent is in, and a since or until without an offset is read in (TIMEZONE). */
	get timeZone(): string {
		return this.options.timeZone ?? "UTC";
	}

	date(id: number): string {
		const message = Number.isInteger(id) ? this.store.message(id) : undefined;
		return message ? messageDate(message.date, this.timeZone) : `No message ${id}.`;
	}

	/**
	 * Find log messages by their exact words, newest first: each as its id, kind, date (the zone's wall clock, to the
	 * minute) and the text around the first word found. `query` is words that must all appear (a "quoted phrase" counts
	 * as one); kind and dates narrow it.
	 * `runEntry` is the run underway's first transcript entry: the run is left out, since it is in the request word for word.
	 */
	recall(query: string, filter: { kind?: LogKind; since?: string; until?: string; olderThan?: number; limit?: number; runEntry?: number } = {}): string {
		const words = (query.match(/"[^"]+"|\S+/g) ?? []).map((word) => word.replace(/^"|"$/g, "")).filter(Boolean);
		const dates: { after?: number; before?: number } = {};
		for (const [key, value] of [["after", filter.since], ["before", filter.until]] as const) {
			if (value === undefined || value === "") continue;
			// ISO only: Date.parse also takes "Oct 14" and guesses the year.
			const ms = recallMoment(value, this.timeZone);
			if (Number.isNaN(ms)) return `Not a date: ${value}. Use an ISO date, like 2026-10-14 or 2026-10-14 09:30, read in ${this.timeZone} unless it ends in Z or an offset.`;
			dates[key] = ms;
		}
		if (words.length > RECALL_WORDS) return `Give at most ${RECALL_WORDS} words: a few distinctive ones find a message best.`;
		if (words.length === 0 && filter.kind === undefined && dates.after === undefined && dates.before === undefined) {
			return "Give words to look for, or a kind or dates to list.";
		}
		const limit = Math.min(Math.max(Math.floor(filter.limit ?? RECALL_LIMIT), 1), RECALL_MAX);
		const cut = filter.runEntry === undefined ? this.store.total : this.store.firstIndexFromEntry(filter.runEntry);
		const below = Math.min(cut, filter.olderThan ?? Infinity);
		const { hits, total } = this.store.search(words, { kind: filter.kind, ...dates, below, limit });
		if (total === 0) return "No message before this run matches.";
		const lines: string[] = [];
		let size = 0;
		for (const hit of hits) {
			const line = `${hit.i}+1|${hit.kind} ${localTime(hit.date, this.timeZone)}: ${snippet(hit.text, words)}`;
			if (lines.length > 0 && size + bytes(line) > RECALL_BYTES) break;
			lines.push(line);
			size += bytes(line);
		}
		const oldest = hits[lines.length - 1].i;
		const more = total - lines.length;
		return [
			`${total} message${total === 1 ? "" : "s"} match, newest first; zoom(id, 1) gives one whole.`,
			...lines,
			...(more > 0 ? [`${more} older not shown: narrow the words, kind or dates, or recall again with older_than ${oldest}.`] : []),
		].join("\n");
	}

	renderView(): string {
		return render(this.view, this.store);
	}

	/**
	 * Fold the view now, down to `target` bytes (default: half the floor), rather than waiting for it to outgrow the
	 * budget: every later turn sends less. Like any fold, it merges only lines whose summary is already built, so it can
	 * stop short of the target; the next turn's settled block starts afresh, so that one turn is sent uncached.
	 */
	compact(target = Math.floor(this.options.floor / 2)): { before: number; after: number } {
		const before = this.viewStats().bytes;
		this.view = fit(this.view, this.store.total, this.store, target, target);
		this.viewChanged();
		return { before, after: this.viewStats().bytes };
	}

	viewStats(): { lines: number; bytes: number; messages: number; unbuilt: number; budget: number; floor: number } {
		const unbuilt = this.view.filter((part) => this.store.text(part.l, part.i) === undefined).length;
		const size = this.view.reduce((sum, part) => sum + bytes(this.store.text(part.l, part.i) ?? PLACEHOLDER), 0);
		return { lines: this.view.length, bytes: size, messages: this.store.total, unbuilt, budget: this.options.view, floor: this.options.floor };
	}
}

export { end, span, start };
