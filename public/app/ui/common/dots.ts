/*
 * What each state is called and what it means, in one place: Settings' legend of the status dot and the face picker's
 * strip say the same words. Amber is only "an agent is waiting on you" (an approval, or a question it asked); a chat
 * that is merely ready, with nothing running and nothing asked, has no dot at all. Each mark means one thing, told
 * apart by its shape as well as its colour: the two pause bars are Paused (you, or Main, paused it: nothing needed); the
 * half-filled ring is Stopped (it stopped on its own and waits for something to change: over today's limit, or a card
 * its agent stopped waiting on). Both are neutral ink, never amber or red, and always sit beside their words.
 */
/** A status dot's mark: amber, green, red, the pause bars (paused) or the half-filled ring (stopped) (Icon.tsx StatusDot). */
export type DotTone = "turn" | "working" | "failed" | "idle" | "stopped";

/** What Paused means, with Main called by its name (the legend and the face strip pass the one it has: useMainName). */
export function pausedMeans(main: string): string {
	return `You or ${main} paused it`;
}

export type StateKey = "turn" | "working" | "failed" | "paused" | "stopped" | "ready";

export const STATE_WORDS: Record<StateKey, { name: string; means: string }> = {
	turn: { name: "Your turn", means: "An agent is waiting for your answer" },
	working: { name: "Working", means: "An agent is busy right now" },
	failed: { name: "Failed", means: "A run stopped with an error" },
	paused: { name: "Paused", means: pausedMeans("Main") },
	stopped: { name: "Stopped", means: "Over today's limit, or stopped waiting for you" },
	ready: { name: "Ready", means: "Nothing running or asked: no dot" },
};

/** Each state's dot; ready has none. */
export const STATE_TONE: Record<StateKey, DotTone | undefined> = { turn: "turn", working: "working", failed: "failed", paused: "idle", stopped: "stopped", ready: undefined };

/** The legend's order: the five marks, then ready, which has none. */
export const LEGEND: readonly StateKey[] = ["turn", "working", "failed", "paused", "stopped", "ready"];
