import { type Clock, type Kv, RedditLimiter, systemClock } from "./limiter.ts";
import { parseAtom, type RedditEntry } from "./rss.ts";

/** Reddit asks anonymous callers to say who they are; the default fetch User-Agent gets blocked sooner. */
export const REDDIT_USER_AGENT = "pi-term-reddit/1.0 (+https://pi.soikat.dev)";
/** A feed already read is served from storage for this long: one question often needs the same feed twice. */
export const CACHE_MS = 10 * 60_000;
/** A 429's wait is at most this long (Reddit's reset header counts down from 60). */
const MAX_RETRY_WAIT_S = 60;
/** One entry's body is kept up to here; the feed is cached whole, and storage values are limited. */
const MAX_BODY_CHARS = 4_000;
const CACHE = "reddit:cache:";

/** What went wrong in terms the agent can relay; never retried further. */
export class RedditError extends Error {}

export type Feed = { readonly entries: RedditEntry[]; readonly fetchedAt: number; readonly cached: boolean };

export class RedditClient {
	private readonly limiter: RedditLimiter;

	constructor(
		private readonly kv: Kv,
		private readonly fetcher: typeof fetch = fetch,
		private readonly clock: Clock = systemClock,
		intervalMs?: number,
	) {
		this.limiter = new RedditLimiter(kv, clock, intervalMs);
	}

	/** The feed at `path` (starting with `/`), from the cache when it is under ten minutes old. */
	async feed(path: string, signal?: AbortSignal): Promise<Feed> {
		const key = `${CACHE}${path}`;
		const cached = (): Feed | undefined => {
			const hit = this.kv.get<{ at: number; entries: RedditEntry[] }>(key);
			return hit !== undefined && this.clock.now() - hit.at < CACHE_MS ? { entries: hit.entries, fetchedAt: hit.at, cached: true } : undefined;
		};
		const hit = cached();
		if (hit !== undefined) return hit;
		// A call queued behind one for the same feed finds it cached when its turn comes, and downloads nothing.
		const got = await this.limiter.run<string | Feed>(() => this.download(`https://www.reddit.com${path}`, signal), signal, cached);
		if (typeof got !== "string") return got;
		const xml = got;
		const entries = parseAtom(xml).map((entry) => (entry.body.length > MAX_BODY_CHARS ? { ...entry, body: `${entry.body.slice(0, MAX_BODY_CHARS)}…` } : entry));
		const at = this.clock.now();
		this.prune(at);
		this.kv.put(key, { at, entries });
		return { entries, fetchedAt: at, cached: false };
	}

	private prune(now: number): void {
		for (const [key, value] of [...this.kv.list<{ at: number }>({ prefix: CACHE })]) if (now - value.at >= CACHE_MS) this.kv.delete(key);
	}

	private async download(url: string, signal?: AbortSignal): Promise<string> {
		const get = () => this.fetcher(url, { headers: { "user-agent": REDDIT_USER_AGENT, accept: "application/atom+xml" }, signal });
		let response = await get();
		if (response.status === 429) {
			const reset = Number(response.headers.get("x-ratelimit-reset"));
			const seconds = Math.min(Math.max(Number.isFinite(reset) && reset > 0 ? Math.ceil(reset) : MAX_RETRY_WAIT_S, 1), MAX_RETRY_WAIT_S);
			await this.clock.sleep((seconds + 1) * 1000, signal);
			this.limiter.markRequest();
			response = await get();
			if (response.status === 429) throw new RedditError("Reddit is throttling this server's IP (HTTP 429 twice). Try again in a few minutes; do not retry now.");
		}
		if (response.status === 403) throw new RedditError("Reddit refused the feed (HTTP 403): it may have closed this endpoint. Do not retry.");
		if (response.status === 404) throw new RedditError("Reddit has no such subreddit, user or post (HTTP 404).");
		if (!response.ok) throw new RedditError(`Reddit answered HTTP ${response.status}.`);
		const body = await response.text();
		// A throttled IP gets Reddit's "whoa there, pardner!" page with a 200 or 429, and it can last minutes.
		if (/whoa there, pardner|too many requests/i.test(body.slice(0, 2000)) && !body.includes("<entry>")) {
			throw new RedditError("Reddit is throttling this server's IP (a 'whoa there, pardner' page). Try again in a few minutes.");
		}
		return body;
	}
}
