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
 */

const context = BACKGROUND_CONTEXT;

/** The entry kind of a ticker's end in the main chat; memory reads it as pi-term's own words (src/memory/log.ts). */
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
export const CARD_EVENTS = 5;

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
};

/** What the app draws (public/app/ticker.js). */
export type TickerCard = {
	readonly id: string;
	readonly title: string;
	readonly status?: TickerState["status"];
	readonly headline?: string;
	readonly lines?: readonly string[];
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
	/** One run of the ticker's script (src/ticker/isolate.ts); never throws. */
	readonly extract: (ticker: Pick<Ticker, "extract" | "hosts">) => Promise<ExtractResult>;
	readonly alarmBy: (at: number) => Promise<void>;
	/** The cards changed: tell the app. */
	readonly changed: () => void;
	readonly notify: (message: PushMessage) => Promise<void>;
	readonly now?: () => number;
};

const KEY = "tickers";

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
	return { ticker: { ...ticker, ended: { at: now, reason } }, pushes: [], memory: `${ticker.title} ticker ended (${why}), last: ${last}` };
}

export function card(ticker: Ticker): TickerCard {
	const { state } = ticker;
	return {
		id: ticker.id,
		title: ticker.title,
		...(state === undefined ? {} : { status: state.status, headline: state.headline, lines: state.lines, events: state.events?.slice(0, CARD_EVENTS), note: state.note }),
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

	cards(): TickerCard[] {
		return this.list().map(card);
	}

	private save(list: readonly Ticker[]): void {
		if (list.length === 0) this.deps.kv.delete(KEY);
		else this.deps.kv.put(KEY, list);
	}

	private replace(ticker: Ticker): void {
		this.save(this.list().map((t) => (t.id === ticker.id ? ticker : t)));
	}

	nextDue(): number | undefined {
		const times = this.list().map(dueAt);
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
		};
		const first = await this.firstRun(draft);
		if (!first.ok) return { error: first.error, logs: first.logs };
		if (this.active().length >= MAX_ACTIVE) throw new Error(`at most ${MAX_ACTIVE} tickers run at once: stop one first`);
		this.save([...this.list(), first.outcome.ticker]);
		await this.ended(first.outcome);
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
		const { ended: _ended, ...rest } = old;
		let ticker: Ticker = {
			...rest,
			...(input.title === undefined ? {} : { title: oneLine(input.title, TITLE_CHARS) }),
			...(input.urls === undefined ? {} : { urls: [...input.urls], hosts: [...(input.hosts ?? [])] }),
			...(input.extract === undefined ? {} : { extract: input.extract }),
			...(input.intervalSec === undefined ? {} : { intervalSec: input.intervalSec }),
			...(input.until === undefined ? {} : { until: input.until }),
			...(input.notify === undefined ? {} : { notify: input.notify }),
			...(restart ? { startedAt: now, until: input.until ?? (old.until !== undefined && old.until > now ? old.until : undefined) } : {}),
			rev: old.rev + 1,
		};
		let logs: string[] = [];
		if (restart || input.extract !== undefined || input.urls !== undefined) {
			const result = await this.deps.extract(ticker);
			if (!result.ok) return { error: result.error, logs: result.logs };
			logs = result.logs;
			// A fixed script tells what is new since; one that starts again sees what is there as old.
			const outcome = applyResult({ ...ticker, failures: 0, ...(restart ? { seen: freshEvents(result.state, ticker.seen).seen } : {}) }, result, now);
			ticker = outcome.ticker;
			if (this.get(id) === undefined) throw new Error(`ticker ${id} was stopped meanwhile`);
			this.replace(ticker);
			await this.ended(outcome);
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
		this.deps.changed();
		if (byUser && ticker.ended === undefined) await this.remember(ticker, `${ticker.title} ticker stopped by the user, last: ${ticker.state?.headline ?? "no result yet"}`);
		return ticker;
	}

	/** Poll every ticker that is due, end those whose time is up, and drop ended cards whose time is over. */
	async pollDue(): Promise<void> {
		const now = this.now();
		const stored = this.deps.kv.get<Ticker[]>(KEY) ?? [];
		const list = this.list();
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
		for (const outcome of landed) await this.ended(outcome);
	}

	/** Push what an outcome says to, and write its memory line. */
	private async ended(outcome: PollOutcome): Promise<void> {
		for (const message of outcome.pushes) await this.deps.notify(message).catch((error: unknown) => console.error(`ticker push: ${String(error)}`));
		if (outcome.memory !== undefined) await this.remember(outcome.ticker, outcome.memory);
	}

	/** One passive line in the main chat (no run): memory picks it up, so later turns know how it went. */
	private async remember(ticker: Ticker, text: string): Promise<void> {
		const data: TickerEntryData = { tickerId: ticker.id, title: ticker.title, text, at: this.now() };
		await this.deps
			.root()
			.submit({ type: "write", entry: { kind: TICKER_KIND, data }, requestId: `ticker:${ticker.id}:${ticker.startedAt}:${ticker.rev}:end` }, context)
			.catch((error: unknown) => console.error(`ticker memory line: ${String(error)}`));
	}
}
