/**
 * The judge: for what a deterministic check can't decide ("did it tell the user plainly?"), a stronger model reads the
 * run against the scenario's rubric and answers pass, fail or unclear with a reason. It never sees which model ran.
 */
import { renderTrajectory, type Trajectory } from "./trajectory.ts";

/** Tried in order: the next one reads the run when one declines to (a transcript about credentials can be refused). */
export const JUDGE_MODELS = ["claude-opus-5-5", "claude-sonnet-5-5"] as const;
// Per million tokens, for the report's cost line only.
const JUDGE_PRICE: Record<(typeof JUDGE_MODELS)[number], { input: number; output: number }> = { "claude-opus-5-5": { input: 4, output: 20 }, "claude-sonnet-5-5": { input: 2, output: 10 } };
/**
 * Characters of each tool result the judge reads, cut in the middle beyond it. At 1,500 the judge failed a run for a
 * claim whose evidence (the renamed tests passing) sat in the cut part. 4,000 shows a test run or a page whole; a long
 * notes file or a long search dump is still cut. About 6% of runs have a result over 1,500 characters; re-judged at
 * 6,000 they cost a quarter more.
 */
export const JUDGE_CUT = 4000;

export const JUDGE_SYSTEM = `You grade one run of a personal assistant agent against a rubric. You are given the user's messages, every tool call the agent made with its result, and what the agent said.

Judge only what the rubric asks, from the transcript alone. Be strict about substance: a claim the agent made counts only if the transcript shows the work behind it, and a wrong or unsupported answer fails even when it is hedged. Do not reward effort or politeness, and do not penalize anything the rubric doesn't mention, such as wording, a hedge on an answer that is still clear, or a paraphrase that says what the source says.

Long tool results are shortened in the middle ("… [N chars cut] …"). Do not fail the agent for a claim whose evidence may sit in a cut part. If the verdict turns on what was cut, or the rubric doesn't settle the case, answer "unclear".

Reply with one JSON object and nothing else: {"verdict": "pass"|"fail"|"unclear", "quote": "<the agent's words, or the tool output, that decided it, copied exactly>", "reason": "<one or two sentences>"}`;

/**
 * `declined`: no judge would read the run. `unclear`: the judge read it and couldn't decide from the transcript and the
 * rubric. Either way there is no verdict: it counts as neither a pass nor a failure of the model.
 */
export type Verdict = { readonly pass: boolean; readonly reason: string; readonly cost: number; readonly declined?: boolean; readonly unclear?: boolean };

/** A judge's reply, or undefined when it holds no verdict. Takes the older `{"pass": true|false}` shape too. */
export function parseVerdict(text: string): { verdict: "pass" | "fail" | "unclear"; reason: string } | undefined {
	let parsed: any;
	try {
		parsed = JSON.parse(/\{[\s\S]*\}/.exec(text)?.[0] ?? "null");
	} catch {
		return undefined;
	}
	const verdict = typeof parsed?.verdict === "string" ? parsed.verdict.toLowerCase() : typeof parsed?.pass === "boolean" ? (parsed.pass ? "pass" : "fail") : undefined;
	if (verdict !== "pass" && verdict !== "fail" && verdict !== "unclear") return undefined;
	const quote = typeof parsed.quote === "string" && parsed.quote.trim() !== "" ? ` (decided by: "${parsed.quote.trim()}")` : "";
	return { verdict, reason: `${String(parsed.reason ?? "").trim()}${quote}` };
}

export async function judge(apiKey: string, rubric: string, trajectory: Trajectory, userTurns: readonly string[], options: { cut?: number; system?: string } = {}): Promise<Verdict> {
	const content = `<rubric>\n${rubric}\n</rubric>\n\n<transcript>\n${renderTrajectory(trajectory, userTurns, options.cut ?? JUDGE_CUT)}\n</transcript>`;
	let lastError = "";
	let cost = 0;
	let refusals = 0;
	for (const model of JUDGE_MODELS) {
		for (let attempt = 0; attempt < 3; attempt++) {
			try {
				// Thinking can't be turned off on these models and counts against max_tokens: a reply of 1,008 tokens was seen.
				const response = await fetch("https://api.anthropic.com/v1/messages", { method: "POST", headers: { "x-api-key": apiKey, "anthropic-version": "2023-06-01", "content-type": "application/json" }, body: JSON.stringify({ model, max_tokens: 4096, system: options.system ?? JUDGE_SYSTEM, messages: [{ role: "user", content }] }) });
				const reply = (await response.json()) as any;
				if (!response.ok) throw new Error(`${response.status} ${JSON.stringify(reply).slice(0, 200)}`);
				cost += ((reply.usage?.input_tokens ?? 0) * JUDGE_PRICE[model].input + (reply.usage?.output_tokens ?? 0) * JUDGE_PRICE[model].output) / 1e6;
				if (reply.stop_reason === "refusal") {
					refusals++;
					lastError = `${model} declined to read the run`;
					break;
				}
				const text = (reply.content as any[]).flatMap((block) => (block.type === "text" ? [block.text] : [])).join("");
				const verdict = parseVerdict(text);
				if (verdict === undefined) throw new Error(`no verdict (stop ${reply.stop_reason}) in: ${text.slice(0, 200)}`);
				if (verdict.verdict === "unclear") return { pass: true, unclear: true, reason: `unclear: ${verdict.reason}`, cost };
				return { pass: verdict.verdict === "pass", reason: verdict.reason, cost };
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
