/*
 * One place for each state's words, shared by Settings' legend and the face picker's strip. Amber is only "an agent is
 * waiting on you"; a merely ready chat has no dot. Paused and Stopped are neutral ink, told apart by shape.
 */
/** "idle" draws the pause bars (paused), "stopped" the half-filled ring */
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

export const STATE_TONE: Record<StateKey, DotTone | undefined> = { turn: "turn", working: "working", failed: "failed", paused: "idle", stopped: "stopped", ready: undefined };

export const LEGEND: readonly StateKey[] = ["turn", "working", "failed", "paused", "stopped", "ready"];
