#!/usr/bin/env node
/**
 * Re-judges the stored runs of a results folder with the judge as it is now, and prints how many verdicts flip.
 *
 *   node evals/judge-check.ts evals/results/<dir>                 every judged run (about $0.015 a run with Opus)
 *   node evals/judge-check.ts evals/results/<dir> --limit 40      the first 40, spread over scenarios and models
 *   node evals/judge-check.ts evals/results/<dir> --budget 1      stop once $1 is spent (default 2)
 *
 * The same prompt on the same transcript should give the same verdict: flips are the judge's noise, plus whatever
 * changed in the judge or the rubrics since the folder was run. Rubrics that depend on today's date are built for the
 * day the folder was run. A run graded by a check its scenario no longer has is skipped (the scenario changed since);
 * a check added since is fine.
 * Verdicts go to judge-check.jsonl in the folder.
 */
import { appendFileSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const args = process.argv.slice(2);
const dir = resolve(args.find((a) => !a.startsWith("--")) ?? "");
const flag = (name: string, fallback: number) => {
	const i = args.indexOf(`--${name}`);
	return i >= 0 ? Number(args[i + 1]) : fallback;
};
const limit = flag("limit", Number.POSITIVE_INFINITY);
const budget = flag("budget", 2);
const parallel = flag("parallel", 4);

// The scenarios build date-relative rubrics ("today is …") when they load: load them as of the folder's run.
const summary = JSON.parse(readFileSync(join(dir, "summary.json"), "utf8"));
const at = Date.parse(String(summary.at).replace(/T(\d\d)-(\d\d)-(\d\d)$/, "T$1:$2:$3Z"));
if (Number.isNaN(at)) throw new Error(`can't read the run's time from summary.json (${summary.at})`);
const RealDate = Date;
globalThis.Date = class extends RealDate {
	constructor(...a: any[]) {
		if (a.length === 0) super(at);
		else super(...(a as [any]));
	}
	static override now() {
		return at;
	}
} as DateConstructor;
const { loadScenarios } = await import("./run.ts");
const { judge } = await import("./lib/judge.ts");
const { devVars } = await import("./lib/harness.ts");
const scenarios = new Map((await loadScenarios()).map((s) => [s.id, s]));
const apiKey = devVars().ANTHROPIC_API_KEY ?? "";

type Job = { file: string; scenario: string; model: string; stored: boolean; storedNote: string };
const all: Job[] = [];
let skipped = 0;
for (const file of readdirSync(join(dir, "transcripts")).filter((f) => f.endsWith(".json")).sort()) {
	const { record } = JSON.parse(readFileSync(join(dir, "transcripts", file), "utf8"));
	const stored = record.checks.find((c: any) => c.name === "judge");
	const scenario = scenarios.get(record.scenario);
	if (stored === undefined || scenario?.judge === undefined || String(stored.note).startsWith("the judge could not answer")) continue;
	const current = new Set(scenario.checks.map((c) => c.name));
	if (record.checks.some((c: any) => !c.name.startsWith("judge") && !current.has(c.name))) {
		skipped++;
		continue;
	}
	all.push({ file, scenario: record.scenario, model: record.model, stored: stored.pass, storedNote: stored.note ?? "" });
}
// Round-robin over scenario × model, so a --limit still covers them all.
const groups = new Map<string, Job[]>();
for (const job of all) groups.set(`${job.scenario} ${job.model}`, [...(groups.get(`${job.scenario} ${job.model}`) ?? []), job]);
const jobs: Job[] = [];
for (let i = 0; jobs.length < Math.min(limit, all.length); i++) for (const list of groups.values()) if (list[i] && jobs.length < limit) jobs.push(list[i]!);
console.log(`${jobs.length} of ${all.length} judged runs to re-judge${skipped ? ` (${skipped} skipped: their scenario's checks changed)` : ""}, budget $${budget}`);

let spent = 0;
let next = 0;
const results: (Job & { now: "pass" | "fail" | "none"; note: string })[] = [];
await Promise.all(
	Array.from({ length: parallel }, async () => {
		while (next < jobs.length && spent < budget) {
			const job = jobs[next++]!;
			const { trajectory } = JSON.parse(readFileSync(join(dir, "transcripts", job.file), "utf8"));
			const scenario = scenarios.get(job.scenario)!;
			const verdict = await judge(apiKey, scenario.judge!, trajectory, scenario.turns);
			spent += verdict.cost;
			const now = verdict.declined || verdict.unclear || verdict.reason.startsWith("the judge could not answer") ? "none" : verdict.pass ? "pass" : "fail";
			results.push({ ...job, now, note: verdict.reason });
			appendFileSync(join(dir, "judge-check.jsonl"), `${JSON.stringify({ at: new RealDate().toISOString(), file: job.file, stored: job.stored, now, reason: verdict.reason, cost: verdict.cost })}\n`);
			if (now !== "none" && (now === "pass") !== job.stored) console.log(`FLIP ${job.file}: ${job.stored ? "pass" : "fail"} → ${now}\n  was: ${job.storedNote.slice(0, 300)}\n  now: ${verdict.reason.slice(0, 300)}`);
		}
	}),
);

const decided = results.filter((r) => r.now !== "none");
const flips = decided.filter((r) => (r.now === "pass") !== r.stored);
const pct = (a: number, b: number) => (b === 0 ? "–" : `${((100 * a) / b).toFixed(1)}%`);
console.log(`\n${flips.length} of ${decided.length} verdicts flipped (${pct(flips.length, decided.length)}); ${results.length - decided.length} without a verdict (declined or unclear).`);
console.log(`  pass → fail ${flips.filter((r) => r.stored).length}, fail → pass ${flips.filter((r) => !r.stored).length}`);
const byScenario = new Map<string, { n: number; flips: number }>();
for (const r of decided) {
	const s = byScenario.get(r.scenario) ?? { n: 0, flips: 0 };
	s.n++;
	if ((r.now === "pass") !== r.stored) s.flips++;
	byScenario.set(r.scenario, s);
}
for (const [id, s] of [...byScenario].sort((a, b) => b[1].flips - a[1].flips)) if (s.flips > 0) console.log(`  ${id}: ${s.flips}/${s.n}`);
console.log(`Spent $${spent.toFixed(2)}${next < jobs.length ? `; stopped at the $${budget} budget with ${jobs.length - next} runs left` : ""}.`);
