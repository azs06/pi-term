import { AssistantEntry, ToolResultEntry, GenerationTask, LiveDoc, ToolTask, ROOT_CONVERSATION_ID as MAIN } from "@earendil-works/pi-durable";
import { endRun, cutOffTooOften } from "../../node_modules/@earendil-works/pi-durable/dist/harness/live.js";
import { withdrawQueuedInputs } from "../../node_modules/@earendil-works/pi-durable/dist/harness/inbox.js";
import { appendToolResult, harnessError } from "../../node_modules/@earendil-works/pi-durable/dist/harness/tool.js";
import type { AgentRuntime } from "./client.ts";
import { persistAttempt } from "./leases.ts";
import { ATTEMPT_HEADER, EXPIRES_HEADER, frame, frames, MAX_FRAME, MEDIA, MODEL, SCHEDULE_PATH, toolBatch, type Boundary, type Instruction } from "./protocol.ts";

type Tools = typeof GenerationTask.definition.phases.tools;

async function requestSchedule(server: AgentRuntime, durable: DurableObjectStorage, boundary: Boundary, parent: AbortSignal): Promise<Instruction> {
	const url = new URL(server.origin);
	if (url.protocol !== "https:" || url.origin !== server.origin || server.token.length < 32) throw new Error("Invalid runtime configuration");
	const signal = AbortSignal.any([parent, AbortSignal.timeout(30_000)]);
	const attempt = { id: crypto.randomUUID(), expires: Date.now() + 30_000 };
	const lease = await persistAttempt(durable, {
		task: boundary.generation, phase: "schedule", attempt: boundary.settled.length, cutoff: boundary.assistant,
	})(attempt, signal);
	try {
		const response = await (server.fetch ?? fetch)(url.origin + SCHEDULE_PATH, {
			method: "POST", redirect: "manual", signal, body: frame(boundary),
			headers: { authorization: "Bearer " + server.token, "content-type": MEDIA,
				[ATTEMPT_HEADER]: attempt.id, [EXPIRES_HEADER]: String(attempt.expires) },
		});
		if (response.status !== 200 || response.headers.get("content-type") !== MEDIA || !response.body) {
			await response.body?.cancel();
			throw new Error("Schedule refused");
		}
		const input = frames(response.body, MAX_FRAME);
		const { value } = await input.next();
		const next = boundary.calls[boundary.settled.length];
		if (!(await input.next()).done || !lease.current() || Date.now() >= attempt.expires || value?.attempt !== attempt.id ||
			(next === undefined ? value.type !== "finish" : value.type !== "dispatch" || value.call !== next)) throw new Error("Invalid schedule");
		signal.throwIfAborted();
		return value;
	} finally {
		lease.close();
	}
}

/** The tools checkpoint survives eviction. Node can only release its next call or the final
 * post-tool boundary. The pinned harness still owns the atomic transition and all approvals. */
export function scheduledTools(server: AgentRuntime, durable: DurableObjectStorage, writes: ReadonlySet<string>): Tools {
	const local = GenerationTask.definition.phases.tools;
	return async (task, runtime, context) => {
		if (runtime.conversationId !== MAIN || cutOffTooOften(task, runtime)) return local(task, runtime, context);
		const { assistant, tools, pending } = task.state.checkpoint;
		const entry = await runtime.entry(AssistantEntry, assistant, context);
		const message = entry?.model?.[0];
		if (message?.role !== "assistant") throw new Error("Missing scheduling proposal");
		if (message.provider !== "anthropic" || message.model !== MODEL) return local(task, runtime, context);
		const calls = toolBatch(message);
		if (!calls || entry?.byTaskId !== runtime.taskId || calls.length !== tools.length + pending.length ||
			pending.some((id, i) => calls[tools.length + i].id !== id)) throw new Error("Stale runtime checkpoint");
		const outcomes = await runtime.outcomes(tools, context);
		const boundary: Boundary = { generation: runtime.taskId, assistant, calls: calls.map((call) => call.id), settled: [] };
		const snapshot = await runtime.snapshot(LiveDoc, MAIN, context);
		if (snapshot?.run?.taskId !== runtime.taskId) throw new Error("Stale runtime owner");
		let detail: string | undefined;
		let instruction: Instruction | undefined;
		for (const [index, id] of tools.entries()) {
			const outcome = outcomes[index];
			const slot = snapshot.tools?.[index];
			if (outcome?.status !== "completed" || outcome.result.kind === "nested" ||
				slot?.taskId !== id || slot.callId !== calls[index].id || slot.entry !== outcome.result.entryId) {
				detail = "The " + calls[index].name + " tool may have partially run. Check the external result before retrying. No further steps were started.";
				break;
			}
			if (writes.has(calls[index].name)) {
				const result = (await runtime.entry(ToolResultEntry, outcome.result.entryId, context))?.model?.[0];
				const meta = result?.role === "toolResult" ? result.details : undefined;
				if (result?.role !== "toolResult" || result.toolCallId !== slot.callId || result.toolName !== calls[index].name ||
					(meta && typeof meta === "object" && "effectUnconfirmed" in meta && meta.effectUnconfirmed === true)) {
					detail = "The connector did not confirm the action. Check the external result before retrying.";
					break;
				}
			}
			boundary.settled.push({ task: id, entry: outcome.result.entryId });
		}
		if (!detail) {
			try {
				instruction = await requestSchedule(server, durable, boundary, runtime.signal);
			} catch {
				runtime.signal.throwIfAborted();
				detail = "The runtime could not schedule the next step. Check completed tool results before continuing.";
			}
		}
		// Finish runs the harness's afterTools hooks, turn cap and inbox transaction.
		if (instruction?.type === "finish") return local(task, runtime, context);
		if (instruction?.type === "dispatch") {
			const callId = instruction.call;
			await runtime.commit(async (tx) => {
				const live = await tx.doc(LiveDoc, MAIN);
				const slot = live.tools?.[tools.length];
				if (live.run?.taskId !== runtime.taskId || slot?.callId !== callId || slot.taskId !== undefined ||
					pending[0] !== callId) throw new Error("Stale tool dispatch");
				const id = await tx.createTask(ToolTask, {
					kind: "model", assistant, callId, ...(slot.unoffered ? { unoffered: true } : {}),
				}, { ownership: { kind: "task", taskId: runtime.taskId } });
				slot.taskId = id;
				return { status: "waiting", on: [id], policy: "allSettled",
					checkpoint: { phase: "tools", assistant, tools: [...tools, id], pending: pending.slice(1) } };
			}, context);
			return;
		}
		// End before compaction, another sequential call or a model retry can obscure an
		// uncertain effect. Pair unstarted calls and settle the inbox in the same commit.
		const reason = detail ?? "The runtime did not return a scheduling decision.";
		await runtime.commit(async (tx) => {
			const live = await tx.doc(LiveDoc, MAIN);
			if (live.run?.taskId !== runtime.taskId) throw new Error("Stale scheduling decision");
			for (const call of calls.slice(tools.length)) {
				await appendToolResult(tx, MAIN, call, harnessError("blocked", "Not started. " + reason), { timestamp: runtime.now() });
			}
			endRun(tx, live, runtime.taskId, { status: "unanswered", reason: "interrupted", detail: reason });
			if (runtime.settings.afterFailedRun === "withdraw") await withdrawQueuedInputs(tx, MAIN, "run_failed");
			return { status: "terminal", outcome: { status: "failed", error: { message: reason } } };
		}, context);
	};
}
