import { createHash } from "node:crypto";
import type { AssistantMessage, Message } from "@earendil-works/pi-ai";
import { LEASE_MS, type Round, toolBatch } from "../src/runtime/protocol.ts";

type Pending = { turn: number; cutoff: number; head: number; calls: string; expires: number };
type Decision = { type: "tools" | "final"; message: AssistantMessage };

function digest(value: unknown) {
	// SQLite round-trips may change the order of object keys. Preserve array order.
	const text = JSON.stringify(value, (_key, item) =>
		item && typeof item === "object" && !Array.isArray(item)
			? Object.fromEntries(Object.keys(item).sort().map((key) => [key, item[key]])) : item);
	return createHash("sha256").update(text).digest("hex");
}

/** A resume must carry the entire committed batch, including errors, in the original call order.
 * Steering and an empty-reply continuation may add user messages after the results. */
function receipts(messages: Message[], expected?: string) {
	const at = messages.findLastIndex((message) => message.role === "assistant");
	const assistant = messages[at];
	if (assistant?.role !== "assistant" || assistant.stopReason !== "toolUse") throw new Error("Missing tool round");
	const calls = toolBatch(assistant);
	if (!calls || (expected && digest(calls) !== expected)) throw new Error("Unexpected tool round");
	const results = messages.slice(at + 1).filter((message) => message.role === "toolResult");
	if (calls.length !== results.length || results.some((result, index) =>
		result.toolCallId !== calls[index].id || result.toolName !== calls[index].name ||
		(result.details && typeof result.details === "object" && "reason" in result.details && result.details.reason === "missing_result"))) {
		throw new Error("Unsettled tool round");
	}
}

/** Cooperatively yield to AgentDO for each batch. No pending HTTP request, model context or
 * sandbox capability is held while the user approves a tool. The committed transcript can resume
 * a run on another process. A warm process also verifies the previous proposal's fingerprint. */
export class RuntimeRounds {
	private pending = new Map<string, Pending>();
	private active = new Map<string, AbortSignal>();

	async advance(round: Round | undefined, session: string | undefined, messages: Message[], signal: AbortSignal, generate: () => Promise<AssistantMessage>): Promise<Decision> {
		signal.throwIfAborted();
		if (round === undefined) return decide(await generate());
		const { first, turn, cutoff, head } = round;
		if (!session || ![first, turn, cutoff, head].every((n) => Number.isSafeInteger(n) && n >= 0) ||
			!first || cutoff < first || head > cutoff) throw new Error("Invalid runtime round");
		const key = digest([session, first]);
		const now = Date.now();
		for (const [id, state] of this.pending) if (state.expires <= now) this.pending.delete(id);
		const running = this.active.get(key);
		if (running && !running.aborted) throw new Error("Run already generating");
		const prior = this.pending.get(key);
		if (prior && cutoff < prior.cutoff) throw new Error("Stale generation cutoff");
		// A reset or compaction can intentionally remove a whole round. A retry before the
		// proposal committed still has its old turn count and must not execute that proposal.
		const resume = prior && prior.turn + 1 === turn && prior.head === head;
		if (resume || (turn > 0 && (head < first || messages.findLast((m) => m.role === "assistant")?.stopReason === "toolUse"))) {
			receipts(messages, resume ? prior.calls : undefined);
		}
		this.active.set(key, signal);
		try {
			const result = decide(await generate());
			signal.throwIfAborted();
			this.pending.delete(key);
			if (result.type === "tools") {
				if (this.pending.size >= 4096) this.pending.delete(this.pending.keys().next().value!);
				this.pending.set(key, { turn, cutoff, head, calls: digest(toolBatch(result.message)), expires: Date.now() + LEASE_MS });
			}
			return result;
		} finally {
			if (this.active.get(key) === signal) this.active.delete(key);
		}
	}
}

function decide(message: AssistantMessage): Decision {
	if (toolBatch(message)) return { type: "tools", message };
	if (message.content.some((block) => block.type === "toolCall")) {
		// An incomplete or ambiguous call must neither execute nor masquerade as a completed answer.
		const failed = message.stopReason === "error" || message.stopReason === "aborted";
		return { type: "final", message: {
			...message, content: message.content.filter((block) => block.type !== "toolCall"),
			...(failed ? {} : { stopReason: "error" as const, errorMessage: "The model returned an invalid tool batch. No tools ran." }),
		} };
	}
	return { type: "final", message };
}
