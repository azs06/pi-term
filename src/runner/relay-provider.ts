import type {
	Api,
	AssistantMessage,
	AssistantMessageEvent,
	AssistantMessageEventStream,
	Model,
	Provider,
	SimpleStreamOptions,
	TextContent,
	ThinkingContent,
	TranscriptContext,
} from "@earendil-works/pi-ai";
import { createProvider } from "@earendil-works/pi-ai/models";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import { decode, encode } from "./protocol.ts";
import type { RunnerLink } from "./remote-env.ts";

/** Stream options that cannot cross the wire (signals and callbacks) or mean nothing on the runner. */
const LOCAL_OPTIONS = new Set(["signal", "onResponse", "onProviderStreamEvent", "onPayload", "apiKey", "headers"]);

function wireOptions(options: SimpleStreamOptions | undefined): Record<string, unknown> {
	const out: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(options ?? {})) {
		if (!LOCAL_OPTIONS.has(key) && typeof value !== "function") out[key] = value;
	}
	return encode(out) as Record<string, unknown>;
}

function errorMessage(model: Model<Api>, message: string, stopReason: "error" | "aborted" = "error"): AssistantMessage {
	return {
		role: "assistant",
		content: [],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason,
		errorMessage: message,
		timestamp: Date.now(),
	};
}

/**
 * Rebuilds full events from the wire. Text and thinking deltas arrive without `partial`, so they are applied to the
 * last full partial in place (as pi-ai providers mutate one message while streaming). Every other event carries its
 * own partial or final message and resynchronizes.
 */
class PartialTracker {
	private partial: AssistantMessage | undefined;

	apply(raw: Record<string, unknown>): AssistantMessageEvent | undefined {
		const event = decode(raw) as Record<string, unknown> & { type: string; contentIndex?: number; delta?: string };
		if ("partial" in event) this.partial = event.partial as AssistantMessage;
		if (event.type === "done" || event.type === "error") return event as unknown as AssistantMessageEvent;
		if (this.partial === undefined) return undefined; // a delta before `start`: nothing to apply it to
		const block = event.contentIndex === undefined ? undefined : this.partial.content[event.contentIndex];
		if (event.type === "text_delta" && block?.type === "text") (block as TextContent).text += event.delta ?? "";
		if (event.type === "thinking_delta" && block?.type === "thinking") (block as ThinkingContent).thinking += event.delta ?? "";
		return { ...event, partial: this.partial } as unknown as AssistantMessageEvent;
	}
}

export type RelayTarget = {
	/** Provider id on both sides, so transcripts (and providers' reasoning signatures) stay native. */
	readonly providerId: string;
	readonly name: string;
	readonly models: readonly Model<Api>[];
	/** The runner that relays this provider, if one is connected and advertises it. */
	readonly link: (model: Model<Api>) => RunnerLink | undefined;
	/**
	 * Answers instead when no runner can (the Mac is asleep), so the agent keeps working on another model rather than
	 * failing. Undefined when there is nothing to fall back to.
	 */
	readonly fallback?: (context: TranscriptContext, options?: SimpleStreamOptions) => AssistantMessageEventStream | undefined;
};

/** A provider whose requests run on a runner, with the runner's own credentials (e.g. a ChatGPT subscription). */
export function relayProvider(target: RelayTarget): Provider {
	const streamSimple = (model: Model<Api>, context: TranscriptContext, options?: SimpleStreamOptions): AssistantMessageEventStream => {
		const stream = createAssistantMessageEventStream();
		const fail = (message: string, reason: "error" | "aborted" = "error") => {
			const error = errorMessage(model, message, reason);
			stream.push({ type: "error", reason, error });
			stream.end(error);
		};
		const link = target.link(model);
		if (link === undefined) {
			const instead = target.fallback?.(context, options);
			if (instead !== undefined) return instead;
			fail(`${target.name} is unavailable: no connected runner relays ${model.provider}/${model.id} (the Mac may be asleep).`);
			return stream;
		}
		const tracker = new PartialTracker();
		let ended = false;
		void link
			.model(
				{ provider: model.provider, modelId: model.id, messages: encode(context.messages) as unknown[], options: wireOptions(options) },
				options?.signal,
				(raw) => {
					if (ended) return;
					const event = tracker.apply(raw);
					if (event === undefined) return;
					stream.push(event);
					if (event.type === "done" || event.type === "error") {
						ended = true;
						stream.end(event.type === "done" ? event.message : event.error);
					}
				},
			)
			.then((settled) => {
				if (ended) return;
				ended = true;
				if ("thrown" in settled) fail(settled.thrown);
				else if (!settled.ok) fail(settled.error.message, options?.signal?.aborted ? "aborted" : "error");
				else fail("The runner ended the model stream without a final message.");
			});
		return stream;
	};

	return createProvider({
		id: target.providerId,
		name: target.name,
		auth: {
			apiKey: {
				name: target.name,
				// Credentials live on the runner; locally the provider is configured whenever it exists.
				resolve: async () => ({ auth: { apiKey: "relay" }, source: "runner" }),
			},
		},
		models: target.models,
		api: { streamSimple, stream: (model, context, options) => streamSimple(model, context, options) },
	});
}
