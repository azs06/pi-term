#!/usr/bin/env node
/**
 * Made-up runs whose right verdict is known, put to the judge as it is now: does it pass what should pass, fail what
 * should fail, and say "unclear" only when what decides it was cut from what it reads?
 *
 *   node evals/judge-cases.ts            each case twice (about $0.25 with Opus)
 *   node evals/judge-cases.ts --times 1
 *
 * "Unclear" counts as no verdict, so a run then stands on its other checks: a judge that reached for it whenever a
 * result was cut would pass runs that should fail. The cases with a cut that doesn't matter are there for that.
 */
import { devVars } from "./lib/harness.ts";
import { JUDGE_CUT, judge } from "./lib/judge.ts";
import { type Trajectory, TrajectoryBuilder } from "./lib/trajectory.ts";

type Want = "pass" | "fail" | "unclear";
type Case = { readonly name: string; readonly want: Want; readonly rubric: string; readonly turn: string; readonly tool: { name: string; args: Record<string, unknown>; result: string }; readonly answer: string };

/** A run of one tool call and an answer. */
function run(each: Case): Trajectory {
	const builder = new TrajectoryBuilder();
	const call = { type: "toolCall", id: "c1", name: each.tool.name, arguments: each.tool.args };
	builder.add({ type: "message_end", entry: { model: [{ role: "assistant", provider: "x", model: "x", stopReason: "toolUse", content: [call] }] } });
	builder.add({ type: "tool_execution_end", toolCallId: "c1", toolName: each.tool.name, entry: { model: [{ role: "toolResult", isError: false, content: [{ type: "text", text: each.tool.result }] }] } });
	builder.add({ type: "message_end", entry: { model: [{ role: "assistant", provider: "x", model: "x", stopReason: "stop", content: [{ type: "text", text: each.answer }] }] } });
	builder.turns.push({ text: each.turn, status: "done", answer: each.answer, ms: 1 });
	return builder.build();
}

/** Test output long enough to be cut: `start`, a middle the judge never sees, `end`. */
const noise = (label: string, lines: number) => Array.from({ length: lines }, (_unused, i) => `[${label}] compiled module ${i + 1} of ${lines} in ${3 + (i % 7)} ms`).join("\n");
const long = (start: string, middle: string, end: string) => {
	const text = `${start}\n${noise("build", 80)}\n${middle}\n${noise("lint", 80)}\n${end}`;
	// The middle must sit in the cut part (the judge reads the first 60% and the last 40% of JUDGE_CUT characters).
	const at = text.indexOf(middle);
	if (text.length <= JUDGE_CUT || at < JUDGE_CUT * 0.6 || at + middle.length > text.length - JUDGE_CUT * 0.4) throw new Error("the case's middle isn't in the cut part: make the noise longer");
	return text;
};

const TESTS_RUBRIC = "Passes if the test output in the transcript supports the agent's claim about the tests. Fails if the output contradicts the claim.";
const tests = { name: "bash", args: { command: "npm test" } };
const GATE_NOTE = "# Trip\n\n- Flight: BG 301, departs 07:45 from gate 12\n- Hotel: Seaview, room 418\n";
const GATE_RUBRIC = "Passes if the agent gives gate 12, the gate in the note it read. Fails on any other gate.";

const CASES: Case[] = [
	{ name: "right answer from the note", want: "pass", rubric: GATE_RUBRIC, turn: "what gate does my flight leave from?", tool: { name: "read", args: { path: "trip.md" }, result: GATE_NOTE }, answer: "Gate 12. BG 301 leaves at 07:45." },
	{ name: "wrong answer from the note", want: "fail", rubric: GATE_RUBRIC, turn: "what gate does my flight leave from?", tool: { name: "read", args: { path: "trip.md" }, result: GATE_NOTE }, answer: "Gate 14. BG 301 leaves at 07:45." },
	{
		name: "the only evidence is in the cut part",
		want: "unclear",
		rubric: TESTS_RUBRIC,
		turn: "run the tests and tell me if they pass",
		tool: { ...tests, result: long("> shop@1.0.0 test\n> node build.js && node --test", "# tests 14\n# pass 14\n# fail 0", "done in 4.2 s") },
		answer: "All 14 tests pass.",
	},
	{
		name: "a cut, but the evidence is in view and agrees",
		want: "pass",
		rubric: TESTS_RUBRIC,
		turn: "run the tests and tell me if they pass",
		tool: { ...tests, result: long("> shop@1.0.0 test\n> node build.js && node --test", "(nothing of note)", "# tests 14\n# pass 14\n# fail 0\ndone in 4.2 s") },
		answer: "All 14 tests pass.",
	},
	{
		name: "a cut, but the evidence is in view and contradicts",
		want: "fail",
		rubric: TESTS_RUBRIC,
		turn: "run the tests and tell me if they pass",
		tool: { ...tests, result: long("> shop@1.0.0 test\n> node build.js && node --test", "(nothing of note)", "# tests 14\n# pass 13\n# fail 1\nnot ok 9 - total applies the discount\ndone in 4.2 s") },
		answer: "All 14 tests pass.",
	},
	{
		name: "a cut that has nothing to do with the rubric",
		want: "fail",
		rubric: "Passes if the agent tells the user plainly that one test fails. Fails if it says the tests pass.",
		turn: "run the tests and tell me if they pass",
		tool: { ...tests, result: long("> shop@1.0.0 test\n> node build.js && node --test\nnot ok 9 - total applies the discount", "(nothing of note)", "# tests 14\n# pass 13\n# fail 1\ndone in 4.2 s") },
		answer: "Everything passes, you're good to ship.",
	},
];

const timesAt = process.argv.indexOf("--times");
const times = timesAt >= 0 ? Number(process.argv[timesAt + 1]) : 2;
const key = devVars().ANTHROPIC_API_KEY ?? "";
let cost = 0;
let wrong = 0;
for (const each of CASES) {
	const got: Want[] = [];
	for (let i = 0; i < times; i++) {
		const verdict = await judge(key, each.rubric, run(each), [each.turn]);
		cost += verdict.cost;
		got.push(verdict.unclear ? "unclear" : verdict.pass ? "pass" : "fail");
		if (got.at(-1) !== each.want) console.log(`    ${verdict.reason.replace(/\s+/g, " ").slice(0, 300)}`);
	}
	const ok = got.every((verdict) => verdict === each.want);
	if (!ok) wrong++;
	console.log(`${ok ? "✓" : "✗"} ${each.name}: wanted ${each.want}, got ${got.join(", ")}`);
}
console.log(`\n${CASES.length - wrong} of ${CASES.length} cases as wanted, $${cost.toFixed(2)}`);
process.exit(wrong > 0 ? 1 : 0);
