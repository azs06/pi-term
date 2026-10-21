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

/** The answer of an RPC, or `fallback` if it failed. */
async function settled<T>(call: () => Promise<T>, fallback: T): Promise<T> {
	try {
		return await call();
	} catch {
		return fallback;
	}
}

/** What the Box asks of the AgentDO. */
type AgentStub = {
	cloudBusy(): Promise<boolean>;
	flushCloudNotes(): Promise<{ ok: boolean; error?: string }>;
	cloudNotesUnsaved(reason: string): Promise<void>;
	saveCloudWorkspace(): Promise<{ saved: boolean; error?: string }>;
};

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

	/** (Re)start the container: a running one holds the revoked credential, so it is replaced. */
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
		await this.ctx.storage.setAlarm(Date.now() + IDLE_STOP_MS);
	}

	/** Stop it now if no run uses it, through the idle stop (workspace pushed, ~/cloud saved): a re-check's start. */
	async stopSoon(): Promise<void> {
		await this.ctx.storage.setAlarm(Date.now());
	}

	async alarm(): Promise<void> {
		const container = this.ctx.container;
		if (container === undefined || !container.running) return;
		const startedAt = this.ctx.storage.kv.get<number>("started-at") ?? 0;
		// A long command sends no tool calls; the agent knows whether a run is still using the machine.
		const name = this.ctx.storage.kv.get<string>("agent");
		const agent = name === undefined ? undefined : (this.env.AGENT.get(this.env.AGENT.idFromName(name)) as unknown as AgentStub);
		// An unreachable agent cannot be using the machine.
		if (Date.now() - startedAt < MAX_LIFETIME_MS && agent !== undefined && (await settled(() => agent.cloudBusy(), false))) {
			await this.touch();
			return;
		}
		// Notes written on this machine exist only here until pushed: stop once they are, or after a few tries.
		if (agent !== undefined) {
			const flushed = await settled(() => agent.flushCloudNotes(), { ok: false, error: "the agent did not answer" });
			if (!flushed.ok) {
				const attempts = (this.ctx.storage.kv.get<number>("flush-attempts") ?? 0) + 1;
				if (attempts < FLUSH_ATTEMPTS) {
					this.ctx.storage.kv.put("flush-attempts", attempts);
					await this.ctx.storage.setAlarm(Date.now() + FLUSH_RETRY_MS);
					return;
				}
				await settled(() => agent.cloudNotesUnsaved(flushed.error ?? "unknown"), undefined);
			}
		}
		this.ctx.storage.kv.delete("flush-attempts");
		// Keep ~/cloud for the next start (clones, package caches); a failure leaves the last saved one.
		if (agent !== undefined) await settled(() => agent.saveCloudWorkspace(), { saved: false });
		await container.destroy();
	}
}
