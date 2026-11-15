/*
 * What each state is called and what it means, in one place: Settings' legend of the status dot and the face picker's
 * strip say the same words. Amber is only "an agent is waiting on you" (an approval, or a question it asked); a chat
 * that is merely ready, with nothing running and nothing asked, has no dot at all. The hollow ring is called what the
 * rows that wear it say: Paused (an agent paused, or over today's limit, or a card its agent stopped waiting on).
 */
/** A status dot's colour: amber, green, red, or the hollow ring (Icon.tsx StatusDot). */
export type DotTone = "turn" | "working" | "failed" | "idle";

export type StateKey = "turn" | "working" | "failed" | "paused" | "ready";

export const STATE_WORDS: Record<StateKey, { name: string; means: string }> = {
	turn: { name: "Your turn", means: "An agent is waiting for your answer" },
	working: { name: "Working", means: "An agent is busy right now" },
	failed: { name: "Failed", means: "A run stopped with an error" },
	paused: { name: "Paused", means: "Paused, over today's limit, or stopped waiting" },
	ready: { name: "Ready", means: "Nothing running or asked: no dot" },
};

/** Each state's dot; ready has none. */
export const STATE_TONE: Record<StateKey, DotTone | undefined> = { turn: "turn", working: "working", failed: "failed", paused: "idle", ready: undefined };

/** The legend's order: the four dots, then ready, which has none. */
export const LEGEND: readonly StateKey[] = ["turn", "working", "failed", "paused", "ready"];
