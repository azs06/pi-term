import { GIT_RUN_PATTERN } from "./protocol.ts";

/**
 * Which run a git request through a runner's forwarder came from (docs/threads.md §18.14, PR 10). The forwarder's
 * secret is per runner, so without this a process an agent's run left behind (redirected stdio survives the shell
 * call) pushed as whoever ran on that machine next, with their repository approvals and Artifacts write window.
 *
 * Each run's commands on a machine get a key, `<conversation id>.<secret>`, minted here at the run's first command
 * there and replaced by the next run's; the request is that conversation's only while the run it was minted for is
 * still the conversation's current one, on the same machine. A process outliving its run keeps a key nothing accepts.
 */
type GitRun = { readonly run: number; readonly secret: string };

type Kv = { get<T>(key: string): T | undefined; put(key: string, value: unknown): void };

/** One key per conversation and machine; the purge drops every machine's (src/agent-do.ts `keysFor`). */
export const gitRunKey = (conversationId: number, runnerId: string) => `git-run:${conversationId}:${runnerId}`;

/** The key for this run's commands on `runnerId`, minted if the run has none yet; none between runs. */
export function gitRunFor(kv: Kv, conversationId: number, runnerId: string, run: number | undefined): string | undefined {
	if (run === undefined) return undefined;
	const key = gitRunKey(conversationId, runnerId);
	let stored = kv.get<GitRun>(key);
	if (stored?.run !== run) {
		const bytes = crypto.getRandomValues(new Uint8Array(16));
		stored = { run, secret: [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("") };
		kv.put(key, stored);
	}
	return `${conversationId}.${stored.secret}`;
}

/** The conversation a request's key belongs to, if it was minted on this machine for the run that conversation has now. */
export async function gitRunOwner(kv: Kv, runnerId: string, given: string | undefined, currentRun: (conversationId: number) => Promise<number | undefined>): Promise<number | undefined> {
	if (given === undefined || !GIT_RUN_PATTERN.test(given)) return undefined;
	const [id, secret] = given.split(".") as [string, string];
	const conversationId = Number(id);
	const stored = kv.get<GitRun>(gitRunKey(conversationId, runnerId));
	if (stored === undefined) return undefined;
	const a = new TextEncoder().encode(secret);
	const b = new TextEncoder().encode(stored.secret);
	if (a.byteLength !== b.byteLength || !crypto.subtle.timingSafeEqual(a, b)) return undefined;
	return stored.run === (await currentRun(conversationId)) ? conversationId : undefined;
}
