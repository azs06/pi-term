/**
 * What an agent did in one eval run, read from the frames the Worker streams to a client (/client): every model step,
 * every tool call with its arguments and result, and every error. Pure, so the graders can be tested without a model.
 */

/** One tool call and what came back. */
export type ToolCall = {
	readonly id: string;
	readonly name: string;
	readonly args: Record<string, unknown>;
	/** The result's text, harness block included. Empty while the call never ended. */
	readonly text: string;
	readonly isError: boolean;
	/**
	 * The error is the eval's, not the agent's: the tool needs a service the local Worker doesn't have (Artifacts,
	 * Workers AI). Counted apart, and no check holds it against the model.
	 */
	readonly unavailable: boolean;
	/** `[error]` lines of the result's <harness> block: validation failures, blocked calls, thrown errors. */
	readonly errors: readonly string[];
	/** The user turn (0-based) the call was made in. */
	readonly turn: number;
	/** The model step that made it: calls of one step ran in parallel. */
	readonly step: number;
	readonly ms?: number;
};

/** One model reply: a step of the run. */
export type ModelStep = {
	readonly index: number;
	readonly turn: number;
	readonly provider: string;
	readonly model: string;
	readonly text: string;
	readonly toolCalls: number;
	readonly stopReason: string;
	/** Set when the provider call failed (stopReason "error"). */
	readonly errorMessage?: string;
	readonly cost: number;
	/** Another model answered for the one asked. */
	readonly fallback?: { readonly requested: string; readonly reasons: readonly string[] };
};

export type TurnOutcome = {
	readonly text: string;
	/** `done`, `unanswered`, or `timeout` (the harness gave up and aborted). */
	readonly status: string;
	readonly reason?: string;
	readonly detail?: string;
	/** The agent's last words of the turn. */
	readonly answer: string;
	readonly ms: number;
};

export type Approval = { readonly title: string; readonly detail: string; readonly decision: "approve" | "deny" };

export type Trajectory = {
	readonly steps: readonly ModelStep[];
	readonly calls: readonly ToolCall[];
	readonly turns: readonly TurnOutcome[];
	readonly retries: readonly { readonly attempt: number; readonly error: string }[];
	readonly taskFailures: readonly string[];
	readonly approvals: readonly Approval[];
};

/** A frame of the /client stream, as logged: loosely typed, since the harness only reads a few fields. */
export type Frame = { readonly type: string; readonly [key: string]: unknown };
type StreamEvent = { readonly type: string; readonly [key: string]: any };

function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map((part) => (part?.type === "text" ? String(part.text ?? "") : part?.type === "image" ? "[image]" : ""))
		.filter(Boolean)
		.join("\n");
}

/** The `[error]` lines of a tool result's <harness> block (a line runs to the next `[level]` or the block's end). */
export function harnessErrors(text: string): string[] {
	const block = /<harness>\n?([\s\S]*?)\n?<\/harness>/.exec(text)?.[1];
	if (block === undefined) return [];
	return block
		.split(/\n(?=\[(?:error|warn|info)\])/)
		.filter((line) => line.startsWith("[error]"))
		.map((line) => line.slice("[error]".length).trim());
}

/** A tool failed because the local Worker lacks the service behind it (miniflare's message for a remote-only binding, and its Browser Run stand-in's). */
export const unavailableHere = (text: string): boolean => /Binding \w+ needs to be run remotely|The RPC receiver does not implement the method/.test(text);

/**
 * Builds the trajectory as events arrive. `turn` is set by the driver before each user message; approvals are added
 * by the driver as it answers them.
 */
export class TrajectoryBuilder {
	private readonly steps: ModelStep[] = [];
	private readonly calls = new Map<string, ToolCall & { startedAt?: number }>();
	private readonly order: string[] = [];
	private readonly retries: { attempt: number; error: string }[] = [];
	private readonly taskFailures: string[] = [];
	readonly turns: TurnOutcome[] = [];
	readonly approvals: Approval[] = [];
	turn = 0;

	/** The text of the last model step that said something, in the current turn. */
	lastText(): string {
		for (let i = this.steps.length - 1; i >= 0; i--) {
			const step = this.steps[i]!;
			if (step.turn !== this.turn) break;
			if (step.text.trim() !== "") return step.text;
		}
		return "";
	}

	add(event: StreamEvent, now = Date.now()): void {
		if (event.type === "message_end") {
			const message = event.entry?.model?.[0];
			if (message?.role !== "assistant") return;
			const content: any[] = Array.isArray(message.content) ? message.content : [];
			const toolCalls = content.filter((part) => part?.type === "toolCall");
			const index = this.steps.length;
			this.steps.push({
				index,
				turn: this.turn,
				provider: String(message.provider ?? ""),
				model: String(message.model ?? ""),
				text: textOf(content),
				toolCalls: toolCalls.length,
				stopReason: String(message.stopReason ?? ""),
				...(typeof message.errorMessage === "string" && { errorMessage: message.errorMessage }),
				cost: Number(message.usage?.cost?.total ?? 0),
				...(message.fallback && { fallback: { requested: String(message.fallback.requested ?? ""), reasons: message.fallback.reasons ?? [] } }),
			});
			// A call's step is known once its message ends, which may be after the tool started.
			for (const call of toolCalls) {
				const known = this.calls.get(String(call.id));
				if (known !== undefined) this.calls.set(known.id, { ...known, step: index });
				else this.start(String(call.id), String(call.name), call.arguments ?? {}, index, undefined);
			}
			return;
		}
		if (event.type === "tool_execution_start") {
			const id = String(event.toolCallId);
			const known = this.calls.get(id);
			if (known !== undefined) this.calls.set(id, { ...known, startedAt: now });
			else this.start(id, String(event.toolName), event.args ?? {}, this.steps.length, now);
			return;
		}
		if (event.type === "tool_execution_end") {
			const id = String(event.toolCallId);
			const known = this.calls.get(id) ?? this.start(id, String(event.toolName), {}, this.steps.length, undefined);
			const result = event.entry?.model?.[0];
			// No entry: the tool's task faulted, and task_failed says why.
			const text = result === undefined ? "" : textOf(result.content);
			this.calls.set(id, {
				...known,
				text,
				isError: result === undefined ? true : result.isError === true,
				unavailable: unavailableHere(text),
				errors: harnessErrors(text),
				...(known.startedAt !== undefined && { ms: now - known.startedAt }),
			});
			return;
		}
		if (event.type === "auto_retry_start") this.retries.push({ attempt: Number(event.attempt ?? 0), error: String(event.errorMessage ?? "") });
		else if (event.type === "task_failed") this.taskFailures.push(`${event.kind ?? "task"}: ${event.message ?? ""}`);
	}

	private start(id: string, name: string, args: Record<string, unknown>, step: number, startedAt: number | undefined): ToolCall & { startedAt?: number } {
		const call = { id, name, args, text: "", isError: false, unavailable: false, errors: [], turn: this.turn, step, ...(startedAt !== undefined && { startedAt }) };
		this.calls.set(id, call);
		this.order.push(id);
		return call;
	}

	build(): Trajectory {
		return {
			steps: this.steps,
			calls: this.order.map((id) => {
				const { startedAt: _startedAt, ...call } = this.calls.get(id)!;
				return call;
			}),
			turns: this.turns,
			retries: this.retries,
			taskFailures: this.taskFailures,
			approvals: this.approvals,
		};
	}
}

/**
 * The models that answered in a run, as `provider/modelId`, in order of first use. A step another model answered for
 * the one asked (a fallback) names that model; a step that names none (a failed call) adds nothing.
 */
export function modelsOf(trajectory: Trajectory): string[] {
	return [...new Set(trajectory.steps.filter((step) => step.provider !== "" && step.model !== "").map((step) => `${step.provider}/${step.model}`))];
}

/** Every error of a run, by kind: what the eval reports whether or not a scenario's checks passed. */
export type ErrorTally = {
	/** Provider calls that failed (each retry counts). */
	readonly providerErrors: number;
	/** Turns that ended without an answer, or timed out. */
	readonly unanswered: number;
	/** Tool calls refused for their arguments. */
	readonly invalidArgs: number;
	/** Calls to a tool the agent doesn't have. */
	readonly unknownTool: number;
	/** Other tool results marked as errors (a failed command, a missing file, a thrown tool). */
	readonly toolErrors: number;
	/** Tools that failed only because the local Worker lacks their service. */
	readonly unavailable: number;
	readonly fallbacks: number;
};

export function tallyErrors(trajectory: Trajectory): ErrorTally {
	let invalidArgs = 0;
	let unknownTool = 0;
	let toolErrors = 0;
	let unavailable = 0;
	for (const call of trajectory.calls) {
		if (call.unavailable) unavailable++;
		if (!call.isError || call.unavailable) continue;
		if (call.errors.some((line) => line.startsWith("Validation failed for tool"))) invalidArgs++;
		else if (call.errors.some((line) => /^Tool \S+ is not available/.test(line))) unknownTool++;
		else toolErrors++;
	}
	return {
		providerErrors: trajectory.steps.filter((step) => step.stopReason === "error").length,
		unanswered: trajectory.turns.filter((turn) => turn.status !== "done").length,
		invalidArgs,
		unknownTool,
		toolErrors,
		unavailable,
		fallbacks: trajectory.steps.filter((step) => step.fallback !== undefined).length,
	};
}

/** A readable transcript of a run, for the judge and for triage. Long tool output is cut in the middle. */
export function renderTrajectory(trajectory: Trajectory, userTurns: readonly string[], maxResult = 1500): string {
	const cut = (text: string) => (text.length <= maxResult ? text : `${text.slice(0, maxResult * 0.6)}\n… [${text.length - maxResult} chars cut] …\n${text.slice(-maxResult * 0.4)}`);
	const lines: string[] = [];
	for (let turn = 0; turn < userTurns.length; turn++) {
		lines.push(`## USER (turn ${turn + 1})\n${userTurns[turn]}`);
		for (const step of trajectory.steps.filter((s) => s.turn === turn)) {
			if (step.stopReason === "error") lines.push(`## MODEL ERROR\n${step.errorMessage ?? "(no message)"}`);
			if (step.text.trim() !== "") lines.push(`## AGENT\n${step.text}`);
			for (const call of trajectory.calls.filter((c) => c.step === step.index)) {
				lines.push(`## TOOL CALL ${call.name}\n${JSON.stringify(call.args)}`);
				lines.push(`## TOOL RESULT${call.isError ? " (error)" : ""}\n${cut(call.text)}`);
			}
		}
		const outcome = trajectory.turns[turn];
		if (outcome !== undefined && outcome.status !== "done") lines.push(`## TURN ENDED WITHOUT AN ANSWER: ${outcome.status} ${outcome.reason ?? ""} ${outcome.detail ?? ""}`);
	}
	return lines.join("\n\n");
}
