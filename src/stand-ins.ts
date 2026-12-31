import type { Context as RunContext } from "@earendil-works/chord/context";
import type { Api, AssistantMessage, AssistantMessageEvent, AssistantMessageEventStream, Model, Models, ThinkingLevel, TranscriptContext } from "@earendil-works/pi-ai";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import { isContextOverflow } from "@earendil-works/pi-ai/utils/overflow";
import { isRetryableAssistantError } from "@earendil-works/pi-ai/utils/retry";
import { CompactionTask, defineExtension, GenerationTask, type HookApi, hook, LiveDoc, type ModelRef, ProviderDoc } from "@earendil-works/pi-durable";

/**
 * Models that stand in for one whose provider refuses the account or is down: which are passed over for now (memory's
 * compactor and the jobs' model), and the jobs' model with its stand-ins.
 */

/** A model that stands in, and how it is asked when the request doesn't say. */
export type StandIn = ModelRef & { readonly reasoning?: ThinkingLevel; readonly sessionId?: string };

/** Whether a provider's error is the account's doing (no credit, a bad key): trying again soon gives the same answer. */
export function accountRefusal(error: string): boolean {
	return /^\W*40[123]\b|insufficient[ _](balance|credit|funds|quota)|credit balance|out of credit|exceeded your current quota|quota exceeded|UsageLimitError|reached your specified (workspace )?api usage limit|monthly usage limit reached|invalid[ _]api[ _]key|api key not valid|unauthorized/i.test(error);
}

/** How long a model that failed is passed over, and one whose provider refused the account. */
export type PassOverTimes = { readonly downMs: number; readonly refusedMs: number };
export const PASS_OVER: PassOverTimes = { downMs: 60_000, refusedMs: 10 * 60_000 };

const modelKey = ({ provider, modelId }: ModelRef) => `${provider}/${modelId}`;

/** Models that failed, until they next answer. In memory only: a new instance tries each again. */
export class PassedOver {
	private readonly down = new Map<string, number>();
	private readonly times: PassOverTimes;
	private readonly log: (message: string) => void;

	constructor(times: PassOverTimes, log: (message: string) => void) {
		this.times = times;
		this.log = log;
	}

	/** Those not passed over just now; all of them when that leaves none. */
	up<T extends ModelRef>(models: readonly T[]): readonly T[] {
		const up = models.filter((each) => (this.down.get(modelKey(each)) ?? 0) <= Date.now());
		return up.length > 0 ? up : models;
	}

	failed(model: ModelRef, message: string): void {
		const key = modelKey(model);
		const wait = accountRefusal(message) ? this.times.refusedMs : this.times.downMs;
		if (!this.down.has(key)) this.log(`${key} failed, passed over for ${wait / 1000}s: ${message}`);
		this.down.set(key, Date.now() + wait);
	}

	answered(model: ModelRef): void {
		this.down.delete(modelKey(model));
	}
}

/** How the harness asks a model again after a passing failure (pi-durable's own defaults); tests shorten the wait. */
export const modelRetry = { maxRetries: 3, baseDelayMs: 2_000 };

/**
 * Flash on OpenCode Go thinks unless told not to, and pi-ai's catalog says it can't be told. It can (docs/compactor-eval.md):
 * the line comes in a third of the time. Here and not in the provider, as a chat with no level set should think.
 */
const thinksUnasked = ({ provider, modelId }: ModelRef) => provider === "opencode-go" && modelId === "deepseek-v4.1-flash";

/** What a request with no thinking level adds for a model that would think anyway. */
export function unthinking(model: ModelRef, reasoning: ThinkingLevel | undefined): { onPayload?: (payload: unknown) => unknown } {
	return reasoning === undefined && thinksUnasked(model) ? { onPayload: (payload) => ({ ...(payload as object), thinking: { type: "disabled" } }) } : {};
}

/** Room for a stand-in's thinking, which counts against a short answer's limit. */
const THINKING_TOKENS = 4_000;

type StreamOptions = NonNullable<Parameters<Models["streamSimple"]>[2]>;
type Request = Parameters<Models["streamSimple"]>[1];

/** Whether a request shows the model a picture. */
const hasImage = (request: Request) => (request.messages as TranscriptContext["messages"]).some((message) => message.role === "user" && Array.isArray(message.content) && message.content.some((block) => block.type === "image"));

/**
 * The jobs' model (scheduled jobs, helpers, memory readers, names, notes tidies, photo descriptions), and what answers
 * a request in its place when its provider refuses the account, or is down after the usual retries. One request at a
 * time, never a run again, and never once part of an answer was passed on: no tool call is made twice. Only a
 * conversation with the `extension` below has these stand-ins; a chat's own model has `ChatModels`'. The answer names
 * the model that gave it, so its cost is that model's; nothing is said of the switch.
 */
export class JobModels {
	/** The conversations that may use stand-ins, by provider session; true: their request is the last retry. */
	private readonly sessions = new Map<string, boolean>();
	private readonly passed = new PassedOver(PASS_OVER, (message) => console.log(`[jobs' model] ${message}`));
	private readonly models: Pick<Models, "getModel" | "streamSimple">;
	private readonly job: ModelRef;
	private readonly standIns: readonly StandIn[];

	/** Installed for every conversation that works on the jobs' model. */
	readonly extension = defineExtension({
		name: "stand-ins",
		hooks: [
			hook(GenerationTask, {
				beforeRequest: async (_request, api, context) => {
					const attempt = (await api.snapshot(LiveDoc, api.conversationId, context))?.generation?.attempt ?? 1;
					await this.note(api, context, attempt > modelRetry.maxRetries);
					return undefined;
				},
			}),
			hook(CompactionTask, {
				beforeCompact: async (_compaction, api, context) => {
					await this.note(api, context, true);
					return undefined;
				},
			}),
		],
	});

	constructor(models: Pick<Models, "getModel" | "streamSimple">, job: ModelRef, standIns: readonly StandIn[]) {
		this.models = models;
		this.job = job;
		this.standIns = standIns;
	}

	private async note(api: HookApi, context: RunContext, last: boolean): Promise<void> {
		const sessionId = (await api.snapshot(ProviderDoc, api.conversationId, context))?.sessionId;
		if (sessionId !== undefined) this.sessions.set(sessionId, last);
	}

	private isJobModel(model: Model<Api>): boolean {
		return model.provider === this.job.provider && model.id === this.job.modelId;
	}

	/** Whether a conversation's request is one that may use stand-ins. */
	covers(model: Model<Api>, options: StreamOptions | undefined): boolean {
		return this.isJobModel(model) && options?.sessionId !== undefined && this.sessions.has(options.sessionId);
	}

	getModel: Models["getModel"] = (provider, modelId) => this.models.getModel(provider, modelId);

	/** One answer outside a conversation's run, which nothing retries: the next model is asked at once. */
	completeSimple = (model: Model<Api>, request: Request, options?: StreamOptions): Promise<AssistantMessage> =>
		(this.isJobModel(model) ? this.stream(model, request, options, true) : this.models.streamSimple(model, request, options)).result();

	/** `last`: a passing failure isn't tried again by the caller, so the next model is asked. */
	stream(model: Model<Api>, request: Request, options?: StreamOptions, last = this.sessions.get(options?.sessionId ?? "") ?? true): AssistantMessageEventStream {
		const out = createAssistantMessageEventStream();
		// A stand-in that can't see a picture would describe one it made up.
		const sees = hasImage(request);
		const standIns = this.standIns.filter((each) => {
			const found = this.models.getModel(each.provider, each.modelId);
			return found !== undefined && (!sees || found.input.includes("image"));
		});
		void (async () => {
			const tries = this.passed.up<StandIn>([this.job, ...standIns]);
			let refused: AssistantMessage | undefined;
			for (const [index, each] of tries.entries()) {
				const own = each === this.job;
				const answering = own ? model : this.models.getModel(each.provider, each.modelId)!;
				const held: AssistantMessageEvent[] = [];
				let passedOn = false;
				for await (const event of this.models.streamSimple(answering, request, own ? options : standInOptions(each, answering, options))) {
					if (!passedOn && event.type === "start") {
						held.push(event);
						continue;
					}
					if (event.type === "error" && event.reason === "error") {
						const error = event.error.errorMessage ?? "";
						const refusal = accountRefusal(error);
						const down = isRetryableAssistantError(event.error);
						// A stand-in may also refuse what the jobs' model takes; a chat too long for one is for its compaction.
						const next = refusal || (down ? last : !own && !isContextOverflow(event.error));
						if (next) this.passed.failed(each, error);
						if (refusal) refused ??= event.error;
						if (next && !passedOn && !options?.signal?.aborted) {
							if (index < tries.length - 1) break;
							// None is left to ask again: the first refusal is the one to put right.
							if (!down || refusal) event.error = refused ?? event.error;
						}
					}
					if (event.type === "done") this.passed.answered(each);
					passedOn = true;
					for (const early of held.splice(0)) out.push(early);
					out.push(event);
					if (event.type === "done" || event.type === "error") {
						out.end(event.type === "done" ? event.message : event.error);
						return;
					}
				}
				if (passedOn) break;
			}
			throw new Error("the stream ended without an answer");
		})().catch((error: unknown) => {
			const message: AssistantMessage = {
				role: "assistant",
				content: [],
				api: model.api,
				provider: model.provider,
				model: model.id,
				usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
				stopReason: "error",
				errorMessage: error instanceof Error ? error.message : String(error),
				timestamp: Date.now(),
			};
			out.push({ type: "error", reason: "error", error: message });
			out.end(message);
		});
		return out;
	}
}

/** The request's options as a stand-in takes them: its own thinking level and session where the request names none. */
function standInOptions(standIn: StandIn, model: Model<Api>, options: StreamOptions = {}): StreamOptions {
	const reasoning = options.reasoning ?? standIn.reasoning;
	const sessionId = options.sessionId ?? standIn.sessionId;
	const room = options.reasoning === undefined && reasoning !== undefined ? THINKING_TOKENS : 0;
	return {
		...options,
		...(reasoning !== undefined && { reasoning }),
		...(sessionId !== undefined && { sessionId }),
		...(options.maxTokens !== undefined && { maxTokens: Math.min(model.maxTokens, options.maxTokens + room) }),
		...unthinking(standIn, reasoning),
	};
}

/** One whole answer as a stream of it: a model asked for its answer at once (`completeSimple`), where a stream is read. */
export function answerStream(answer: Promise<AssistantMessage>): AssistantMessageEventStream {
	const out = createAssistantMessageEventStream();
	void answer.then(
		(message) => {
			if (message.stopReason === "error" || message.stopReason === "aborted") out.push({ type: "error", reason: message.stopReason, error: message });
			else out.push({ type: "done", reason: message.stopReason, message } as AssistantMessageEvent);
			out.end(message);
		},
		(error: unknown) => {
			const message = { role: "assistant", content: [], stopReason: "error", errorMessage: error instanceof Error ? error.message : String(error), timestamp: Date.now() } as unknown as AssistantMessage;
			out.push({ type: "error", reason: "error", error: message });
			out.end(message);
		},
	);
	return out;
}

/** Stamped on a stand-in's answer in a chat (`message.fallback`, as src/runner/relay-provider.ts `FallbackStamp`): the app says who answered. */
type Stamp = { readonly requested: string; readonly reasons: readonly string[]; readonly why: readonly { readonly model: string; readonly code: "failed"; readonly detail?: string }[] };

/**
 * The model a chat chose (Main, a thread, an agent, a coding session), when its provider is called with the Worker's
 * own key, and what answers in its place: the models that answer for a relayed one (`standIns`, in their order, the
 * chosen one left out). As for the jobs' model: at once when the provider refuses the account, after the usual retries
 * when it is down, one request at a time and never once part of an answer was passed on. A stand-in's answer says so
 * (`message.fallback`), and the app shows it as a line in the chat. When none answers, the chosen model's own failure
 * is the run's.
 */
export class ChatModels {
	/** The chats' provider sessions; true: their request is the last retry. */
	private readonly sessions = new Map<string, boolean>();
	private readonly passed = new PassedOver(PASS_OVER, (message) => console.log(`[chat model] ${message}`));
	private readonly models: Pick<Models, "getModel" | "streamSimple">;
	private readonly standIns: () => readonly ModelRef[];
	private readonly direct: (provider: string) => boolean;

	/** A chosen model's last failure, kept while it is passed over: what the chat is told of it meanwhile. */
	private readonly failures = new Map<string, Extract<AssistantMessageEvent, { type: "error" }>>();

	/** Installed for every chat. */
	readonly extension = defineExtension({
		name: "chat-stand-ins",
		hooks: [
			hook(GenerationTask, {
				beforeRequest: async (_request, api, context) => {
					const attempt = (await api.snapshot(LiveDoc, api.conversationId, context))?.generation?.attempt ?? 1;
					await this.note(api, context, attempt > modelRetry.maxRetries);
					return undefined;
				},
			}),
			// A chat's compaction asks its own model too, once, and nothing retries it.
			hook(CompactionTask, {
				beforeCompact: async (_compaction, api, context) => {
					await this.note(api, context, true);
					return undefined;
				},
			}),
		],
	});

	private async note(api: HookApi, context: RunContext, last: boolean): Promise<void> {
		const sessionId = (await api.snapshot(ProviderDoc, api.conversationId, context))?.sessionId;
		if (sessionId !== undefined) this.sessions.set(sessionId, last);
	}

	/** `direct`: whether a provider is called with the Worker's key (a relayed one has its own fallbacks). */
	constructor(models: Pick<Models, "getModel" | "streamSimple">, standIns: () => readonly ModelRef[], direct: (provider: string) => boolean) {
		this.models = models;
		this.standIns = standIns;
		this.direct = direct;
	}

	private others(model: Model<Api>, request: Request): Model<Api>[] {
		const sees = hasImage(request);
		return this.standIns()
			.filter((each) => !(each.provider === model.provider && each.modelId === model.id))
			.flatMap((each) => this.models.getModel(each.provider, each.modelId) ?? [])
			.filter((found) => !sees || found.input.includes("image"));
	}

	/** Whether a request is a chat's, for a model that has another to stand in. */
	covers(model: Model<Api>, options: StreamOptions | undefined): boolean {
		return options?.sessionId !== undefined && this.sessions.has(options.sessionId) && this.direct(model.provider);
	}

	/** One answer outside a run (a chat's compaction), which nothing retries: the next model is asked at once. */
	complete(model: Model<Api>, request: Request, options: StreamOptions | undefined, start: (model: Model<Api>, options: StreamOptions | undefined) => AssistantMessageEventStream): Promise<AssistantMessage> {
		return this.stream(model, request, options, start).result();
	}

	/**
	 * `start`: how a model is asked (the chosen one as the harness asks it). A chosen model that just failed isn't asked
	 * again while it is passed over: a run of many steps would wait out its retries at each one.
	 */
	stream(model: Model<Api>, request: Request, options: StreamOptions | undefined, start: (model: Model<Api>, options: StreamOptions | undefined) => AssistantMessageEventStream): AssistantMessageEventStream {
		const out = createAssistantMessageEventStream();
		const last = this.sessions.get(options?.sessionId ?? "") ?? true;
		const asked = { provider: model.provider, modelId: model.id };
		const found = this.others(model, request);
		const up = new Set(this.passed.up([asked, ...found.map((each) => ({ provider: each.provider, modelId: each.id }))]).map(modelKey));
		const others = found.filter((each) => up.has(modelKey({ provider: each.provider, modelId: each.id })));
		const kept = up.has(modelKey(asked)) ? undefined : this.failures.get(modelKey(asked));
		void (async () => {
			// The chosen model's failure, and a stand-in's passing one: asked again, it may answer.
			let own = kept;
			let passing: Extract<AssistantMessageEvent, { type: "error" }> | undefined;
			const reasons: string[] = kept === undefined ? [] : [`${modelKey(asked)}: ${kept.error.errorMessage || "failed"}`];
			for (const answering of [...(kept === undefined ? [model] : []), ...others]) {
				const first = answering === model;
				const ref = first ? asked : { provider: answering.provider, modelId: answering.id };
				const stamp: Stamp | undefined = first ? undefined : { requested: modelKey(asked), reasons: [...reasons], why: [{ model: modelKey(asked), code: "failed", ...(reasons[0] !== undefined && { detail: reasons[0].slice(reasons[0].indexOf(": ") + 2) }) }] };
				const stamped = (event: AssistantMessageEvent): AssistantMessageEvent => {
					if (stamp === undefined) return event;
					for (const message of [(event as { partial?: AssistantMessage }).partial, (event as { message?: AssistantMessage }).message, (event as { error?: AssistantMessage }).error]) if (message !== undefined) (message as AssistantMessage & { fallback?: Stamp }).fallback = stamp;
					return event;
				};
				const held: AssistantMessageEvent[] = [];
				let passedOn = false;
				let moved = false;
				// The chosen provider's key, should the request carry one, never reaches another provider.
				const { apiKey: _own, ...rest } = options ?? {};
				const started = first ? start(model, options) : start(answering, { ...rest, ...unthinking(ref, options?.reasoning) });
				for await (const event of started) {
					if (!passedOn && event.type === "start") {
						held.push(event);
						continue;
					}
					if (!passedOn && event.type === "error" && event.reason === "error" && !options?.signal?.aborted) {
						const error = event.error.errorMessage ?? "";
						// The chosen model hands over when its provider refuses the account, or is still down on the last retry; a
						// stand-in that fails in any way is passed by. A chat too long for the chosen model is for its compaction.
						const next = first ? accountRefusal(error) || (last && isRetryableAssistantError(event.error)) : true;
						if (next) {
							// A chat too long for a stand-in says nothing of how it is for the next chat.
							if (first || !isContextOverflow(event.error)) this.passed.failed(ref, error);
							reasons.push(`${modelKey(ref)}: ${error || "failed"}`);
							if (first) {
								own = event;
								this.failures.set(modelKey(asked), event);
							} else if (isRetryableAssistantError(event.error) && !accountRefusal(error)) passing ??= event;
							moved = true;
							break;
						}
					}
					if (event.type === "done") {
						this.passed.answered(ref);
						if (first) this.failures.delete(modelKey(asked));
					}
					passedOn = true;
					for (const early of held.splice(0)) out.push(stamped(early));
					out.push(stamped(event));
					if (event.type === "done" || event.type === "error") {
						out.end(event.type === "done" ? event.message : event.error);
						return;
					}
				}
				if (moved) continue;
				// A stream may end with its message alone, no event for it: that message is the answer.
				const message = await started.result();
				if (stamp !== undefined) (message as AssistantMessage & { fallback?: Stamp }).fallback = stamp;
				for (const early of held.splice(0)) out.push(stamped(early));
				out.end(message);
				return;
			}
			// None stood in. While the harness will ask again, a stand-in's passing failure is the one it gets, so it does;
			// at the end, the chosen model's own failure is the one to put right.
			const failure = (!last && passing !== undefined ? passing : (own ?? passing))!;
			out.push(failure);
			out.end(failure.error);
		})().catch((error: unknown) => {
			const message: AssistantMessage = {
				role: "assistant",
				content: [],
				api: model.api,
				provider: model.provider,
				model: model.id,
				usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
				stopReason: "error",
				errorMessage: error instanceof Error ? error.message : String(error),
				timestamp: Date.now(),
			};
			out.push({ type: "error", reason: "error", error: message });
			out.end(message);
		});
		return out;
	}
}
