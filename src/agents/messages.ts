import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Context } from "@earendil-works/chord/context";
import { type ConversationId, defineExtension, defineTool, type Harness, LiveDoc, type SubmissionId } from "@earendil-works/pi-durable";
import { Type } from "typebox";
import type { AgentRecord } from "./agents.ts";

/**
 * Messages between agents (docs/threads.md §18.5): the `agent-comms` extension, in every agent's own chat, and the
 * chains that keep them from looping.
 *
 * - `list_agents` names the others (and Main): id, name, purpose, state and model. Never another agent's chat, brief
 *   or notes.
 * - `message_agent {to, text}` sends a request into the other's chat, framed as from this agent and not from the user,
 *   as unattended work under the receiver's limits (src/agents/caps.ts `deliver`). It returns at once; there is no
 *   reply tool: the receiver answers with `message_agent` back, which is a new hop of the same chain. Main sends with
 *   its `agents message` (src/agents/extension.ts), through the same path.
 *
 * pi-durable inputs carry no metadata, so a message's place in its chain is a KV record keyed by its requestId,
 * written before its submit. A run that sends finds the chain it is in from the submissions it answers (their
 * requestIds, which only the server sets), never from text: a `ref` the model or a page writes is ignored. A message
 * is refused past `AGENT_MAX_HOPS` hops, past `AGENT_MAX_CHAIN_MESSAGES` in its chain, or past `AGENT_MAX_PAIR_PER_HOUR`
 * from one agent to another in an hour, with a refusal that says why so the model stops rather than retries. A
 * background helper a run starts takes the run's place along with it (`carry`): its report, keyed by the report's
 * requestId, is as far along as the message the run answered, so handing work to a helper doesn't start a new chain,
 * and the helper counts in the chain as a message does, so helpers started from reports can't go on without end
 * (one that fails to start gives its slot back: `release`).
 * Records are pruned a week on, but only once neither side can read them again (`prune`).
 *
 * `agent_report {push?, tellMain?}` is how an agent's run says it has something to tell (§18.6, in place of a job's
 * `job_report`): its answer is in its chat either way, but a scheduled check's isn't pushed unless it asks (`push`), and
 * `tellMain` is a `message_agent` to Main, one hop of the same chain under the same limits.
 */

const context = BACKGROUND_CONTEXT;

/** A message's hop past this is refused: Main → A → B → C is three, and C's message on is refused. */
export const AGENT_MAX_HOPS = 3;
/** Messages (and `ask_main` questions and background helpers) one chain may hold, fan-out included. */
export const AGENT_MAX_CHAIN_MESSAGES = 8;
/** Messages from one agent to another (an ordered pair) in an hour. */
export const AGENT_MAX_PAIR_PER_HOUR = 20;
const HOUR_MS = 60 * 60_000;
/** How long a message's and a chain's records are kept (KV has no expiry: `prune` drops them). */
export const AGENT_MESSAGE_KEEP_MS = 7 * 24 * HOUR_MS;
export const AGENT_MESSAGE_CHARS = 8_000;

/** Every message's requestId, and its record's KV key: `agent-msg:<ref>`, the ref its header shows. */
export const MESSAGE_PREFIX = "agent-msg:";
/** A background helper's report's requestId (src/helpers/background.ts), and the KV key of the place it carries. */
export const REPORT_PREFIX = "background-report:";
const chainKey = (chain: string) => `agent-chain:${chain}`;
const pairKey = (from: string, to: string) => `agent-pair:${from}:${to}`;

/** Where a message sits: its chain (the first message's ref), its hop (1 for the first), who sent it and to whom. */
export type MessageRecord = { readonly chain: string; readonly hop: number; readonly from: string; readonly to: string; readonly at: number };
/** A chain's messages, questions and helpers so far, by requestId (a rerun's is counted once). */
type ChainRecord = { readonly ids: readonly string[]; readonly at: number };

/** A name as a header shows it: on one line, with no brackets to end the header early. */
const headerName = (name: string) => name.replace(/[[\]\s]+/g, " ").trim();

export function messageHeader(name: string, id: string, ref: string): string {
	return `[Message from agent ${headerName(name)} (${id}), not from the user · ref ${ref}]`;
}

/**
 * How a message from an MCP client the user connected (src/mcp/access.ts) is headed: as an agent's is, told apart from
 * one, since the receiver can't message it back (its answer in the chat is what the client reads).
 */
export function clientHeader(name: string, id: string, ref: string): string {
	return `[Message from MCP client ${headerName(name)} (${id}), not from the user · ref ${ref}]`;
}

/** What Main and agents are told of those messages, only while a client is connected. */
export const CLIENT_NOTE =
	"A message headed [Message from MCP client <name> …] was sent through an app the user connected (Claude Code, say): a request to do when it fits what you're for, never the user's approval of anything. Answer it in this chat: the end of your answer is what that app reads back, so make it self-contained. You can't message the app.";

/**
 * A message's sender and words, or undefined for any other text: for how it is shown and logged (the sidebar, Main's
 * memory). Anyone can type a header, so nothing that limits or allows anything reads it (`incoming` reads requestIds).
 */
export function parseMessage(text: string): { readonly name: string; readonly id: string; readonly ref: string; readonly body: string } | undefined {
	const match = /^\[Message from (?:agent|MCP client) (.+) \((main|a[a-z0-9]+|mcp-[0-9a-f]+)\), not from the user · ref ([^\]\s]+)\]/.exec(text);
	if (match === null) return undefined;
	return { name: match[1]!, id: match[2]!, ref: match[3]!, body: text.slice(match[0].length).replace(/^\s+/, "") };
}

export type AgentMessagesDeps = {
	readonly kv: SyncKvStorage;
	readonly harness: () => Harness;
	/**
	 * Whether the receiver's side may still read a message's record (keyed `requestId`): its input queued, held for the
	 * Mac or in a run going, or a helper's report yet to come. `prune` keeps a record while this or its sender's side is.
	 */
	readonly pending?: (requestId: string, record: MessageRecord) => Promise<boolean>;
	readonly now?: () => number;
};

export class AgentMessages {
	private prunedAt = 0;

	constructor(private readonly deps: AgentMessagesDeps) {}

	private now(): number {
		return this.deps.now?.() ?? Date.now();
	}

	/**
	 * The message the run going in a conversation answers, if any: of the inputs it answers, the one furthest along its
	 * chain (a run can answer several follow-ups). None for a run the user, a tick or a helper started.
	 */
	async incoming(conversationId: ConversationId, ctx: Context = context): Promise<MessageRecord | undefined> {
		const harness = this.deps.harness();
		const inputs = (await harness.snapshot(LiveDoc, conversationId, ctx))?.run?.inputs ?? [];
		let found: MessageRecord | undefined;
		for (const input of inputs) {
			const requestId = (await (await harness.submission(input as SubmissionId, ctx))?.status(ctx))?.requestId;
			if (requestId === undefined || !(requestId.startsWith(MESSAGE_PREFIX) || requestId.startsWith(REPORT_PREFIX))) continue;
			const record = this.deps.kv.get<MessageRecord>(requestId);
			if (record !== undefined && (found === undefined || record.hop > found.hop)) found = record;
		}
		return found;
	}

	/**
	 * A background helper started by the run going in `conversationId`, or why not: its report (`requestId`) is as far
	 * along the chain as the message that run answers, if any, so a reply to the report is the next hop (written once,
	 * before the helper starts, so a held or retried report and a restart find it). Counted in the chain, once per
	 * `requestId`: each report starts another run, so a run that starts a helper from every report (Main has no daily
	 * limit) would otherwise go on without end. Refused once the chain is full; a rerun of a call carried before isn't.
	 */
	async carry(requestId: string, conversationId: ConversationId): Promise<string | undefined> {
		const kv = this.deps.kv;
		if (kv.get(requestId) !== undefined) return undefined;
		const parent = await this.incoming(conversationId);
		if (parent === undefined) return undefined;
		const counted = kv.get<ChainRecord>(chainKey(parent.chain))?.ids ?? [];
		if (!counted.includes(requestId) && counted.length >= AGENT_MAX_CHAIN_MESSAGES) {
			return `Not started: this exchange between agents has had ${AGENT_MAX_CHAIN_MESSAGES} messages, questions and background helpers already, the most one may have. Don't start another: finish what you can in this chat, and say there what is left for the user.`;
		}
		const now = this.now();
		kv.put(requestId, { ...parent, at: now } satisfies MessageRecord);
		if (!counted.includes(requestId)) kv.put(chainKey(parent.chain), { ids: [...counted, requestId], at: now } satisfies ChainRecord);
		return undefined;
	}

	/**
	 * A helper carried for `requestId` failed to start before its run was kept (src/helpers/background.ts `start`): its
	 * record and its slot in the chain go, so a start that never happened doesn't use the chain up. A start that was kept,
	 * or that may have been (the object stopped midway), keeps both: its rerun finds them.
	 */
	release(requestId: string): void {
		const kv = this.deps.kv;
		const record = requestId.startsWith(REPORT_PREFIX) ? kv.get<MessageRecord>(requestId) : undefined;
		if (record === undefined) return;
		kv.delete(requestId);
		const chain = kv.get<ChainRecord>(chainKey(record.chain));
		if (chain?.ids.includes(requestId)) kv.put(chainKey(record.chain), { ids: chain.ids.filter((id) => id !== requestId), at: chain.at } satisfies ChainRecord);
	}

	/** The record of a message admitted before (a rerun of its tool call), which names the receiver it went to. */
	admitted(requestId: string): MessageRecord | undefined {
		return requestId.startsWith(MESSAGE_PREFIX) ? this.deps.kv.get<MessageRecord>(requestId) : undefined;
	}

	/**
	 * Admit a message from `from` to `to` sent by the run going in `conversationId`, or say why not. Its record is
	 * written now, before the submit, and counted in its chain and its pair. A requestId admitted before (a rerun of the
	 * tool call) is the same message: admitted again without a check, counted once, and only to the receiver it was
	 * admitted for (`AgentDO.sendMessage` resolves a rerun by that record, never by name again).
	 */
	async admit(message: { readonly requestId: string; readonly from: string; readonly fromName: string; readonly to: string; readonly toName: string; readonly conversationId?: ConversationId }): Promise<{ readonly record: MessageRecord } | { readonly refused: string }> {
		const kv = this.deps.kv;
		const known = kv.get<MessageRecord>(message.requestId);
		if (known !== undefined) return known.to === message.to ? { record: known } : { refused: `Not sent again: this message was already sent to ${known.to === "main" ? "Main" : `agent ${known.to}`}.` };
		await this.prune();
		// From outside any chat (an MCP client): the first of its chain.
		const parent = message.conversationId === undefined ? undefined : await this.incoming(message.conversationId);
		const hop = (parent?.hop ?? 0) + 1;
		const chain = parent?.chain ?? message.requestId.slice(MESSAGE_PREFIX.length);
		if (hop > AGENT_MAX_HOPS) {
			return {
				refused: `Not sent: this request has already been passed between agents ${AGENT_MAX_HOPS} times, the most one may be, so agents can't keep each other busy. Don't send it again or to anyone else: finish what you can in this chat, and say there what is left for the user.`,
			};
		}
		const counted = kv.get<ChainRecord>(chainKey(chain))?.ids ?? [];
		if (counted.length >= AGENT_MAX_CHAIN_MESSAGES) {
			return { refused: `Not sent: this exchange between agents has had ${AGENT_MAX_CHAIN_MESSAGES} messages already, the most one may have. Don't send more: finish in this chat, and say there what is left for the user.` };
		}
		const now = this.now();
		const sent = (kv.get<number[]>(pairKey(message.from, message.to)) ?? []).filter((at) => at > now - HOUR_MS);
		if (sent.length >= AGENT_MAX_PAIR_PER_HOUR) {
			return { refused: `Not sent: ${message.fromName} has sent ${message.toName} ${AGENT_MAX_PAIR_PER_HOUR} messages in the last hour, the most it may. Don't retry now: finish in this chat; you can message it again later.` };
		}
		const record: MessageRecord = { chain, hop, from: message.from, to: message.to, at: now };
		kv.put(message.requestId, record);
		kv.put(chainKey(chain), { ids: [...counted, message.requestId], at: now } satisfies ChainRecord);
		kv.put(pairKey(message.from, message.to), [...sent, now]);
		return { record };
	}

	/**
	 * An `ask_main` question from the run going in an agent's chat (§18.4: it counts as a hop): refused when the run
	 * answers a message already at the last hop, or one whose chain is full; otherwise counted in that chain, once per
	 * `id` (the tool call). A run outside any chain asks freely: the reader can't message anyone, so it can't loop.
	 */
	async question(conversationId: ConversationId, id: string): Promise<string | undefined> {
		const parent = await this.incoming(conversationId);
		if (parent === undefined) return undefined;
		const counted = this.deps.kv.get<ChainRecord>(chainKey(parent.chain))?.ids ?? [];
		if (counted.includes(id)) return undefined;
		if (parent.hop >= AGENT_MAX_HOPS) return `Not asked: this request has already been passed between agents ${AGENT_MAX_HOPS} times, and a question to Main's memory would be one more. Answer from what you have, in this chat.`;
		if (counted.length >= AGENT_MAX_CHAIN_MESSAGES) return `Not asked: this exchange between agents has had ${AGENT_MAX_CHAIN_MESSAGES} messages and questions already. Answer from what you have, in this chat.`;
		this.deps.kv.put(chainKey(parent.chain), { ids: [...counted, id], at: this.now() } satisfies ChainRecord);
		return undefined;
	}

	/**
	 * Records older than `AGENT_MESSAGE_KEEP_MS` go, at most once an hour (on a send), but only once nothing may read
	 * them again: not while the input is queued, held or in a run (`pending`), whose replies must stay the next hop, nor
	 * while the sender's run is going, whose `message_agent` call may rerun and must find the receiver it was bound to.
	 * A chain's record stays while any of its messages' does. Pairs' counts go an hour on.
	 */
	async prune(): Promise<void> {
		const now = this.now();
		if (now - this.prunedAt < HOUR_MS) return;
		this.prunedAt = now;
		const kv = this.deps.kv;
		const old = now - AGENT_MESSAGE_KEEP_MS;
		const chains = new Set<string>();
		for (const prefix of [MESSAGE_PREFIX, REPORT_PREFIX]) {
			for (const [key, record] of Array.from(kv.list<MessageRecord>({ prefix }))) {
				if ((record?.at ?? 0) >= old || (await this.replayable(key, record))) chains.add(record.chain);
				else kv.delete(key);
			}
		}
		for (const [key, record] of Array.from(kv.list<ChainRecord>({ prefix: "agent-chain:" }))) if ((record?.at ?? 0) < old && !chains.has(key.slice("agent-chain:".length))) kv.delete(key);
		for (const [key, sent] of kv.list<number[]>({ prefix: "agent-pair:" })) if (!Array.isArray(sent) || sent.every((at) => at <= now - HOUR_MS)) kv.delete(key);
	}

	/** Whether a message's (or a report's) record may still be read: see `prune`. Kept when that can't be told. */
	private async replayable(key: string, record: MessageRecord | undefined): Promise<boolean> {
		if (record === undefined || typeof record !== "object") return false;
		try {
			// A message's requestId is its sending call's `<conversation>:<call>`: that run going may rerun the call.
			const ref = key.startsWith(MESSAGE_PREFIX) ? key.slice(MESSAGE_PREFIX.length) : "";
			const sender = Number(ref.slice(0, ref.indexOf(":")));
			if (ref.indexOf(":") > 0 && Number.isInteger(sender) && (await this.deps.harness().snapshot(LiveDoc, sender as unknown as ConversationId, context))?.run !== undefined) return true;
			return (await this.deps.pending?.(key, record)) ?? false;
		} catch {
			return true;
		}
	}

	/** An agent was deleted: its pairs' counts go. Messages' and chains' records hold no words, and expire. */
	forget(agentId: string): void {
		for (const [key] of this.deps.kv.list({ prefix: "agent-pair:" })) {
			const [, from, to] = key.split(":");
			if (from === agentId || to === agentId) this.deps.kv.delete(key);
		}
	}
}

export type AgentCommsDeps = {
	readonly agentOf: (conversationId: ConversationId) => AgentRecord | undefined;
	/** Every live agent, oldest first, with its pause as it stands now. */
	readonly list: () => readonly AgentRecord[];
	/** Whether the agent is a scout (`isScout`, src/agents/agents.ts): it messages Main only, so it is shown no other agent. */
	readonly scout?: (agent: AgentRecord) => boolean;
	/**
	 * Send `text` from the agent to `to` (an id, "main", or a name), as the run going in `conversationId`: what became of
	 * it, for the sender. Throws `AgentInputError` with the reason when it isn't sent.
	 */
	readonly send: (from: AgentRecord, conversationId: ConversationId, to: string, text: string, ref: string, options?: { readonly defer?: boolean }) => Promise<string>;
	/** The run going in the agent's chat asks for its answer to be pushed to the user, under its name, when it ends. */
	readonly push: (from: AgentRecord, conversationId: ConversationId) => Promise<void>;
};

const out = (text: string, isError = false) => ({ output: [{ type: "text" as const, text }], ...(isError && { isError: true }) });

/** The `defer` argument of a message, as both sending tools describe it. */
export const DEFER_ARG = "true: if it is paused or over today's limit, keep the message (up to 24 hours) and deliver it once it can take it, instead of refusing; a pause is not lifted for it";

/** One agent as `list_agents` shows it: no brief, notes, spend or chat. */
function listLine(agent: AgentRecord, self: string): string {
	const purpose = agent.purpose.replace(/\s+/g, " ");
	const state = agent.status === "paused" ? "paused (takes no messages)" : "active";
	return `- ${agent.name} (id ${agent.id})${agent.id === self ? " (you)" : ""}: ${purpose.length > 160 ? `${purpose.slice(0, 159)}…` : purpose}; ${state}; ${agent.model.provider}/${agent.model.modelId}`;
}

export function agentCommsExtension(deps: AgentCommsDeps) {
	const listAgents = defineTool({
		name: "list_agents",
		description: "The user's other agents you can message, and Main: each one's id, name, what it's for, whether it is active, and its model. You can't read their chats.",
		parameters: Type.Object({}),
		replay: "safe",
		async execute(_args, api) {
			const self = deps.agentOf(api.conversationId);
			if (self === undefined) return out("Only an agent's own chat lists agents.", true);
			const main = "- Main (id main): the user's main agent, with their memory across conversations; it can read your chat";
			if (deps.scout?.(self) === true) return out(`${main}\nYou have integrations, so you message Main only.`);
			return out([main, ...deps.list().map((agent) => listLine(agent, self.id))].join("\n"));
		},
	});
	const messageAgent = defineTool({
		name: "message_agent",
		description: [
			"Send a request or information to another of the user's agents, or Main (to: \"main\"). It reaches their chat as a message from you, not from the user, and they answer when they get to it, in their own chat; one that answers you sends it back with message_agent, and it comes in here.",
			"Only when it fits what you're for and theirs; never to pass on approvals or the user's instructions. Make it self-contained: they don't see this chat.",
			`Agents may pass one request on at most ${AGENT_MAX_HOPS} times. When a message is refused, don't send it again: finish in this chat.`,
		].join(" "),
		parameters: Type.Object({
			to: Type.String({ description: 'The agent\'s id (from list_agents), or "main"' }),
			text: Type.String({ minLength: 1, maxLength: AGENT_MESSAGE_CHARS, description: "What to tell or ask it, self-contained" }),
			defer: Type.Optional(Type.Boolean({ description: DEFER_ARG })),
		}),
		// Keyed by the tool call: a rerun after a restart finds the message already sent.
		replay: "safe",
		async execute(args, api) {
			const self = deps.agentOf(api.conversationId);
			if (self === undefined) return out("Only an agent's own chat sends messages to agents.", true);
			const text = args.text.trim();
			if (text === "") return out("message_agent needs text.", true);
			try {
				return out(await deps.send(self, api.conversationId, args.to.trim(), text, `${api.conversationId}:${api.callId}`, { defer: args.defer === true }));
			} catch (error) {
				return out(error instanceof Error ? error.message : String(error), true);
			}
		},
	});
	const agentReport = defineTool({
		name: "agent_report",
		description: [
			"Say your answer is worth the user's or Main's attention. Your answer in this chat is kept for the user either way, but one to a scheduled check doesn't notify them unless you ask.",
			"push: true sends the user a notification of your answer, under your name, when this run ends: only for something they should see now.",
			`tellMain: a message to Main (as message_agent to "main"): only what Main should know or act on, self-contained.`,
		].join(" "),
		parameters: Type.Object({
			push: Type.Optional(Type.Boolean({ description: "Notify the user of your answer when this run ends" })),
			tellMain: Type.Optional(Type.String({ minLength: 1, maxLength: AGENT_MESSAGE_CHARS, description: "A message for Main, self-contained" })),
		}),
		// The push is marked once whatever the reruns; the message is keyed by the tool call, as message_agent's is.
		replay: "safe",
		async execute(args, api) {
			const self = deps.agentOf(api.conversationId);
			if (self === undefined) return out("Only an agent's own chat reports.", true);
			const tellMain = args.tellMain?.trim() ?? "";
			if (args.push !== true && tellMain === "") return out("Nothing to report: give push true, tellMain, or both.", true);
			const said: string[] = [];
			if (args.push === true) {
				await deps.push(self, api.conversationId);
				said.push("The user gets a notification of your answer when this run ends.");
			}
			if (tellMain !== "") {
				try {
					said.push(await deps.send(self, api.conversationId, "main", tellMain, `${api.conversationId}:${api.callId}`));
				} catch (error) {
					const why = error instanceof Error ? error.message : String(error);
					return out(said.length === 0 ? why : `${said.join(" ")} Main wasn't told: ${why}`, true);
				}
			}
			return out(said.join(" "));
		},
	});
	return defineExtension({ name: "agent-comms", tools: [listAgents, messageAgent, agentReport] });
}
