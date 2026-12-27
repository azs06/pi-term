import type { Context } from "@earendil-works/chord/context";
import type { Message, ToolCall } from "@earendil-works/pi-ai";
import {
	type ConversationId,
	type DocumentReader,
	defineExtension,
	defineTool,
	GenerationTask,
	hook,
	InboxDoc,
	LiveDoc,
	type ToolExecutionResult,
	ToolTask,
} from "@earendil-works/pi-durable";
import { Type } from "typebox";
import { harnessWrote } from "../harness-results.ts";
import {
	type Check,
	type Contract,
	type Contracts,
	decide,
	type Facts,
	freshAuto,
	isOpen,
	MAX_CHECK_CHARS,
	MAX_CHECKS,
	MAX_FILES,
	MAX_GOAL_CHARS,
	MAX_TEXT_CHARS,
	newInputs,
	noteCall,
	recordText,
	reminderText,
	TASK_CHECK_PREFIX,
	unmet,
} from "./contracts.ts";

/**
 * The agent's side of task contracts: the `task_contract` tool, and the hooks that carry an unfinished task on. A turn
 * that ends while the contract is "working" continues in the same run (pi-durable's `onYield`), so it is stored with
 * the answer it follows: a restart or a deploy neither loses it nor does it twice, a message of the user's that is
 * queued goes first, and stopping the run stops it.
 */

export const CONTRACT_TOOL = "task_contract";

export type ContractDeps = {
	readonly contracts: () => Contracts;
	/** The user's lasting chats only (the main chat, threads, coding sessions): why a contract can't be kept elsewhere. */
	readonly refused: (conversationId: ConversationId) => string | undefined;
	/** Which of these inputs are the user's own messages. */
	readonly fromUser: (inputs: readonly string[], context: Context) => Promise<readonly string[]>;
	/** What the chat waits on that its record doesn't say: an approval, a helper, a machine away. */
	readonly hold: (contract: Contract) => Promise<Facts["hold"]>;
	/** Dollars the chat's model calls cost since `since` (list price for a subscription's). */
	readonly spent: (conversationId: number, since: number) => number;
	/** A line saying what an outward call did, for the record; undefined for one that changed nothing outside. */
	readonly made: (call: Pick<ToolCall, "name" | "arguments">) => string | undefined;
	/** The machine the chat's tools last ran on. */
	readonly machine: (conversationId: ConversationId) => string | undefined;
	readonly untrusted: (conversationId: ConversationId) => Promise<boolean>;
	/** A record written after reading other people's words is shown to the model: this run holds them too. */
	readonly markUntrusted: (conversationId: ConversationId) => Promise<void>;
	/** PiTerm gave up carrying a task on: tell the user, in its chat. */
	readonly blocked: (contract: Contract, line: string) => void;
};

const CheckInput = Type.Object({
	text: Type.String({ description: "a testable check, e.g. 'the page returns 200', 'all 4 figures are on it'" }),
	by: Type.Optional(Type.Union([Type.Literal("agent"), Type.Literal("user")], { description: '"user" for what only a person can judge (looks, tone, taste); default "agent"' })),
});

const Parameters = Type.Object({
	action: Type.Union([Type.Literal("start"), Type.Literal("update"), Type.Literal("done"), Type.Literal("show"), Type.Literal("cancel")]),
	goal: Type.Optional(Type.String({ description: "start: the outcome, in a line" })),
	checks: Type.Optional(Type.Array(CheckInput, { description: `start: what says it is done (1 to ${MAX_CHECKS}); update: checks to add` })),
	met: Type.Optional(
		Type.Array(Type.Object({ check: Type.Integer({ minimum: 1, description: "its number" }), evidence: Type.String({ description: "what a tool result showed: a status code, output, a count, a URL you loaded" }) }), {
			description: "update, done: checks now met, each with its evidence",
		}),
	),
	progress: Type.Optional(Type.String({ description: "start, update: what is finished" })),
	next: Type.Optional(Type.String({ description: "start, update: what comes next" })),
	files: Type.Optional(Type.Array(Type.String(), { description: "start, update: the files involved" })),
	state: Type.Optional(Type.Union([Type.Literal("working"), Type.Literal("waiting"), Type.Literal("blocked")], { description: "update: waiting (on the user, a helper, a machine), blocked (can't go on), or working again" })),
	waiting_for: Type.Optional(Type.Union([Type.Literal("approval"), Type.Literal("user"), Type.Literal("helper"), Type.Literal("machine")], { description: "update with state waiting (default user)" })),
	reason: Type.Optional(Type.String({ description: "update: why it waits or is blocked, for the user" })),
	user_accepted: Type.Optional(Type.Boolean({ description: "done, after review: the user's latest message accepted the result" })),
});

const DESCRIPTION = `Keep a task contract for a request that takes several steps and ends in a result that can be checked (publish a page, fix and verify a bug, research then write it up). Call start before the work. Not for questions, chat, or anything one or two tool calls finish. While it is "working", PiTerm makes you carry on if your turn ends early, so before you end a turn to ask the user, wait for an approval, a helper or a machine, or give up, update the state to waiting or blocked. Mark a check met only with evidence from a tool result you saw; checks by "user" go to them for review. When every check is met call done. The user sees it as a card and can stop it.`;

type Args = {
	action: "start" | "update" | "done" | "show" | "cancel";
	goal?: string;
	checks?: readonly { text: string; by?: Check["by"] }[];
	met?: readonly { check: number; evidence: string }[];
	progress?: string;
	next?: string;
	files?: readonly string[];
	state?: "working" | "waiting" | "blocked";
	waiting_for?: Contract["waitingFor"];
	reason?: string;
	user_accepted?: boolean;
};

const out = (text: string, isError = false) => ({ output: [{ type: "text" as const, text }], ...(isError && { isError: true }) });
const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

/** A short stable name for a call: the same tool with the same arguments is the same. */
export function signature(call: Pick<ToolCall, "name" | "arguments">): string {
	const text = `${call.name} ${JSON.stringify(call.arguments ?? {})}`;
	let hash = 0x811c9dc5;
	for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193);
	return `${call.name}:${(hash >>> 0).toString(36)}:${text.length}`;
}

const runInputs = async (reader: DocumentReader, conversationId: ConversationId, context: Context) => ((await reader.snapshot(LiveDoc, conversationId, context))?.run?.inputs ?? []).map(String);

const textOf = (message: Message) => (typeof message.content === "string" ? message.content : message.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n"));

export function contractExtension(deps: ContractDeps) {
	const tool = defineTool({
		name: CONTRACT_TOOL,
		description: DESCRIPTION,
		parameters: Parameters,
		async execute(args: Args, api, context) {
			const refused = deps.refused(api.conversationId);
			if (refused !== undefined) return out(refused, true);
			const conversationId = api.conversationId as unknown as number;
			const contracts = deps.contracts();
			const inputs = await runInputs(api, api.conversationId, context);
			const untrusted = await deps.untrusted(api.conversationId);
			const users = await deps.fromUser(inputs, context);
			const seen = contracts.get(conversationId);
			if (seen?.untrusted === true && isOpen(seen)) await deps.markUntrusted(api.conversationId);
			// Read after the awaits above: nothing comes between reading it and writing it.
			const before = contracts.get(conversationId);
			const now = contracts.now();
			const files = args.files?.slice(0, MAX_FILES).map((file) => clip(file, 200));
			const fields = {
				...(args.progress !== undefined && { progress: clip(args.progress, MAX_TEXT_CHARS) }),
				...(args.next !== undefined && { next: clip(args.next, MAX_TEXT_CHARS) }),
				...(files !== undefined && { files }),
				...(untrusted && { untrusted: true as const }),
			};
			const added: Check[] = (args.checks ?? []).flatMap((check) => (check.text.trim() ? [{ text: clip(check.text.trim(), MAX_CHECK_CHARS), by: check.by ?? "agent" }] : []));

			if (args.action === "start") {
				const goal = args.goal?.trim();
				if (!goal || added.length === 0) return out("start needs a goal and at least one check.", true);
				if (added.length > MAX_CHECKS) return out(`At most ${MAX_CHECKS} checks.`, true);
				// Stopped means stopped: only a message of the user's that came after it starts a task again.
				if (before?.state === "stopped" && !users.some((input) => !(before.waitInputs ?? []).includes(input))) {
					return out(`The user stopped the task "${before.goal}". Don't take it up again unless they ask.`, true);
				}
				const open = before !== undefined && isOpen(before) ? before : undefined;
				const contract = contracts.put({
					id: `t${crypto.randomUUID().slice(0, 8)}`,
					conversationId,
					goal: clip(goal, MAX_GOAL_CHARS),
					checks: added,
					state: "working",
					// Outward actions of the task it replaces stay done, and its automatic turns stay spent.
					made: open?.made ?? (before?.state === "cancelled" ? before.made : []),
					seen: [],
					auto: before?.auto ?? freshAuto,
					inputs: [...new Set([...(before?.inputs ?? []), ...inputs])],
					createdAt: now,
					updatedAt: now,
					...fields,
				});
				return out(`${open ? `Replaced the task "${open.goal}". ` : ""}Task contract started; the user sees it as a card.\n${recordText(contract)}`);
			}
			if (before === undefined || before.state === "cancelled") return out("This chat has no task contract.", true);
			if (before.state === "stopped") return out("The user stopped that task. Don't take it up again unless they ask; then use start.", true);
			if (args.action === "show") return out(recordText(before));
			if (args.action === "cancel") {
				const { wake: _wake, ...kept } = before;
				contracts.put({ ...kept, state: "cancelled", updatedAt: now, endedAt: now });
				return out(`Cancelled the task "${before.goal}".`);
			}
			if (before.state === "done") return out("That task is done. Use start for a new one.", true);

			const checks = [...before.checks];
			let progressed = before.auto.progressed;
			for (const { check: n, evidence } of args.met ?? []) {
				const check = checks[n - 1];
				if (check === undefined) return out(`There is no check ${n}.`, true);
				if (check.by === "user") return out(`Check ${n} is the user's to judge: you can't mark it met. Call done when yours are met, and ask them to review it.`, true);
				if (before.seen.length === 0) return out(`Check ${n} isn't met yet: no tool call has succeeded since the contract started, so there is nothing to show for it. Do the work, then give what its result showed.`, true);
				if (evidence.trim().length < 3) return out(`Check ${n} needs evidence: what did a tool result show?`, true);
				if (!check.met) progressed = true;
				checks[n - 1] = { ...check, met: true, evidence: clip(evidence.trim(), MAX_TEXT_CHARS) };
			}
			if (checks.length + added.length > MAX_CHECKS) return out(`At most ${MAX_CHECKS} checks.`, true);
			checks.push(...added);
			const { waitingFor: _waiting, note: _note, waitInputs: _inputs, runnerId: _runner, endedAt: _ended, ...rest } = before;
			const next: Contract = { ...rest, checks, auto: { ...before.auto, progressed }, inputs: [...new Set([...before.inputs, ...inputs])], ...fields, updatedAt: now };

			if (args.action === "done") {
				const open = unmet(next, "agent");
				if (open.length > 0) {
					contracts.put({ ...next, ...held(before) });
					return out(`Not done: ${open.length === 1 ? "check" : "checks"} ${open.join(", ")} ${open.length === 1 ? "has" : "have"} no evidence yet. Verify ${open.length === 1 ? "it" : "them"}, or set the state to waiting or blocked and say why.`, true);
				}
				const theirs = unmet(next, "user");
				// Their acceptance counts only when they have written since it went to them for review.
				const accepted = args.user_accepted === true && before.state === "review" && users.some((input) => !(before.waitInputs ?? []).includes(input));
				if (theirs.length === 0 || accepted) {
					const all = next.checks.map((check) => (check.by === "user" ? { ...check, met: true as const, evidence: "Accepted by the user" } : check));
					contracts.put({ ...next, checks: all, state: "done", endedAt: now });
					return out("Task done. Tell the user the result, with the evidence that matters.");
				}
				contracts.put({ ...next, state: "review", note: "Ready for your review.", waitInputs: before.state === "review" ? before.waitInputs : inputs });
				return out(`Your checks are met. ${theirs.length === 1 ? "Check" : "Checks"} ${theirs.join(", ")} ${theirs.length === 1 ? "is" : "are"} the user's to judge: say what to look at, and that you are waiting for their review.`);
			}

			// A blocked task, or one under review, worked on after a message of the user's is working again.
			const revived = args.state === undefined && (before.state === "blocked" || before.state === "review") && before.auto.count === 0;
			const state = args.state ?? (revived ? "working" : before.state);
			const reason = args.reason?.trim();
			let contract: Contract = { ...next, state, ...(state === before.state && args.state === undefined ? held(before) : {}), ...(reason && state !== "working" && { note: clip(reason, MAX_TEXT_CHARS) }) };
			if (args.state === "waiting") {
				const waits = args.waiting_for ?? "user";
				const machine = waits === "machine" ? deps.machine(api.conversationId) : undefined;
				contract = { ...contract, waitingFor: waits, waitInputs: inputs, ...(machine !== undefined && { runnerId: machine }) };
			}
			contracts.put(contract);
			return out(recordText(contract));
		},
	});

	return defineExtension({
		name: "task-contract",
		tools: [tool],
		hooks: [
			hook(GenerationTask, {
				async beforeRequest(request, api, context) {
					const conversationId = api.conversationId as unknown as number;
					const contracts = deps.contracts();
					const found = contracts.get(conversationId);
					if (found === undefined) return undefined;
					const inputs = await runInputs(api, api.conversationId, context);
					const fromUser = (await deps.fromUser(inputs.filter((input) => !found.inputs.includes(input)), context)).length > 0;
					const contract = contracts.update(conversationId, (current) => newInputs(current, inputs, fromUser)) ?? found;
					// The reminder rides behind a message that has just come in, and is never stored: the rest of the run has
					// the tool's results, and what PiTerm itself says carries the record.
					// The prompt's later changes come as system messages after it.
					const last = request.messages.findLast((message) => (message.role as string) !== "system");
					// `includes`: Main's memory view goes in front of a run's first message.
					if (last?.role !== "user" || textOf(last).includes(TASK_CHECK_PREFIX)) return undefined;
					const text = reminderText(contract, api.now());
					if (text === undefined) return undefined;
					if (contract.untrusted === true) await deps.markUntrusted(api.conversationId);
					// Inside their message, not after it: some providers refuse two of the user's in a row.
					const content = typeof last.content === "string" ? [{ type: "text" as const, text: last.content }] : last.content;
					const added = { ...last, content: [...content, { type: "text" as const, text }] };
					return { messages: request.messages.map((message) => (message === last ? added : message)) };
				},
				async onYield(_answer, api, context) {
					const conversationId = api.conversationId as unknown as number;
					const contracts = deps.contracts();
					const found = contracts.get(conversationId);
					if (found === undefined || found.state !== "working") return undefined;
					const inputs = await runInputs(api, api.conversationId, context);
					const queued = ((await api.snapshot(InboxDoc, api.conversationId, context))?.items ?? []).some((item) => item.mode !== "write");
					const hold = await deps.hold(found);
					const untrusted = await deps.untrusted(api.conversationId);
					// Read again after those awaits: a Stop pressed meanwhile stands.
					const contract = contracts.get(conversationId);
					if (contract === undefined || contract.id !== found.id) return undefined;
					const decision = decide(contract, {
						taskId: String(api.taskId),
						queued,
						hold,
						spentUsd: contract.auto.since === undefined ? 0 : deps.spent(conversationId, contract.auto.since),
						inputs,
						now: api.now(),
					});
					if (decision.contract !== contract) contracts.put({ ...decision.contract, ...(untrusted && { untrusted: true as const }), updatedAt: api.now() });
					if (decision.blocked !== undefined) deps.blocked(decision.contract, decision.blocked);
					return decision.continue === undefined ? undefined : { kind: "continue" as const, continue: decision.continue };
				},
			}),
			hook(ToolTask, {
				async afterTool(call, result: ToolExecutionResult, api) {
					if (call.name === CONTRACT_TOOL || call.name === "react") return undefined;
					const contracts = deps.contracts();
					const conversationId = api.conversationId as unknown as number;
					const contract = contracts.get(conversationId);
					if (contract === undefined || !isOpen(contract)) return undefined;
					try {
						const wrote = harnessWrote(result);
						if (wrote === "never-ran") return undefined;
						const made = deps.made(call);
						if (wrote === "cut-off") {
							// It may have gone out: worth a look before it is tried again.
							if (made !== undefined) contracts.update(conversationId, (current) => ({ ...current, made: [...current.made, `${made} (cut off: may have happened, check first)`].slice(-30) }));
							return undefined;
						}
						if (result.isError !== true) contracts.update(conversationId, (current) => noteCall(current, signature(call), made));
					} catch (error) {
						// Keeping the record must never fail a call.
						console.warn(`task contract not updated: ${String(error)}`);
					}
					return undefined;
				},
			}),
		],
	});
}

/** What a contract carries while it waits or is blocked, kept when the state stays as it is. */
function held(contract: Contract): Partial<Contract> {
	const { waitingFor, note, waitInputs, runnerId } = contract;
	return { ...(waitingFor !== undefined && { waitingFor }), ...(note !== undefined && { note }), ...(waitInputs !== undefined && { waitInputs }), ...(runnerId !== undefined && { runnerId }) };
}

/** Outward calls the approval check doesn't stop for, but that must not happen twice either. */
export function localEffect(call: Pick<ToolCall, "name" | "arguments">): string | undefined {
	const args = (call.arguments ?? {}) as Record<string, unknown>;
	const said = (value: unknown) => clip(String(value ?? "?").split("\n")[0]!, 120);
	if (call.name === "app" && (args.action === "publish" || args.action === "demo" || args.action === "delete" || args.action === "unshare")) return `app ${args.action}: ${said(args.name)}`;
	if (call.name === "share_file") return `Shared the file ${said(args.path)}`;
	if (call.name === "send_email") return `Sent an email: ${said(args.subject)}`;
	if (call.name === "github_pr") return `Opened a pull request: ${said(args.repo)} ${said(args.head)}`;
	if (call.name === "remind" && args.action === "set") return `Set a reminder: ${said(args.text)}`;
	if (call.name === "agents" && args.action === "message") return `Messaged an agent: ${said(args.text)}`;
	if (call.name === "coding_session" && (args.action === "start" || args.action === "continue")) return `coding_session ${args.action}: ${said(args.task ?? args.message)}`;
	return undefined;
}
