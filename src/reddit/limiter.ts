/**
 * Reddit answers one anonymous feed request a minute per IP, and the next one inside that minute is a 429. A Worker's
 * outbound IPs are shared, so the pace is kept here: one request per `intervalMs`, remembered in the Durable Object's
 * storage so it survives eviction. Calls queue behind each other instead of failing, and a call that is aborted
 * while it waits does not use up the slot.
 */

export type Kv = {
	get<T>(key: string): T | undefined;
	put(key: string, value: unknown): void;
	delete(key: string): boolean | void;
	list<T>(options: { prefix: string }): Iterable<[string, T]>;
};

export const REDDIT_INTERVAL_MS = 60_000;
const LAST = "reddit:last";

export type Clock = {
	now(): number;
	/** Resolves after `ms`, or rejects when `signal` aborts first. */
	sleep(ms: number, signal?: AbortSignal): Promise<void>;
};

export const systemClock: Clock = {
	now: () => Date.now(),
	sleep: (ms, signal) =>
		new Promise<void>((resolve, reject) => {
			if (signal?.aborted) return reject(signal.reason ?? new Error("aborted"));
			const timer = setTimeout(() => {
				signal?.removeEventListener("abort", onAbort);
				resolve();
			}, ms);
			const onAbort = () => {
				clearTimeout(timer);
				reject(signal?.reason ?? new Error("aborted"));
			};
			signal?.addEventListener("abort", onAbort, { once: true });
		}),
};

export class RedditLimiter {
	private tail: Promise<unknown> = Promise.resolve();

	constructor(
		private readonly kv: Kv,
		private readonly clock: Clock = systemClock,
		private readonly intervalMs = REDDIT_INTERVAL_MS,
	) {}

	/**
	 * Runs `call` when the interval since the last Reddit request has passed; one at a time. `already` is asked once the
	 * call reaches the front of the queue: an answer there (a feed an earlier call just fetched) is returned without
	 * waiting or using a slot.
	 */
	run<T>(call: () => Promise<T>, signal?: AbortSignal, already?: () => T | undefined): Promise<T> {
		const next = this.tail.then(async () => {
			const done = already?.();
			if (done !== undefined) return done;
			const wait = (this.kv.get<number>(LAST) ?? 0) + this.intervalMs - this.clock.now();
			if (wait > 0) await this.clock.sleep(wait, signal);
			this.kv.put(LAST, this.clock.now());
			return call();
		});
		this.tail = next.catch(() => {});
		return next;
	}

	/** Records a request made now outside `run` (the retry after a 429), so the next one waits a full interval from it. */
	markRequest(): void {
		this.kv.put(LAST, this.clock.now());
	}
}
