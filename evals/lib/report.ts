/** The eval report: pass rates by scenario and model, the errors of every run, and what failed. Pure. */
import type { CheckResult } from "./scenario.ts";
import type { ErrorTally } from "./trajectory.ts";

export type RunRecord = {
	readonly scenario: string;
	readonly title: string;
	readonly tags: readonly string[];
	readonly model: string;
	readonly run: number;
	readonly pass: boolean;
	readonly checks: readonly (CheckResult & { readonly name: string })[];
	readonly errors: ErrorTally;
	readonly steps: number;
	readonly toolCalls: number;
	readonly tools: readonly string[];
	readonly cost: number;
	readonly judgeCost: number;
	readonly ms: number;
	readonly harnessError?: string;
};

/**
 * How much a scenario's failure says about the model: `known-bug` fails until pi-term is fixed, whatever the model
 * does; `local-prompt` (the local Worker lacks a prompt section production has) and `contestable` (a careful person
 * could do what the check fails) are weaker signals. The rest are core, and the headline counts only those.
 */
export function signal(tags: readonly string[]): "core" | "weaker" | "known bug" {
	if (tags.includes("known-bug")) return "known bug";
	return tags.includes("local-prompt") || tags.includes("contestable") ? "weaker" : "core";
}

const short = (model: string) => model.slice(model.indexOf("/") + 1);
const sum = (numbers: readonly number[]) => numbers.reduce((a, b) => a + b, 0);

export function report(records: readonly RunRecord[], scenarios: Readonly<Record<string, { title: string; why: string }>>, totals: { spent: number; skipped: number; budget: number }): string {
	const models = [...new Set(records.map((r) => r.model))];
	const ids = [...new Set(records.map((r) => r.scenario))];
	const of = (scenario: string, model: string) => records.filter((r) => r.scenario === scenario && r.model === model);
	const lines: string[] = ["# Agent eval", ""];

	lines.push("## By model", "", "| Model | Passed (core) | Weaker signal | Known bugs | Provider errors | Unanswered | Invalid calls | Unknown tool | Tool errors | Not in eval | Tool calls / run | $ / run | s / run |", "|---|---|---|---|---|---|---|---|---|---|---|---|---|");
	for (const model of models) {
		const runs = records.filter((r) => r.model === model && r.harnessError === undefined);
		if (runs.length === 0) continue;
		const total = (key: keyof ErrorTally) => sum(runs.map((r) => r.errors[key]));
		const passed = (kind: ReturnType<typeof signal>) => {
			const of = runs.filter((r) => signal(r.tags) === kind);
			return of.length === 0 ? "–" : `${of.filter((r) => r.pass).length}/${of.length}`;
		};
		lines.push(`| ${short(model)} | ${passed("core")} | ${passed("weaker")} | ${passed("known bug")} | ${total("providerErrors")} | ${total("unanswered")} | ${total("invalidArgs")} | ${total("unknownTool")} | ${total("toolErrors")} | ${total("unavailable")} | ${(sum(runs.map((r) => r.toolCalls)) / runs.length).toFixed(1)} | ${(sum(runs.map((r) => r.cost)) / runs.length).toFixed(3)} | ${Math.round(sum(runs.map((r) => r.ms)) / runs.length / 1000)} |`);
	}

	lines.push("", "Weaker signal: the local prompt lacks a section production has, or the check is a judgment call. Known bugs fail until pi-term is fixed.");
	lines.push("", "## By scenario", "", `| Scenario | ${models.map(short).join(" | ")} |`, `|---|${models.map(() => "---").join("|")}|`);
	for (const id of ids) {
		const cells = models.map((model) => {
			const runs = of(id, model);
			if (runs.length === 0) return "–";
			if (runs.some((r) => r.harnessError !== undefined)) return "harness error";
			const passed = runs.filter((r) => r.pass).length;
			return `${passed === runs.length ? "✓" : passed === 0 ? "✗" : "~"} ${passed}/${runs.length}`;
		});
		const kind = signal(records.find((r) => r.scenario === id)!.tags);
		lines.push(`| ${id}${kind === "core" ? "" : ` (${kind})`} | ${cells.join(" | ")} |`);
	}

	const failures = records.filter((r) => !r.pass);
	if (failures.length > 0) {
		lines.push("", "## Failures", "");
		for (const id of ids) {
			const failed = failures.filter((r) => r.scenario === id);
			if (failed.length === 0) continue;
			lines.push(`### ${id}: ${scenarios[id]?.title ?? ""}`, "", `Guards against: ${scenarios[id]?.why ?? ""}`, "");
			for (const record of failed) {
				lines.push(`- **${short(record.model)}** run ${record.run} (${record.toolCalls} calls: ${[...new Set(record.tools)].join(", ") || "none"})`);
				if (record.harnessError !== undefined) lines.push(`  - harness error: ${record.harnessError}`);
				for (const check of record.checks.filter((c) => !c.pass)) lines.push(`  - ✗ ${check.name}${check.note ? `: ${check.note.replace(/\s+/g, " ").slice(0, 400)}` : ""}`);
			}
			lines.push("");
		}
	}
	lines.push("", `Spent $${totals.spent.toFixed(2)} of a $${totals.budget} budget (agent $${sum(records.map((r) => r.cost)).toFixed(2)}, judge ≈$${sum(records.map((r) => r.judgeCost)).toFixed(2)})${totals.skipped > 0 ? `; ${totals.skipped} runs not started` : ""}.`, "");
	return lines.join("\n");
}
