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

/** A machine that relays the model now, in the order the relay tries them (src/runner/relay-route.ts `relayOrder`). */
export type RelayHop = { readonly runnerId: string; readonly link: RunnerLink };

export type RelayTarget = {
	/** Provider id on both sides, so transcripts (and providers' reasoning signatures) stay native. */
	readonly providerId: string;
	readonly name: string;
	readonly models: readonly Model<Api>[];
	/**
	 * The machines that relay this model for this request, in order: each connected and advertising it. The request's
	 * provider session (`options.sessionId`) tells whose chat it is, which the order depends on. Empty when none can.
	 */
	readonly hops: (model: Model<Api>, options?: SimpleStreamOptions) => readonly RelayHop[];
	/** An answer through `runnerId` began reaching the chat: the chat's relay stays there (it is sticky per chat). */
	readonly answered?: (runnerId: string, model: Model<Api>, options?: SimpleStreamOptions) => void;
	/** How a machine is named in a reason the user reads (the app's divider, a failed run's detail). */
	readonly machineName?: (runnerId: string) => string;
	/**
	 * Models that answer, in order, when no machine can: none relays it (the Mac is asleep), or every one failed before
	 * any of the answer arrived. Each returns undefined when it isn't available here.
	 */
	readonly fallbacks?: readonly ((context: TranscriptContext, options?: SimpleStreamOptions) => AssistantMessageEventStream | undefined)[];
	/**
	 * Per conversation (docs/threads.md §18.3): true when this request's conversation waits for a machine rather than
	 * falls back, a dedicated agent set to wait while the Mac sleeps, in a run it started on its own. The request carries
	 * only pi-durable's provider session id (`options.sessionId`) to tell conversations apart. Absent or false: fallbacks.
	 */
	readonly waits?: (options?: SimpleStreamOptions) => boolean;
};

/** Why a request that waits for the runner (`RelayTarget.waits`) got no answer: its run's failure says so. */
export const WAITS_FOR_MAC = "it waits for the Mac rather than falling back (when the Mac sleeps: wait)";

/**
 * How long a relayed request may go without its machine sending anything of the answer before the machine is checked
 * (a `check` frame it answers at once, `RunnerLink.check`). A machine that just slept still looks connected for up to
 * 70 s (`runnerTiming.staleMs`), and its request would hang that long; checked, it is given up on within seconds and
 * the next machine, or the API chain, answers. One busy with a slow provider answers the check and is waited for.
 * Tests shorten it.
 */
export const relayTiming = { firstEventMs: 10_000 };

/**
 * Why one attempt didn't answer, for the app (src/runner/relay-provider.ts stamps these on a fallback's answer):
 * - `no-relay`: no machine relays the model now (all asleep, none signed in, or none may relay);
 * - `asleep`: the machine looked connected but didn't answer a check (it had just gone to sleep);
 * - `timeout`: it sent nothing of the answer in `relayTiming.firstEventMs` and then didn't answer a check;
 * - `failed`: the model, or the machine carrying it, failed before any of the answer (a usage limit, an outage);
 * - `unavailable`: a fallback model isn't configured here.
 * `machine`: the machine that relayed (or was to); `detail`: the error, as the provider or the machine said it.
 */
export type FallbackReason = {
	readonly model: string;
	readonly code: "no-relay" | "asleep" | "timeout" | "failed" | "unavailable";
	readonly machine?: string;
	readonly detail?: string;
};

/**
 * Stamped on an answer that came from a fallback (`message.fallback`): the model that was asked for, and why each one
 * before didn't answer, as text (`reasons`, which older apps read) and structured (`why`). pi-durable keeps the message
 * as the provider made it, so the stamp reaches the transcript and the app, which says which model answered and why.
 * Providers read only the fields they know, so it never reaches one.
 */
export type FallbackStamp = { readonly requested: string; readonly reasons: readonly string[]; readonly why?: readonly FallbackReason[] };

/**
 * Stamped on every message a machine relayed (`message.relayedBy`): its runner id. The usage ledger keeps it as the
 * call's machine, and the app names the machine with several paired.
 */
export type RelayedStamp = { readonly relayedBy?: string };

/** An attempt that won't run, and why. */
type Skip = { readonly skip: string; readonly why: FallbackReason };

/**
 * One way of answering. `fallback`: another model than the one asked for, so its messages say so. `relayedBy`: the
 * machine that carries it, stamped on its messages. `reason`: why it failed, when its stream fails before any of the
 * answer. `committed`: called once its answer begins reaching the caller.
 */
type Attempt = {
	readonly start: () => AssistantMessageEventStream | Skip | Promise<AssistantMessageEventStream | Skip>;
	readonly fallback: boolean;
	readonly relayedBy?: string;
	readonly reason?: (failed: AssistantMessage) => FallbackReason;
	readonly committed?: () => void;
};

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
		const why: FallbackReason[] = [];
		let last: AssistantMessage | undefined;
		// Stopped before an attempt, or while one was starting (a machine's check): nothing more is tried.
		const aborted = () => {
			if (!signal?.aborted) return false;
			const message = errorMessage(model, "Request was aborted", "aborted");
			out.push({ type: "error", reason: "aborted", error: message });
			out.end(message);
			return true;
		};
		for (const [index, attempt] of attempts.entries()) {
			const isLast = index === attempts.length - 1;
			if (aborted()) return;
			const started = await attempt.start();
			if ("skip" in started && aborted()) return;
			if ("skip" in started) {
				skipped.push(started.skip);
				why.push(started.why);
				continue;
			}
			const held: AssistantMessageEvent[] = [];
			// A fallback says so on every message it sends; another machine relaying the model asked for is no fallback.
			const fallback: FallbackStamp | undefined = attempt.fallback ? { requested: `${model.provider}/${model.id}`, reasons: [...skipped], why: [...why] } : undefined;
			const stamp = (event: AssistantMessageEvent): AssistantMessageEvent => {
				if (fallback === undefined && attempt.relayedBy === undefined) return event;
				for (const message of [(event as { partial?: AssistantMessage }).partial, (event as { message?: AssistantMessage }).message, (event as { error?: AssistantMessage }).error]) {
					if (message === undefined) continue;
					if (fallback !== undefined) (message as AssistantMessage & { fallback?: FallbackStamp }).fallback = fallback;
					if (attempt.relayedBy !== undefined) (message as AssistantMessage & RelayedStamp & { relayedBy?: string }).relayedBy = attempt.relayedBy;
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
					if (event.type !== "error") attempt.committed?.();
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
				why.push(attempt.reason?.(failed) ?? { model: `${failed.provider}/${failed.model}`, code: "failed", ...(failed.errorMessage !== undefined && { detail: failed.errorMessage }) });
				continue;
			}
			// A stream that ended without done or error: treat it as a failure of this attempt.
			skipped.push(`${model.provider}/${model.id}: the stream ended without an answer`);
			why.push({ model: `${model.provider}/${model.id}`, code: "failed", detail: "the stream ended without an answer", ...(attempt.relayedBy !== undefined && { machine: attempt.relayedBy }) });
		}
		const message = last ?? errorMessage(model, "No model could answer.");
		message.errorMessage = `No model could answer: ${skipped.join("; ")}`;
		out.push({ type: "error", reason: "error", error: message });
		out.end(message);
	})();
	return out;
}

/** `check`, or false as soon as `signal` aborts. */
function untilAborted(check: Promise<boolean>, signal: AbortSignal | undefined): Promise<boolean> {
	if (signal === undefined) return check;
	if (signal.aborted) return Promise.resolve(false);
	return new Promise((resolve) => {
		const stop = () => resolve(false);
		signal.addEventListener("abort", stop, { once: true });
		void check.then((answers) => {
			signal.removeEventListener("abort", stop);
			resolve(answers);
		});
	});
}

/**
 * A provider whose requests run on one of the user's machines, with that machine's own credentials (e.g. a ChatGPT
 * subscription): the machines `hops` names, in order, then the fallbacks.
 */
export function relayProvider(target: RelayTarget): Provider {
	/**
	 * The answer through one machine. `waits`: the request has no fallback, so the machine failing to carry it (gone
	 * mid-request) says it waited for the Mac, as no machine at all does. `timedOut` is told when the machine went quiet
	 * before any of the answer and didn't answer its check (`relayTiming`).
	 */
	const relayed = (hop: RelayHop, model: Model<Api>, context: TranscriptContext, options: SimpleStreamOptions | undefined, waits: boolean, timedOut: () => void): AssistantMessageEventStream => {
		const { link } = hop;
		const stream = createAssistantMessageEventStream();
		const fail = (message: string, reason: "error" | "aborted" = "error") => {
			const error = errorMessage(model, waits && reason === "error" ? `${message}, and ${WAITS_FOR_MAC}` : message, reason);
			stream.push({ type: "error", reason, error });
			stream.end(error);
		};
		const tracker = new PartialTracker();
		let ended = false;
		let heard = false;
		let checking = false;
		// Nothing of the answer for a while: the machine is checked, and given up on (which settles the request) if silent.
		const deadline = setTimeout(() => {
			if (heard || ended) return;
			checking = true;
			// Asked even if the machine was heard from lately: only an answer now says it is still there.
			void link.check(0).then((answers) => {
				if (!answers && !heard) timedOut();
			});
		}, relayTiming.firstEventMs);
		void link
			.model(
				{ provider: model.provider, modelId: model.id, messages: encode(context.messages) as unknown[], options: wireOptions(options) },
				options?.signal,
				(raw) => {
					heard = true;
					if (ended) return;
					const event = tracker.apply(raw);
					if (event === undefined) return;
					stream.push(event);
					if (event.type === "done" || event.type === "error") {
						ended = true;
						clearTimeout(deadline);
						stream.end(event.type === "done" ? event.message : event.error);
					}
				},
			)
			.then((settled) => {
				clearTimeout(deadline);
				if (ended) return;
				ended = true;
				// Given up on during that check: the link settles the request before the check itself returns, so this says
				// it timed out before the failure below reaches firstAnswer, rather than relying on which settles first.
				if (checking && !heard && !link.alive) timedOut();
				if ("thrown" in settled) fail(settled.thrown);
				else if (!settled.ok) fail(settled.error.message, options?.signal?.aborted ? "aborted" : "error");
				else fail("The runner ended the model stream without a final message.");
			});
		return stream;
	};

	const named = (runnerId: string) => target.machineName?.(runnerId) ?? runnerId;

	const streamSimple = (model: Model<Api>, context: TranscriptContext, options?: SimpleStreamOptions): AssistantMessageEventStream => {
		const waits = target.waits?.(options) === true;
		const asked = `${model.provider}/${model.id}`;
		const hops = target.hops(model, options);
		const attempts: Attempt[] = hops.map((hop, index): Attempt => {
			// Only the last machine of a request with no fallback says it waited: earlier ones hand over to the next.
			const waitsHere = waits && index === hops.length - 1;
			let quiet = false;
			return {
				fallback: false,
				relayedBy: hop.runnerId,
				start: async () => {
					// A machine that looks connected but isn't there (it just slept) is found out now, not after 70 s. Stop
					// doesn't wait for the check (firstAnswer then tries nothing more).
					if (!(await untilAborted(hop.link.check(), options?.signal))) {
						return { skip: `${asked}: ${named(hop.runnerId)} didn't answer (asleep?)${waitsHere ? `, and ${WAITS_FOR_MAC}` : ""}`, why: { model: asked, code: "asleep", machine: hop.runnerId } };
					}
					return relayed(hop, model, context, options, waitsHere, () => (quiet = true));
				},
				reason: (failed) => ({ model: asked, code: quiet ? "timeout" : "failed", machine: hop.runnerId, ...(failed.errorMessage !== undefined && { detail: failed.errorMessage }) }),
				committed: () => target.answered?.(hop.runnerId, model, options),
			};
		});
		if (hops.length === 0) {
			const skip = `${asked}: ${target.name} is unavailable: no connected runner relays it (the Mac may be asleep)${waits ? `, and ${WAITS_FOR_MAC}` : ""}`;
			attempts.push({ fallback: false, start: () => ({ skip, why: { model: asked, code: "no-relay" } }) });
		}
		if (!waits) {
			for (const fallback of target.fallbacks ?? []) {
				attempts.push({ fallback: true, start: () => fallback(context, options) ?? { skip: "a fallback model is not available", why: { model: asked, code: "unavailable" } } });
			}
		}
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
