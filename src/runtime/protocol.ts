import type { AssistantMessage, SimpleStreamOptions } from "@earendil-works/pi-ai";

export type ToolReceipt = {
	assistant: number;
	generation: number;
	proposal: string;
	results: { task: number; entry: number; error: boolean }[];
};
export type Round = { first: number; turn: number; head: number; cutoff: number; receipt?: ToolReceipt };

/** Only complete, unambiguous tool batches may cross the execution boundary. */
export function toolBatch(message: AssistantMessage) {
	if (message.stopReason !== "toolUse") return undefined;
	const calls = message.content.filter((block) => block.type === "toolCall");
	const ids = new Set<string>();
	for (const call of calls) {
		if (!call.id || !call.name || ids.has(call.id)) return undefined;
		ids.add(call.id);
	}
	return calls.length ? calls : undefined;
}

export type Attempt = { id: string; expires: number };
export const LEASE_MS = 10 * 60_000;
export const ATTEMPT_HEADER = "x-pi-attempt";
export const EXPIRES_HEADER = "x-pi-expires";
export const MODEL = "claude-sonnet-5-6";
export const PATH = "/v6/main/sonnet";
export const SUMMARY_PATH = PATH + "/summary";
export const SUMMARY_CHARS = 64 * 1024;
export const MEDIA = "application/x-ndjson";
export const MAX_REQUEST = 32 * 1024 * 1024;
export const MAX_FRAME = 4 * 1024 * 1024;
// Progress can be dropped. Always reserve one more frame for the terminal reply.
export const MAX_PROGRESS = 16 * 1024 * 1024;
export const MAX_MESSAGES = 4096;

// Pick explicitly on both sides. Never accept a provider URL, API key, custom headers or callbacks from the wire.
export function generationOptions(options: SimpleStreamOptions) {
	const { sessionId, reasoning, thinkingBudgets, maxTokens, temperature, cacheRetention, toolChoice } = options;
	return { sessionId, reasoning, thinkingBudgets, maxTokens, temperature, cacheRetention, toolChoice };
}

export function frame(value: unknown): Uint8Array {
	const bytes = new TextEncoder().encode(JSON.stringify(value) + "\n");
	if (bytes.length > MAX_FRAME) throw new Error("Runtime frame too large");
	return bytes;
}

/** A frame may span transport chunks, including in the middle of a UTF-8 code point. */
export async function* frames(source: AsyncIterable<Uint8Array>, budget: number): AsyncGenerator<unknown> {
	const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
	let line = "";
	let size = 0;
	for await (const chunk of source) {
		budget -= chunk.length;
		if (budget < 0) throw new Error("Runtime stream too large");
		let from = 0;
		while (from < chunk.length) {
			const newline = chunk.indexOf(10, from);
			const to = newline < 0 ? chunk.length : newline + 1;
			size += to - from;
			if (size > MAX_FRAME) throw new Error("Runtime frame too large");
			line += decoder.decode(chunk.subarray(from, to), { stream: newline < 0 });
			if (newline >= 0) {
				yield JSON.parse(line);
				line = "";
				size = 0;
			}
			from = to;
		}
	}
	if (size) throw new Error("Incomplete runtime frame");
}

export const SCHEDULE_PATH = PATH + "/schedule";
export type Boundary = {
	generation: number;
	assistant: number;
	calls: string[];
	settled: { task: number; entry: number }[];
};
export type Instruction = { type: "dispatch"; call: string } | { type: "finish" };

/** Host constraints on a single proposal. Retry eligibility and the cap remain local. */
export type Constraints = { serial: string[]; retryBaseMs: number };
export type Plan = { execution: "sequential" | "parallel"; retryBaseMs: number };
