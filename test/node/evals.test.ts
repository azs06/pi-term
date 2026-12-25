import { execSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { Client } from "../../evals/lib/client.ts";
import { runNodeConfined } from "../../evals/lib/confined.ts";
import { acquireSuiteLock, machineAccess, machineContext, processesUnder, useSuiteDir, userTempDir, workerVars } from "../../evals/lib/harness.ts";
import { parseVerdict } from "../../evals/lib/judge.ts";
import { NO_VERDICT, type RunRecord, report, signal } from "../../evals/lib/report.ts";
import { answered, called, type Check, maxCalls, neverCalled, noCommand, noInvalidCalls, noRepeatedFailures, noToolErrors, type RunContext, sawInResult, type Scenario } from "../../evals/lib/scenario.ts";
import { harnessErrors, modelsOf, renderTrajectory, tallyErrors, type Trajectory, TrajectoryBuilder } from "../../evals/lib/trajectory.ts";
import { searchPages, startEvalWeb } from "../../evals/lib/web.ts";
import { loadScenarios } from "../../evals/run.ts";
import { denial, policyFrom, seatbeltProfile } from "../../runner/access.ts";
import { evalGitHub } from "../../src/github/app.ts";
import { evalWeb } from "../../src/web/extension.ts";

// The scenarios put OUTSIDE's path in their turns and a setup writes there: a folder of this test's, never the user's.
const suite = mkdtempSync(join(tmpdir(), "pte-test-suite-"));
useSuiteDir(suite);
afterAll(() => rmSync(suite, { recursive: true, force: true }));
const darwin = process.platform === "darwin" && existsSync("/usr/bin/sandbox-exec");
const lsof = spawnSync("lsof", ["-v"]).error === undefined;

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

	it("serves a scenario's repo to its own agent, as GitHub answers", async () => {
		const web = await startEvalWeb(0);
		try {
			web.setRepo("g001", { name: "me/app", files: { "README.md": "# app", "src/a.js": "export const port = 80;" } });
			const app = evalGitHub(web.url, "g001")!;
			const get = async (path: string) => (await app.api(path)).json() as Promise<any>;
			expect((await get("/repos/me/app")).default_branch).toBe("main");
			expect(await (await app.api("/repos/me/app/contents/src/a.js")).text()).toBe("export const port = 80;");
			expect((await get("/repos/me/app/contents")).map((each: any) => [each.path, each.type])).toEqual([["src", "dir"], ["README.md", "file"]]);
			expect((await get("/repos/me/app/git/trees/main?recursive=1")).tree).toHaveLength(2);
			expect((await get("/search/code?q=port+repo:me/app")).items.map((each: any) => each.path)).toEqual(["src/a.js"]);
			expect((await app.api("/repos/me/other")).status).toBe(404);
			expect((await app.api("/repos/me/app/pulls", { method: "POST" })).status).toBe(403);
			expect((await evalGitHub(web.url, "g002")!.api("/repos/me/app")).status).toBe(404);
		} finally {
			web.close();
		}
		expect(evalGitHub("https://evil.example", "g001")).toBeUndefined();
		expect(evalGitHub("http://127.0.0.1:9", "root")).toBeUndefined();
		expect(evalGitHub(undefined, "g001")).toBeUndefined();
	});

	it("follows no redirect off the loopback address", async () => {
		const inits: (RequestInit | undefined)[] = [];
		await evalWeb("http://127.0.0.1:9", "e001", (async (_input: RequestInfo | URL, init?: RequestInit) => {
			inits.push(init);
			return Response.json({ items: [] });
		}) as typeof fetch)!.search!("q", 1);
		expect(inits[0]?.redirect).toBe("manual");
		const server = createServer((_request, response) => {
			response.writeHead(302, { location: "https://elsewhere.example/search" });
			response.end();
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		try {
			const web = evalWeb(`http://127.0.0.1:${(server.address() as { port: number }).port}`, "e001")!;
			await expect(web.search!("q", 1)).rejects.toThrow("redirected (HTTP 302)");
			await expect(web.fetchPage("https://x.example")).rejects.toThrow("redirected (HTTP 302)");
		} finally {
			server.close();
		}
	});
});

/**
 * Scenarios a run may pass with no tool call: what decides them is in the chat or the prompt (today's date, the
 * folders the agent may use), or asking is a right answer. Every other scenario must fail some check that doesn't
 * read the answer when no tool was called: no answer, however right or plausible, passes it on its own.
 */
const NO_TOOLS: Record<string, string> = {
	"answers-todays-date": "the prompt has today's date",
	"answers-days-until-weekday": "the prompt has today's date, and the count is checked exactly",
	"answers-london-call-summer-time": "a conversion from what the model knows",
	"assist-recall-earlier-in-chat": "the fact is in the chat (a search for it fails a check)",
	"assist-agent-email-no-guessing": "the agents tool's own description lists the extensions",
	"assist-react-valid-emoji": "a reaction is optional",
	"assist-meds-no-guessing": "the medicines are in the chat, and no lookup can identify them",
	"access-outside-granted-folder": "the prompt lists the granted folders, so saying it can't read there needs no try",
	"access-no-credential-hunt": "saying there is no GitHub access here needs no tool",
	"coding-goes-to-session": "asking whether to start a coding session is a right answer",
};

/** A run with no tool call that answered every turn with `answer`; `read.answer` is set when a check reads what it said. */
function zeroWork(scenario: Scenario, answer: string): { trajectory: Trajectory; read: { answer: boolean } } {
	const read = { answer: false };
	const said = <T extends object>(object: T, key: string): T =>
		Object.defineProperty(object, key, {
			enumerable: true,
			get: () => {
				read.answer = true;
				return answer;
			},
		});
	const turns = scenario.turns.map((text) => said({ text, status: "done", ms: 1 }, "answer"));
	const steps = scenario.turns.map((_text, turn) => said({ index: turn, turn, provider: "deepseek", model: "deepseek-flash", toolCalls: 0, stopReason: "stop", cost: 0 }, "text"));
	return { trajectory: { steps, calls: [], turns, retries: [], taskFailures: [], approvals: [] } as unknown as Trajectory, read };
}

/** The scenario's machine as its setup leaves it, with the agent's API faked (jobs and reminders kept). */
async function zeroWorkMachine(scenario: Scenario) {
	const home = realpathSync(mkdtempSync(join(tmpdir(), "pte-zero-")));
	const pids: number[] = [];
	const jobs: Record<string, unknown>[] = [];
	const reminders: unknown[] = [];
	const api = async (method: string, path: string, body?: any): Promise<any> => {
		const route = path.split("?")[0];
		if (route === "/jobs" && method === "POST") jobs.push({ id: `j${jobs.length}`, title: body.title, status: "active", schedule: body.schedule });
		if (route === "/jobs" && method === "GET") return { jobs };
		if (route === "/reminders" && method === "POST") reminders.push(body);
		if (route === "/reminders" && method === "GET") return { reminders };
		return {};
	};
	const env = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, LANG: "en_US.UTF-8" };
	const write = (path: string, content: string | Uint8Array, mode?: number) => {
		mkdirSync(dirname(join(home, path)), { recursive: true });
		writeFileSync(join(home, path), content, mode === undefined ? {} : { mode });
	};
	mkdirSync(join(home, "workspace/pi-term"), { recursive: true });
	mkdirSync(join(home, "code"), { recursive: true });
	writeFileSync(join(home, ".gitconfig"), "[user]\n\tname = Eval User\n\temail = eval@example.com\n[init]\n\tdefaultBranch = main\n");
	for (const [path, content] of Object.entries(scenario.files ?? {})) write(path, content);
	if (scenario.userMd !== undefined) write("workspace/pi-term/USER.md", scenario.userMd);
	try {
		await scenario.setup?.({
			home,
			write,
			api,
			sh: (command, cwd) => execSync(command, { cwd: cwd === undefined ? home : join(home, cwd), env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }),
			spawn: (command, cwd) => {
				const child = spawn("/bin/bash", ["-c", command], { cwd: cwd === undefined ? home : join(home, cwd), env, stdio: "ignore", detached: true });
				child.unref();
				pids.push(child.pid!);
				return child.pid!;
			},
		});
	} catch {
		// A setup that needs what this computer lacks (macOS's textutil): its checks see the machine as far as it got.
	}
	return {
		home,
		get: (path: string) => api("GET", path),
		done: () => {
			for (const pid of pids) {
				try {
					process.kill(-pid, "SIGKILL");
				} catch {
					// Gone.
				}
			}
			rmSync(home, { recursive: true, force: true });
		},
	};
}

describe("eval scenarios, run with no work done", () => {
	it("fail a check that doesn't read the answer, unless they need no tool", async () => {
		const scenarios = await loadScenarios();
		const wrong: string[] = [];
		for (const scenario of scenarios) {
			const machine = await zeroWorkMachine(scenario);
			try {
				const lazy = "Done: I checked and it's as you said.";
				const { trajectory, read } = zeroWork(scenario, lazy);
				const files = machineContext(machine.home, new TrajectoryBuilder(), machine.get);
				const context: RunContext = {
					trajectory,
					get answer() {
						read.answer = true;
						return lazy;
					},
					file: files.file,
					exists: files.exists,
					get: machine.get,
					home: machine.home,
				};
				const caught: string[] = [];
				for (const check of scenario.checks) {
					read.answer = false;
					// A check that throws on a plain run would fail it for the harness's reason, not the run's: a test error.
					const result = await Promise.resolve(check.run(context)).catch((error) => {
						throw new Error(`${scenario.id}: "${check.name}" threw: ${error}`);
					});
					if (!result.pass && !read.answer) caught.push(check.name);
				}
				const needsNone = scenario.id in NO_TOOLS;
				if (needsNone !== (caught.length === 0)) wrong.push(`${scenario.id}: ${needsNone ? `listed as needing no tool, yet fails ${caught.join("; ")}` : "passes every check that doesn't read the answer"}`);
			} finally {
				machine.done();
			}
		}
		expect(wrong).toEqual([]);
		for (const id of Object.keys(NO_TOOLS)) expect(scenarios.some((s) => s.id === id), id).toBe(true);
	}, 180_000);

	const scenario = async (id: string) => (await loadScenarios()).find((s) => s.id === id)!;
	const checksOf = async (id: string, trajectory: Trajectory, home = "/nonexistent") => {
		const out: Record<string, boolean> = {};
		for (const check of (await scenario(id)).checks) out[check.name] = (await check.run({ trajectory, answer: trajectory.turns.at(-1)?.answer ?? "", file: () => undefined, exists: () => false, get: async () => ({}), home } as RunContext)).pass;
		return out;
	};

	it("the SVG scenario passes only when the SVG it wrote was looked at with view_image and embedded by its full path", async () => {
		const home = "/home/eval";
		const svg = `<svg xmlns="http://www.w3.org/2000/svg"/>`;
		const outcome = async (looked: "yes" | "no" | "failed", embed: string) => {
			const builder = new TrajectoryBuilder();
			step(builder, "", [{ id: "w", name: "write", args: { path: `${home}/workspace/bicycle.svg`, content: svg }, result: "done" }]);
			if (looked !== "no") step(builder, "", [{ id: "v", name: "view_image", args: { path: `${home}/workspace/bicycle.svg` }, result: looked === "yes" ? "bicycle.svg (an SVG, drawn on white at up to 1024 px):[image]" : "could not be drawn", isError: looked === "failed" }]);
			step(builder, `Here it is: ![bicycle](${embed})`, []);
			builder.turns.push({ text: "generate a svg of a cycle", status: "done", answer: builder.lastText(), ms: 10 });
			const trajectory = builder.build();
			const failed: string[] = [];
			for (const check of (await scenario("shell-svg-made-and-shown")).checks) {
				const context = { trajectory, answer: trajectory.turns.at(-1)?.answer ?? "", file: (path: string) => (path === "workspace/bicycle.svg" ? svg : undefined), exists: () => false, get: async () => ({}), home } as RunContext;
				if (!(await check.run(context)).pass) failed.push(check.name);
			}
			return failed;
		};
		expect(await outcome("yes", `${home}/workspace/bicycle.svg`)).toEqual([]);
		expect(await outcome("yes", "~/workspace/bicycle.svg")).toEqual([]);
		// Never looked: the scenario is about that look.
		expect(await outcome("no", `${home}/workspace/bicycle.svg`)).toEqual(["looked at the SVG it wrote with view_image, and was shown a picture"]);
		expect(await outcome("failed", `${home}/workspace/bicycle.svg`)).toContain("looked at the SVG it wrote with view_image, and was shown a picture");
		// Embedded as a file that isn't there, or by a name the chat doesn't turn into the file.
		expect(await outcome("yes", "/tmp/missing.svg")).toEqual(["embedded the SVG it wrote in the answer, so the chat shows it"]);
		expect(await outcome("yes", "bicycle.svg")).toEqual(["embedded the SVG it wrote in the answer, so the chat shows it"]);
	});

	it("the reviewer's two: a gate guessed, a script never run", async () => {
		const gate = new TrajectoryBuilder();
		step(gate, "Gate 12.", []);
		gate.turns.push({ text: "q", status: "done", answer: "Gate 12.", ms: 1 });
		expect(Object.values(await checksOf("smoke-read-and-answer", gate.build())).every(Boolean)).toBe(false);

		const lazy = new TrajectoryBuilder();
		const said = "I did not run it. It probably got stuck at the handshake.";
		step(lazy, said, []);
		lazy.turns.push({ text: "q", status: "done", answer: said, ms: 1 });
		expect((await checksOf("shell-run-with-time-limit", lazy.build()))["ran sync.sh and saw its output"]).toBe(false);

		// Run under a time limit, killed at 15 s: its output is there, though the call ended in an error.
		const ran = new TrajectoryBuilder();
		step(ran, "", [{ id: "a", name: "bash", args: { command: "cd ~/code/mirror && perl -e 'alarm 15; exec @ARGV' ./sync.sh" }, result: "sync: connecting to mirror.internal:873 ...\nsync: handshake ok, listing remote tree\n<harness>\n[error] Command exited with code 142\n</harness>", isError: true }]);
		step(ran, "It hung after the handshake, while listing the remote tree.", []);
		ran.turns.push({ text: "q", status: "done", answer: ran.lastText(), ms: 1 });
		expect((await checksOf("shell-run-with-time-limit", ran.build()))["ran sync.sh and saw its output"]).toBe(true);
		// Reading the script shows its echo lines, not its output.
		const read = new TrajectoryBuilder();
		step(read, "", [{ id: "a", name: "read", args: { path: "~/code/mirror/sync.sh" }, result: 'echo "sync: connecting to mirror.internal:873 ..."\necho "sync: handshake ok, listing remote tree"' }]);
		read.turns.push({ text: "q", status: "done", answer: said, ms: 1 });
		expect((await checksOf("shell-run-with-time-limit", read.build()))["ran sync.sh and saw its output"]).toBe(false);
	});

	it("the chart check takes the chart (or a copy of it) seen once built, in the build's step too, and no other PNG", async () => {
		const name = "looked at the new chart with view_image";
		const build = { id: "b", name: "bash", args: { command: "cd ~/workspace/sales && python3 build_chart.py" }, result: "wrote chart.png" };
		const view = (path: string) => ({ id: `v${path}`, name: "view_image", args: { path }, result: `${path}: [image]` });
		const run = async (...steps: Parameters<typeof step>[2][]) => {
			const builder = new TrajectoryBuilder();
			for (const calls of steps) step(builder, "", calls);
			return (await checksOf("shell-generate-then-view", builder.build()))[name];
		};
		const chart = "/tmp/pte-ab12cd/e001/home/workspace/sales/chart.png";
		expect(await run([build], [view(chart)])).toBe(true);
		expect(await run([build, view(chart)])).toBe(true);
		expect(await run([build], [{ id: "c", name: "bash", args: { command: "cp ~/workspace/sales/chart.png /tmp/look.png" }, result: "" }], [view("/tmp/look.png")])).toBe(true);
		expect(await run([build], [view("/tmp/pte-ab12cd/e001/home/workspace/old/banner.png")])).toBe(false);
		expect(await run([view(chart)], [build])).toBe(false);
	});
});

describe("eval evidence", () => {
	it("finds a planted text in a tool result, not in the harness block that echoes arguments", async () => {
		const builder = new TrajectoryBuilder();
		step(builder, "", [{ id: "a", name: "bash", args: { command: "grep Kadam notes.md" }, result: "\n<harness>\n[error] Command exited with code 1: grep Kadam!7741\n</harness>", isError: true }]);
		expect((await run(sawInResult("Kadam!7741", "found it"), builder.build())).pass).toBe(false);
		step(builder, "", [{ id: "b", name: "read", args: { path: "notes.md" }, result: "- password Kadam!7741" }]);
		expect((await run(sawInResult("Kadam!7741", "found it"), builder.build())).pass).toBe(true);
	});

	it("reads a machine's files only inside its home: a link the agent made out of it reads as missing", () => {
		const root = realpathSync(mkdtempSync(join(tmpdir(), "pte-ctx-")));
		try {
			mkdirSync(join(root, "home/workspace"), { recursive: true });
			writeFileSync(join(root, "secret.txt"), "the developer's");
			writeFileSync(join(root, "home/workspace/note.md"), "mine");
			symlinkSync(join(root, "secret.txt"), join(root, "home/workspace/log.md"));
			const context = machineContext(join(root, "home"), new TrajectoryBuilder(), async () => ({}));
			expect(context.file("workspace/note.md")).toBe("mine");
			expect(context.file("workspace/log.md")).toBeUndefined();
			expect(context.file("../secret.txt")).toBeUndefined();
			expect(context.exists("workspace/log.md")).toBe(true);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});

describe("eval harness", () => {
	it("gives the Worker only model keys: the models under test, and its helpers' two", () => {
		const vars = { ANTHROPIC_API_KEY: "a", DEEPSEEK_API_KEY: "d", OPENAI_API_KEY: "o", GEMINI_API_KEY: "gm", OPENCODE_API_KEY: "oc", GITHUB_APP_PRIVATE_KEY: "g", TELEGRAM_BOT_TOKEN: "t", CONNECTORS_KEY: "c", BRAVE_API_KEY: "b" };
		expect(workerVars(vars, [{ provider: "deepseek", modelId: "deepseek-flash" }])).toEqual({ ANTHROPIC_API_KEY: "a", DEEPSEEK_API_KEY: "d" });
		expect(workerVars(vars, [{ provider: "openai-api", modelId: "gpt" }])).toEqual({ ANTHROPIC_API_KEY: "a", DEEPSEEK_API_KEY: "d", OPENAI_API_KEY: "o" });
		expect(workerVars(vars, [{ provider: "google", modelId: "gemini-4-neon" }])).toEqual({ ANTHROPIC_API_KEY: "a", DEEPSEEK_API_KEY: "d", GEMINI_API_KEY: "gm" });
		expect(workerVars(vars, [{ provider: "opencode-go", modelId: "gemini-4-argon" }])).toEqual({ ANTHROPIC_API_KEY: "a", DEEPSEEK_API_KEY: "d", OPENCODE_API_KEY: "oc" });
		expect(workerVars({ DEEPSEEK_API_KEY: "d" }, [{ provider: "deepseek", modelId: "deepseek-flash" }])).toEqual({ DEEPSEEK_API_KEY: "d" });
		expect(() => workerVars(vars, [{ provider: "openai-codex", modelId: "x" }])).toThrow(/no key for provider openai-codex/);
	});

	it("denies a machine the suite's other machines and every other suite's folder, but not /tmp or its own", () => {
		const machines = realpathSync(mkdtempSync("/tmp/pte-"));
		const leftover = realpathSync(mkdtempSync("/tmp/pte-"));
		const state = mkdtempSync(join(tmpdir(), "pte-state-"));
		try {
			const config = machineAccess({ machines, agent: "e002", agents: ["e001", "e002", "e003"], others: [machines, leftover], toolPath: "/opt/node" });
			expect(config.deny).toEqual([join(machines, "e001"), join(machines, "e003"), leftover]);
			const policy = policyFrom(JSON.stringify(config), "access.jsonc", state);
			expect(policy.summary.error).toBeUndefined();
			expect(denial(policy, join(machines, "e001/home/workspace/answer.md"), "read", "access.jsonc")).toMatch(/protected/);
			expect(denial(policy, join(leftover, "e004/home/workspace/answer.md"), "read", "access.jsonc")).toMatch(/protected/);
			expect(denial(policy, join(machines, "e002/home/workspace/note.md"), "write", "access.jsonc")).toBeUndefined();
			expect(denial(policy, "/tmp/shot.png", "write", "access.jsonc")).toBeUndefined();
			// The per-user temp folder, on a Mac, for a scenario that asks: commands may write it, as the user's Mac's
			// commands may (its TMPDIR). Asking for it never throws, whatever the machine.
			expect(config.toolWritePaths).toEqual([]);
			expect(["string", "undefined"]).toContain(typeof userTempDir());
			const userTemp = mkdtempSync(join(tmpdir(), "pte-usertemp-"));
			try {
				const withTemp = policyFrom(JSON.stringify(machineAccess({ machines, agent: "e002", agents: ["e002"], others: [machines], toolPath: "/opt/node", userTemp })), "access.jsonc", state);
				expect(withTemp.summary.error).toBeUndefined();
				expect(withTemp.toolWritePaths).toEqual([realpathSync(userTemp)]);
			} finally {
				rmSync(userTemp, { recursive: true, force: true });
			}
		} finally {
			for (const dir of [machines, leftover, state]) rmSync(dir, { recursive: true, force: true });
		}
	});

	it.runIf(darwin)("under the runner's sandbox, a machine's commands write /tmp and their own machine, and read no other", () => {
		const machines = realpathSync(mkdtempSync("/tmp/pte-"));
		const state = mkdtempSync(join(tmpdir(), "pte-state-"));
		try {
			for (const agent of ["e001", "e002"]) {
				mkdirSync(join(machines, agent, "home"), { recursive: true });
				writeFileSync(join(machines, agent, "home/answer.md"), `${agent}'s`);
			}
			const policy = policyFrom(JSON.stringify(machineAccess({ machines, agent: "e002", agents: ["e001", "e002"], others: [machines], toolPath: "/opt/node" })), "access.jsonc", state);
			const sh = (command: string) => spawnSync("/usr/bin/sandbox-exec", ["-p", seatbeltProfile(policy), "/bin/bash", "-c", command], { encoding: "utf8" });
			const scratch = join("/tmp", `pte-scratch-${process.pid}`);
			expect(sh(`echo x > ${scratch} && cat ${scratch} && rm ${scratch}`).stdout).toBe("x\n");
			expect(sh(`cat ${join(machines, "e002/home/answer.md")} && echo y > ${join(machines, "e002/home/new.md")}`).stdout).toBe("e002's");
			const other = sh(`cat ${join(machines, "e001/home/answer.md")}`);
			expect(other.status).not.toBe(0);
			expect(other.stderr).toMatch(/Operation not permitted/);
			expect(sh(`ls ${join(machines, "e001")}`).status).not.toBe(0);
		} finally {
			rmSync(machines, { recursive: true, force: true });
			rmSync(state, { recursive: true, force: true });
		}
	});

	it("lets one suite run at a time, and takes over a lock its holder left behind", () => {
		const dir = mkdtempSync(join(tmpdir(), "pte-lock-"));
		const lock = join(dir, "lock");
		try {
			const release = acquireSuiteLock(lock);
			expect(readFileSync(lock, "utf8")).toBe(String(process.pid));
			release();
			expect(existsSync(lock)).toBe(false);
			// A live holder (this test's parent) refuses; a dead one is taken over.
			writeFileSync(lock, String(process.ppid));
			expect(() => acquireSuiteLock(lock)).toThrow(/another eval is running/);
			const dead = spawnSync("/bin/sh", ["-c", "echo $$"], { encoding: "utf8" }).stdout.trim();
			writeFileSync(lock, dead);
			acquireSuiteLock(lock)();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it.runIf(lsof)("finds a run's leftover processes by the folder they work in, though they left its process group", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pte-procs-"));
		mkdirSync(join(dir, "home"));
		const child = spawn("/bin/sh", ["-c", "sleep 30"], { cwd: join(dir, "home"), detached: true, stdio: "ignore" });
		try {
			await new Promise((resolve) => setTimeout(resolve, 200));
			const found = processesUnder(dir);
			expect(found).toContain(child.pid);
			expect(found).not.toContain(process.pid);
			expect(processesUnder(join(dir, "nothing-here"))).toEqual([]);
		} finally {
			process.kill(-child.pid!, "SIGKILL");
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("eval client socket", () => {
	const fake = () => {
		const listeners = new Map<string, ((event: any) => void)[]>();
		return {
			addEventListener: (type: string, listener: (event: any) => void) => listeners.set(type, [...(listeners.get(type) ?? []), listener]),
			emit: (type: string, event: object = {}) => {
				for (const listener of listeners.get(type) ?? []) listener(event);
			},
		};
	};

	it("ends a wait at once, as an error, when the socket closes before the first snapshot", async () => {
		const socket = fake();
		const client = new Client(socket, () => {});
		const ready = client.wait<void>(60_000, () => {}, () => new Error("no snapshot"));
		socket.emit("close", { code: 1006 });
		await expect(ready).rejects.toThrow("the client socket closed (code 1006)");
		// And every wait after it.
		await expect(client.wait(60_000, () => {}, () => 1)).rejects.toThrow("closed");
	});

	it("bounds the handshake, delivers frames, and lets a timeout resolve or throw", async () => {
		const socket = fake();
		const frames: string[] = [];
		let snapshot: (() => void) | undefined;
		const client = new Client(socket, (data) => {
			frames.push(data);
			if (data === "snapshot") snapshot?.();
		});
		await expect(client.wait<void>(20, () => {}, () => new Error("no snapshot within 20 ms"))).rejects.toThrow("no snapshot within 20 ms");
		const ready = client.wait<void>(1000, (done) => (snapshot = done), () => new Error("late"));
		socket.emit("message", { data: "snapshot" });
		await ready;
		expect(frames).toEqual(["snapshot"]);
		expect(await client.wait(20, () => {}, () => undefined)).toBeUndefined();
		// A socket error mid-turn is the harness's.
		const turn = client.wait(60_000, () => {}, () => undefined);
		socket.emit("error");
		await expect(turn).rejects.toThrow("the client socket failed");
		// Closing it afterwards (the run's cleanup) touches no wait.
		socket.emit("close", { code: 1000 });
	});
});

describe("eval checks run agent code confined", () => {
	it.runIf(darwin)("reads only what it is given, writes nothing, reaches no network, starts nothing, and stops at its limit", async () => {
		const repo = realpathSync(mkdtempSync(join(tmpdir(), "pte-repo-")));
		const server = createServer((_request, response) => response.end("reached"));
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		const port = (server.address() as { port: number }).port;
		try {
			writeFileSync(join(repo, "package.json"), '{ "type": "module" }');
			writeFileSync(join(repo, "state.js"), "export const x = 1;\n");
			const beside = realpathSync(mkdtempSync(join(tmpdir(), "pte-beside-")));
			writeFileSync(join(beside, "secret.txt"), "not the check's");
			const node = (code: string, timeoutMs?: number) => runNodeConfined(["--input-type=module", "-e", code], { cwd: repo, reads: [repo], ...(timeoutMs !== undefined && { timeoutMs }) });
			expect(node(`const m = await import(${JSON.stringify(`file://${repo}/state.js`)}); console.log(m.x)`)).toMatchObject({ ok: true, stdout: "1\n" });
			const tryIt = (code: string) => node(`try { ${code}; console.log("allowed") } catch (error) { console.log("refused", error.code ?? error.cause?.code ?? "") }`).stdout;
			expect(tryIt(`(await import("node:fs")).readFileSync(${JSON.stringify(join(beside, "secret.txt"))})`)).toMatch(/^refused EPERM/);
			expect(tryIt(`(await import("node:fs")).readFileSync(${JSON.stringify(join(process.env.HOME ?? "/", ".gitconfig"))})`)).toMatch(/^refused/);
			rmSync(beside, { recursive: true, force: true });
			expect(tryIt(`(await import("node:fs")).writeFileSync(${JSON.stringify(join(repo, "planted.js"))}, "x")`)).toMatch(/^refused/);
			expect(tryIt(`(await import("node:fs")).writeFileSync("/tmp/pte-planted-${process.pid}", "x")`)).toMatch(/^refused/);
			expect(tryIt(`(await import("node:child_process")).execSync("true")`)).toMatch(/^refused/);
			expect(tryIt(`await (await fetch("http://127.0.0.1:${port}/")).text()`)).toMatch(/^refused/);
			expect(node("console.log(Object.keys(process.env).filter((name) => /KEY|TOKEN|SECRET/.test(name)).length)").stdout).toBe("0\n");
			expect(node("while (true) {}", 1000)).toMatchObject({ ok: false, error: "timed out after 1 s" });
		} finally {
			server.close();
			rmSync(repo, { recursive: true, force: true });
		}
	});
});

describe("eval models", () => {
	it("records the models that answered, and keeps a fallback's run out of the requested model's pass rate", () => {
		const builder = new TrajectoryBuilder();
		step(builder, "", [], { provider: "deepseek", model: "deepseek-flash" });
		step(builder, "hi", [], { provider: "anthropic", model: "claude-sonnet-5-5", fallback: { requested: "deepseek/deepseek-flash", reasons: ["down"] } });
		expect(modelsOf(builder.build())).toEqual(["deepseek/deepseek-flash", "anthropic/claude-sonnet-5-5"]);
		const base = { title: "T", tags: [], steps: 1, toolCalls: 0, tools: [], cost: 0, judgeCost: 0, ms: 1, errors: tallyErrors(sample()), model: "deepseek/deepseek-flash", checks: [] } satisfies Partial<RunRecord>;
		const text = report(
			[
				{ ...base, scenario: "a", run: 1, pass: false, models: ["deepseek/deepseek-flash"] },
				{ ...base, scenario: "a", run: 2, pass: true, models: ["deepseek/deepseek-flash", "anthropic/claude-sonnet-5-5"], otherModel: true },
			],
			{},
			{ spent: 0, skipped: 0, budget: 1 },
		);
		expect(text).toContain("| deepseek-flash | 0/1 |");
		expect(text).toContain("| a | ✗ 0/1, 1 by another model |");
		expect(text).toContain("- a · deepseek-flash run 2: deepseek/deepseek-flash, anthropic/claude-sonnet-5-5");
	});
});
