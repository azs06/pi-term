import type { Api, AssistantMessage, Model, SimpleStreamOptions, Context } from "@earendil-works/pi-ai";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import { frame, frames, generationOptions, MAX_FRAME, MAX_MESSAGES, MAX_PROGRESS, MAX_REQUEST, MEDIA, MODEL, PATH } from "./protocol.ts";

export type AgentRuntime = { origin: string; token: string; fetch?: typeof fetch };

/** Stream one entry at a time. Do not JSON.stringify the whole prompt in the isolate. */
function upload({ messages }: Context, options: SimpleStreamOptions) {
	let index = -1;
	let left = MAX_REQUEST;
	return new ReadableStream<Uint8Array>({
		pull(controller) {
			if (!messages.length || messages.length > MAX_MESSAGES) throw new Error("Invalid runtime message count");
			const bytes = frame(index < 0 ? { count: messages.length, options: generationOptions(options) } : messages[index]);
			left -= bytes.length;
			if (left < 0) throw new Error("Runtime request too large");
			controller.enqueue(bytes);
			if (++index === messages.length) controller.close();
		},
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
export function remoteGeneration(runtime: AgentRuntime, model: Model<Api>, request: Context, options: SimpleStreamOptions) {
	const out = createAssistantMessageEventStream();
	void (async () => {
		let partial: AssistantMessage | undefined;
		const timeout = AbortSignal.timeout(10 * 60_000);
		const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
		try {
			const url = new URL(runtime.origin);
			if (url.protocol !== "https:" || url.origin !== runtime.origin || runtime.token.length < 32) throw new Error("Invalid runtime configuration");
			signal.throwIfAborted();
			const init = {
				method: "POST", redirect: "manual" as const, duplex: "half",
				headers: { authorization: `Bearer ${runtime.token}`, "content-type": MEDIA },
				body: upload(request, options), signal,
			};
			const response = await (runtime.fetch ?? fetch)(url.origin + PATH, init);
			if (response.status !== 200 || response.headers.get("content-type") !== MEDIA || !response.body) {
				await response.body?.cancel();
				throw new Error("Runtime refused generation");
			}
			for await (const item of frames(response.body, MAX_PROGRESS + MAX_FRAME)) {
				signal.throwIfAborted();
				if (!item || typeof item !== "object" || !("message" in item) || !("type" in item) || !assistant(item.message, model)) break;
				const message = item.message;
				if (item.type === "final" && ["stop", "length", "toolUse", "error", "aborted"].includes(message.stopReason)) {
					out.end(message);
					return;
				}
				if (item.type !== "partial") break;
				partial = message;
				out.push({ type: "start", partial });
			}
		} catch {
			// A broken connection is ambiguous. Never start a second provider request or leak remote error bodies.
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
