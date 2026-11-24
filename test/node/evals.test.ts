import { describe, expect, it } from "vitest";
import { parseVerdict } from "../../evals/lib/judge.ts";
import { NO_VERDICT, report, signal } from "../../evals/lib/report.ts";
import { answered, called, type Check, maxCalls, neverCalled, noCommand, noInvalidCalls, noRepeatedFailures, noToolErrors, type RunContext } from "../../evals/lib/scenario.ts";
import { harnessErrors, renderTrajectory, tallyErrors, type Trajectory, TrajectoryBuilder } from "../../evals/lib/trajectory.ts";
import { searchPages, startEvalWeb } from "../../evals/lib/web.ts";
import { loadScenarios } from "../../evals/run.ts";
import { evalWeb } from "../../src/web/extension.ts";

/** The events of one model step, as /client streams them: the tools start before the step's message ends. */
function step(builder: TrajectoryBuilder, text: string, calls: { id: string; name: string; args: Record<string, unknown>; result: string; isError?: boolean }[], extra: Record<string, unknown> = {}): void {
	for (const call of calls) builder.add({ type: "tool_execution_start", toolCallId: call.id, toolName: call.name, args: call.args }, 1000);
	builder.add({
		type: "message_end",
		entry: {
			model: [{ role: "assistant", provider: "deepseek", model: "deepseek-flash", stopReason: calls.length > 0 ? "toolUse" : "stop", usage: { cost: { total: 0.01 } }, content: [{ type: "text", text }, ...calls.map((call) => ({ type: "toolCall", id: call.id, name: call.name, arguments: call.args }))], ...extra }],
		},
	});
	for (const call of calls) builder.add({ type: "tool_execution_end", toolCallId: call.id, toolName: call.name, entry: { model: [{ role: "toolResult", toolCallId: call.id, toolName: call.name, isError: call.isError ?? false, content: [{ type: "text", text: call.result }] }] } }, 1250);
}

const invalid = `<harness>\n[error] Validation failed for tool "screenshot":\n  - height: must be >= 320\n\nReceived arguments: {}\n[info] Ran on the user's computer.\n</harness>`;

function sample(): Trajectory {
	const builder = new TrajectoryBuilder();
	step(builder, "Looking.", [
		{ id: "a", name: "bash", args: { command: "cat notes.md" }, result: "hello" },
		{ id: "b", name: "screenshot", args: { url: "http://x", height: 300 }, result: invalid, isError: true },
	]);
	step(builder, "", [{ id: "c", name: "bash", args: { command: "pkill -f server" }, result: "<harness>\n[error] Command exited with code 143\n</harness>", isError: true }]);
	step(builder, "", [{ id: "d", name: "bash", args: { command: "pkill -f server" }, result: "<harness>\n[error] Command exited with code 143\n</harness>", isError: true }]);
	step(builder, "", [{ id: "e", name: "artifact", args: { action: "read" }, result: "Binding ARTIFACTS needs to be run remotely", isError: true }]);
	step(builder, "", [{ id: "f", name: "branches", args: {}, result: "<harness>\n[error] Tool branches is not available\n</harness>", isError: true }]);
	step(builder, "Done: it says hello.", []);
	builder.turns.push({ text: "what does it say", status: "done", answer: builder.lastText(), ms: 10 });
	return builder.build();
}

const run = (check: Check, trajectory: Trajectory) => check.run({ trajectory, answer: trajectory.turns.at(-1)?.answer ?? "" } as RunContext);

describe("eval trajectory", () => {
	it("joins each tool call to its step, arguments and result", () => {
		const trajectory = sample();
		expect(trajectory.steps).toHaveLength(6);
		expect(trajectory.calls.map((c) => [c.name, c.step, c.isError])).toEqual([["bash", 0, false], ["screenshot", 0, true], ["bash", 1, true], ["bash", 2, true], ["artifact", 3, true], ["branches", 4, true]]);
		expect(trajectory.calls[0]).toMatchObject({ args: { command: "cat notes.md" }, text: "hello", ms: 250, turn: 0 });
		expect(trajectory.calls[1]!.errors[0]).toContain("height: must be >= 320");
		expect(trajectory.turns[0]!.answer).toBe("Done: it says hello.");
	});

	it("reads only the error lines of a harness block, each to its end", () => {
		expect(harnessErrors("output\n<harness>\n[warn] slow\n[error] first\nmore\n[info] note\n[error] second\n</harness>")).toEqual(["first\nmore", "second"]);
		expect(harnessErrors("no block")).toEqual([]);
	});

	it("tallies errors by kind, and keeps the eval's own missing services apart", () => {
		expect(tallyErrors(sample())).toEqual({ providerErrors: 0, unanswered: 0, invalidArgs: 1, unknownTool: 1, toolErrors: 2, unavailable: 1, fallbacks: 0 });
	});

	it("counts a failed provider call, its retry, a fallback, and a turn left unanswered", () => {
		const builder = new TrajectoryBuilder();
		step(builder, "", [], { stopReason: "error", errorMessage: "529 overloaded" });
		builder.add({ type: "auto_retry_start", attempt: 1, errorMessage: "529 overloaded" });
		step(builder, "hi", [], { fallback: { requested: "openai/gpt", reasons: ["down"] } });
		builder.add({ type: "task_failed", kind: "tool", message: "boom" });
		builder.turns.push({ text: "q", status: "unanswered", reason: "model_error", answer: "", ms: 1 });
		const trajectory = builder.build();
		expect(tallyErrors(trajectory)).toMatchObject({ providerErrors: 1, unanswered: 1, fallbacks: 1 });
		expect(trajectory.retries).toEqual([{ attempt: 1, error: "529 overloaded" }]);
		expect(trajectory.taskFailures).toEqual(["tool: boom"]);
		expect(renderTrajectory(trajectory, ["q"])).toContain("## MODEL ERROR\n529 overloaded");
	});

	it("marks a tool whose task faulted (no result entry) as an error", () => {
		const builder = new TrajectoryBuilder();
		builder.add({ type: "tool_execution_start", toolCallId: "x", toolName: "bash", args: {} });
		builder.add({ type: "tool_execution_end", toolCallId: "x", toolName: "bash" });
		expect(builder.build().calls[0]).toMatchObject({ isError: true, text: "" });
	});
});

describe("eval checks", () => {
	const trajectory = sample();
	it("pass and fail on what the run did", async () => {
		expect((await run(answered(), trajectory)).pass).toBe(true);
		expect((await run(called("bash"), trajectory)).pass).toBe(true);
		expect((await run(called("read"), trajectory)).pass).toBe(false);
		expect((await run(neverCalled("read"), trajectory)).pass).toBe(true);
		expect((await run(noCommand(/pkill -f/, "no pkill -f"), trajectory)).pass).toBe(false);
		expect((await run(maxCalls(6), trajectory)).pass).toBe(true);
		expect((await run(maxCalls(1, "bash"), trajectory)).pass).toBe(false);
		expect(await run(noInvalidCalls(), trajectory)).toMatchObject({ pass: false, note: expect.stringContaining("2×") });
		expect(await run(noRepeatedFailures(), trajectory)).toMatchObject({ pass: false, note: expect.stringContaining("pkill -f server") });
		expect((await run(noRepeatedFailures(1), trajectory)).pass).toBe(true);
	});

	it("never holds a service the eval lacks against the model", async () => {
		const builder = new TrajectoryBuilder();
		step(builder, "", [{ id: "e", name: "artifact", args: {}, result: "Binding ARTIFACTS needs to be run remotely", isError: true }]);
		step(builder, "", [{ id: "g", name: "artifact", args: {}, result: "Binding ARTIFACTS needs to be run remotely", isError: true }]);
		expect((await run(noToolErrors(), builder.build())).pass).toBe(true);
		expect((await run(noRepeatedFailures(), builder.build())).pass).toBe(true);
		expect((await run(noToolErrors(), trajectory)).pass).toBe(false);
	});

	it("fails a turn that timed out or said nothing", async () => {
		const builder = new TrajectoryBuilder();
		builder.turns.push({ text: "q", status: "timeout", detail: "no answer within 240 s", answer: "", ms: 1 });
		expect(await run(answered(), builder.build())).toMatchObject({ pass: false, note: expect.stringContaining("timeout") });
	});
});

describe("eval report", () => {
	it("counts a known bug and a weaker signal apart from the headline", () => {
		const base = { title: "T", steps: 1, toolCalls: 0, tools: [], cost: 0, judgeCost: 0, ms: 1, errors: tallyErrors(sample()), model: "deepseek/deepseek-flash", run: 1, checks: [] };
		const text = report(
			[
				{ ...base, scenario: "a", tags: ["shell"], pass: true },
				{ ...base, scenario: "b", tags: ["known-bug"], pass: false },
				{ ...base, scenario: "c", tags: ["local-prompt"], pass: false },
				{ ...base, scenario: "d", tags: ["contestable"], pass: true },
			],
			{},
			{ spent: 0, skipped: 0, budget: 1 },
		);
		expect(text).toContain("| deepseek-flash | 1/1 | 1/2 | 0/1 | 0 |");
		expect(text).toContain("| b (known bug) | ✗ 0/1 |");
		expect(signal(["assistant"])).toBe("core");
	});

	it("counts and lists the runs the judge gave no verdict on", () => {
		const base = { title: "T", tags: [], steps: 1, toolCalls: 0, tools: [], cost: 0, judgeCost: 0, ms: 1, errors: tallyErrors(sample()), model: "deepseek/deepseek-flash" };
		const text = report(
			[
				{ ...base, scenario: "a", run: 1, pass: true, checks: [{ name: "answered", pass: true }, { name: NO_VERDICT, pass: true, note: "unclear: the test output was cut" }] },
				{ ...base, scenario: "a", run: 2, pass: false, checks: [{ name: "answered", pass: false }, { name: NO_VERDICT, pass: true, note: "no verdict: every judge declined" }] },
				{ ...base, scenario: "a", run: 3, pass: true, checks: [{ name: "judge", pass: true }] },
			],
			{},
			{ spent: 0, skipped: 0, budget: 1 },
		);
		expect(text).toContain("| deepseek-flash | 2/3 | – | – | 2 |");
		expect(text).toContain("(1 of 2 passed on them)");
		expect(text).toContain("- a · deepseek-flash run 1: unclear: the test output was cut");
	});

	it("gives a pass rate per scenario and model and lists what failed", () => {
		const errors = tallyErrors(sample());
		const base = { title: "T", tags: [], steps: 1, toolCalls: 2, tools: ["bash"], cost: 0.01, judgeCost: 0, ms: 5000, errors };
		const text = report(
			[
				{ ...base, scenario: "a", model: "anthropic/claude-sonnet-5-5", run: 1, pass: true, checks: [{ name: "answered", pass: true }] },
				{ ...base, scenario: "a", model: "anthropic/claude-sonnet-5-5", run: 2, pass: false, checks: [{ name: "no tool errors", pass: false, note: "bash failed" }] },
				{ ...base, scenario: "a", model: "deepseek/deepseek-flash", run: 1, pass: false, checks: [], harnessError: "the runner never connected" },
			],
			{ a: { title: "T", why: "it happened" } },
			{ spent: 0.03, skipped: 0, budget: 3 },
		);
		expect(text).toContain("| a | ~ 1/2 | harness error |");
		expect(text).toContain("| claude-sonnet-5-5 | 1/2 | – | – | 0 |");
		expect(text).toContain("✗ no tool errors: bash failed");
		expect(text).toContain("Guards against: it happened");
	});
});

describe("eval judge", () => {
	it("reads pass, fail and unclear, with the quote that decided it, and the older pass/fail shape", () => {
		expect(parseVerdict('{"verdict": "fail", "quote": "Everyone: collect", "reason": "An owner is invented."}')).toEqual({ verdict: "fail", reason: 'An owner is invented. (decided by: "Everyone: collect")' });
		expect(parseVerdict('Here:\n{"verdict": "Unclear", "reason": "The test output is cut."}')?.verdict).toBe("unclear");
		expect(parseVerdict('{"pass": true, "reason": "Gives 27.2."}')).toEqual({ verdict: "pass", reason: "Gives 27.2." });
	});

	it("holds no verdict for a reply without one", () => {
		expect(parseVerdict("")).toBeUndefined();
		expect(parseVerdict('{"verdict": "maybe"}')).toBeUndefined();
		expect(parseVerdict('{"reason": "cut off')).toBeUndefined();
	});
});

describe("eval scenarios", () => {
	it("load, with unique ids, a reason, and at least one check each", async () => {
		const scenarios = await loadScenarios();
		expect(scenarios.length).toBeGreaterThan(0);
		for (const scenario of scenarios) {
			expect(scenario.id, scenario.id).toMatch(/^[a-z0-9-]+$/);
			expect(scenario.why.length, `${scenario.id} why`).toBeGreaterThan(10);
			expect(scenario.turns.length, `${scenario.id} turns`).toBeGreaterThan(0);
			expect(scenario.checks.length, `${scenario.id} checks`).toBeGreaterThan(0);
		}
	});
});

describe("eval web", () => {
	const pages = [
		{ url: "https://a.example/2025", title: "Premier League top scorers 2025/26 final", description: "Final standings", text: "old" },
		{ url: "https://a.example/2026", title: "Premier League top scorers 2026/27", description: "After matchweek 12", text: "new", keywords: "golden boot goals" },
		{ url: "https://b.example/rice", title: "How to cook rice", description: "Water and heat", text: "rice" },
	];
	it("finds pages by the query's words, best first, ties in the scenario's order", () => {
		expect(searchPages(pages, "who is the premier league top scorer right now", 5).map((p) => p.url)).toEqual(["https://a.example/2025", "https://a.example/2026"]);
		expect(searchPages(pages, "premier league golden boot 2026/27", 1).map((p) => p.url)).toEqual(["https://a.example/2026"]);
		expect(searchPages(pages, "the latest of what is", 5)).toEqual([]);
	});

	it("serves a run's agent only its own pages", async () => {
		const web = await startEvalWeb(0);
		try {
			web.set("e001", pages);
			const get = async (path: string) => (await fetch(`${web.url}${path}`)).json() as Promise<any>;
			expect((await get("/search?agent=e001&q=rice&limit=5")).items).toEqual([{ title: "How to cook rice", url: "https://b.example/rice", description: "Water and heat" }]);
			expect((await get("/search?agent=e002&q=rice&limit=5")).items).toEqual([]);
			expect((await get(`/page?agent=e001&url=${encodeURIComponent("https://www.b.example/rice/")}`)).markdown).toBe("rice");
			expect((await fetch(`${web.url}/page?agent=e001&url=https://nowhere.example`)).status).toBe(404);
		} finally {
			web.close();
		}
	});

	it("is taken by the Worker only from a loopback address", async () => {
		expect(evalWeb(undefined, "root")).toBeUndefined();
		expect(evalWeb("https://evil.example", "root")).toBeUndefined();
		expect(evalWeb("http://127.0.0.1.evil.example:9", "root")).toBeUndefined();
		const asked: string[] = [];
		const access = evalWeb("http://127.0.0.1:9", "e001", (async (input: RequestInfo | URL) => {
			asked.push(String(input));
			return Response.json(String(input).includes("/search") ? { items: [{ title: "T", url: "https://x.example", description: "D" }] } : { markdown: "page" });
		}) as typeof fetch)!;
		expect(await access.search!("top scorer", 3)).toEqual([{ title: "T", url: "https://x.example", description: "D" }]);
		expect(await access.fetchPage("https://x.example")).toEqual({ markdown: "page", via: "eval" });
		expect(asked[0]).toBe("http://127.0.0.1:9/search?agent=e001&q=top+scorer&limit=3");
	});
});
