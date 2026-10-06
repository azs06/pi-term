import { expect, it } from "vitest";
import { submissionOutcome } from "../../cli/outcome.ts";

it("ends pt send from the submission's final status, not from the end of its run", () => {
	// One batch as the harness publishes it: the run ends, then its input is settled as unanswered.
	const batch = [
		{ type: "run_end", inputs: [7] },
		{ type: "submission", record: { id: 7, status: "unanswered", reason: "aborted" } },
	];
	expect(batch.map(submissionOutcome).filter(Boolean)).toEqual([{ id: 7, code: 1 }]);
	expect(submissionOutcome({ type: "submission", record: { id: 8, status: "done" } })).toEqual({ id: 8, code: 0 });
	expect(submissionOutcome({ type: "submission", record: { id: 9, status: "placed" } })).toBeUndefined();
});
