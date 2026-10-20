import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Conversation } from "@earendil-works/pi-durable";
import type { PushMessage } from "../push/webpush.ts";
import type { ExtractResult } from "./isolate.ts";
import { freshEvents, type TickerEvent, type TickerState } from "./state.ts";

/**
 * Live tickers: a card pinned above the chat that keeps itself current (a match's score, an election count). The agent
 * writes an extract script once (the `ticker` tool); after that the Durable Object's alarm runs it every interval and
 * updates the card, with no model call. Stored in DO KV; the next poll is part of the alarm's `nextDue()`.
 *
 * A ticker ends when its state says "done", at its `until`, after MAX_RUN_MS, or on its MAX_FAILURES-th failure in a
 * row; its card stays (as Final, or Stopped) for KEEP_ENDED_MS, then goes. Ending writes one line into the chat, so
 * memory has the result; with `notify`, big events and the end reach the user's phone too.
 *
 * A ticker belongs to the chat that started it: its card is pinned there, its line is written there, and its pushes
 * open it. One started in a thread keeps its id as `deliverTo` (src/conversations/deliver.ts); one without is the main
 * chat's, as every ticker from before threads had them is. Deleting the thread stops its tickers.
 */

const context = BACKGROUND_CONTEXT;

/** The entry kind of a ticker's end in a chat; the main chat's memory reads it as pi-term's own words (src/memory/log.ts). */
export const TICKER_KIND = "pt.ticker";
export type TickerEntryData = { readonly tickerId: string; readonly title: string; readonly text: string; readonly at: number };

export const MAX_ACTIVE = 5;
export const MIN_INTERVAL_SEC = 30;
export const MAX_INTERVAL_SEC = 300;
export const DEFAULT_INTERVAL_SEC = 60;
/** Longest a ticker polls, whatever its `until`. */
export const MAX_RUN_MS = 12 * 3_600_000;
/** How long an ended ticker's card stays pinned. */
export const KEEP_ENDED_MS = 3 * 3_600_000;
/** Failures in a row that stop a ticker; before that each one waits longer (1×, 2×, 4×, 8× the interval). */
export const MAX_FAILURES = 5;
export const TITLE_CHARS = 60;
export const MAX_URLS = 5;
export const EXTRACT_CHARS = 20_000;
const ERROR_CHARS = 300;
/** Events a card shows when opened. */
export const CARD_EVENTS = 8;

export type EndReason = "done" | "until" | "expired" | "failed";

export type Ticker = {
	readonly id: string;
	readonly title: string;
	readonly urls: readonly string[];
	readonly hosts: readonly string[];
	readonly extract: string;
	readonly intervalSec: number;
	readonly until?: number;
	readonly notify: boolean;
	readonly startedAt: number;
	/** Bumped by every update: a poll that ran the old script must not land on the new one. */
	readonly rev: number;
	/** The last good state, and when it came. */
	readonly state?: TickerState;
	readonly updatedAt?: number;
	readonly failures: number;
	readonly error?: string;
	readonly nextAt: number;
	/** Event keys already seen, so each big event is pushed once. */
	readonly seen: readonly string[];
	readonly ended?: { readonly at: number; readonly reason: EndReason };
	/** The thread that started it; none for the main chat. */
	readonly deliverTo?: number;
};

/** What the app draws (public/app/ticker.js). */
export type TickerCard = {
	readonly id: string;
	readonly title: string;
	readonly status?: TickerState["status"];
	readonly headline?: string;
	readonly lines?: readonly string[];
	readonly teams?: TickerState["teams"];
	readonly events?: readonly TickerEvent[];
	readonly note?: string;
	readonly updatedAt?: number;
	readonly startedAt: number;
	readonly intervalSec: number;
	readonly failures: number;
	readonly error?: string;
	readonly ended?: Ticker["ended"];
};

export type TickerDeps = {
	readonly kv: SyncKvStorage;
	readonly root: () => Conversation;
	/** A thread to write into, or undefined for one deleted since (the line is dropped). */
	readonly target?: (deliverTo: number) => Promise<Conversation | undefined>;
	/** Whether a thread was deleted since: its tickers stop at the next poll, unannounced. */
	readonly gone?: (deliverTo: number) => boolean;
	/** One run of the ticker's script (src/ticker/isolate.ts); never throws. */
	readonly extract: (ticker: Pick<Ticker, "id" | "extract" | "hosts">) => Promise<ExtractResult>;
	readonly alarmBy: (at: number) => Promise<void>;
	/** The cards changed: tell the app. */
	readonly changed: () => void;
	/** A push about a ticker; `deliverTo`, its thread (the push opens it), none for the main chat. */
	readonly notify: (message: PushMessage, deliverTo?: number) => Promise<void>;
	readonly now?: () => number;
};

export const TICKERS_KEY = "tickers";
const KEY = TICKERS_KEY;
/** Memory lines not written yet (see Tickers.flushLines). */
export const TICKER_LINES_KEY = "ticker-lines";
const LINES_KEY = TICKER_LINES_KEY;
/** Tries a memory line gets before it is given up on; between them it waits LINE_RETRY_MS, doubling, at most an hour. */
export const LINE_TRIES = 8;
const LINE_RETRY_MS = 60_000;
/** How long one push may take; it runs beside the alarm, never in its way. */
export const PUSH_MS = 15_000;

/** A ticker's line for memory, kept until the chat has it: an end must not be lost to one failed write. */
type PendingLine = { readonly requestId: string; readonly data: TickerEntryData; readonly tries: number; readonly nextAt: number; readonly deliverTo?: number };

const oneLine = (text: string, max: number) => {
	const flat = text.replace(/\s+/g, " ").trim();
	return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
};

/** When a ticker that failed `failures` times in a row (1–4) tries again. */
export function retryAt(now: number, intervalSec: number, failures: number): number {
	return now + intervalSec * 1000 * 2 ** Math.min(Math.max(failures - 1, 0), 3);
}

/** When the ticker next needs the alarm: its poll or its time running out; for an ended one, its card going. */
export function dueAt(ticker: Ticker): number {
	if (ticker.ended !== undefined) return ticker.ended.at + KEEP_ENDED_MS;
	return Math.min(ticker.nextAt, ticker.until ?? Number.POSITIVE_INFINITY, ticker.startedAt + MAX_RUN_MS);
}

/** What one poll's outcome does to a ticker: the ticker after it, what to push, and the line for memory if it ended. */
export type PollOutcome = { readonly ticker: Ticker; readonly pushes: PushMessage[]; readonly memory?: string };

export function applyResult(ticker: Ticker, result: ExtractResult, now: number): PollOutcome {
	const pushes: PushMessage[] = [];
	const tag = `ticker-${ticker.id}`;
	if (!result.ok) {
		const failures = ticker.failures + 1;
		const error = oneLine(result.error.split("\n")[0] ?? result.error, ERROR_CHARS);
		if (failures < MAX_FAILURES) return { ticker: { ...ticker, failures, error, nextAt: retryAt(now, ticker.intervalSec, failures) }, pushes };
		if (ticker.notify) pushes.push({ title: `${ticker.title}: stopped`, body: `Can't update: ${error}`, tag: `${tag}-end`, url: "/" });
		const last = ticker.state === undefined ? "" : ` (last: ${ticker.state.headline})`;
		return { ticker: { ...ticker, failures, error, ended: { at: now, reason: "failed" } }, pushes, memory: `${ticker.title} ticker stopped: ${error}${last}` };
	}
	const { big, seen } = freshEvents(result.state, ticker.seen);
	if (ticker.notify) for (const event of big) pushes.push({ title: ticker.title, body: event.text, tag: `${tag}-${event.key}`, url: "/" });
	const next: Ticker = { ...ticker, state: result.state, updatedAt: now, failures: 0, error: undefined, seen, nextAt: now + ticker.intervalSec * 1000 };
	if (result.state.status !== "done") return { ticker: next, pushes };
	if (ticker.notify) pushes.push({ title: `${ticker.title}: final`, body: result.state.headline, tag: `${tag}-end`, url: "/" });
	return { ticker: { ...next, ended: { at: now, reason: "done" } }, pushes, memory: `${ticker.title} ticker ended, final: ${result.state.headline}` };
}

/** A ticker past its `until` or MAX_RUN_MS: ended where it stands. */
export function timeUp(ticker: Ticker, now: number): PollOutcome | undefined {
	const reason = ticker.until !== undefined && now >= ticker.until ? "until" : now >= ticker.startedAt + MAX_RUN_MS ? "expired" : undefined;
	if (reason === undefined) return undefined;
	const last = ticker.state?.headline ?? "no result yet";
	const why = reason === "until" ? "its end time came" : `${MAX_RUN_MS / 3_600_000} hours passed`;
	const pushes: PushMessage[] = ticker.notify ? [{ title: `${ticker.title}: ended`, body: `Ended (${why}), last: ${last}`, tag: `ticker-${ticker.id}-end`, url: "/" }] : [];
	return { ticker: { ...ticker, ended: { at: now, reason } }, pushes, memory: `${ticker.title} ticker ended (${why}), last: ${last}` };
}

export function card(ticker: Ticker): TickerCard {
	const { state } = ticker;
	return {
		id: ticker.id,
		title: ticker.title,
		...(state === undefined ? {} : { status: state.status, headline: state.headline, lines: state.lines, teams: state.teams, events: state.events?.slice(0, CARD_EVENTS), note: state.note }),
		updatedAt: ticker.updatedAt,
		startedAt: ticker.startedAt,
		intervalSec: ticker.intervalSec,
		failures: ticker.failures,
		error: ticker.error,
		ended: ticker.ended,
	};
}

export type TickerInput = {
	readonly title?: string;
	readonly urls?: readonly string[];
	readonly hosts?: readonly string[];
	readonly extract?: string;
	readonly intervalSec?: number;
	readonly until?: number;
	readonly notify?: boolean;
	/** start: the thread starting it; none for the main chat. */
	readonly deliverTo?: number;
};

export class Tickers {
	constructor(private readonly deps: TickerDeps) {}

	private now(): number {
		return this.deps.now?.() ?? Date.now();
	}

	/** Every ticker, ended ones whose card time is over left out. */
	list(): Ticker[] {
		const now = this.now();
		return (this.deps.kv.get<Ticker[]>(KEY) ?? []).filter((t) => t.ended === undefined || t.ended.at + KEEP_ENDED_MS > now);
	}

	active(): Ticker[] {
		return this.list().filter((t) => t.ended === undefined);
	}

	get(id: string): Ticker | undefined {
		return this.list().find((t) => t.id === id);
	}

	/** The cards pinned in one chat: a thread's (`deliverTo`), or the main chat's. */
	cards(deliverTo?: number): TickerCard[] {
		return this.list()
			.filter((t) => t.deliverTo === deliverTo)
			.map(card);
	}

	private save(list: readonly Ticker[]): void {
		if (list.length === 0) this.deps.kv.delete(KEY);
		else this.deps.kv.put(KEY, list);
	}

	private replace(ticker: Ticker): void {
		this.save(this.list().map((t) => (t.id === ticker.id ? ticker : t)));
	}

	nextDue(): number | undefined {
		const times = [...this.list().map(dueAt), ...this.lines().map((line) => line.nextAt)];
		return times.length === 0 ? undefined : Math.min(...times);
	}

	/** One line about a ticker, for the agent. */
	describe(ticker: Ticker): string {
		const state = ticker.ended
			? `${ticker.ended.reason === "failed" ? "stopped" : "ended"} (${ticker.ended.reason})`
			: ticker.failures > 0
				? `failing (${ticker.failures} in a row: ${ticker.error ?? "?"})`
				: `every ${ticker.intervalSec}s`;
		return `${ticker.id}: "${ticker.title}" ${state}${ticker.notify ? ", notifies" : ""}; ${ticker.state === undefined ? "no state yet" : `${ticker.state.status}: ${ticker.state.headline}`}; hosts ${ticker.hosts.join(", ")}`;
	}

	private checkInput(input: TickerInput): void {
		if (input.title !== undefined && oneLine(input.title, TITLE_CHARS + 1) === "") throw new Error("the title is empty");
		if (input.urls !== undefined && (input.urls.length === 0 || input.urls.length > MAX_URLS)) throw new Error(`give 1 to ${MAX_URLS} URLs`);
		if (input.extract !== undefined && (input.extract.trim() === "" || input.extract.length > EXTRACT_CHARS)) throw new Error(`the extract script is empty or longer than ${EXTRACT_CHARS} characters`);
		if (input.intervalSec !== undefined && !(Number.isInteger(input.intervalSec) && input.intervalSec >= MIN_INTERVAL_SEC && input.intervalSec <= MAX_INTERVAL_SEC)) {
			throw new Error(`the interval is ${MIN_INTERVAL_SEC} to ${MAX_INTERVAL_SEC} seconds`);
		}
		if (input.until !== undefined && !(input.until > this.now())) throw new Error("until has passed");
	}

	/** A first run that worked, or the error the agent needs to fix the script. */
	private async firstRun(ticker: Ticker): Promise<{ ok: true; outcome: PollOutcome; logs: string[] } | { ok: false; error: string; logs: string[] }> {
		const result = await this.deps.extract(ticker);
		if (!result.ok) return result;
		// The events already there happened before the ticker: they are seen, not pushed.
		const seen = freshEvents(result.state, []).seen;
		const outcome = applyResult({ ...ticker, seen, notify: false }, result, this.now());
		return { ok: true, outcome: { ...outcome, ticker: { ...outcome.ticker, notify: ticker.notify }, pushes: [] }, logs: result.logs };
	}

	/** Start a ticker: its script runs once first, and only a run that works starts it. */
	async start(input: Required<Pick<TickerInput, "title" | "urls" | "hosts" | "extract">> & TickerInput): Promise<{ ticker?: Ticker; error?: string; logs: string[] }> {
		this.checkInput(input);
		if (this.active().length >= MAX_ACTIVE) throw new Error(`at most ${MAX_ACTIVE} tickers run at once: stop one first`);
		const now = this.now();
		const id = `t${[...crypto.getRandomValues(new Uint8Array(3))].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
		const draft: Ticker = {
			id,
			title: oneLine(input.title, TITLE_CHARS),
			urls: [...input.urls],
			hosts: [...input.hosts],
			extract: input.extract,
			intervalSec: input.intervalSec ?? DEFAULT_INTERVAL_SEC,
			...(input.until === undefined ? {} : { until: input.until }),
			notify: input.notify === true,
			startedAt: now,
			rev: 1,
			failures: 0,
			nextAt: now,
			seen: [],
			...(input.deliverTo === undefined ? {} : { deliverTo: input.deliverTo }),
		};
		const first = await this.firstRun(draft);
		if (!first.ok) return { error: first.error, logs: first.logs };
		// Again after the run: another start or a restart may have taken the last place meanwhile.
		if (this.active().length >= MAX_ACTIVE) throw new Error(`at most ${MAX_ACTIVE} tickers run at once: stop one first`);
		this.save([...this.list(), first.outcome.ticker]);
		await this.settle([first.outcome]);
		await this.deps.alarmBy(dueAt(first.outcome.ticker));
		this.deps.changed();
		return { ticker: first.outcome.ticker, logs: first.logs };
	}

	/**
	 * Change a ticker's title, interval, URLs or script. A new script or URLs, or a ticker that has ended (it starts
	 * again: a fresh failure count and 12 hours), runs once first, and nothing changes unless that run works.
	 */
	async update(id: string, input: TickerInput): Promise<{ ticker?: Ticker; error?: string; logs: string[] }> {
		this.checkInput(input);
		const old = this.get(id);
		if (old === undefined) throw new Error(`there is no ticker ${id}`);
		const restart = old.ended !== undefined;
		if (restart && this.active().length >= MAX_ACTIVE) throw new Error(`at most ${MAX_ACTIVE} tickers run at once: stop one first`);
		const now = this.now();
		/** The update's own changes on `base`; `reopen` takes away its end and starts its time afresh. */
		const edit = (base: Ticker, reopen: boolean): Ticker => {
			const { ended: _ended, ...rest } = base;
			return {
				...(reopen ? rest : base),
				...(input.title === undefined ? {} : { title: oneLine(input.title, TITLE_CHARS) }),
				...(input.urls === undefined ? {} : { urls: [...input.urls], hosts: [...(input.hosts ?? [])] }),
				...(input.extract === undefined ? {} : { extract: input.extract }),
				...(input.intervalSec === undefined ? {} : { intervalSec: input.intervalSec }),
				...(input.until === undefined ? {} : { until: input.until }),
				...(input.notify === undefined ? {} : { notify: input.notify }),
				...(reopen ? { startedAt: now, until: input.until ?? (base.until !== undefined && base.until > now ? base.until : undefined) } : {}),
				rev: base.rev + 1,
			};
		};
		let ticker = edit(old, restart);
		let logs: string[] = [];
		if (restart || input.extract !== undefined || input.urls !== undefined) {
			const result = await this.deps.extract(ticker);
			if (!result.ok) return { error: result.error, logs: result.logs };
			logs = result.logs;
			// The ticker as it is now, not as it was before the run: a poll may have landed meanwhile (polls keep the rev).
			const current = this.get(id);
			if (current === undefined) throw new Error(`ticker ${id} was stopped meanwhile`);
			if (current.rev !== old.rev) throw new Error(`ticker ${id} was changed meanwhile: list it and try again`);
			if (current.ended !== undefined && !restart) {
				// A poll ended it meanwhile: it stays ended, with that poll's state and seen events; only the changes apply.
				ticker = edit(current, false);
				this.replace(ticker);
			} else {
				if (restart && this.active().length >= MAX_ACTIVE) throw new Error(`at most ${MAX_ACTIVE} tickers run at once: stop one first`);
				// A fixed script tells what is new since the last poll; one that starts again sees what is there as old.
				const base = edit(current, restart);
				const outcome = applyResult({ ...base, failures: 0, ...(restart ? { seen: freshEvents(result.state, base.seen).seen } : {}) }, result, this.now());
				ticker = outcome.ticker;
				this.replace(ticker);
				await this.settle([outcome]);
			}
		} else {
			ticker = { ...ticker, nextAt: Math.min(ticker.nextAt, now + ticker.intervalSec * 1000) };
			this.replace(ticker);
		}
		await this.deps.alarmBy(dueAt(ticker));
		this.deps.changed();
		return { ticker, logs };
	}

	/** Stop and unpin a ticker. Stopped from the app, a line in the chat says so (the agent's own stop is its tool call). */
	async stop(id: string, byUser = false): Promise<Ticker | undefined> {
		const ticker = this.get(id);
		if (ticker === undefined) return undefined;
		this.save(this.list().filter((t) => t.id !== id));
		const line = byUser && ticker.ended === undefined;
		if (line) this.queueLine(ticker, `${ticker.title} ticker stopped by the user, last: ${ticker.state?.headline ?? "no result yet"}`);
		this.deps.changed();
		if (line) await this.flushLines();
		return ticker;
	}

	/** A thread was deleted: its tickers go, cards and all, with no line (there is no chat to write it in). */
	stopFor(deliverTo: number): Ticker[] {
		const list = this.list();
		const gone = list.filter((t) => t.deliverTo === deliverTo);
		if (gone.length === 0) return gone;
		this.save(list.filter((t) => t.deliverTo !== deliverTo));
		this.saveLines(this.lines().filter((line) => line.deliverTo !== deliverTo));
		this.deps.changed();
		return gone;
	}

	/**
	 * Poll every ticker that is due, end those whose time is up, and drop ended cards whose time is over, and the
	 * tickers of a thread deleted since.
	 */
	async pollDue(): Promise<void> {
		const now = this.now();
		const stored = this.deps.kv.get<Ticker[]>(KEY) ?? [];
		const list = this.list().filter((t) => t.deliverTo === undefined || this.deps.gone?.(t.deliverTo) !== true);
		let changed = list.length !== stored.length;
		if (changed) this.save(list);
		const outcomes: PollOutcome[] = [];
		for (const ticker of list.filter((t) => t.ended === undefined)) {
			const up = timeUp(ticker, now);
			if (up !== undefined) outcomes.push(up);
		}
		const due = list.filter((t) => t.ended === undefined && t.nextAt <= now && !outcomes.some((o) => o.ticker.id === t.id));
		const results = await Promise.all(due.map(async (ticker) => ({ ticker, result: await this.deps.extract(ticker) })));
		const at = this.now();
		for (const { ticker, result } of results) outcomes.push(applyResult(ticker, result, at));
		// The list may have changed while the scripts ran (a stop, an update): only outcomes for the same version land.
		const landed = outcomes.filter((outcome) => this.get(outcome.ticker.id)?.rev === outcome.ticker.rev);
		if (landed.length > 0) {
			const byId = new Map(landed.map((outcome) => [outcome.ticker.id, outcome.ticker]));
			this.save(this.list().map((t) => byId.get(t.id) ?? t));
			changed = true;
		}
		if (changed) this.deps.changed();
		// Lines that failed before are tried again here too.
		await this.settle(landed);
	}

	/**
	 * What outcomes just saved say to do: their memory lines are queued at once (with the save, so an end is never
	 * lost), their pushes go out without being waited for, then the queued lines are written.
	 */
	private async settle(outcomes: readonly PollOutcome[]): Promise<void> {
		for (const outcome of outcomes) if (outcome.memory !== undefined) this.queueLine(outcome.ticker, outcome.memory);
		for (const outcome of outcomes) for (const message of outcome.pushes) this.deliver(message, outcome.ticker.deliverTo);
		await this.flushLines();
	}

	/** Send a push beside the caller, never in its way: a stalled endpoint must not hold up the alarm's other work. */
	private deliver(message: PushMessage, deliverTo: number | undefined): void {
		let timer: ReturnType<typeof setTimeout> | undefined;
		const late = new Promise<never>((_resolve, reject) => {
			timer = setTimeout(() => reject(new Error(`took over ${PUSH_MS / 1000} s`)), PUSH_MS);
		});
		void Promise.race([this.deps.notify(message, deliverTo), late])
			.catch((error: unknown) => console.error(`ticker push: ${String(error)}`))
			.finally(() => clearTimeout(timer));
	}

	private lines(): PendingLine[] {
		return this.deps.kv.get<PendingLine[]>(LINES_KEY) ?? [];
	}

	private saveLines(lines: readonly PendingLine[]): void {
		if (lines.length === 0) this.deps.kv.delete(LINES_KEY);
		else this.deps.kv.put(LINES_KEY, lines);
	}

	/** Keep a ticker's memory line until it is written; its request id stays the same, so a retry never writes it twice. */
	private queueLine(ticker: Ticker, text: string): void {
		const now = this.now();
		const requestId = `ticker:${ticker.id}:${ticker.startedAt}:${ticker.rev}:end`;
		const data: TickerEntryData = { tickerId: ticker.id, title: ticker.title, text, at: now };
		const line: PendingLine = { requestId, data, tries: 0, nextAt: now, ...(ticker.deliverTo === undefined ? {} : { deliverTo: ticker.deliverTo }) };
		this.saveLines([...this.lines().filter((each) => each.requestId !== requestId), line]);
	}

	/**
	 * Write the due memory lines: each a passive line in the ticker's chat (no run), so later turns know how it went. One
	 * that fails waits longer each time and has the alarm wake for it; after LINE_TRIES it is given up on. One whose
	 * thread was deleted since is dropped.
	 */
	private async flushLines(): Promise<void> {
		const now = this.now();
		for (const line of this.lines().filter((each) => each.nextAt <= now)) {
			try {
				const into = line.deliverTo === undefined ? this.deps.root() : await this.deps.target?.(line.deliverTo);
				if (into === undefined) console.warn(`ticker line dropped: chat ${line.deliverTo} is gone`);
				else await into.submit({ type: "write", entry: { kind: TICKER_KIND, data: line.data }, requestId: line.requestId }, context);
				this.saveLines(this.lines().filter((each) => each.requestId !== line.requestId));
			} catch (error) {
				const tries = line.tries + 1;
				const rest = this.lines().filter((each) => each.requestId !== line.requestId);
				if (tries >= LINE_TRIES) {
					console.error(`ticker memory line given up after ${tries} tries: ${String(error)}`);
					this.saveLines(rest);
					continue;
				}
				console.error(`ticker memory line (try ${tries} of ${LINE_TRIES}): ${String(error)}`);
				const nextAt = this.now() + Math.min(LINE_RETRY_MS * 2 ** (tries - 1), 3_600_000);
				this.saveLines([...rest, { ...line, tries, nextAt }]);
				await this.deps.alarmBy(nextAt);
			}
		}
	}
}
