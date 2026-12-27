import type { AssistantMessage, Message, Models } from "@earendil-works/pi-ai";
import {
	CompactionTask, GenerationTask, LiveDoc, ROOT_CONVERSATION_ID, type AnyTask, type EntryId,
	type ModelRef, type PhaseHandler, type RegistryReader, type Storage,
} from "@earendil-works/pi-durable";
import { summarizedMessages } from "../../node_modules/@earendil-works/pi-durable/dist/harness/compaction.js";
import { remoteGeneration, type AgentRuntime } from "./client.ts";
import { scheduledTools } from "./schedule.ts";
import { committedRound } from "./receipts.ts";
import { persistAttempt } from "./leases.ts";
import { MODEL, type Plan, type Round } from "./protocol.ts";
import { mainTranscript, summarySource } from "./transcript.ts";

type Phase = PhaseHandler<unknown, { model?: ModelRef; firstKept?: EntryId; tail?: EntryId; cutoff?: EntryId; attempt?: number }, unknown, unknown, object>;

/** Decorate context readers and the post-tool scheduling boundary. Their durable checkpoints, commits, hooks and
 * retry machinery are still the installed harness's. A stopped invocation cannot reuse another's references. */
export function runtimeRegistry(registry: RegistryReader, storage: Storage, durable: DurableObjectStorage, server: AgentRuntime,
	record: (reply: AssistantMessage, session?: string) => Promise<void>, writes: ReadonlySet<string>): RegistryReader {
	function wrap(run: Phase, phase: string): Phase {
		return async (task, runtime, context) => {
			if (runtime.conversationId !== ROOT_CONVERSATION_ID) return run(task, runtime, context);
			const checkpoint = task.state.checkpoint;
			const model = checkpoint.model ?? (await runtime.agent(context)).model;
			if (model?.provider !== "anthropic" || model.modelId !== MODEL) return run(task, runtime, context);
			let plan: Plan | undefined;
			const policy = runtime.settings;
			const constraints = phase === "request" ? {
				serial: (await runtime.agent(context)).tools.filter((tool) => writes.has(tool.name) ||
					tool.executionMode === "sequential" || policy.toolExecution === "sequential").map((tool) => tool.name),
				retryBaseMs: policy.retry.baseDelayMs,
			} : undefined;
			let selected: Message[] | undefined;
			let round: Round | undefined;
			const original = runtime.context.bind(runtime);
			const read: typeof runtime.context = async (id, ctx, options) => {
				if (id !== ROOT_CONVERSATION_ID) return original(id, ctx, options);
				const view = await mainTranscript(storage, ctx, options?.at, phase === "summarize");
				if (phase === "request") {
					const live = (await runtime.snapshot(LiveDoc, id, ctx))?.run;
					if (!live || live.taskId !== runtime.taskId || !options?.at) throw new Error("Stale runtime task");
					if (live.first !== undefined) {
						round = { first: Number(live.first), turn: live.turns, head: Number(view.head?.id ?? 0), cutoff: Number(options.at) };
					}
				}
				if (phase !== "summarize") return view;
				const cut = view.entries.findIndex((entry) => entry.id === checkpoint.firstKept);
				if (cut < 0) throw new Error("Missing runtime compaction boundary");
				selected = summarizedMessages(view, cut);
				// Preserve pi-durable's own template, timestamp, instructions and generation options.
				return { ...view, contributions: [] };
			};
			const send = ([target, request, options]: Parameters<Models["streamSimple"]>) => {
				if (target.provider !== model.provider || target.id !== MODEL || request.tools || request.systemPrompt ||
					!options?.sessionId || (phase === "summarize" && !selected)) throw new Error("Unexpected runtime request");
				const messages = selected;
				const cutoff = phase === "summarize" ? checkpoint.tail : checkpoint.cutoff;
				if ((phase !== "request" && phase !== "summarize") || cutoff === undefined || !checkpoint.attempt) throw new Error("Missing runtime cutoff");
				const persist = persistAttempt(durable, { task: Number(runtime.taskId), phase, attempt: checkpoint.attempt, cutoff: Number(cutoff) });
				const step = round;
				const readRound = step && (() => committedRound(storage, context, step, request.messages));
				return remoteGeneration({ ...server, persist, round: readRound, constraints, apply: (next) => { plan = next; } }, target, request, options, messages ? "summary" : "reply",
					messages && ((template) => summarySource(template, messages)));
			};
			const models = new Proxy(runtime.models, {
				get(target, key) {
					if (key === "streamSimple" && phase === "request") return (...args: Parameters<Models["streamSimple"]>) => send(args);
					if (key === "completeSimple" && phase === "summarize") return async (...args: Parameters<Models["completeSimple"]>) => {
						const reply = await send(args).result();
						await record(reply, args[2]?.sessionId);
						return reply;
					};
					const value = Reflect.get(target, key, target);
					return typeof value === "function" ? value.bind(target) : value;
				},
			});
			// The harness keys provider sessions and crash accounting by runtime identity. It creates a
			// private runtime per invocation, so scope the overrides to this phase and keep that identity.
			const descriptors = Object.getOwnPropertyDescriptors(runtime);
			const settingsOf = descriptors.settings.get;
			if (!settingsOf) throw new Error("Unsupported pi-durable settings accessor");
			Object.defineProperties(runtime, { context: { value: read }, models: { value: models },
				settings: { get() {
					const settings = settingsOf.call(runtime);
					if (!plan) return settings;
					return { ...settings, toolExecution: settings.toolExecution === "sequential" ? "sequential" : plan.execution,
						retry: { ...settings.retry, baseDelayMs: Math.max(settings.retry.baseDelayMs, plan.retryBaseMs) } };
				} },
			});
			try {
				await run(task, runtime, context);
			} finally {
				Object.defineProperties(runtime, { context: descriptors.context, models: descriptors.models, settings: descriptors.settings });
			}
		};
	}

	function decorate(task: AnyTask, names: string[]): AnyTask {
		const phases = { ...task.definition.phases };
		for (const name of names) {
			if (typeof phases[name] !== "function") throw new Error("Unsupported pi-durable runtime phase");
			phases[name] = wrap(phases[name] as Phase, name);
		}
		if (task === GenerationTask) phases.tools = scheduledTools(server, durable, writes) as Phase;
		return { definition: { ...task.definition, phases } };
	}
	const generation = decorate(GenerationTask, ["prepare", "request"]);
	const compaction = decorate(CompactionTask, ["select", "summarize"]);
	const substitute = (task: AnyTask) => task === GenerationTask ? generation : task === CompactionTask ? compaction : task;
	return {
		subscribe: (listener) => registry.subscribe(listener),
		snapshot() {
			const snapshot = registry.snapshot();
			return {
				installed: () => snapshot.installed(), extension: (name) => snapshot.extension(name),
				tools: () => snapshot.tools(), sections: () => snapshot.sections(),
				tasks: () => snapshot.tasks().map(substitute),
				task(name) {
					const task = snapshot.task(name);
					return task && substitute(task);
				},
			};
		},
	};
}
