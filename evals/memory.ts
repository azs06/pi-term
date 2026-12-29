#!/usr/bin/env node
/**
 * npm run eval:memory: how well, how fast and at what price models write memory's summary lines (docs/compactor-eval.md).
 *
 *   npm run eval:memory                            Mistral 5 Flash and Gemini Helium
 *   npm run eval:memory -- --models mistral,go     some of MODELS below; any of them with ":low" (or another level)
 *   npm run eval:memory -- --runs 3                each sample 3 times per model
 *   npm run eval:memory -- --budget 1              stop once this many dollars are spent (default 1)
 *
 * It runs production's request and loop (src/memory/summarize.ts) on made-up stretches (memory-samples.ts). Fixed checks
 * decide what a line lost and what it made up; blind.md in evals/results/memory-<time>/ has every line under a letter,
 * for a judge to read, and key.json says whose each is.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ThinkingLevel } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { deepseekProvider } from "@earendil-works/pi-ai/providers/deepseek";
import { claudeProvider } from "../src/claude-models.ts";
import { googleWithHelium, withFlashPrice } from "../src/gemini-models.ts";
import { compactRequest } from "../src/memory/prompts.ts";
import { type CompactorFallback, LINE, summarize } from "../src/memory/summarize.ts";
import { bytes } from "../src/memory/view.ts";
import { mistralWithV5 } from "../src/mistral-models.ts";
import { opencodeGoClientProvider } from "../src/opencode-go-models.ts";
import { devVars, ROOT } from "./lib/harness.ts";
import { CHATS, type MemorySample, SAMPLES } from "./memory-samples.ts";

/** As production asks each (src/agent-do.ts compactorFallbacks). */
const MODELS: Record<string, CompactorFallback & { readonly key: string }> = {
	mistral: { provider: "mistral", modelId: "mistral-5-flash", reasoning: "low", key: "MISTRAL_API_KEY" },
	helium: { provider: "google", modelId: "gemini-helium", reasoning: "low", key: "GEMINI_API_KEY" },
	"gemini-flash": { provider: "google", modelId: "gemini-3.8-flash", reasoning: "low", key: "GEMINI_API_KEY" },
	go: { provider: "opencode-go", modelId: "deepseek-v4.1-flash", sessionId: "pi-term-memory-eval", key: "OPENCODE_API_KEY" },
	/** Not in pi-ai's catalog (goVariants): its price here is the plain one's. */
	"go-fast": { provider: "opencode-go", modelId: "deepseek-v4.1-flash-fast", sessionId: "pi-term-memory-eval", key: "OPENCODE_API_KEY" },
	/** The plain one asked not to think, which the catalog says it can't do. */
	"go-off": { provider: "go-off", modelId: "deepseek-v4.1-flash", sessionId: "pi-term-memory-eval", key: "OPENCODE_API_KEY" },
	deepseek: { provider: "deepseek", modelId: "deepseek-flash", key: "DEEPSEEK_API_KEY" },
	haiku: { provider: "anthropic", modelId: "claude-haiku-5-5", reasoning: "medium", key: "ANTHROPIC_API_KEY" },
};
const PARALLEL = 3;

/** OpenCode Go with the fast Flash, and again as "go-off", whose Flash is sent thinking disabled. */
function goVariants() {
	const go = opencodeGoClientProvider();
	const flash = go.getModels().find((each) => each.id === "deepseek-v4.1-flash")!;
	const off = { ...flash, provider: "go-off", thinkingLevelMap: { ...flash.thinkingLevelMap, off: undefined } };
	return [
		{ ...go, getModels: () => [...go.getModels(), { ...flash, id: "deepseek-v4.1-flash-fast" }] },
		{ ...go, id: "go-off", getModels: () => [off] },
	];
}

export type Line = { readonly sample: string; readonly run: number; readonly model: string; readonly text: string; readonly error?: string; readonly ms: number; readonly cost: number; readonly calls: number };

/** What a line lost, and what it says that its stretch doesn't. */
export function check(sample: Pick<MemorySample, "keep" | "never">, text: string): { lost: string[]; invented: string[] } {
	return { lost: sample.keep.filter((each) => !each.test(text)).map(String), invented: sample.never.filter((each) => each.test(text)).map(String) };
}

const percentile = (values: readonly number[], p: number) => [...values].sort((a, b) => a - b)[Math.min(values.length - 1, Math.floor(values.length * p))] ?? 0;

export function table(lines: readonly Line[], samples: readonly MemorySample[]): string {
	const rows = [...new Set(lines.map((line) => line.model))].map((model) => {
		const mine = lines.filter((line) => line.model === model);
		const done = mine.filter((line) => line.error === undefined);
		const checked = done.map((line) => ({ line, sample: samples.find((each) => each.id === line.sample)! })).map(({ line, sample }) => ({ ...check(sample, line.text), wanted: sample.keep.length }));
		const wanted = checked.reduce((sum, each) => sum + each.wanted, 0);
		const lost = checked.reduce((sum, each) => sum + each.lost.length, 0);
		const seconds = done.map((line) => line.ms / 1000);
		return `| ${model} | ${checked.filter((each) => each.invented.length > 0).length} of ${done.length} | ${wanted === 0 ? "-" : `${Math.round((1 - lost / wanted) * 100)}%`} | ${done.filter((line) => bytes(line.text) > LINE.node).length} | ${percentile(seconds, 0.5).toFixed(1)} s | ${percentile(seconds, 0.9).toFixed(1)} s | $${(done.reduce((sum, line) => sum + line.cost, 0) / Math.max(1, done.length)).toFixed(5)} | ${mine.length - done.length} |`;
	});
	return ["| Model | Lines flagged by a fixed check | Facts kept | Over 512 bytes | Median | 9 in 10 within | $ per line | Errors |", "|---|---|---|---|---|---|---|---|", ...rows].join("\n");
}

async function main(argv: readonly string[]): Promise<void> {
	const flag = (name: string, fallback: string) => (argv.includes(`--${name}`) ? (argv[argv.indexOf(`--${name}`) + 1] ?? fallback) : fallback);
	const [runs, budget] = [Number(flag("runs", "1")), Number(flag("budget", "1"))];
	if (!Number.isInteger(runs) || runs < 1 || !(budget > 0)) throw new Error("--runs takes a whole number, --budget dollars");
	const vars = devVars();
	const chosen = flag("models", "mistral,helium").split(",").map((name) => {
		const [id = "", level] = name.split(":");
		const model = MODELS[id];
		if (model === undefined) throw new Error(`unknown model ${id}: use ${Object.keys(MODELS).join(", ")}`);
		return { name, ...model, ...(level !== undefined && { reasoning: level === "off" ? undefined : (level as ThinkingLevel) }) };
	});
	const missing = [...new Set(chosen.map((each) => each.key).filter((key) => !vars[key]?.trim()))];
	if (missing.length > 0) throw new Error(`add ${missing.join(" and ")} to .dev.vars`);
	const models = createModels({ authContext: { env: async (name) => vars[name], fileExists: async () => false } });
	for (const provider of [deepseekProvider(), claudeProvider(), withFlashPrice(googleWithHelium()), mistralWithV5(), ...goVariants()]) models.setProvider(provider);

	let spent = 0;
	const lines: Line[] = [];
	// Each model has its own queue, so a slow one doesn't slow the others' times.
	await Promise.all(
		chosen.map(async (compactor) => {
			const jobs = Array.from({ length: runs }, (_, run) => SAMPLES.map((sample) => ({ sample, run }))).flat();
			const worker = async () => {
				for (let job = jobs.shift(); job !== undefined && spent < budget; job = jobs.shift()) {
					const { sample, run } = job;
					const started = Date.now();
					let [cost, calls, text, error] = [0, 0, "", undefined as string | undefined];
					try {
						text = await summarize(models, compactor, compactRequest(sample.stretch, CHATS[sample.chat], LINE.node), LINE, (reply) => {
							cost += reply.usage.cost.total;
							calls++;
						});
					} catch (caught) {
						error = caught instanceof Error ? caught.message : String(caught);
					}
					spent += cost;
					lines.push({ sample: sample.id, run, model: compactor.name, text, ...(error !== undefined && { error }), ms: Date.now() - started, cost, calls });
				}
			};
			await Promise.all(Array.from({ length: PARALLEL }, worker));
		}),
	);
	if (spent >= budget) console.log(`stopped at the budget of $${budget}: not every line was written`);

	const out = join(ROOT, "evals", "results", `memory-${new Date().toISOString().replace(/[:.]/g, "-")}`);
	mkdirSync(out, { recursive: true });
	const key: Record<string, string> = {};
	const blind = SAMPLES.map((sample) => {
		const written = lines.filter((line) => line.sample === sample.id && line.error === undefined).map((line) => ({ line, at: Math.random() })).sort((a, b) => a.at - b.at);
		const shown = written.map(({ line }, i) => {
			const id = `${sample.id}/${String.fromCharCode(65 + i)}`;
			key[id] = `${line.model}#${line.run}`;
			return `### ${id}\n${line.text}`;
		});
		return `## ${sample.id}\n\n<context>\n${CHATS[sample.chat]}\n</context>\n\n<stretch>\n${typeof sample.stretch === "string" ? sample.stretch : sample.stretch.join("\n")}\n</stretch>\n\n${shown.join("\n\n")}`;
	});
	const flagged = lines.flatMap((line) => {
		if (line.error !== undefined) return [`- ${line.model} ${line.sample}: ERROR ${line.error.slice(0, 200)}`];
		const { lost, invented } = check(SAMPLES.find((each) => each.id === line.sample)!, line.text);
		return lost.length + invented.length === 0 ? [] : [`- ${line.model} ${line.sample}:${invented.length > 0 ? ` flagged ${invented.join(" ")}` : ""}${lost.length > 0 ? ` lost ${lost.join(" ")}` : ""}\n  ${line.text}`];
	});
	const report = `${table(lines, SAMPLES)}\n\n${flagged.join("\n")}\n`;
	writeFileSync(join(out, "lines.json"), JSON.stringify(lines, null, "\t"));
	writeFileSync(join(out, "blind.md"), `${blind.join("\n\n")}\n`);
	writeFileSync(join(out, "key.json"), JSON.stringify(key, null, "\t"));
	writeFileSync(join(out, "report.md"), report);
	console.log(`${report}\n$${spent.toFixed(3)} spent · ${out}`);
}

if (import.meta.main) await main(process.argv.slice(2));
