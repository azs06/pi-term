import { DurableObject } from "cloudflare:workers";
import type { Env } from "../index.ts";

/** The runner id the cloud machine connects as. */
export const CLOUD_RUNNER = "cloud";

/** A cloud machine nobody has used for this long is stopped; containers bill for every 10ms they run. */
export const IDLE_STOP_MS = 5 * 60_000;

export type BoxStart = {
	/** The AgentDO's name, asked before an idle stop whether a run still needs the machine. */
	readonly agent: string;
	/** A fresh runner credential for `cloud`; the previous one was revoked when this one was minted. */
	readonly token: string;
	/** Where the runner connects (the Worker's public URL). */
	readonly url: string;
	/** The Mac's home path, so paths mean the same file on both machines. */
	readonly home: string;
};

/**
 * Owns the cloud machine's container. The machine itself is pi-term's runner, which connects back to the AgentDO like
 * the Mac does; this object only starts it and stops it after IDLE_STOP_MS without use.
 */
export class Box extends DurableObject<Env> {
	/** (Re)start the container: a running one holds the revoked credential, so it is replaced. */
	async start(options: BoxStart): Promise<void> {
		const container = this.ctx.container;
		if (container === undefined) throw new Error("the Box binding has no container configured");
		if (container.running) await container.destroy();
		this.ctx.storage.kv.put("agent", options.agent);
		container.start({
			image: container.images.runner,
			enableInternet: true,
			instance: "lite",
			env: {
				HOME: options.home,
				PI_TERM_URL: options.url,
				PI_TERM_AGENT: options.agent,
				PI_TERM_RUNNER: CLOUD_RUNNER,
				PI_TERM_RUNNER_TOKEN: options.token,
				PI_TERM_RELAY: "",
				PI_TERM_HOSTNAME: CLOUD_RUNNER,
			},
		} as ContainerStartupOptions);
		await this.touch();
	}

	/** Record use; the idle stop counts from the last call. */
	async touch(): Promise<void> {
		this.ctx.storage.kv.put("last-used", Date.now());
		if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(Date.now() + IDLE_STOP_MS);
	}

	async alarm(): Promise<void> {
		const container = this.ctx.container;
		if (container === undefined || !container.running) return;
		// A long command sends no tool calls; the agent knows whether a run is still using the machine.
		const agent = this.ctx.storage.kv.get<string>("agent");
		const busy = agent !== undefined && (await this.agentBusy(agent));
		const idleSince = this.ctx.storage.kv.get<number>("last-used") ?? 0;
		if (busy || Date.now() - idleSince < IDLE_STOP_MS) {
			if (busy) this.ctx.storage.kv.put("last-used", Date.now());
			const last = this.ctx.storage.kv.get<number>("last-used") ?? Date.now();
			await this.ctx.storage.setAlarm(Math.max(last + IDLE_STOP_MS, Date.now() + 60_000));
			return;
		}
		await container.destroy();
	}

	private async agentBusy(agent: string): Promise<boolean> {
		try {
			const stub = this.env.AGENT.get(this.env.AGENT.idFromName(agent)) as unknown as { cloudBusy(): Promise<boolean> };
			return await stub.cloudBusy();
		} catch {
			return false; // an unreachable agent cannot be using the machine
		}
	}
}
