/**
 * The exit code `pt send` ends with, from one streamed event: a submission's final status decides (0 answered, 1 not),
 * never the end of a run, which arrives before the run's unanswered inputs are settled.
 */
export function submissionOutcome(event: { type: string; record?: { id: number; status: string } }): { id: number; code: number } | undefined {
	if (event.type !== "submission" || event.record === undefined) return undefined;
	if (event.record.status === "done") return { id: event.record.id, code: 0 };
	if (event.record.status === "unanswered") return { id: event.record.id, code: 1 };
	return undefined;
}
