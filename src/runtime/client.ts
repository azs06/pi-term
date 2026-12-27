import type { Api, AssistantMessage, Model, SimpleStreamOptions, Context } from "@earendil-works/pi-ai";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import { resolveMessage } from "./references.ts";
import { messageRecords } from "./blocks.ts";
import { ATTEMPT_HEADER, EXPIRES_HEADER, LEASE_MS, type Attempt, type Constraints, type Plan, type Round, toolBatch, frame, frames, generationOptions, MAX_FRAME, MAX_MESSAGES, MAX_PROGRESS, MAX_REQUEST, MEDIA, MODEL, PATH, SUMMARY_CHARS, SUMMARY_PATH } from "./protocol.ts";

export type AgentRuntime = { origin: string; token: string; fetch?: typeof fetch };

type Lease = { current: () => boolean; close: () => void };
type Dispatch = AgentRuntime & { constraints?: Constraints; apply?: (plan: Plan) => void; round?: Round | (() => Promise<Round>); persist?: (attempt: Attempt, signal: AbortSignal) => Promise<Lease> };
type Summary = (template: string) => { chars: number; chunks: () => AsyncIterable<string> };
async function* records({ messages }: Context, options: SimpleStreamOptions, mode: "reply" | "summary", summary?: Summary, round?: Round, constraints?: Constraints) {
	if (!messages.length || messages.length > MAX_MESSAGES) throw new Error("Invalid runtime message count");
	if (mode === "summary") {
		const [system, user] = messages;
		if (messages.length !== 2 || system.role !== "system" || user.role !== "user" || !Array.isArray(user.content) ||
			user.content.length !== 1 || user.content[0].type !== "text") throw new Error("Unexpected compaction input");
		const text = user.content[0].text;
		if (summary) {
			const source = summary(text);
			yield { options: generationOptions(options), system, timestamp: user.timestamp, chars: source.chars };
			yield* source.chunks();
			return;
		}
		yield { options: generationOptions(options), system, timestamp: user.timestamp, chars: text.length };
		for (let i = 0; i < text.length; i += SUMMARY_CHARS) yield text.slice(i, i + SUMMARY_CHARS);
		return;
	}
	yield { round, constraints, count: messages.length, options: generationOptions(options) };
	for (const message of messages) yield* messageRecords(await resolveMessage(message));
}

function upload(records: AsyncGenerator<unknown>, signal: AbortSignal) {
	let left = MAX_REQUEST;
	return new ReadableStream<Uint8Array>({
		async pull(controller) {
			signal.throwIfAborted();
			const next = await records.next();
			signal.throwIfAborted();
			if (next.done) return controller.close();
			const bytes = frame(next.value);
			left -= bytes.length;
			if (left < 0) throw new Error("Runtime request too large");
			controller.enqueue(bytes);
		},
		async cancel() { await records.return(undefined); },
	});
}

function assistant(value: unknown, model: Model<Api>): value is AssistantMessage {
	if (!value || typeof value !== "object") return false;
	const m = value as Partial<AssistantMessage>;
	return m.role === "assistant" && m.provider === model.provider && m.model === MODEL && m.api === model.api &&
		Array.isArray(m.content) && m.content.every((block) => {
			if (!block || typeof block !== "object") return false;
			if (block.type === "text") return typeof block.text === "string";
			if (block.type === "thinking") return typeof block.thinking === "string";
			return block.type === "toolCall" && typeof block.id === "string" && typeof block.name === "string" &&
				!!block.arguments && typeof block.arguments === "object" && !Array.isArray(block.arguments);
		}) && !!m.usage?.cost && typeof m.timestamp === "number";
}

/** One generation attempt. Only pi-durable may retry or execute a returned tool call. */
export function remoteGeneration(runtime: Dispatch, model: Model<Api>, request: Context, options: SimpleStreamOptions, mode: "reply" | "summary" = "reply", summary?: Summary) {
	const out = createAssistantMessageEventStream();
	void (async () => {
		let partial: AssistantMessage | undefined;
		// A live timeout keeps workerd from evicting the object after the response completes.
		const attempt = { id: crypto.randomUUID(), expires: Date.now() + LEASE_MS };
		let lease: Lease | undefined;
		const deadline = new AbortController();
		const timeout = deadline.signal;
		const timer = setTimeout(() => deadline.abort(), LEASE_MS);
		const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
		const check = () => {
			signal.throwIfAborted();
			if (attempt.expires <= Date.now() || (lease && !lease.current())) throw new Error("Stale runtime attempt");
		};
		try {
			const url = new URL(runtime.origin);
			if (url.protocol !== "https:" || url.origin !== runtime.origin || runtime.token.length < 32) throw new Error("Invalid runtime configuration");
			if (runtime.persist) lease = await runtime.persist(attempt, signal);
			check();
			const round = typeof runtime.round === "function" ? await runtime.round() : runtime.round;
			check();
			const init = {
				method: "POST", redirect: "manual" as const, duplex: "half",
				headers: { [ATTEMPT_HEADER]: attempt.id, [EXPIRES_HEADER]: String(attempt.expires), authorization: `Bearer ${runtime.token}`, "content-type": MEDIA },
				body: upload(records(request, options, mode, summary, round, runtime.constraints), signal), signal,
			};
			const response = await (runtime.fetch ?? fetch)(url.origin + (mode === "summary" ? SUMMARY_PATH : PATH), init);
			if (response.status !== 200 || response.headers.get("content-type") !== MEDIA || !response.body) {
				await response.body?.cancel();
				throw new Error("Runtime refused generation");
			}
			for await (const item of frames(response.body, MAX_PROGRESS + MAX_FRAME)) {
				check();
				if (!item || typeof item !== "object" || !("attempt" in item) || item.attempt !== attempt.id || !("message" in item) || !("type" in item) || !assistant(item.message, model)) break;
				const message = item.message;
				if (runtime.constraints && (item.type === "tools" || item.type === "final")) {
					const plan = "plan" in item ? item.plan as Plan : undefined;
					const { serial, retryBaseMs } = runtime.constraints;
					if (!plan || !["sequential", "parallel"].includes(plan.execution) ||
						(plan.execution === "parallel" && toolBatch(message)?.some((call) => serial.includes(call.name))) ||
						!Number.isSafeInteger(plan.retryBaseMs) || plan.retryBaseMs < retryBaseMs || plan.retryBaseMs > 2 * retryBaseMs) break;
					runtime.apply?.(plan);
				}
				if (item.type === "tools" && mode === "reply" && toolBatch(message)) {
					out.end(message);
					return;
				}
				if (item.type === "final" && !message.content.some((block) => block.type === "toolCall") &&
					["stop", "length", "toolUse", "error", "aborted"].includes(message.stopReason)) {
					out.end(message);
					return;
				}
				if (mode === "summary" || item.type !== "partial") break;
				partial = message;
				out.push({ type: "start", partial });
			}
		} catch {
			// A broken connection is ambiguous. Never start a second provider request or leak remote error bodies.
		} finally {
			clearTimeout(timer);
			lease?.close();
		}
		const aborted = options.signal?.aborted;
		out.end({
			role: "assistant", api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(),
			content: partial?.content.filter((block) => block.type === "text") ?? [],
			usage: partial?.usage ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			stopReason: aborted ? "aborted" : "error",
			errorMessage: aborted ? "Generation cancelled." : "The agent runtime could not finish this reply. Check its connection and configuration.",
		});
	})();
	return out;
}
