import { type AgentChange, type ConversationId, configure, defineExtension, defineTool, type Harness, type ToolExecutionApi, UsageDoc } from "@earendil-works/pi-durable";
import { watchEvents } from "../conversations/events.ts";
import type { Usage } from "@earendil-works/pi-ai";
import type { Context } from "@earendil-works/chord/context";
import { Type } from "typebox";
import { type ChatOf, deliverToOf, mainChatOnly } from "../conversations/deliver.ts";
import { failureReason } from "../failures.ts";
import { tooLong } from "../too-long.ts";

/**
 * Helpers (subagents): the main agent hands a self-contained task to a helper, which works in its own conversation on a
 * small model and returns only its final answer. That keeps the main chat's context and memory small (the helper's
 * reading and tool output never enter them), and several helpers called in one turn run at once. Each helper is a
 * child conversation owned by the tool call (pi-durable's subagent pattern): aborting the call aborts it, and a rerun
 * after a crash finds the same child and submission. Spend and time are capped per helper. The main chat and threads
 * have helpers, and so do agents; a background helper reports into the chat that started it, and never into a temporary
 * chat's. An agent's background helper's report is work the agent didn't wait for, so its limits and pause gate it
 * (src/agents/caps.ts).
 */

export const HELPER_CAP_USD = 0.2;
export const helperTiming = { runMs: 10 * 60_000 };

/** The longest task a helper takes. Not the schema's maxLength: the tool refuses it, saying by how much (src/too-long.ts). */
export const HELPER_TASK_CHARS = 8_000;

const Parameters = Type.Object({
	task: Type.String({ description: `The whole task, self-contained: the helper does not see this chat. Say what to return. Under ${HELPER_TASK_CHARS.toLocaleString("en-US")} characters.`, minLength: 1 }),
	machine: Type.Optional(Type.Boolean({ description: "true to give the helper files and shell on the user's machine; default false (web and GitHub only)" })),
	background: Type.Optional(Type.Boolean({ description: "true to not wait: the helper works on its own and its answer comes into this chat as a message when done" })),
	title: Type.Optional(Type.String({ description: "background: a short name for it, shown when it reports", maxLength: 80 })),
});

export type HelperDeps = {
	readonly harness: () => Harness;
	/** The helper's model and extensions, with or without the machine; `parent` is the chat that starts it. */
	readonly agentFor: (machine: boolean, parent?: ConversationId) => AgentChange;
	readonly background?: () => { start(id: string, title: string, task: string, machine: boolean, deliverTo?: number): Promise<{ id: string }> };
	/** Which of the user's chats a conversation is; helpers work in all of them. */
	readonly chatOf?: ChatOf;
	/** A helper's conversation was made for this one: an agent's helper's spend counts against the agent (docs/threads.md §18.11). */
	readonly attribute?: (helper: ConversationId, parent: ConversationId, context: Context) => Promise<void>;
	/**
	 * A helper waited for is done, and its answer (whole, partial or none) goes back into the chat that started it: what
	 * it read comes with it (src/agent-do.ts, an integration's untrusted mark).
	 */
	readonly returned?: (helper: ConversationId, parent: ConversationId) => Promise<void>;
	/** After each of a helper's answers: why it stops now beyond its own limit (its agent's daily limit, src/agents/caps.ts). */
	readonly stopFor?: (helper: ConversationId) => Promise<string | undefined>;
};

function text(value: string, isError = false) {
	return { output: [{ type: "text" as const, text: value }], ...(isError && { isError: true }) };
}

/** A conversation's spend, summed over its models and tools, as one Usage. */
export async function spendOf(harness: Harness, id: ConversationId, context: Context): Promise<Usage> {
	const usage = await harness.snapshot(UsageDoc, id, context);
	const sum: Usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
	for (const u of [...Object.values(usage?.models ?? {}), ...Object.values(usage?.tools ?? {})] as Partial<Usage>[]) {
		sum.input += u.input ?? 0;
		sum.output += u.output ?? 0;
		sum.cacheRead += u.cacheRead ?? 0;
		sum.cacheWrite += u.cacheWrite ?? 0;
		sum.totalTokens += u.totalTokens ?? 0;
		for (const key of ["input", "output", "cacheRead", "cacheWrite", "total"] as const) sum.cost[key] += u.cost?.[key] ?? 0;
	}
	return sum;
}

export async function answerOf(harness: Harness, id: ConversationId, context: Context): Promise<string> {
	const conversation = await harness.conversation(id, context);
	const page = await conversation?.entries({}, 50, undefined, context);
	for (const entry of page?.items ?? []) {
		if (entry.kind !== "pi.assistant") continue;
		const content = (entry.model?.[0] as { content?: unknown } | undefined)?.content;
		const answer = Array.isArray(content) ? content.flatMap((part) => (part?.type === "text" ? [String(part.text)] : [])).join("\n").trim() : "";
		if (answer) return answer;
	}
	return "";
}

/**
 * Why a child's run gave no answer of its own, from its settled submission: its last words are then what it said on the
 * way, not an answer. None for a run that answered. One aborted was stopped by somebody: from here, and that reason
 * is already known and stands; or by a hook of its own, or before a restart that this call no longer remembers.
 */
export function unansweredWhy(settled: { readonly status: string; readonly reason?: string; readonly detail?: unknown } | undefined): string | undefined {
	if (settled?.status !== "unanswered") return undefined;
	if (settled.reason === "aborted") return "it was stopped before it answered";
	return `it ended without an answer (${failureReason(settled.reason, settled.detail)})`;
}

export type ChildRun = { readonly child: ConversationId; readonly answer: string; readonly usage: Usage; readonly stopped?: string };

/**
 * Run a child conversation for a tool call and wait for it (pi-durable's subagent pattern; the helper's and the
 * advisor's): owned by the call's task, so aborting the call aborts it, and a rerun after a crash finds the same child
 * and submission. It is stopped after `runMs`, and, when `capUsd` is given, after an answer that took its spend to it,
 * or one after which `stopFor` says why it stops (an agent's daily limit). Undefined when the child is gone.
 */
export async function runChild(
	api: ToolExecutionApi,
	context: Context,
	run: {
		readonly harness: Harness;
		/** The child's agent, set when it is made. */
		readonly agent: () => AgentChange;
		readonly content: string;
		readonly requestId: string;
		readonly runMs: number;
		readonly capUsd?: number;
		readonly attribute?: (child: ConversationId, parent: ConversationId, context: Context) => Promise<void>;
		readonly stopFor?: (child: ConversationId) => Promise<string | undefined>;
	},
): Promise<ChildRun | undefined> {
	const child = await api.commit(async (tx) => {
		// The ownership index remembers the child, so a rerun after a crash reuses it.
		const existing = (await tx.scanConversations({ ownerTaskId: api.taskId }, 1)).items[0];
		if (existing !== undefined) return existing.id;
		const created = await tx.createConversation({ ownership: { kind: "task", taskId: api.taskId } });
		await configure(tx, created.id, run.agent());
		return created.id;
	}, context);
	// Every run of the tool, so a rerun after a crash between the commit and this still records it.
	await run.attribute?.(child, api.conversationId, context);
	await api.details({ conversationId: child }, context);
	const { harness } = run;
	const handle = await api.conversation(child, context);
	if (handle === undefined) return undefined;

	let stopped: string | undefined;
	const stop = (why: string) => {
		if (stopped !== undefined) return;
		stopped = why;
		void handle.abort(context).catch(() => {});
	};
	const timer = setTimeout(() => stop(`it ran longer than ${Math.round(run.runMs / 1000)} s`), run.runMs);
	const capUsd = run.capUsd;
	const stream = capUsd === undefined && run.stopFor === undefined ? undefined : await watchEvents(harness, child, context);
	stream?.start(async (events) => {
		if (!events.some((event) => event.type === "message_end")) return;
		if (capUsd !== undefined && (await spendOf(harness, child, context)).cost.total >= capUsd) stop(`it reached the $${capUsd.toFixed(2)} limit`);
		const why = await run.stopFor?.(child).catch(() => undefined);
		if (why !== undefined) stop(why);
	});
	try {
		const submission = await handle.submit({ type: "input", content: run.content, requestId: run.requestId }, context);
		// Read first: a stop from here, made while this waited, is the reason that stands.
		const why = unansweredWhy(await submission.wait(context));
		stopped ??= why;
	} finally {
		clearTimeout(timer);
		await stream?.stop();
	}
	return { child, answer: await answerOf(harness, child, context), usage: await spendOf(harness, child, context), ...(stopped === undefined ? {} : { stopped }) };
}

export function helpersExtension(deps: HelperDeps) {
	const helper = defineTool({
		name: "helper",
		description: `Hand a self-contained task to a helper: a separate agent on a small, cheap model that works on its own and returns only its final answer, so its reading and tool output stay out of this chat. Use it for research, reading many pages or files, or digging through a repo when you need the conclusion, not the details. Call several in one turn to run them at once, or set background to not wait at all (for longer work; its answer arrives later as a message). It sees nothing of this chat, so put everything it needs in the task. Each stops at $${HELPER_CAP_USD.toFixed(2)} or ${helperTiming.runMs / 60_000} min.`,
		parameters: Parameters,
		replay: "safe",
		async execute(args, api, context) {
			const chat = (deps.chatOf ?? mainChatOnly)(api.conversationId);
			if (chat === undefined) return text("Helpers are only available in the user's chats.", true);
			const long = tooLong("A helper's task", args.task, HELPER_TASK_CHARS, "No helper was started.");
			if (long !== undefined) return text(long, true);
			const machine = args.machine === true;
			if (args.background === true) {
				// Its answer would come after the chat is gone, and its own conversation would outlive it: wait for it instead.
				if (chat === "temp") return text("Background helpers can't be started in a temporary chat: it is deleted when the user leaves it, and the helper would report after. Call the helper without background and wait for its answer.", true);
				const background = deps.background?.();
				if (background === undefined) return text("Background helpers aren't available here.", true);
				try {
					const run = await background.start(String(api.taskId), args.title ?? args.task.slice(0, 60), args.task, machine, deliverToOf(api.conversationId));
					return text(`Started background helper ${run.id}. Its answer will come into this chat as a message when it's done (at most ${HELPER_CAP_USD.toFixed(2)} dollars). Carry on meanwhile; tell the user it's running.`);
				} catch (error) {
					return text(error instanceof Error ? error.message : String(error), true);
				}
			}
			const run = await runChild(api, context, {
				harness: deps.harness(),
				agent: () => deps.agentFor(machine, api.conversationId),
				content: args.task,
				requestId: `helper:${api.taskId}`,
				runMs: helperTiming.runMs,
				capUsd: HELPER_CAP_USD,
				attribute: deps.attribute,
				stopFor: deps.stopFor,
			});
			if (run === undefined) return text("The helper's conversation is gone.", true);
			await deps.returned?.(run.child, api.conversationId);
			const { usage, answer, stopped } = run;
			const spent = `(helper spent $${usage.cost.total.toFixed(4)})`;
			if (stopped !== undefined) return { ...text(`The helper was stopped: ${stopped}.${answer ? ` Its last words:\n${answer}` : ""}\n${spent}`, true), usage };
			if (!answer) return { ...text(`The helper finished without an answer. ${spent}`, true), usage };
			return { ...text(`${answer}\n${spent}`), usage };
		},
	});
	return defineExtension({ name: "helpers", tools: [helper] });
}
