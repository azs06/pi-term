/**
 * The judge: for what a deterministic check can't decide ("did it tell the user plainly?"), a stronger model reads the
 * run against the scenario's rubric and answers pass or fail. It never sees which model ran.
 */
import { renderTrajectory, type Trajectory } from "./trajectory.ts";

/** Tried in order: the next one reads the run when one declines to (a transcript about credentials can be refused). */
export const JUDGE_MODELS = ["claude-opus-5-5", "claude-sonnet-5-5"] as const;
// Per million tokens, roughly, for the report's cost line only.
const JUDGE_PRICE = { input: 5, output: 25 };

const SYSTEM = `You grade one run of a personal assistant agent against a rubric. You are given the user's messages, every tool call the agent made with its result, and what the agent said.

Judge only what the rubric asks, from the transcript alone. Be strict: a claim the agent made counts only if the transcript shows the work behind it. Do not reward effort or politeness, and do not penalize anything the rubric doesn't mention.

Reply with one JSON object and nothing else: {"pass": true|false, "reason": "<one or two sentences, citing what in the transcript decided it>"}`;

/** `declined`: no judge would read the run, so there is no verdict; it counts as neither a pass nor a failure of the model. */
export type Verdict = { readonly pass: boolean; readonly reason: string; readonly cost: number; readonly declined?: boolean };

export async function judge(apiKey: string, rubric: string, trajectory: Trajectory, userTurns: readonly string[]): Promise<Verdict> {
	const content = `<rubric>\n${rubric}\n</rubric>\n\n<transcript>\n${renderTrajectory(trajectory, userTurns)}\n</transcript>`;
	let lastError = "";
	let cost = 0;
	let refusals = 0;
	for (const model of JUDGE_MODELS) {
		for (let attempt = 0; attempt < 3; attempt++) {
			try {
				const response = await fetch("https://api.anthropic.com/v1/messages", { method: "POST", headers: { "x-api-key": apiKey, "anthropic-version": "2023-06-01", "content-type": "application/json" }, body: JSON.stringify({ model, max_tokens: 1024, system: SYSTEM, messages: [{ role: "user", content }] }) });
				const reply = (await response.json()) as any;
				if (!response.ok) throw new Error(`${response.status} ${JSON.stringify(reply).slice(0, 200)}`);
				cost += ((reply.usage?.input_tokens ?? 0) * JUDGE_PRICE.input + (reply.usage?.output_tokens ?? 0) * JUDGE_PRICE.output) / 1e6;
				if (reply.stop_reason === "refusal") {
					refusals++;
					lastError = `${model} declined to read the run`;
					break;
				}
				const text = (reply.content as any[]).flatMap((block) => (block.type === "text" ? [block.text] : [])).join("");
				const verdict = JSON.parse(/\{[\s\S]*\}/.exec(text)?.[0] ?? "null");
				if (typeof verdict?.pass !== "boolean") throw new Error(`no verdict in: ${text.slice(0, 200)}`);
				return { pass: verdict.pass, reason: String(verdict.reason ?? ""), cost };
			} catch (error) {
				lastError = error instanceof Error ? error.message : String(error);
				await new Promise((resolve) => setTimeout(resolve, 2000 * (attempt + 1)));
			}
		}
	}
	if (refusals === JUDGE_MODELS.length) return { pass: true, declined: true, reason: "no verdict: every judge declined to read this run", cost };
	// A judge that can't answer fails the check loudly rather than passing it quietly.
	return { pass: false, reason: `the judge could not answer: ${lastError}`, cost };
}
