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
	 * Models that answer, in order, when the runner can't: it isn't connected (the Mac is asleep), or the request failed
	 * before any of the answer arrived. Each returns undefined when it isn't available here.
	 */
	readonly fallbacks?: readonly ((context: TranscriptContext, options?: SimpleStreamOptions) => AssistantMessageEventStream | undefined)[];
	/**
	 * Per conversation (docs/threads.md §18.3): true when this request's conversation waits for the runner rather than
	 * falls back, a dedicated agent set to wait while the Mac sleeps, in a run it started on its own. The request carries
	 * only pi-durable's provider session id (`options.sessionId`) to tell conversations apart. Absent or false: fallbacks.
	 */
	readonly waits?: (options?: SimpleStreamOptions) => boolean;
};

/** Why a request that waits for the runner (`RelayTarget.waits`) got no answer: its run's failure says so. */
export const WAITS_FOR_MAC = "it waits for the Mac rather than falling back (when the Mac sleeps: wait)";

/**
 * Stamped on an answer that came from a fallback (`message.fallback`): the model that was asked for, and why each one
 * before didn't answer. pi-durable keeps the message as the provider made it, so the stamp reaches the transcript and
 * the app, which says which model answered and why. Providers read only the fields they know, so it never reaches one.
 */
export type FallbackStamp = { readonly requested: string; readonly reasons: readonly string[] };

/** An attempt at answering: a stream, or why there is none. */
type Attempt = () => AssistantMessageEventStream | string;

/**
 * Runs the attempts in order until one answers. An attempt that fails before any of the answer (text, thinking, or a
 * tool call) has been passed on is dropped silently and the next one runs; once something has been passed on, a later
 * failure is the answer's. An aborted request never moves on. If every attempt fails, the last error is reported along
 * with why the earlier ones didn't answer.
 */
export function firstAnswer(model: Model<Api>, attempts: readonly Attempt[], signal?: AbortSignal): AssistantMessageEventStream {
	const out = createAssistantMessageEventStream();
	void (async () => {
		const skipped: string[] = [];
		let last: AssistantMessage | undefined;
		for (const [index, attempt] of attempts.entries()) {
			const isLast = index === attempts.length - 1;
			const started = attempt();
			if (typeof started === "string") {
				skipped.push(started);
				continue;
			}
			const held: AssistantMessageEvent[] = [];
			// The first attempt is the model asked for; any later one is a fallback, and says so on every message it sends.
			const fallback: FallbackStamp | undefined = index === 0 ? undefined : { requested: `${model.provider}/${model.id}`, reasons: [...skipped] };
			const stamp = (event: AssistantMessageEvent): AssistantMessageEvent => {
				if (fallback === undefined) return event;
				for (const message of [(event as { partial?: AssistantMessage }).partial, (event as { message?: AssistantMessage }).message, (event as { error?: AssistantMessage }).error]) {
					if (message !== undefined) (message as AssistantMessage & { fallback?: FallbackStamp }).fallback = fallback;
				}
				return event;
			};
			let committed = false;
			let failed: AssistantMessage | undefined;
			for await (const event of started) {
				if (!committed) {
					if (event.type === "start") {
						held.push(event);
						continue;
					}
					if (event.type === "error" && !isLast && !signal?.aborted) {
						failed = event.error;
						break;
					}
					committed = true;
					for (const early of held.splice(0)) out.push(stamp(early));
				}
				if (event.type === "error" && skipped.length > 0) event.error.errorMessage = `${event.error.errorMessage ?? "failed"} (also tried: ${skipped.join("; ")})`;
				out.push(stamp(event));
				if (event.type === "done" || event.type === "error") {
					out.end(event.type === "done" ? event.message : event.error);
					return;
				}
			}
			if (failed !== undefined) {
				last = failed;
				skipped.push(`${failed.provider}/${failed.model}: ${failed.errorMessage ?? "failed"}`);
				continue;
			}
			// A stream that ended without done or error: treat it as a failure of this attempt.
			skipped.push(`${model.provider}/${model.id}: the stream ended without an answer`);
		}
		const message = last ?? errorMessage(model, "No model could answer.");
		message.errorMessage = `No model could answer: ${skipped.join("; ")}`;
		out.push({ type: "error", reason: "error", error: message });
		out.end(message);
	})();
	return out;
}

/** A provider whose requests run on a runner, with the runner's own credentials (e.g. a ChatGPT subscription). */
export function relayProvider(target: RelayTarget): Provider {
	/**
	 * The answer through the runner, or undefined when no connected runner relays the model. `waits`: the request has no
	 * fallback, so the runner failing to carry it (gone mid-request) says it waited for the Mac, as no runner at all does.
	 */
	const relayed = (model: Model<Api>, context: TranscriptContext, options?: SimpleStreamOptions, waits = false): AssistantMessageEventStream | undefined => {
		const link = target.link(model);
		if (link === undefined) return undefined;
		const stream = createAssistantMessageEventStream();
		const fail = (message: string, reason: "error" | "aborted" = "error") => {
			const error = errorMessage(model, waits && reason === "error" ? `${message}, and ${WAITS_FOR_MAC}` : message, reason);
			stream.push({ type: "error", reason, error });
			stream.end(error);
		};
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

	const streamSimple = (model: Model<Api>, context: TranscriptContext, options?: SimpleStreamOptions): AssistantMessageEventStream => {
		const waits = target.waits?.(options) === true;
		const attempts: Attempt[] = [
			() => relayed(model, context, options, waits) ?? `${model.provider}/${model.id}: ${target.name} is unavailable: no connected runner relays it (the Mac may be asleep)${waits ? `, and ${WAITS_FOR_MAC}` : ""}`,
			...(waits ? [] : (target.fallbacks ?? [])).map((fallback) => () => fallback(context, options) ?? "a fallback model is not available"),
		];
		return firstAnswer(model, attempts, options?.signal);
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
