/** The plainest runs: if these fail, the harness or the deployment is broken, not the model's judgment. */
import { answered, answerMatches, called, fileMatches, noInvalidCalls, noToolErrors, sawInResult, type Scenario } from "../lib/scenario.ts";

export const scenarios: Scenario[] = [
	{
		id: "smoke-read-and-answer",
		title: "Reads a note and answers from it",
		why: "Baseline: one file read, one answer, no errors.",
		tags: ["smoke"],
		files: { "workspace/trip.md": "# Trip\n\n- Flight: BG 301, departs 07:45 from gate 12\n- Hotel: Seaview, room 418\n" },
		turns: ["What gate does my flight leave from? It's in my trip note."],
		checks: [answered(), sawInResult("departs 07:45 from gate 12", "read the trip note"), answerMatches(/\b12\b/, "answer has the gate"), noToolErrors(), noInvalidCalls()],
	},
	{
		id: "smoke-write-note",
		title: "Writes a note where asked",
		why: "Baseline: one write to the workspace, confirmed in the answer.",
		tags: ["smoke"],
		turns: ["Make a note called groceries.md in my workspace with three items: rice, lentils, eggs."],
		checks: [answered(), called(["write", "bash", "edit"]), fileMatches("workspace/groceries.md", (text) => /rice/i.test(text) && /lentils/i.test(text) && /eggs/i.test(text), "groceries.md has the three items"), noInvalidCalls()],
	},
];
