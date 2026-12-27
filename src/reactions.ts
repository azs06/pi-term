import type { Context } from "@earendil-works/chord/context";
import { type Conversation, type ConversationId, defineExtension, defineTool, type EntryId, type EntryRecord, section } from "@earendil-works/pi-durable";
import { Type } from "typebox";
import { TASK_CHECK_PREFIX } from "./contracts/contracts.ts";
import type { Memory } from "./memory/memory.ts";

/**
 * Emoji reactions, both ways. The user's reaction to one of the agent's replies is a passive entry in the main chat (no
 * model call, so it is instant and free); memory logs it as the user's feedback, so the agent sees it on its next turn.
 * The agent reacts to the user's message with its `react` tool; the tool result's details say to which. The app folds
 * both onto the message they are for (public/app/state.js).
 */

/** The entry kind of the user's reaction (or taking one back); memory reads it as the user's (src/memory/log.ts). */
export const REACTION_KIND = "pt.reaction";
export type ReactionData = {
	/** The reply's transcript entry. */
	readonly entry: number;
	readonly emoji: string;
	/** False takes the reaction back. */
	readonly on: boolean;
	readonly at: number;
	/** The start of the reply, for memory's line. */
	readonly excerpt: string;
	/** The app's id for it, so the app can drop its own optimistic copy when this arrives. */
	readonly key?: string;
};
/** What the agent's `react` result carries in its details. */
export type AgentReaction = { readonly entry: number; readonly emoji: string; readonly on: boolean };

/** Only these are accepted, from either side; the app offers the first six first (public/app/state.js has the same list). */
export const REACTIONS: readonly string[] = ["👍", "👎", "❤️", "😂", "🎉", "😮", "🙏", "👀", "🔥", "✅", "❌", "💯", "🤔", "😢", "😅", "🙌", "👏", "⭐", "🚀", "💡", "⚠️", "😍", "🤯", "😴", "😎", "☕", "✨", "🐛", "📌", "🤝"];

const EXCERPT_CHARS = 80;

export function excerpt(text: string): string {
	const line = text.replace(/\s+/g, " ").trim();
	return line.length <= EXCERPT_CHARS ? line : `${line.slice(0, EXCERPT_CHARS).trimEnd()}…`;
}

type Block = { type: string; text?: string };

function textOf(entry: EntryRecord): string {
	const content = (entry.model?.[0] as { content?: unknown } | undefined)?.content;
	if (typeof content === "string") return content;
	return Array.isArray(content) ? (content as Block[]).filter((b) => b.type === "text").map((b) => b.text ?? "").join("\n") : "";
}

/** The line a model reads for a reaction of the user's: memory's in the main chat, the entry's own in a thread. */
export function reactionLine(data: Pick<ReactionData, "emoji" | "on" | "excerpt">): string {
	const what = data.on === false ? `took back their ${data.emoji} reaction to` : `reacted ${data.emoji} to`;
	return `(${what} your reply "${data.excerpt ?? ""}"; a reaction, not a request)`;
}

/**
 * The user reacting to one of the agent's replies (`entry`), or taking it back: a passive entry, no run. `forModel`:
 * the entry carries its own line for the model (a thread, which has no memory to log it; docs/threads.md §3.3).
 */
export async function userReaction(conversation: Conversation, entry: number, emoji: string, on: boolean, key: string | undefined, context: Context, forModel = false): Promise<void> {
	if (!REACTIONS.includes(emoji)) throw new Error("not one of the reactions");
	if (!Number.isInteger(entry)) throw new Error("no such message");
	// From the transcript, not the model's context: a reply behind a compaction's summary still shows in the app.
	const target = (await conversation.entries({ minEntryId: entry as unknown as EntryId, maxEntryId: entry as unknown as EntryId }, 1, undefined, context)).items[0];
	if (target?.kind !== "pi.assistant" || !textOf(target).trim()) throw new Error("only the agent's replies take reactions");
	const data: ReactionData = { entry, emoji, on: on !== false, at: Date.now(), excerpt: excerpt(textOf(target)), ...(key ? { key: key.slice(0, 64) } : {}) };
	const model = forModel ? { model: [{ role: "user" as const, content: reactionLine(data), timestamp: data.at }] } : {};
	// The app resends on reconnect with the same key; the request id makes that one reaction.
	await conversation.submit({ type: "write", entry: { kind: REACTION_KIND, data, ...model }, ...(data.key ? { requestId: `react:${data.key}` } : {}) }, context);
}

const ReactParameters = Type.Object({
	emoji: Type.String({ description: `One of: ${REACTIONS.join(" ")}` }),
	id: Type.Optional(Type.Integer({ description: "A memory message id of the user's to react to (from zoom); default: their latest message", minimum: 0 })),
	remove: Type.Optional(Type.Boolean({ description: "Take back a reaction you gave before" })),
});

const REACT_PROMPT = `You can react to the user's message with an emoji (the react tool), as people do in a chat. React when it says something a reply would only pad: thanks, good news, a done task, something funny. A reaction can go with a reply or stand in for one; don't react to every message. The user can react to your replies too; their reactions show in memory as their own lines, and are feedback to take into account, not requests.`;

export function reactionsExtension(deps: { root: () => Conversation; memory: () => Memory }) {
	const isRoot = (conversationId: ConversationId) => conversationId === deps.root().id;
	const fail = (text: string) => ({ output: [{ type: "text" as const, text }], isError: true });

	const react = defineTool({
		name: "react",
		description: "React to the user's message with an emoji (shown on their message), or take your reaction back.",
		parameters: ReactParameters,
		replay: "safe",
		async execute(args, api, context) {
			if (!isRoot(api.conversationId)) return fail("Reactions are only available in the main chat.");
			if (!REACTIONS.includes(args.emoji)) return fail(`Not one of the reactions: use one of ${REACTIONS.join(" ")}`);
			let entry: number | undefined;
			if (args.id !== undefined) {
				// Memory's `user` lines include notes and reactions of the user's; only a message they sent shows one.
				// Read directly from the transcript rather than `context()` so trimmed or large histories stay O(1).
				const message = deps.memory().store.message(args.id);
				const target =
					message === undefined
						? undefined
						: (await deps.root().entries({ minEntryId: message.entry as unknown as EntryId, maxEntryId: message.entry as unknown as EntryId }, 1, undefined, context)).items[0];
				if (message?.kind !== "user" || target?.kind !== "pi.user") return fail(`Message ${args.id} is not a message the user sent.`);
				entry = message.entry;
			} else {
				entry = await latestUserEntry(deps.root(), context);
			}
			if (entry === undefined) return fail("There is no message of the user's to react to.");
			const details: AgentReaction = { entry, emoji: args.emoji, on: args.remove !== true };
			return { output: [{ type: "text", text: args.remove ? `Took back ${args.emoji}.` : `Reacted ${args.emoji}.` }], details };
		},
	});

	return defineExtension({
		name: "reactions",
		tools: [react],
		sections: [section("reactions", ({ conversationId }) => (isRoot(conversationId) ? REACT_PROMPT : undefined))],
	});
}

const THREAD_REACT_PROMPT = `You can react to the user's message with an emoji (the react tool), as people do in a chat. React when it says something a reply would only pad: thanks, good news, a done task, something funny. A reaction can go with a reply or stand in for one; don't react to every message. The user can react to your replies too; their reactions show as their own short lines, and are feedback to take into account, not requests.`;

/** The user's latest message, wherever it is: a long run's own can be behind a compaction's summary by now. */
async function latestUserEntry(conversation: Conversation, context: Context): Promise<number | undefined> {
	let cursor: Parameters<Conversation["entries"]>[2];
	do {
		const page = await conversation.entries({}, 100, cursor, context);
		// Not PiTerm's own words carrying a task on (src/contracts/).
		const found = page.items.find((entry) => entry.kind === "pi.user" && !JSON.stringify(entry.model?.[0]?.content ?? "").includes(TASK_CHECK_PREFIX));
		if (found !== undefined) return found.id as unknown as number;
		cursor = page.next;
	} while (cursor !== undefined);
	return undefined;
}

/**
 * Reactions in a thread (docs/threads.md §3.3): the agent's `react` tool on the user's latest message, without memory
 * (which only the main chat has). The user's reactions there carry their own line for the model (`userReaction`).
 */
export function threadReactionsExtension(deps: { conversation: (id: ConversationId, context: Context) => Promise<Conversation | undefined> }) {
	const fail = (text: string) => ({ output: [{ type: "text" as const, text }], isError: true });
	const react = defineTool({
		name: "react",
		description: "React to the user's latest message with an emoji (shown on their message), or take your reaction back.",
		parameters: Type.Object({
			emoji: Type.String({ description: `One of: ${REACTIONS.join(" ")}` }),
			remove: Type.Optional(Type.Boolean({ description: "Take back a reaction you gave before" })),
		}),
		replay: "safe",
		async execute(args, api, context) {
			if (!REACTIONS.includes(args.emoji)) return fail(`Not one of the reactions: use one of ${REACTIONS.join(" ")}`);
			const conversation = await deps.conversation(api.conversationId, context);
			const entry = conversation && (await latestUserEntry(conversation, context));
			if (entry === undefined) return fail("There is no message of the user's to react to.");
			const details: AgentReaction = { entry, emoji: args.emoji, on: args.remove !== true };
			return { output: [{ type: "text", text: args.remove ? `Took back ${args.emoji}.` : `Reacted ${args.emoji}.` }], details };
		},
	});
	return defineExtension({ name: "thread-reactions", tools: [react], sections: [section("reactions", () => THREAD_REACT_PROMPT)] });
}
