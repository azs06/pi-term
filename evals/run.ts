#!/usr/bin/env node
/**
 * npm run eval: run the eval scenarios against the real agent, locally, on real models.
 *
 *   npm run eval                         every scenario on Sonnet 5.5 and DeepSeek Flash, once each
 *   npm run eval -- --models sonnet      one model (sonnet, flash, haiku, or provider/modelId)
 *   npm run eval -- --filter shell       scenarios whose id or tags contain the word (comma-separated: any)
 *   npm run eval -- --runs 3             each scenario 3 times per model (a pass rate, since models vary)
 *   npm run eval -- --budget 5           stop starting runs once this many dollars are spent (default 3)
 *   npm run eval -- --parallel 4         runs at once (default 4)
 *   npm run eval -- --no-judge           deterministic checks only
 *   npm run eval -- --thinking high      the chat's thinking level (default: unset, as the app leaves it)
 *   npm run eval -- --keep               keep each run's machine under the run folder, to look at
 *   npm run eval -- --list               list the scenarios and exit
 *
 * Results go to evals/results/<time>/: report.md, summary.json, and one transcript per run. See evals/README.md.
 */
import { execSync } from "node:child_process";
import { mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { devVars, type ModelRef, ROOT, runScenario, startWorker, type Worker } from "./lib/harness.ts";
import { judge } from "./lib/judge.ts";
import { NO_VERDICT, type RunRecord, report } from "./lib/report.ts";
import type { Scenario } from "./lib/scenario.ts";
import { renderTrajectory, tallyErrors } from "./lib/trajectory.ts";

const MODELS: Record<string, ModelRef> = {
	sonnet: { provider: "anthropic", modelId: "claude-sonnet-5-5" },
	flash: { provider: "deepseek", modelId: "deepseek-flash" },
	haiku: { provider: "anthropic", modelId: "claude-haiku-5-5" },
	"deepseek-pro": { provider: "deepseek", modelId: "deepseek-v4-pro" },
};

function parse(argv: readonly string[]) {
	const flags = new Map<string, string>();
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i]!;
		if (!arg.startsWith("--")) throw new Error(`unexpected argument ${arg}`);
		const next = argv[i + 1];
		if (next === undefined || next.startsWith("--")) flags.set(arg.slice(2), "true");
		else flags.set(arg.slice(2), argv[++i]!);
	}
	const models = (flags.get("models") ?? "sonnet,flash").split(",").map((name) => {
		const known = MODELS[name];
		if (known !== undefined) return known;
		const slash = name.indexOf("/");
		if (slash <= 0) throw new Error(`unknown model ${name}: use ${Object.keys(MODELS).join(", ")} or provider/modelId`);
		return { provider: name.slice(0, slash), modelId: name.slice(slash + 1) };
	});
	return {
		models,
		filter: flags.get("filter")?.split(",").filter(Boolean),
		runs: Number(flags.get("runs") ?? 1),
		budget: Number(flags.get("budget") ?? 3),
		parallel: Number(flags.get("parallel") ?? 4),
		judge: flags.get("no-judge") === undefined,
		thinkingLevel: flags.get("thinking"),
		keep: flags.has("keep"),
		list: flags.has("list"),
		port: Number(flags.get("port") ?? 8790),
	};
}

export async function loadScenarios(): Promise<Scenario[]> {
	const dir = join(import.meta.dirname, "scenarios");
	const all: Scenario[] = [];
	for (const file of readdirSync(dir).filter((name) => name.endsWith(".ts")).sort()) {
		const module = (await import(join(dir, file))) as { scenarios?: Scenario[] };
		if (!Array.isArray(module.scenarios)) throw new Error(`${file} exports no \`scenarios\``);
		all.push(...module.scenarios);
	}
	const seen = new Set<string>();
	for (const scenario of all) {
		if (seen.has(scenario.id)) throw new Error(`two scenarios are called ${scenario.id}`);
		seen.add(scenario.id);
	}
	return all;
}

async function main(): Promise<void> {
	const options = parse(process.argv.slice(2));
	const every = await loadScenarios();
	const scenarios = options.filter === undefined ? every : every.filter((s) => options.filter!.some((word) => s.id.includes(word) || s.tags.includes(word)));
	if (options.list) {
		for (const s of scenarios) console.log(`${s.id.padEnd(34)} [${s.tags.join(", ")}] ${s.title}`);
		return;
	}
	if (scenarios.length === 0) throw new Error("no scenario matches");
	const keys = devVars();
	const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
	const out = join(ROOT, "evals/results", stamp);
	mkdirSync(join(out, "transcripts"), { recursive: true });
	// Under /tmp, and short: view_image and screenshot take files only under /tmp or /Users/<name>/workspace, and the
	// runner's socket lives here (a Unix socket's path may be ~100 bytes). The sandbox leaves /tmp open to commands, so
	// a machine's home isn't denied as a real one is: a scenario about a denied folder puts it elsewhere (OUTSIDE).
	const dir = `/tmp/pte-${stamp.slice(5).replace(/\D/g, "")}`;

	type Job = { scenario: Scenario; model: ModelRef; run: number };
	const jobs: Job[] = [];
	for (let run = 1; run <= options.runs; run++) for (const scenario of scenarios) for (const model of options.models) jobs.push({ scenario, model, run });
	console.log(`${scenarios.length} scenarios × ${options.models.length} models × ${options.runs} runs = ${jobs.length} runs, budget $${options.budget}`);

	let worker: Worker | undefined;
	const records: RunRecord[] = [];
	let spent = 0;
	let skipped = 0;
	const cleanups = new Set<() => void>();
	let stopped = false;
	const stop = () => {
		if (stopped) return;
		stopped = true;
		// Runners are their own process groups, so an interrupted eval must end each one itself.
		for (const cleanup of cleanups) cleanup();
		worker?.stop();
		// Whatever an agent left running in a machine's folders (a server it started and detached).
		try {
			for (const pid of execSync(`lsof -t +D ${dir} 2>/dev/null || true`, { encoding: "utf8" }).split("\n").filter(Boolean)) process.kill(Number(pid), "SIGKILL");
		} catch {
			// Nothing left, or lsof isn't there.
		}
		if (!options.keep) rmSync(dir, { recursive: true, force: true });
		else console.log(`Machines kept under ${dir}`);
	};
	for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
		process.on(signal, () => {
			stop();
			process.exit(130);
		});
	}
	try {
		worker = await startWorker({ port: options.port, agents: jobs.length, dir, log: console.log });
		let next = 0;
		const work = async () => {
			while (next < jobs.length) {
				const index = next++;
				const job = jobs[index]!;
				if (spent >= options.budget) {
					skipped++;
					continue;
				}
				const modelName = `${job.model.provider}/${job.model.modelId}`;
				const result = await runScenario(worker!, worker!.agents[index]!, job.scenario, job.model, { thinkingLevel: options.thinkingLevel, keep: options.keep, started: (cleanup) => cleanups.add(cleanup) });
				const checks: RunRecord["checks"][number][] = [];
				let judgeCost = 0;
				if (result.harnessError === undefined) {
					for (const check of job.scenario.checks) {
						try {
							checks.push({ name: check.name, ...(await check.run(result.context)) });
						} catch (error) {
							checks.push({ name: check.name, pass: false, note: `the check threw: ${error instanceof Error ? error.message : String(error)}` });
						}
					}
					if (job.scenario.judge !== undefined && options.judge) {
						const verdict = await judge(keys.ANTHROPIC_API_KEY ?? "", job.scenario.judge, result.trajectory, job.scenario.turns);
						judgeCost = verdict.cost;
						checks.push({ name: verdict.declined || verdict.unclear ? NO_VERDICT : "judge", pass: verdict.pass, note: verdict.reason });
					}
				}
				result.cleanup();
				cleanups.delete(result.cleanup);
				spent += result.cost + judgeCost;
				const record: RunRecord = {
					scenario: job.scenario.id,
					title: job.scenario.title,
					tags: job.scenario.tags,
					model: modelName,
					run: job.run,
					pass: result.harnessError === undefined && checks.every((c) => c.pass),
					checks,
					errors: tallyErrors(result.trajectory),
					steps: result.trajectory.steps.length,
					toolCalls: result.trajectory.calls.length,
					tools: result.trajectory.calls.map((c) => c.name),
					cost: result.cost,
					judgeCost,
					ms: result.ms,
					...(result.harnessError !== undefined && { harnessError: result.harnessError }),
				};
				records.push(record);
				const name = `${job.scenario.id}.${job.model.modelId}.${job.run}`;
				writeFileSync(join(out, "transcripts", `${name}.md`), `# ${job.scenario.title}\n\n${modelName}, run ${job.run}: ${record.pass ? "PASS" : "FAIL"}\n\n${checks.map((c) => `- ${c.pass ? "✓" : "✗"} ${c.name}${c.note ? `: ${c.note}` : ""}`).join("\n")}\n${result.harnessError ? `\nHARNESS ERROR: ${result.harnessError}\n` : ""}\n---\n\n${renderTrajectory(result.trajectory, job.scenario.turns, 4000)}\n`);
				writeFileSync(join(out, "transcripts", `${name}.json`), JSON.stringify({ record, trajectory: result.trajectory }, null, "\t"));
				const failed = checks.filter((c) => !c.pass).map((c) => c.name);
				console.log(`${record.pass ? "PASS" : result.harnessError ? "HARNESS" : "FAIL"} ${job.scenario.id} · ${job.model.modelId} · ${record.toolCalls} calls · $${result.cost.toFixed(3)} · ${Math.round(result.ms / 1000)}s${failed.length ? ` · ✗ ${failed.join("; ")}` : ""}${result.harnessError ? ` · ${result.harnessError.slice(0, 160)}` : ""}`);
			}
		};
		await Promise.all(Array.from({ length: Math.max(1, options.parallel) }, work));
	} finally {
		stop();
	}
	const scenarioInfo = Object.fromEntries(scenarios.map((s) => [s.id, { title: s.title, why: s.why }]));
	writeFileSync(join(out, "summary.json"), JSON.stringify({ at: stamp, options: { ...options, models: options.models.map((m) => `${m.provider}/${m.modelId}`) }, spent, skipped, records }, null, "\t"));
	const text = report(records, scenarioInfo, { spent, skipped, budget: options.budget });
	writeFileSync(join(out, "report.md"), text);
	console.log(`\n${text}\nResults: ${out}`);
	if (skipped > 0) console.log(`${skipped} runs were not started: the $${options.budget} budget was spent.`);
	process.exit(records.some((r) => !r.pass) || skipped > 0 ? 1 : 0);
}

if (import.meta.main) {
	main().catch((error) => {
		console.error(error instanceof Error ? error.message : error);
		process.exit(2);
	});
}
