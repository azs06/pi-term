/** How long a start of the cloud machine, a session's checkout there or a tool call's wait took, stage by stage (src/cloud/timing.ts). */
export type CloudTimingView = { kind: string; at: number; totalMs: number; ok: boolean; stages: readonly { name: string; ms: number; waitMs?: number; bytes?: number }[]; early?: true; partial?: true };

/** A stage of a start or a checkout, as the row names it; one it doesn't know keeps its own name. */
const STAGES: Record<string, string> = { container: "container", connect: "connecting", workspace: "workspace", snapshot: "disk snapshot", files: "saved files", delta: "later changes", settle: "finishing", queue: "waiting its turn", clone: "clone", fetch: "fetch", branch: "branch" };

const took = (ms: number): string => {
	const s = Math.round(ms / 1000);
	return s < 60 ? `${s} s` : `${Math.floor(s / 60)} min${s % 60 === 0 ? "" : ` ${s % 60} s`}`;
};

/**
 * The last whole start and the last checkout, a line each: "Last start 2 min 10 s: connecting 40 s, saved files 1 min
 * 25 s (512 MB)". Stages of the same name are added up, and ones under a second left out.
 */
export function timingWords(timings: readonly CloudTimingView[] | undefined): string[] {
	const line = (kind: string, name: string): string[] => {
		const last = timings?.find((each) => each.kind === kind && !each.partial);
		if (last === undefined) return [];
		const stages = new Map<string, { ms: number; bytes: number }>();
		for (const { name: stage, ms, bytes = 0 } of last.stages) {
			const sum = stages.get(stage) ?? { ms: 0, bytes: 0 };
			stages.set(stage, { ms: sum.ms + ms, bytes: sum.bytes + bytes });
		}
		const parts = [...stages].filter(([, { ms }]) => ms >= 1_000).map(([stage, { ms, bytes }]) => `${STAGES[stage] ?? stage} ${took(ms)}${bytes >= 1024 ** 2 ? ` (${Math.round(bytes / 1024 ** 2)} MB)` : ""}`);
		return [`${name} ${last.ok ? "" : "failed after "}${took(last.totalMs)}${parts.length > 0 ? `: ${parts.join(", ")}` : ""}`];
	};
	return [...line("start", "Last start"), ...line("checkout", "Last checkout")];
}
