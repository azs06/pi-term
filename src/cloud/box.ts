import { DurableObject } from "cloudflare:workers";
import type { Env } from "../index.ts";
import { AwakeLog, type CloudUsage, type InstanceSize } from "./awake.ts";

export const CLOUD_RUNNER = "cloud";

/**
 * The cloud machine's size, a custom instance type (the durable_object scheduling policy allows one; wrangler.jsonc):
 * `standard-1`'s memory and disk (diskMb 8000 is its 8 GB) with 2 vCPUs for its half. `lite` (256 MiB) ran out of memory
 * installing a TypeScript project's packages.
 */
export const CLOUD_INSTANCE = { vcpu: 2, memoryMib: 4096, diskMb: 8000 } as const satisfies ContainerStartResources;
/** What a container found running with no record of its start was started as: the size before awake time was recorded. */
const UNRECORDED_INSTANCE: InstanceSize = { vcpu: 0.5, memoryMib: 4096, diskMb: 8000 };
/** The same size, as the agent is told it. */
export const CLOUD_SIZE = `${CLOUD_INSTANCE.vcpu} CPUs, ${CLOUD_INSTANCE.memoryMib / 1024} GiB memory, ${CLOUD_INSTANCE.diskMb / 1000} GB disk`;
/** What cloud/Dockerfile installs, and where the agent can add more (cloud/entrypoint.sh), as the agent is told it. */
export const CLOUD_TOOLS =
	"Node (npm), Python 3 (uv, venv), Go, gcc/make, git, curl, jq, ripgrep, fd, headless Chromium at /usr/bin/chromium (the screenshot tool uses it; for scripted clicks, npm install playwright-core in the project and launch it with executablePath /usr/bin/chromium); no root, so install more with npm -g, go install, or uv tool (they land in ~/cloud/.local/bin, on PATH)";

/** A cloud machine nobody has used for this long is stopped; containers bill for every 10ms they run. */
export const IDLE_STOP_MS = 5 * 60_000;

/** Stopped after this long whatever the agent says, so a wedged run cannot keep a billed container up indefinitely. */
export const MAX_LIFETIME_MS = 2 * 60 * 60_000;

/**
 * When a touch at `now` sets the Box's alarm: the idle stop, but never later than the machine's lifetime, which is a cap
 * (a run's use, however frequent, doesn't put it off). No start recorded: the idle stop alone.
 */
export function idleAlarmAt(now: number, startedAt: number | undefined): number {
	return startedAt === undefined ? now + IDLE_STOP_MS : Math.min(now + IDLE_STOP_MS, startedAt + MAX_LIFETIME_MS);
}

/** Whether a machine started at `startedAt` has outlived MAX_LIFETIME_MS: its stop then stands whatever uses it. */
export function outlived(now: number, startedAt: number | undefined): boolean {
	return now - (startedAt ?? 0) >= MAX_LIFETIME_MS;
}

/** A stop waits for the machine's notes to be pushed, asking again this often, at most FLUSH_ATTEMPTS times. */
const FLUSH_RETRY_MS = 60_000;
const FLUSH_ATTEMPTS = 5;

/**
 * How long the stop waits on each of the AgentDO's answers before going on without it, so a hung call never keeps a
 * billed container up. Whether a run is busy: one that doesn't answer is taken for no (as an unreachable agent). The
 * flush: the AgentDO's own limit for the last one (cloudTiming.keepFlushMs, 2 minutes) and some. The save: 10 minutes,
 * so the whole stop fits the 15 minutes an alarm handler may run (Cloudflare's limit) with room to spare. A save that
 * needs longer (packing ~/cloud and the /tmp mirror may take 8 minutes each, src/cloud/workspace.ts SAVE_TIMEOUT_S,
 * then the upload) is cut off by the destroy, and the last saved copy stays. Tests shorten these.
 */
export const stopTiming = { busyMs: 30_000, flushMs: 150_000, saveMs: 10 * 60_000, noticeMs: 30_000 };

/**
 * An invocation cut off at that limit runs no further, and nothing promises a retry: before the long waits, the stop
 * sets the next alarm this far ahead, a successor that finishes the stop from where it got (StopMark).
 */
const STOP_SUCCESSOR_MS = 16 * 60_000;
/** The Box's storage key for the StopMark; cleared by a start (touch). */
const STOPPING = "stopping";
/** How many touches the Box has had: a stop that sees it change was overtaken by a run. */
const TOUCHES = "touches";

/**
 * How far a stop got, so a successor knows what is left: `redone` counts the times a successor started it again.
 */
export type StopMark = {
	readonly stage: "flushing" | "saving" | "telling";
	readonly unsaved?: { readonly reason: string; readonly kept?: KeptNotes };
	readonly saved?: boolean;
	readonly redone?: number;
};

/** A stop cut off before its save finished is started again this many times by successors, then only told and ended. */
const STOP_REDOS = 1;

/**
 * Where the stop keeps its mark (the Box's storage), how it arms its successor, whether the machine was touched (a
 * start or a run's use) since this invocation began, and how it ends: mark, attempts and alarm cleared.
 */
export type StopState = { mark(): StopMark | undefined; set(mark: StopMark): void; successor(): Promise<void>; touched(): boolean; done(): Promise<void> };

async function settled<T>(call: () => Promise<T>, fallback: T, ms: number): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([call(), new Promise<T>((resolve) => (timer = setTimeout(() => resolve(fallback), ms)))]);
	} catch {
		return fallback;
	} finally {
		clearTimeout(timer);
	}
}

/** What a failed last flush kept on the machine: the folder, the files copied there, and how many could not be (no counts from an older runner). */
export type KeptNotes = { readonly folder: string; readonly files?: number; readonly notKept?: number };

/** The AgentDO's answer to a flush; `nothingToKeep` when the last one found nothing the repo lacks. */
export type CloudFlush = { ok: boolean; error?: string; kept?: KeptNotes; nothingToKeep?: boolean; missing?: readonly string[] };

export type AgentStub = {
	cloudBusy(): Promise<boolean>;
	flushCloudNotes(last?: boolean): Promise<CloudFlush>;
	cloudNotesUnsaved(reason: string, kept?: KeptNotes): Promise<void>;
	saveCloudWorkspace(): Promise<{ saved: boolean; error?: string }>;
};

/**
 * Stop an idle cloud machine, once its notes are pushed. Notes written there exist only there until pushed, so a flush
 * that fails is tried again later ("retry") unless this is the `last` try. Then the machine copies what it could not
 * push into ~/cloud (where ~/cloud is kept), the save of ~/cloud carries that to the next start, and the agent and the
 * user are told where it is, or, if it was not kept or that save failed, that it may be lost (nothing at all when the
 * machine found nothing the repo lacks). The container is destroyed after the save whatever the agent answered, or
 * whether it answered at all: each call is given up after its stopTiming.
 *
 * With a mark in `state`, an earlier invocation was cut off. Cut off before its save finished (a deploy ends an alarm
 * too, on a healthy machine whose notes may be unpushed), the stop is started again, as the last try, up to STOP_REDOS
 * times; after that, or once the save is done, this one only tells what is left to tell, and destroys. A touch at any
 * point (a run picked the machine up) ends the stop where it is: nothing more is written, nothing is destroyed, and
 * the touch's own alarm stands ("in use").
 */
export async function stopIdle(agent: AgentStub | undefined, container: { destroy(): Promise<void> }, last: boolean, state: StopState): Promise<"retry" | "stopped" | "in use"> {
	const tell = async (unsaved: StopMark["unsaved"], saved: boolean | undefined) => {
		if (agent !== undefined && unsaved !== undefined) await settled(() => agent.cloudNotesUnsaved(unsaved.reason, saved ? unsaved.kept : undefined), undefined, stopTiming.noticeMs);
	};
	/** Destroy and end, unless a touch came: then the machine is in use, and the touch's state stands. */
	const end = async (): Promise<"stopped" | "in use"> => {
		if (state.touched()) return "in use";
		await container.destroy();
		if (!state.touched()) await state.done();
		return "stopped";
	};
	const earlier = state.mark();
	const redone = (earlier?.redone ?? 0) + (earlier === undefined ? 0 : 1);
	if (earlier !== undefined && (earlier.stage === "telling" || redone > STOP_REDOS)) {
		// Cut off mid-flush, its answer unknown: changes may be lost. Mid-save: whether it stored the kept notes is unknown.
		await tell(earlier.stage === "flushing" ? { reason: "the stop was cut off before the machine answered" } : earlier.unsaved, earlier.stage === "telling" && earlier.saved);
		return end();
	}
	// A redo is the last try: a failure keeps what can't be pushed now rather than waiting on more tries.
	const final = last || earlier !== undefined;
	const mark = (next: Omit<StopMark, "redone">): boolean => {
		if (state.touched()) return false;
		state.set({ ...next, ...(redone > 0 && { redone }) });
		return true;
	};
	if (state.touched()) return "in use";
	await state.successor();
	if (!mark({ stage: "flushing" })) return "in use";
	let unsaved: StopMark["unsaved"];
	if (agent !== undefined) {
		const flushed = await settled(() => agent.flushCloudNotes(final), { ok: false, error: "the agent did not answer" }, stopTiming.flushMs);
		if (state.touched()) return "in use";
		if (!flushed.ok) {
			if (!final) return "retry";
			if (flushed.nothingToKeep) console.log(`cloud machine stopped unflushed (${flushed.error}), but nothing in its workspace was missing from the repo`);
			else unsaved = { reason: flushed.error ?? "unknown", kept: flushed.kept };
		}
	}
	if (!mark({ stage: "saving", unsaved })) return "in use";
	// Keep ~/cloud for the next start (clones, package caches, notes kept above); a failure leaves the last saved one.
	const saved = agent === undefined ? { saved: false } : await settled(() => agent.saveCloudWorkspace(), { saved: false }, stopTiming.saveMs);
	if (!mark({ stage: "telling", unsaved, saved: saved.saved })) return "in use";
	await tell(unsaved, saved.saved);
	return end();
}

/**
 * Without an inactivity timeout, Cloudflare stops a container shortly after its Durable Object goes idle, and the
 * runner's traffic goes to the AgentDO, not here: a long command would be cut off. Each touch and alarm is activity,
 * so this only has to outlast the idle stop, which makes the actual decision.
 */
const INACTIVITY_TIMEOUT_MS = IDLE_STOP_MS + 2 * 60_000;

export type BoxStart = {
	/** The AgentDO's name, asked before an idle stop whether a run still needs the machine. */
	readonly agent: string;
	/** A fresh runner credential for `cloud`; the previous one was revoked when this one was minted. */
	readonly token: string;
	/** Where the runner connects (the Worker's public URL). */
	readonly url: string;
	/** The Mac's home path, so paths mean the same file on both machines. */
	readonly home: string;
	/** The user's git identity, for commits the agent makes on the machine (the Mac's, from its hello). */
	readonly author?: { readonly name: string; readonly email: string };
};

/**
 * Owns the cloud machine's container. The machine itself is pi-term's runner, which connects back to the AgentDO like
 * the Mac does; this object only starts it, stops it after IDLE_STOP_MS without use, and records how long it was awake
 * (awake.ts).
 */
export class Box extends DurableObject<Env> {
	/** Cloudflare stops a container INACTIVITY_TIMEOUT_MS after its object goes quiet, which bounds an end nobody saw. */
	private readonly awake: AwakeLog;

	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env);
		this.awake = new AwakeLog(ctx.storage, INACTIVITY_TIMEOUT_MS, Date.now());
		this.observe();
		// The timeout and the watch on the container do not survive a restart of this object.
		if (ctx.container?.running) {
			void ctx.blockConcurrencyWhile(() => ctx.container!.setInactivityTimeout(INACTIVITY_TIMEOUT_MS));
			this.watch();
		}
	}

	/** Bring the awake record up to what the container is doing now. */
	private observe(): void {
		const container = this.ctx.container;
		if (container === undefined) return;
		const now = Date.now();
		if (!container.running) this.awake.lost(now);
		else if (!this.awake.seen(now)) this.awake.open(this.awake.lastSize() ?? UNRECORDED_INSTANCE, now);
	}

	/** Record the end when the container stops by itself (a crash, the inactivity timeout), while this object is up to see it. */
	private watch(): void {
		const container = this.ctx.container!;
		const id = this.awake.openId();
		if (id === undefined) return;
		// A monitor that settles with the container still running says nothing about it (this object being reset, say).
		const ended = () => {
			if (!container.running) this.awake.close(id, Date.now());
		};
		this.ctx.waitUntil(container.monitor().then(ended, ended));
	}

	/** Destroy the container and record that its awake time ended. A destroy that throws leaves it open: it may still run. */
	private async destroy(): Promise<void> {
		this.observe();
		const id = this.awake.openId();
		await this.ctx.container!.destroy();
		if (id !== undefined) this.awake.close(id, Date.now());
	}

	/** This month's awake time and estimated cost. Reading it is not use: the idle stop stays where it is. */
	async usage(timeZone: string): Promise<CloudUsage> {
		this.observe();
		return this.awake.usage(Date.now(), timeZone);
	}

	/**
	 * (Re)start the container: a running one holds the revoked credential, so it is replaced. No flush of its notes is
	 * tried first, because none could reach it: the AgentDO starts the machine only when its runner is not connected (or
	 * has gone silent: stopped responding, out of memory say), and by the time it calls this it has already minted the
	 * new credential and cut the old connection off (bootCloud). Notes not yet pushed from such a machine are lost with
	 * it, as the agent is told (restartCloud).
	 */
	async start(options: BoxStart): Promise<void> {
		const container = this.ctx.container;
		if (container === undefined) throw new Error("the Box binding has no container configured");
		if (container.running) await this.destroy();
		this.ctx.storage.kv.put("agent", options.agent);
		this.ctx.storage.kv.put("started-at", Date.now());
		container.start({
			image: container.images.runner,
			enableInternet: true,
			instance: CLOUD_INSTANCE,
			env: {
				HOME: options.home,
				PI_TERM_URL: options.url,
				PI_TERM_AGENT: options.agent,
				PI_TERM_RUNNER: CLOUD_RUNNER,
				PI_TERM_RUNNER_TOKEN: options.token,
				PI_TERM_RELAY: "",
				PI_TERM_HOSTNAME: CLOUD_RUNNER,
				...(options.author && {
					GIT_AUTHOR_NAME: options.author.name,
					GIT_AUTHOR_EMAIL: options.author.email,
					GIT_COMMITTER_NAME: options.author.name,
					GIT_COMMITTER_EMAIL: options.author.email,
				}),
			},
		});
		this.awake.open(CLOUD_INSTANCE, Date.now());
		this.watch();
		await container.setInactivityTimeout(INACTIVITY_TIMEOUT_MS);
		await this.touch();
	}

	/**
	 * Record use: the idle stop moves to IDLE_STOP_MS from now, or to the end of the machine's lifetime if that is sooner.
	 * Past its lifetime, use changes nothing: the stop the alarm makes then (or has under way) stands, and a fresh start
	 * (which records a new start time first) is what brings the machine back.
	 */
	async touch(): Promise<void> {
		this.observe();
		const startedAt = this.ctx.storage.kv.get<number>("started-at");
		if (this.ctx.container?.running && outlived(Date.now(), startedAt)) {
			if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(Date.now());
			return;
		}
		this.ctx.storage.kv.delete("flush-attempts");
		this.ctx.storage.kv.delete(STOPPING);
		// A stop under way sees this and ends where it is (stopIdle).
		this.ctx.storage.kv.put(TOUCHES, (this.ctx.storage.kv.get<number>(TOUCHES) ?? 0) + 1);
		await this.ctx.storage.setAlarm(idleAlarmAt(Date.now(), startedAt));
	}

	async alarm(): Promise<void> {
		const kv = this.ctx.storage.kv;
		const container = this.ctx.container;
		this.observe();
		if (container === undefined || !container.running) {
			kv.delete(STOPPING);
			return;
		}
		const startedAt = kv.get<number>("started-at");
		// A long command sends no tool calls; the agent knows whether a run is still using the machine.
		const name = kv.get<string>("agent");
		const agent = name === undefined ? undefined : (this.env.AGENT.get(this.env.AGENT.idFromName(name)) as unknown as AgentStub);
		// An unreachable agent cannot be using the machine. A stop already under way (cut off) is finished, not reconsidered.
		if (kv.get(STOPPING) === undefined && !outlived(Date.now(), startedAt) && agent !== undefined && (await settled(() => agent.cloudBusy(), false, stopTiming.busyMs))) {
			await this.touch();
			return;
		}
		// Notes written on this machine exist only here until pushed: stop once they are, or after a few tries.
		const attempts = (kv.get<number>("flush-attempts") ?? 0) + 1;
		const touches = kv.get<number>(TOUCHES) ?? 0;
		const state: StopState = {
			mark: () => kv.get<StopMark>(STOPPING),
			// A stop takes minutes: each of its stages is a sighting too.
			set: (mark) => {
				this.observe();
				kv.put(STOPPING, mark);
			},
			successor: () => this.ctx.storage.setAlarm(Date.now() + STOP_SUCCESSOR_MS),
			touched: () => (kv.get<number>(TOUCHES) ?? 0) !== touches,
			done: async () => {
				kv.delete(STOPPING);
				kv.delete("flush-attempts");
				await this.ctx.storage.deleteAlarm();
			},
		};
		const outcome = await stopIdle(agent, { destroy: () => this.destroy() }, attempts >= FLUSH_ATTEMPTS, state);
		// "in use": the touch's own state stands. "stopped": stopIdle ended it.
		if (outcome === "retry") {
			kv.delete(STOPPING);
			kv.put("flush-attempts", attempts);
			await this.ctx.storage.setAlarm(Date.now() + FLUSH_RETRY_MS);
		}
	}
}
