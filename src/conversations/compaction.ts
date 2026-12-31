import type { CompactionPolicy, CompactionSettings } from "@earendil-works/pi-durable";

/**
 * When a chat compacts by itself (docs/threads.md §6). pi-durable checks before every model request, a run's later ones
 * too, since one run of a coding session can add hundreds of thousands of tokens: over the limit, the run waits while
 * the older part of its context is summarized, then goes on from the summary.
 *
 * A conversation's agent turns it on (`AUTO_COMPACT`): every chat's, and every helper's. The harness's own setting stays
 * off, so nothing is compacted for want of saying so. Main's compacts only the work of a long run: each run starts from
 * its memory view, which stands for what came before (src/memory/extension.ts). A job's runs need none, as each starts
 * from nothing.
 */
export const AUTO_COMPACT: CompactionSettings = { enabled: true };

/** The most context a chat works with, however much more its model's window holds. */
export const MAX_CONTEXT_TOKENS = 400_000;
/** On a smaller window, this share of it, which leaves the rest for the answer. */
const CONTEXT_SHARE = 0.7;
/** What a compaction keeps word for word (pi-durable's default)... */
const KEEP_RECENT_TOKENS = 20_000;
/** ...and at most this share of the window, so a small model's compaction has something to summarize. */
const KEEP_SHARE = 0.25;

/** The context, in tokens, past which a chat on a model with this window is compacted. */
export function compactsAt(contextWindow: number): number {
	return Math.min(MAX_CONTEXT_TOKENS, Math.floor(CONTEXT_SHARE * contextWindow));
}

/** pi-durable's settings for each model (`provider/modelId`), for the conversations that have compaction on. */
export function compactionByModel(models: readonly { readonly provider: string; readonly id: string; readonly contextWindow: number }[]): Record<string, Partial<CompactionPolicy>> {
	return Object.fromEntries(
		models
			.filter(({ contextWindow }) => contextWindow > 0)
			.map(({ provider, id, contextWindow }) => [
				`${provider}/${id}`,
				{
					reserveTokens: contextWindow - compactsAt(contextWindow),
					keepRecentTokens: Math.min(KEEP_RECENT_TOKENS, Math.floor(KEEP_SHARE * contextWindow)),
					// None in the background: its summary would land as a queued write, stale (and paid for twice) once the run
					// passes the limit meanwhile, and one that fails would be tried again before every request.
					backgroundTokens: 0,
				},
			]),
	);
}

/**
 * The tool rounds one run takes at most, in every chat (the harness's `maxTurns`; a helper inherits its chat's): a run
 * that loops stops there with "The task reached its step limit", and Retry lets it go on for as many again.
 */
export const MAX_STEPS = 200;
