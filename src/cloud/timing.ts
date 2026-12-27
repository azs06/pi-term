/**
 * How long each stage of getting the cloud machine ready took: its container, its connection, its saved ~/cloud, and a
 * coding session's checkout. Kept for the last starts, so what makes a session slow to begin is read, not guessed
 * (GET /cloud-usage, Settings → Cloud machine, and one log line each). Every time is this object's own clock: nothing
 * depends on the machine's.
 */

/**
 * - `start`: one start of the machine. `container` (asking the Box for it, the old one's end included), `connect` (until
 *   the runner's hello: Cloudflare placing and booting the container), `workspace` (the hello handled, with fresh
 *   workspace credentials), `snapshot` (~/cloud is there already) or
 *   `files` (the full copy of ~/cloud), `delta` (one each), `settle` (/tmp's repositories back,
 *   and what is there recorded).
 * - `checkout`: a session's checkout on the machine. `queue` (until its script began: a save, a move or the workspace's
 *   sync went first), then `clone`, `fetch` and `branch`, those that ran.
 * - `wait`: how long a session's tool call was held for its machine and checkout. What the user feels; short when an
 *   early start had them ready.
 */
export type TimingKind = "start" | "checkout" | "wait";
export type StageName = "container" | "connect" | "workspace" | "snapshot" | "files" | "delta" | "settle" | "queue" | "clone" | "fetch" | "branch";

export type StageTiming = {
	readonly name: StageName;
	readonly ms: number;
	/** The part of `ms` before the machine began the command: its calls queue behind a sync of ~/workspace. */
	readonly waitMs?: number;
	/** What was fetched, packed. */
	readonly bytes?: number;
	/** How many this stands for, once there were too many to list (STAGES_EACH). */
	readonly count?: number;
};

export type CloudTiming = {
	readonly kind: TimingKind;
	readonly at: number;
	readonly totalMs: number;
	readonly ok: boolean;
	readonly stages: readonly StageTiming[];
	/** The conversation it was for (a checkout, a wait). */
	readonly chat?: number;
	/** Begun when the user's message came, not at the first tool call. */
	readonly early?: true;
	/** Not timed from its beginning (this object restarted meanwhile, or the start had been given up on). */
	readonly partial?: true;
	readonly error?: string;
};

export const TIMINGS_KEY = "cloud-timings";
/** The records kept, the oldest dropped. */
export const TIMINGS_KEPT = 30;
/** Stages of one name listed one by one (a start with many deltas); the last stands for the rest. */
const STAGES_EACH = 10;

type Running = { name: StageName; startedAt: number; waitMs?: number; bytes?: number };

/** Times one start or checkout: `stage` ends the stage before it. */
export class StageClock {
	early = false;
	private readonly at: number;
	private readonly stages: StageTiming[] = [];
	private running: Running | undefined;

	constructor(
		private readonly kind: TimingKind,
		private readonly about: { readonly chat?: number; readonly partial?: boolean } = {},
		private readonly now: () => number = Date.now,
	) {
		this.at = now();
	}

	get current(): StageName | undefined {
		return this.running?.name;
	}

	stage(name: StageName, bytes?: number): void {
		this.close();
		this.running = { name, startedAt: this.now(), ...(bytes !== undefined && { bytes }) };
	}

	/** The machine began the stage's command: what went before was waiting. Only the first counts. */
	began(): void {
		if (this.running !== undefined) this.running.waitMs ??= this.now() - this.running.startedAt;
	}

	private close(): void {
		const stage = this.running;
		if (stage === undefined) return;
		this.running = undefined;
		const { name, startedAt, waitMs, bytes } = stage;
		const ms = this.now() - startedAt;
		if (this.stages.filter((each) => each.name === name).length >= STAGES_EACH) {
			const index = this.stages.findLastIndex((each) => each.name === name);
			const last = this.stages[index]!;
			this.stages[index] = { name, ms: last.ms + ms, waitMs: (last.waitMs ?? 0) + (waitMs ?? 0), bytes: (last.bytes ?? 0) + (bytes ?? 0), count: (last.count ?? 1) + 1 };
			return;
		}
		this.stages.push({ name, ms, ...(waitMs !== undefined && { waitMs }), ...(bytes !== undefined && { bytes }) });
	}

	end(ok: boolean, error?: string): CloudTiming {
		this.close();
		return {
			kind: this.kind,
			at: this.at,
			totalMs: this.now() - this.at,
			ok,
			stages: this.stages,
			...(this.about.chat !== undefined && { chat: this.about.chat }),
			...(this.early && { early: true as const }),
			...(this.about.partial === true && { partial: true as const }),
			...(!ok && error !== undefined && { error: error.slice(0, 200) }),
		};
	}
}

const seconds = (ms: number) => `${(ms / 1000).toFixed(1)}s`;

/** One line for the log: `cloud start 93.2s: container 1.2s, connect 40.0s, files 52.0s (512 MB, waited 24.0s)`. No error text: it is logged where it happens. */
export function timingLine(timing: CloudTiming): string {
	const stages = timing.stages.map(({ name, ms, waitMs, bytes, count }) => {
		const notes = [...(count === undefined ? [] : [`${count} of them`]), ...(bytes === undefined ? [] : [`${(bytes / 1024 ** 2).toFixed(1)} MB`]), ...(waitMs === undefined ? [] : [`waited ${seconds(waitMs)}`])];
		return `${name} ${seconds(ms)}${notes.length > 0 ? ` (${notes.join(", ")})` : ""}`;
	});
	const flags = [...(timing.ok ? [] : ["failed"]), ...(timing.early ? ["early"] : []), ...(timing.partial ? ["partial"] : [])];
	return `cloud ${timing.kind} ${seconds(timing.totalMs)}${flags.length > 0 ? ` [${flags.join(", ")}]` : ""}${stages.length > 0 ? `: ${stages.join(", ")}` : ""}`;
}

/** Keep one and log it. Never throws: a start is never failed for its timing. */
export function recordTiming(kv: Pick<SyncKvStorage, "get" | "put">, timing: CloudTiming): void {
	try {
		console.log(timingLine(timing));
		kv.put(TIMINGS_KEY, [...cloudTimings(kv), timing].slice(-TIMINGS_KEPT));
	} catch (error) {
		console.warn(`cloud timing not kept: ${String(error)}`);
	}
}

/** The records kept, oldest first. */
export function cloudTimings(kv: Pick<SyncKvStorage, "get">): CloudTiming[] {
	return kv.get<CloudTiming[]>(TIMINGS_KEY) ?? [];
}
