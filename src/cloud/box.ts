import { DurableObject } from "cloudflare:workers";
import type { Env } from "../index.ts";

/** The runner id the cloud machine connects as. */
export const CLOUD_RUNNER = "cloud";

/** The cloud machine's size. `lite` (256 MiB) ran out of memory installing a TypeScript project's packages. */
const CLOUD_INSTANCE = "standard-1";
/** The same size, as the agent is told it. */
export const CLOUD_SIZE = "half a CPU, 4 GiB memory, 8 GB disk";
/** What cloud/Dockerfile installs, and where the agent can add more (cloud/entrypoint.sh), as the agent is told it. */
export const CLOUD_TOOLS =
	"Node (npm), Python 3 (uv, venv), Go, gcc/make, git, curl, jq, ripgrep, fd, headless Chromium at /usr/bin/chromium (the screenshot tool uses it; for scripted clicks, npm install playwright-core in the project and launch it with executablePath /usr/bin/chromium); no root, so install more with npm -g, go install, or uv tool (they land in ~/cloud/.local/bin, on PATH)";

/** A cloud machine nobody has used for this long is stopped; containers bill for every 10ms they run. */
export const IDLE_STOP_MS = 5 * 60_000;

/** Stopped after this long whatever the agent says, so a wedged run cannot keep a billed container up indefinitely. */
export const MAX_LIFETIME_MS = 2 * 60 * 60_000;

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

/** How far a stop got, so a successor finishes it (tells, destroys) rather than flushing, keeping and saving again. */
export type StopMark = { readonly stage: "flushing" | "saving" | "telling"; readonly unsaved?: { readonly reason: string; readonly kept?: KeptNotes }; readonly saved?: boolean };

/** Where the stop keeps its mark (the Box's storage), and how it arms its successor. */
export type StopState = { mark(): StopMark | undefined; set(mark: StopMark): void; successor(): Promise<void> };

/** The answer of an RPC, or `fallback` if it failed or took longer than `ms`. */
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
export type CloudFlush = { ok: boolean; error?: string; kept?: KeptNotes; nothingToKeep?: boolean };

/** What the Box asks of the AgentDO. */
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
 * whether it answered at all: each call is given up after its stopTiming. With a mark in `state`, an earlier invocation
 * was cut off: this one only tells what is left to tell, and destroys.
 */
export async function stopIdle(agent: AgentStub | undefined, container: { destroy(): Promise<void> }, last: boolean, state: StopState): Promise<"retry" | "stopped"> {
	const tell = async (unsaved: StopMark["unsaved"], saved: boolean | undefined) => {
		if (agent !== undefined && unsaved !== undefined) await settled(() => agent.cloudNotesUnsaved(unsaved.reason, saved ? unsaved.kept : undefined), undefined, stopTiming.noticeMs);
	};
	const earlier = state.mark();
	if (earlier !== undefined) {
		// Cut off mid-flush, its answer unknown: changes may be lost. Mid-save: whether it stored the kept notes is unknown.
		await tell(earlier.stage === "flushing" ? { reason: "the stop was cut off before the machine answered" } : earlier.unsaved, earlier.stage === "telling" && earlier.saved);
		await container.destroy();
		return "stopped";
	}
	await state.successor();
	state.set({ stage: "flushing" });
	let unsaved: StopMark["unsaved"];
	if (agent !== undefined) {
		const flushed = await settled(() => agent.flushCloudNotes(last), { ok: false, error: "the agent did not answer" }, stopTiming.flushMs);
		if (!flushed.ok) {
			if (!last) return "retry";
			if (flushed.nothingToKeep) console.log(`cloud machine stopped unflushed (${flushed.error}), but nothing in its workspace was missing from the repo`);
			else unsaved = { reason: flushed.error ?? "unknown", kept: flushed.kept };
		}
	}
	state.set({ stage: "saving", unsaved });
	// Keep ~/cloud for the next start (clones, package caches, notes kept above); a failure leaves the last saved one.
	const saved = agent === undefined ? { saved: false } : await settled(() => agent.saveCloudWorkspace(), { saved: false }, stopTiming.saveMs);
	state.set({ stage: "telling", unsaved, saved: saved.saved });
	await tell(unsaved, saved.saved);
	await container.destroy();
	return "stopped";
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
 * the Mac does; this object only starts it and stops it after IDLE_STOP_MS without use.
 */
export class Box extends DurableObject<Env> {
	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env);
		// The timeout does not survive a restart of this object.
		if (ctx.container?.running) ctx.blockConcurrencyWhile(() => ctx.container!.setInactivityTimeout(INACTIVITY_TIMEOUT_MS));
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
		if (container.running) await container.destroy();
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
		} as ContainerStartupOptions);
		await container.setInactivityTimeout(INACTIVITY_TIMEOUT_MS);
		await this.touch();
	}

	/** Record use: the idle stop moves to IDLE_STOP_MS from now. */
	async touch(): Promise<void> {
		this.ctx.storage.kv.delete("flush-attempts");
		this.ctx.storage.kv.delete(STOPPING);
		await this.ctx.storage.setAlarm(Date.now() + IDLE_STOP_MS);
	}

	async alarm(): Promise<void> {
		const kv = this.ctx.storage.kv;
		const container = this.ctx.container;
		if (container === undefined || !container.running) {
			kv.delete(STOPPING);
			return;
		}
		const startedAt = kv.get<number>("started-at") ?? 0;
		// A long command sends no tool calls; the agent knows whether a run is still using the machine.
		const name = kv.get<string>("agent");
		const agent = name === undefined ? undefined : (this.env.AGENT.get(this.env.AGENT.idFromName(name)) as unknown as AgentStub);
		// An unreachable agent cannot be using the machine. A stop already under way (cut off) is finished, not reconsidered.
		if (kv.get(STOPPING) === undefined && Date.now() - startedAt < MAX_LIFETIME_MS && agent !== undefined && (await settled(() => agent.cloudBusy(), false, stopTiming.busyMs))) {
			await this.touch();
			return;
		}
		// Notes written on this machine exist only here until pushed: stop once they are, or after a few tries.
		const attempts = (kv.get<number>("flush-attempts") ?? 0) + 1;
		const state: StopState = {
			mark: () => kv.get<StopMark>(STOPPING),
			set: (mark) => kv.put(STOPPING, mark),
			successor: () => this.ctx.storage.setAlarm(Date.now() + STOP_SUCCESSOR_MS),
		};
		const outcome = await stopIdle(agent, container, attempts >= FLUSH_ATTEMPTS, state);
		kv.delete(STOPPING);
		if (outcome === "retry") {
			kv.put("flush-attempts", attempts);
			await this.ctx.storage.setAlarm(Date.now() + FLUSH_RETRY_MS);
			return;
		}
		kv.delete("flush-attempts");
		await this.ctx.storage.deleteAlarm();
	}
}
