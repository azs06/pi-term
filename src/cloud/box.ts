import { DurableObject } from "cloudflare:workers";
import type { Env } from "../index.ts";
import { AwakeLog, type CloudUsage } from "./awake.ts";
import { CLOUD_INSTANCE, deadlineS, type InstanceSize, machineLabel, PROVIDERS, REMOTE_PROVIDERS, type SandboxApi } from "./providers.ts";
import { type SandboxHost, sandboxVault } from "./sandbox.ts";
import { SandboxError } from "./sandbox-http.ts";
import { FRESH_ENTRYPOINT } from "./snapshot.ts";

export const CLOUD_RUNNER = "cloud";

/** What a container found running with no record of its start was started as: the size before awake time was recorded. */
const UNRECORDED_INSTANCE: InstanceSize = { vcpu: 0.5, memoryMib: 4096, diskMb: 8000 };
/** What cloud/Dockerfile installs, and where the agent can add more (cloud/entrypoint.sh), as the agent is told it. */
export const CLOUD_TOOLS =
	"Node (npm), Python 3 (uv, venv), Go, gcc/make, git, curl, jq, ripgrep, fd, ffmpeg, headless Chromium at /usr/bin/chromium (the screenshot tool uses it; for scripted clicks, npm install playwright-core in the project and launch it with executablePath /usr/bin/chromium); no root, so install more with npm -g, go install, or uv tool (they land in ~/cloud/.local/bin, on PATH)";

/** A cloud machine nobody has used for this long is stopped; containers bill for every 10ms they run. */
export const IDLE_STOP_MS = 5 * 60_000;

/**
 * Stopped after this long whatever the agent says, so a wedged run cannot keep a billed machine up indefinitely. Another
 * provider may have a shorter one of its own (ProviderInfo.lifetimeMs).
 */
export const MAX_LIFETIME_MS = PROVIDERS.cloudflare.lifetimeMs;

/**
 * When a touch at `now` sets the Box's alarm: the idle stop, but never later than the machine's lifetime, which is a cap
 * (a run's use, however frequent, doesn't put it off). No start recorded: the idle stop alone.
 */
export function idleAlarmAt(now: number, startedAt: number | undefined, lifetimeMs = MAX_LIFETIME_MS): number {
	return startedAt === undefined ? now + IDLE_STOP_MS : Math.min(now + IDLE_STOP_MS, startedAt + lifetimeMs);
}

/** Whether a machine started at `startedAt` has outlived its lifetime: its stop then stands whatever uses it. */
export function outlived(now: number, startedAt: number | undefined, lifetimeMs = MAX_LIFETIME_MS): boolean {
	return now - (startedAt ?? 0) >= lifetimeMs;
}

/** A stop waits for the machine's notes to be pushed, asking again this often, at most FLUSH_ATTEMPTS times. */
const FLUSH_RETRY_MS = 60_000;
const FLUSH_ATTEMPTS = 5;

/**
 * How long the stop waits on each of the AgentDO's answers before going on without it, so a hung call never keeps a
 * billed container up. Whether a run is busy: one that doesn't answer is taken for no (as an unreachable agent). The
 * flush: the AgentDO's own limit for the last one (cloudTiming.keepFlushMs, 2 minutes) and some. The save: 10 minutes,
 * less when the flush took long (`savedByMs`: both). Then a minute for the disk's snapshot, and `markMs` before and
 * after it. All of it is 14 minutes, of the 15 an alarm handler may run (Cloudflare's limit). A save that
 * needs longer (packing ~/cloud and the /tmp mirror may take 8 minutes each, src/cloud/workspace.ts SAVE_TIMEOUT_S,
 * then the upload) is cut off by the destroy, and the last saved copy stays. Tests shorten these.
 */
export const stopTiming = { busyMs: 30_000, flushMs: 150_000, saveMs: 10 * 60_000, savedByMs: 700_000, snapshotMs: 60_000, markMs: 10_000, noticeMs: 30_000 };

/** How long a start from a snapshot has to run a first command before the image is started instead. Tests shorten it. */
export const startTiming = { snapshotMs: 75_000 };

/**
 * An invocation cut off at that limit runs no further, and nothing promises a retry: before the long waits, the stop
 * sets the next alarm this far ahead, a successor that finishes the stop from where it got (StopMark).
 */
const STOP_SUCCESSOR_MS = 16 * 60_000;
/** The Box's storage key for the StopMark; cleared by a start (touch). */
const STOPPING = "stopping";
/** The image's own ENV (cloud/Dockerfile), given again to a start from a snapshot: the docs don't say that one has it. */
export const IMAGE_ENV = { PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: "1", AGENT_BROWSER_EXECUTABLE_PATH: "/usr/bin/chromium" };
/** The image the container was started from (or its snapshot was made from, which is the same). */
const STARTED_IMAGE = "started-image";
/** How many touches the Box has had: a stop that sees it change was overtaken by a run. */
const TOUCHES = "touches";

/**
 * How far a stop got, so a successor knows what is left: `redone` counts the times a successor started it again.
 */
export type StopMark = {
	readonly stage: "flushing" | "saving" | "telling" | "ending";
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

/** A snapshot the Box took of its container's disk (snapshot.ts). */
export type TakenSnapshot = { readonly id: string; readonly size: number; readonly image: string; readonly nonce: string };

type BoxAgent = AgentStub & {
	cloudStartConnected(stamp: number): Promise<boolean>;
	/** Mark the disk for a snapshot about to be taken; false when none is wanted. */
	prepareCloudSnapshot(nonce: string): Promise<boolean>;
	cloudSnapshotTaken(taken: TakenSnapshot): Promise<void>;
};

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
 * the touch's own alarm stands ("in use"). `snapshot` keeps the whole disk too,
 * whether or not the save worked. `destroy` answers false when it saw such a touch itself and left the machine.
 */
export async function stopIdle(agent: AgentStub | undefined, container: { destroy(): Promise<unknown>; snapshot?(): Promise<void> }, last: boolean, state: StopState): Promise<"retry" | "stopped" | "in use"> {
	const tell = async (unsaved: StopMark["unsaved"], saved: boolean | undefined) => {
		if (agent !== undefined && unsaved !== undefined) await settled(() => agent.cloudNotesUnsaved(unsaved.reason, saved ? unsaved.kept : undefined), undefined, stopTiming.noticeMs);
	};
	/** Destroy and end, unless a touch came: then the machine is in use, and the touch's state stands. */
	const end = async (): Promise<"stopped" | "in use"> => {
		if (state.touched()) return "in use";
		if ((await container.destroy()) === false) return "in use";
		if (!state.touched()) await state.done();
		return "stopped";
	};
	const began = Date.now();
	const earlier = state.mark();
	// All of it done but the destroy, which failed or was cut off.
	if (earlier?.stage === "ending") return end();
	const redone = (earlier?.redone ?? 0) + (earlier === undefined ? 0 : 1);
	if (earlier !== undefined && (earlier.stage === "telling" || redone > STOP_REDOS)) {
		// Cut off mid-flush, its answer unknown: changes may be lost. Mid-save: whether it stored the kept notes is unknown.
		await tell(earlier.stage === "flushing" ? { reason: "the stop was cut off before the machine answered" } : earlier.unsaved, earlier.stage === "telling" && earlier.saved);
		if (state.touched()) return "in use";
		state.set({ stage: "ending" });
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
	const saved = agent === undefined ? { saved: false } : await settled(() => agent.saveCloudWorkspace(), { saved: false }, Math.min(stopTiming.saveMs, began + stopTiming.savedByMs - Date.now()));
	if (state.touched()) return "in use";
	await container.snapshot?.().catch((error: unknown) => console.warn(`cloud machine's disk not snapshotted: ${String(error)}`));
	if (!mark({ stage: "telling", unsaved, saved: saved.saved })) return "in use";
	await tell(unsaved, saved.saved);
	if (!mark({ stage: "ending" })) return "in use";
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
	/** Identifies this credential to the agent without persisting the secret in Box. */
	readonly stamp?: number;
	/** Where the runner connects (the Worker's public URL). */
	readonly url: string;
	/** The Mac's home path, so paths mean the same file on both machines. */
	readonly home: string;
	/** The user's git identity, for commits the agent makes on the machine (the Mac's, from its hello). */
	readonly author?: { readonly name: string; readonly email: string };
	/** The size to start it at; the provider's standard one unless given. */
	readonly size?: InstanceSize;
	/** The user's account at another provider to start it on (Settings → Sandbox), rather than in this object's container. */
	readonly host?: SandboxHost;
	/** A snapshot of its own container's disk to start from, if the base image is still the one it was made from. */
	readonly snapshot?: { readonly id: string; readonly image: string };
	/** The Worker's own runner bundle for entrypoint.sh to fetch and verify, so snapshots survive runner releases. */
	readonly bundle?: { readonly url: string; readonly sha256: string };
};

/** The Box's storage key for the machine it has at another provider. */
const REMOTE = "remote";
/** Asking a provider to destroy a machine is tried again after this long, then twice that, up to the most. */
const DESTROY_RETRY_MS = 60_000;
const DESTROY_RETRY_MAX_MS = 15 * 60_000;
/** When the Box looks at its machine next (the idle stop, or a stop's own wait). The alarm itself may be sooner, for an unsure start. */
const NEXT_STOP = "next-stop";
/** The starts another provider never answered for certain (UnsureStart). */
const UNSURE = "unsure-starts";

/**
 * A machine at another provider: written before it is asked for, so one whose start was cut off is still found (by its
 * label) and stopped. The account's key is kept with it, sealed: the machine has to be stopped even once the user has
 * removed the provider in Settings.
 */
type RemoteMachine = {
	readonly host: SandboxHost;
	/** This start's own (startLabel): no other machine has it. */
	readonly label: string;
	readonly startedAt: number;
	/** Unknown until the provider has answered. */
	readonly id?: string;
};

/** What marks the machine of one start: this deployment and agent, and the start, so that looking for it finds no other's. */
function startLabel(options: BoxStart): string {
	return `${machineLabel(options.url, options.agent)}_${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`;
}

/**
 * A start whose outcome isn't known: written before the machine is asked for, and dropped once the provider answers for
 * certain. With no answer in time, a machine may still appear minutes later, after a list that showed none: looked for
 * again until one made then would have ended by itself.
 */
type UnsureStart = {
	readonly stamp?: number;
	readonly host: SandboxHost;
	readonly label: string;
	readonly startedAt: number;
	readonly size: InstanceSize;
	/** TOUCHES when it was asked for: a change since, with no later start, is a run using the machine that appeared. */
	readonly touches: number;
	readonly tries: number;
	/** When to look next. */
	readonly next: number;
};

/**
 * Owns the cloud machine: a container of this object's own, or a machine on the user's account at another provider
 * (providers.ts). The machine itself is pi-term's runner, which connects back to the AgentDO like the Mac does; this
 * object only starts it, stops it after IDLE_STOP_MS without use, and records how long it was awake (awake.ts).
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
		// One at another provider is seen when it is used and when the alarm looks (alarm).
		if (container === undefined || this.remote() !== undefined) return;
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

	private remote(): RemoteMachine | undefined {
		return this.ctx.storage.kv.get<RemoteMachine>(REMOTE);
	}

	/** The machine this object has now, wherever it is; undefined when there is none. */
	private machine(): { readonly lifetimeMs: number } | undefined {
		const remote = this.remote();
		if (remote !== undefined) return PROVIDERS[remote.host.provider];
		return this.ctx.container?.running ? PROVIDERS.cloudflare : undefined;
	}

	/** The account a machine is on. Tests supply a fake one. */
	protected async account(host: SandboxHost): Promise<SandboxApi> {
		const provider = REMOTE_PROVIDERS[host.provider];
		const key = await sandboxVault(this.env.CONNECTORS_KEY).open(host.provider, host.key);
		if (typeof key !== "string") throw new Error(`the key for ${provider.label} can't be read any more: set it up again in Settings → Sandbox`);
		return provider.connect({ config: host.config, key, fetch: (input, init) => fetch(input, init) });
	}

	/** One thing at a time at the providers: a stop that is late must never take the machine a newer start made. */
	private inTurn<T>(work: () => Promise<T>): Promise<T> {
		const result = this.turn.then(work, work);
		this.turn = result.catch(() => undefined);
		return result;
	}
	private turn: Promise<unknown> = Promise.resolve();

	/** Set when the machine is looked at next (undefined: never), and the alarm to that or to the first unsure start's, if sooner. */
	private async arm(at: number | undefined): Promise<void> {
		if (at === undefined) this.ctx.storage.kv.delete(NEXT_STOP);
		else this.ctx.storage.kv.put(NEXT_STOP, at);
		await this.rearm();
	}

	private async rearm(): Promise<void> {
		const stop = this.ctx.storage.kv.get<number>(NEXT_STOP);
		const times = [...(stop === undefined ? [] : [stop]), ...this.unsure().map((each) => each.next)];
		if (times.length === 0) await this.ctx.storage.deleteAlarm();
		else await this.ctx.storage.setAlarm(Math.min(...times));
	}

	private unsure(): UnsureStart[] {
		return this.ctx.storage.kv.get<UnsureStart[]>(UNSURE) ?? [];
	}

	/** Replace the record of the start with this label; undefined drops it. */
	private setUnsure(label: string, next: UnsureStart | undefined): void {
		const all = [...this.unsure().filter((each) => each.label !== label), ...(next === undefined ? [] : [next])];
		if (all.length === 0) this.ctx.storage.kv.delete(UNSURE);
		else this.ctx.storage.kv.put(UNSURE, all);
	}

	/**
	 * What an unsure start made, found by its own label, so never another start's: destroyed, unless a run uses it. It can
	 * have connected before or after its start gave up (its credential is the last one minted, until a later start): then
	 * it is taken on as the machine there is, and stopped as any is, its work saved.
	 */
	private async settle(api: SandboxApi, start: UnsureStart): Promise<void> {
		const kv = this.ctx.storage.kv;
		for (const id of await api.list(start.label)) {
			// The first command can be running before its first touch. Only the latest start can serve it.
			const latest = () => kv.get<number>("started-at") === start.startedAt && (this.remote()?.label ?? start.label) === start.label;
			const now = this.remote();
			if (now?.label === start.label && now.id === id) continue;
			// A pinned run can touch a machine that never connected. Only legacy starts need that hint.
			const stamp = start.stamp;
			const touched = () => stamp === undefined && this.usedSince(start);
			const agent = latest() && !touched() ? this.agent() : undefined;
			// On RPC failure prefer a normal stop with a save.
			const connected = agent !== undefined && (await settled(() => (stamp === undefined ? agent.cloudBusy() : agent.cloudStartConnected(stamp)), true, stopTiming.busyMs));
			// A legacy touch can land while the agent answers. Recheck without yielding before destroy.
			if (!latest() || (!connected && !touched())) {
				await api.destroy(id);
				continue;
			}
			kv.put(REMOTE, { host: start.host, label: start.label, startedAt: start.startedAt, id } satisfies RemoteMachine);
			kv.delete(STOPPING);
			if (this.awake.openId() === undefined) this.awake.open(start.size, Date.now(), start.host.provider);
			if (kv.get(NEXT_STOP) === undefined) kv.put(NEXT_STOP, Date.now() + IDLE_STOP_MS);
		}
	}

	private agent(): BoxAgent | undefined {
		const name = this.ctx.storage.kv.get<string>("agent");
		return name === undefined ? undefined : (this.env.AGENT.get(this.env.AGENT.idFromName(name)) as unknown as BoxAgent);
	}

	/** Whether a run has used the machine since this start asked for it. */
	private usedSince(start: UnsureStart): boolean {
		return (this.ctx.storage.kv.get<number>(TOUCHES) ?? 0) !== start.touches;
	}

	/** Look again for what the unsure starts made (settle), those whose time it is. */
	private async reconcile(): Promise<void> {
		for (const { label } of this.unsure().filter((each) => each.next <= Date.now())) {
			await this.inTurn(async () => {
				const start = this.unsure().find((each) => each.label === label);
				if (start === undefined) return;
				let looked = false;
				try {
					await this.settle(await this.account(start.host), start);
					looked = true;
				} catch (error) {
					console.error(`cloud machine: ${error instanceof Error ? error.message : String(error)}`);
				}
				const now = Date.now();
				const ends = start.startedAt + deadlineS(PROVIDERS[start.host.provider]) * 1000;
				const next = now + Math.min(DESTROY_RETRY_MS * 2 ** start.tries, DESTROY_RETRY_MAX_MS);
				// One last look at the end; one that failed then is the provider's to end.
				if (now >= ends && !looked) console.error("cloud machine: a start that was never answered is no longer looked for");
				this.setUnsure(label, now >= ends ? undefined : { ...start, tries: start.tries + 1, next: Math.min(next, ends) });
			});
		}
	}

	/**
	 * Destroy the machine: by its id, and whatever has its label, which is all there is to go by when its start was cut off. `inUse` is asked just
	 * before each, after every wait: false when it said so, and that machine was left.
	 */
	private async clear(api: SandboxApi, machine: RemoteMachine, inUse: () => boolean = () => false): Promise<boolean> {
		let found: string[] = [];
		try {
			found = await api.list(machine.label);
		} catch (error) {
			if (machine.id === undefined) throw error;
		}
		for (const id of new Set([...(machine.id === undefined ? [] : [machine.id]), ...found])) {
			if (inUse()) return false;
			await api.destroy(id);
		}
		return true;
	}

	/** Forget the machine and record that its awake time ended, unless it isn't the one there now. */
	private forget(machine: RemoteMachine, ended: (now: number) => void): void {
		if (this.remote()?.label !== machine.label) return;
		this.ctx.storage.kv.delete(REMOTE);
		ended(Date.now());
	}

	private closeAwake(now: number): void {
		const id = this.awake.openId();
		if (id !== undefined) this.awake.close(id, now);
	}

	/**
	 * Destroy this machine, unless a newer start has replaced it, and record that its awake time ended. False when `inUse`
	 * said a run picked it up while the provider was asked: it is left as it is.
	 */
	private async destroyRemote(machine: RemoteMachine, inUse?: () => boolean): Promise<boolean> {
		return this.inTurn(async () => {
			if (this.remote()?.label !== machine.label) return true;
			if (!(await this.clear(await this.account(machine.host), machine, inUse))) return false;
			this.forget(machine, (now) => this.closeAwake(now));
			return true;
		});
	}

	/** Destroy the container and record that its awake time ended. A destroy that throws leaves it open: it may still run. */
	private async destroyContainer(): Promise<void> {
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
	 * Start the machine on another provider's account. The record and the alarm come first: whatever cuts this off, the
	 * alarm finds the machine by its label and stops it.
	 */
	private async startRemote(host: SandboxHost, options: BoxStart, env: Record<string, string>): Promise<void> {
		const provider = host.provider;
		const size = options.size ?? PROVIDERS[provider].size;
		const kv = this.ctx.storage.kv;
		await this.inTurn(async () => {
			const api = await this.account(host);
			const machine: RemoteMachine = { host, label: startLabel(options), startedAt: Date.now() };
			kv.put(REMOTE, machine);
			kv.put("started-at", machine.startedAt);
			const unsure: UnsureStart = { stamp: options.stamp, host, label: machine.label, startedAt: machine.startedAt, size, touches: kv.get<number>(TOUCHES) ?? 0, tries: 0, next: machine.startedAt + IDLE_STOP_MS };
			this.setUnsure(machine.label, unsure);
			await this.arm(machine.startedAt + IDLE_STOP_MS);
			this.awake.open(size, machine.startedAt, provider);
			try {
				kv.put(REMOTE, { ...machine, id: await api.create({ label: machine.label, source: host.source, env, size, deadlineS: deadlineS(PROVIDERS[host.provider]) }) } satisfies RemoteMachine);
				this.setUnsure(machine.label, undefined);
			} catch (error) {
				// Unless it was refused, one may have started all the same (no answer in time), or may yet: gone now (or kept,
				// if a run uses it already), or looked for again by the alarm.
				const refused = error instanceof SandboxError && error.refused;
				this.setUnsure(machine.label, refused ? undefined : { ...unsure, next: Date.now() + DESTROY_RETRY_MS });
				await this.rearm();
				try {
					if (!refused) await this.settle(api, unsure);
					if (this.remote()?.id === undefined) this.forget(machine, (now) => this.closeAwake(now));
				} catch {
					// Leave the regular idle stop intact. A failed lookup cannot rule out a live runner.
				}
				throw error;
			}
		});
	}

	/**
	 * (Re)start the machine: a running one holds the revoked credential, so it is replaced. No flush of its notes is
	 * tried first, because none could reach it: the AgentDO starts the machine only when its runner is not connected (or
	 * has gone silent: stopped responding, out of memory say), and by the time it calls this it has already minted the
	 * new credential and cut the old connection off (bootCloud). Notes not yet pushed from such a machine are lost with
	 * it, as the agent is told (restartCloud).
	 */
	async start(options: BoxStart): Promise<void> {
		const kv = this.ctx.storage.kv;
		// A stop still under way is over: it must not act on what starts now, which may take a while at another provider.
		kv.delete(STOPPING);
		this.countTouch();
		const remote = this.remote();
		if (remote === undefined) {
			if (this.ctx.container?.running) await this.destroyContainer();
		} else {
			try {
				await this.destroyRemote(remote);
			} catch (error) {
				// Its credential is revoked, so it does nothing more: an account that is gone never blocks a start. Tried again
				// later, until the provider has ended it by itself.
				console.error(`cloud machine left for later: ${error instanceof Error ? error.message : String(error)}`);
				const { host, label, startedAt } = remote;
				this.setUnsure(label, { host, label, startedAt, size: PROVIDERS[host.provider].size, touches: kv.get<number>(TOUCHES) ?? 0, tries: 0, next: Date.now() + DESTROY_RETRY_MS });
				this.forget(remote, (now) => this.closeAwake(now));
			}
		}
		kv.put("agent", options.agent);
		const env = {
			HOME: options.home,
			PI_TERM_URL: options.url,
			PI_TERM_AGENT: options.agent,
			PI_TERM_RUNNER: CLOUD_RUNNER,
			PI_TERM_RUNNER_TOKEN: options.token,
			PI_TERM_RELAY: "",
			PI_TERM_HOSTNAME: CLOUD_RUNNER,
			...(options.bundle && {
				PI_TERM_RUNNER_BUNDLE_URL: options.bundle.url,
				PI_TERM_RUNNER_BUNDLE_SHA256: options.bundle.sha256,
			}),
			...(options.author && {
				GIT_AUTHOR_NAME: options.author.name,
				GIT_AUTHOR_EMAIL: options.author.email,
				GIT_COMMITTER_NAME: options.author.name,
				GIT_COMMITTER_EMAIL: options.author.email,
			}),
		};
		if (options.host !== undefined) {
			await this.startRemote(options.host, options, env);
			await this.touch();
			return;
		}
		const container = this.ctx.container;
		if (container === undefined) throw new Error("the Box binding has no container configured");
		const instance = options.size ?? CLOUD_INSTANCE;
		kv.put("started-at", Date.now());
		// A deploy may change the image while this container runs: what it runs is what its snapshot is tied to.
		kv.put(STARTED_IMAGE, container.images.runner);
		const began = () => {
			this.awake.open(instance, Date.now());
			this.watch();
		};
		if (options.snapshot === undefined || options.snapshot.image !== container.images.runner || !(await this.startSnapshot(container, options.snapshot.id, instance, env, began))) {
			container.start({ image: container.images.runner, enableInternet: true, instance, env });
			began();
		}
		await container.setInactivityTimeout(INACTIVITY_TIMEOUT_MS);
		await this.touch();
	}

	/** Start from a snapshot; false (and no container left) when it doesn't come up, so that the image is started instead. */
	private async startSnapshot(container: Container, id: string, instance: InstanceSize, env: Record<string, string>, began: () => void): Promise<boolean> {
		let why = "it ran nothing in time";
		try {
			container.start({ containerSnapshot: { id }, entrypoint: [...FRESH_ENTRYPOINT], enableInternet: true, instance, env: { ...IMAGE_ENV, ...env } });
			began();
			// start() only checks its options: a command waits for the container, and fails if it doesn't start.
			const up = async () => {
				try {
					return (await (await container.exec(["true"])).exitCode) === 0;
				} catch (error) {
					why = error instanceof Error ? error.message : String(error);
					return false;
				}
			};
			if (await settled(up, false, startTiming.snapshotMs)) return true;
		} catch (error) {
			why = error instanceof Error ? error.message : String(error);
		}
		console.warn(`cloud machine not started from its snapshot, so from the image: ${why}`);
		if (container.running) {
			try {
				await this.destroyContainer();
			} catch (error) {
				// Still there: nothing else can start.
				if (container.running) throw error;
			}
		}
		this.observe();
		return false;
	}

	/** Before a stop destroys the container: a snapshot of its disk, unless the agent wants none or a run picks the machine up. */
	private async takeSnapshot(agent: BoxAgent, touched: () => boolean): Promise<void> {
		const container = this.ctx.container!;
		const nonce = crypto.randomUUID();
		if (!(await settled(() => agent.prepareCloudSnapshot(nonce), false, stopTiming.markMs)) || touched()) return;
		const image = this.ctx.storage.kv.get<string>(STARTED_IMAGE);
		if (image === undefined) return;
		const taken = await settled(() => container.snapshotContainer({ name: "pi-term-cloud" }), undefined, stopTiming.snapshotMs);
		if (taken === undefined) return console.warn("cloud machine's disk not snapshotted: it failed or took too long");
		// Used meanwhile: it isn't what the machine ends with.
		if (touched()) return;
		await settled(() => agent.cloudSnapshotTaken({ id: taken.id, size: taken.size, image, nonce }), undefined, stopTiming.markMs);
	}

	/**
	 * Record use: the idle stop moves to IDLE_STOP_MS from now, or to the end of the machine's lifetime if that is sooner.
	 * Past its lifetime, use changes nothing: the stop the alarm makes then (or has under way) stands, and a fresh start
	 * (which records a new start time first) is what brings the machine back.
	 */
	async touch(): Promise<void> {
		this.observe();
		const startedAt = this.ctx.storage.kv.get<number>("started-at");
		const machine = this.machine();
		if (this.remote() !== undefined) this.awake.seen(Date.now());
		if (machine !== undefined && outlived(Date.now(), startedAt, machine.lifetimeMs)) {
			// Asked of the alarm too: one set before NEXT_STOP was written down.
			if (this.ctx.storage.kv.get(NEXT_STOP) === undefined && (this.unsure().length > 0 || (await this.ctx.storage.getAlarm()) === null)) await this.arm(Date.now());
			return;
		}
		this.ctx.storage.kv.delete("flush-attempts");
		this.ctx.storage.kv.delete("destroy-attempts");
		this.ctx.storage.kv.delete(STOPPING);
		this.countTouch();
		await this.arm(idleAlarmAt(Date.now(), startedAt, machine?.lifetimeMs));
	}

	/**
	 * The user picked another size: stop now rather than after IDLE_STOP_MS, the usual way (the alarm's: work saved first),
	 * so the next use starts at it. A machine a run is using goes on, as at any alarm.
	 */
	async stopIfIdle(): Promise<void> {
		if (this.machine() === undefined || this.ctx.storage.kv.get(STOPPING) !== undefined) return;
		await this.arm(Date.now());
	}

	/** A stop under way sees this and ends where it is (stopIdle). */
	private countTouch(): void {
		this.ctx.storage.kv.put(TOUCHES, (this.ctx.storage.kv.get<number>(TOUCHES) ?? 0) + 1);
	}

	/**
	 * Look whether the machine at another provider is still there, which nothing tells this object: forgotten if not, or
	 * once the provider has ended it by itself. One that can't be asked about is taken to be there.
	 */
	private async look(machine: RemoteMachine): Promise<void> {
		const { host, label, startedAt } = machine;
		if (Date.now() >= startedAt + deadlineS(PROVIDERS[host.provider]) * 1000) return this.forget(machine, (now) => this.awake.lost(now));
		await this.inTurn(async () => {
			if (this.remote()?.label !== label) return;
			try {
				if ((await (await this.account(host)).list(label)).length === 0) this.forget(machine, (now) => this.awake.lost(now));
				else this.awake.seen(Date.now());
			} catch (error) {
				console.error(`cloud machine: ${error instanceof Error ? error.message : String(error)}`);
			}
		});
	}

	async alarm(): Promise<void> {
		const kv = this.ctx.storage.kv;
		// Counted before anything is waited for: a start or a touch from here on ends this stop (stopIdle).
		const touches = kv.get<number>(TOUCHES) ?? 0;
		if (this.unsure().length > 0) {
			// It may have come for an unsure start alone: then the machine's own time is still ahead.
			const stop = kv.get<number>(NEXT_STOP);
			const early = stop !== undefined && stop > Date.now();
			if (!early) kv.delete(NEXT_STOP);
			await this.reconcile();
			await this.rearm();
			if (early) return;
		} else kv.delete(NEXT_STOP);
		const remote = this.remote();
		if (remote === undefined) this.observe();
		else await this.look(remote);
		const machine = this.machine();
		if (machine === undefined) {
			kv.delete(STOPPING);
			return;
		}
		const startedAt = kv.get<number>("started-at");
		// A long command sends no tool calls; the agent knows whether a run is still using the machine.
		const agent = this.agent();
		// An unreachable agent cannot be using the machine. A stop already under way (cut off) is finished, not reconsidered.
		if (kv.get(STOPPING) === undefined && !outlived(Date.now(), startedAt, machine.lifetimeMs) && agent !== undefined && (await settled(() => agent.cloudBusy(), false, stopTiming.busyMs))) {
			await this.touch();
			return;
		}
		// Notes written on this machine exist only here until pushed: stop once they are, or after a few tries.
		const attempts = (kv.get<number>("flush-attempts") ?? 0) + 1;
		// At another provider, past its lifetime, one has only DEADLINE_MARGIN_MS left: no more tries, its work is saved now.
		const last = attempts >= FLUSH_ATTEMPTS || (remote !== undefined && outlived(Date.now(), startedAt, machine.lifetimeMs));
		const state: StopState = {
			mark: () => kv.get<StopMark>(STOPPING),
			// A stop takes minutes: each of its stages is a sighting too.
			set: (mark) => {
				this.observe();
				kv.put(STOPPING, mark);
			},
			successor: () => this.arm(Date.now() + STOP_SUCCESSOR_MS),
			touched: () => (kv.get<number>(TOUCHES) ?? 0) !== touches,
			done: async () => {
				kv.delete(STOPPING);
				kv.delete("flush-attempts");
				kv.delete("destroy-attempts");
				await this.arm(undefined);
			},
		};
		let outcome: Awaited<ReturnType<typeof stopIdle>>;
		try {
			outcome = await stopIdle(agent, {
				destroy: () => (remote === undefined ? this.destroyContainer() : this.destroyRemote(remote, () => state.touched())),
				...(remote === undefined && agent !== undefined && { snapshot: () => this.takeSnapshot(agent, () => state.touched()) }),
			}, last, state);
		} catch (error) {
			if (remote === undefined) throw error;
			// The provider wouldn't: asked again later, until it has ended the machine by itself (look).
			console.error(`cloud machine not stopped: ${error instanceof Error ? error.message : String(error)}`);
			if (state.touched()) return;
			const tries = kv.get<number>("destroy-attempts") ?? 0;
			kv.put("destroy-attempts", tries + 1);
			await this.arm(Date.now() + Math.min(DESTROY_RETRY_MS * 2 ** tries, DESTROY_RETRY_MAX_MS));
			return;
		}
		// "in use": the touch's own state stands. "stopped": stopIdle ended it.
		if (outcome === "retry") {
			kv.delete(STOPPING);
			kv.put("flush-attempts", attempts);
			await this.arm(Date.now() + FLUSH_RETRY_MS);
		}
	}
}
