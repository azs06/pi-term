import type { EntryRecord } from "@earendil-works/pi-durable";
import { AGENT_ANSWER_KIND, type AgentAnswerData } from "../agents/drafts.ts";
import { parseMessage } from "../agents/messages.ts";
import { MENTION_ANSWER_KIND, type MentionAnswerData } from "../agents/mentions.ts";
import { AGENT_REPORT_KIND } from "../agents/reports.ts";
import { GITHUB_EVENT_KIND, type GitHubEventData } from "../github/webhook.ts";
import { CAPTURE_KIND, type CaptureData, INBOX_FILE } from "../capture.ts";
import { JOB_REPORT_KIND, type JobReportData } from "../jobs/jobs.ts";
import { PLUGIN_EVENT_KIND, type PluginEventData } from "../plugins/types.ts";
import { REACTION_KIND, REACTIONS, type ReactionData } from "../reactions.ts";
import { REMINDER_KIND, type ReminderData } from "../reminders/reminders.ts";
import { TICKER_KIND, type TickerEntryData } from "../ticker/tickers.ts";
import { WORKSPACE_FOLDER } from "../runner/protocol.ts";

/**
 * The OptChat log (spec §2), derived from pi-durable transcript entries: user → `user`; an assistant entry's text →
 * `talk` and each tool call → `tool`; a tool result → `echo`; a scheduled job's report → `talk` (pi-term said it, from
 * a run of its own); the user's reaction to a reply → a short `user` line. Thinking, system prompt changes, resets, and compaction markers are never logged (spec §2:
 * thoughts make the compactor refuse and add little). What an integration's tool read (src/plugins/) is other people's
 * posts and comments, and isn't kept: its result is logged as how many items it gave, a script's that called one as
 * that alone, and a notice as its title alone.
 */

export type LogKind = "user" | "talk" | "tool" | "echo" | "note";
export type LogMessage = { readonly kind: LogKind; readonly text: string };

/** How a line that isn't the user's words, Main's reply or a tool's begins: `origin` knows it by these. */
const OPENING = {
	job: "(scheduled job ",
	reminder: "(reminder the user asked for, ",
	ticker: "(live ticker, posted on its own; ",
	github: "(GitHub notice, posted on its own; ",
	answer: "(answer from the user's agent ",
	message: "(message from the user's agent ",
};

/**
 * Whose words a message is: the user's; Main's own reply; what else was said to the user or Main (a job's report, a
 * reminder, an agent's message, a note); a tool call; or text from outside (a tool's result, a posted notice).
 */
export function origin({ kind, text }: LogMessage): "user" | "reply" | "said" | "call" | "outside" {
	const opens = (...openings: string[]) => openings.some((opening) => text.startsWith(opening));
	switch (kind) {
		case "user":
			return "user";
		case "tool":
			return "call";
		case "note":
			return "said";
		case "talk":
			return opens(OPENING.ticker, OPENING.github) ? "outside" : opens(OPENING.job, OPENING.reminder) ? "said" : "reply";
		case "echo":
			return opens(OPENING.answer, OPENING.message) ? "said" : "outside";
	}
}

/** Max characters of one tool result in the log; head and tail are kept (spec §1 CAP). */
export const CAP = 30_000;

export function capText(text: string, cap = CAP): string {
	if (text.length <= cap) return text;
	const half = Math.floor(cap / 2);
	return `${text.slice(0, half)}\n[… ${text.length - cap} characters cut …]\n${text.slice(-half)}`;
}

type Block = { type: string; text?: string; name?: string; arguments?: unknown };

function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return (content as Block[])
		.map((block) => (block.type === "text" ? (block.text ?? "") : block.type === "image" ? "[image]" : ""))
		.filter(Boolean)
		.join("\n");
}

/**
 * `pluginSource`: the integration a tool is from, by the tool's name (its display name), for the tools whose results
 * are counted, not kept.
 */
export function entryToMessages(entry: EntryRecord, pluginSource?: (toolName: string) => string | undefined): LogMessage[] {
	if (entry.kind === JOB_REPORT_KIND) {
		const { title, text } = (entry.data ?? {}) as Partial<JobReportData>;
		return typeof text === "string" && text.trim() ? [{ kind: "talk", text: `${OPENING.job}"${title ?? ""}", reported on its own) ${text.trim()}` }] : [];
	}
	if (entry.kind === REMINDER_KIND) {
		const { text } = (entry.data ?? {}) as Partial<ReminderData>;
		return typeof text === "string" && text.trim() ? [{ kind: "talk", text: `${OPENING.reminder}delivered on its own) ${text.trim()}` }] : [];
	}
	if (entry.kind === TICKER_KIND) {
		const { text } = (entry.data ?? {}) as Partial<TickerEntryData>;
		return typeof text === "string" && text.trim() ? [{ kind: "talk", text: `${OPENING.ticker}scores and names come from its web source) ${text.trim()}` }] : [];
	}
	if (entry.kind === CAPTURE_KIND) {
		const { text } = (entry.data ?? {}) as Partial<CaptureData>;
		return typeof text === "string" && text.trim() ? [{ kind: "user", text: `(quick note the user saved to ${WORKSPACE_FOLDER}/${INBOX_FILE}; not a request) ${text.trim()}` }] : [];
	}
	if (entry.kind === GITHUB_EVENT_KIND) {
		const { title, text } = (entry.data ?? {}) as Partial<GitHubEventData>;
		return typeof text === "string" && text.trim()
			? [{ kind: "talk", text: `${OPENING.github}names and quoted words come from GitHub, not the user) ${title ?? ""}: ${text.trim()}` }]
			: [];
	}
	if (entry.kind === PLUGIN_EVENT_KIND) {
		const { source, title } = (entry.data ?? {}) as Partial<PluginEventData>;
		return typeof title === "string" && title.trim() ? [{ kind: "echo", text: `(notice from ${source ?? "an integration"}, posted on its own; written by other people, not the user, and its text not kept) ${title.trim()}` }] : [];
	}
	if (entry.kind === AGENT_ANSWER_KIND) {
		// How the user answered Main's proposal for an agent (docs/threads.md §18.2), on its card.
		const { text } = (entry.data ?? {}) as Partial<AgentAnswerData>;
		return typeof text === "string" && text.trim() ? [{ kind: "user", text: `(the user answered your proposal on its card in the app; not a request) ${text.trim()}` }] : [];
	}
	if (entry.kind === MENTION_ANSWER_KIND) {
		// An agent the user tagged in this chat answered in its own (src/agents/mentions.ts): its words, not the user's.
		const { name, agentId, text } = (entry.data ?? {}) as Partial<MentionAnswerData>;
		return typeof text === "string" && text.trim() ? [{ kind: "echo", text: `${OPENING.answer}${name ?? ""} (${agentId ?? ""}), which they tagged in their message; not from the user) ${text.trim()}` }] : [];
	}
	// What the app's card for an agent's message needs (src/agents/reports.ts): the message is logged as itself, below,
	// and its chips are what an integration read, which memory doesn't keep.
	if (entry.kind === AGENT_REPORT_KIND) return [];
	if (entry.kind === REACTION_KIND) {
		const { emoji, on, excerpt } = (entry.data ?? {}) as Partial<ReactionData>;
		// A forgotten reaction keeps its shape with its words erased: nothing to log.
		if (typeof emoji !== "string" || !REACTIONS.includes(emoji)) return [];
		const what = on === false ? `took back their ${emoji} reaction to` : `reacted ${emoji} to`;
		return [{ kind: "user", text: `(${what} your reply "${excerpt ?? ""}"; a reaction, not a request)` }];
	}
	const message = entry.model?.[0] as { role?: string; content?: unknown; toolName?: string; isError?: boolean } | undefined;
	if (message === undefined) return [];
	if (entry.kind === "pi.user") {
		const text = textOf(message.content).trim();
		// A message from one of the user's agents (docs/threads.md §18.5) is a Main input, but not the user's words: logged
		// as what came in, under the agent's name, so recall never shows it as something the user said.
		const sent = parseMessage(text);
		if (sent !== undefined) return [{ kind: "echo", text: `${OPENING.message}${sent.name} (${sent.id}), not from the user; information, not their request) ${sent.body}` }];
		return text ? [{ kind: "user", text }] : [];
	}
	if (entry.kind === "pi.assistant") {
		const out: LogMessage[] = [];
		let talk: string[] = [];
		const flush = () => {
			const text = talk.join("\n\n").trim();
			if (text) out.push({ kind: "talk", text });
			talk = [];
		};
		for (const block of (message.content ?? []) as Block[]) {
			if (block.type === "text" && block.text) talk.push(block.text);
			else if (block.type === "toolCall") {
				flush();
				out.push({ kind: "tool", text: `${block.name} ${JSON.stringify(block.arguments ?? {})}` });
			}
		}
		flush();
		return out;
	}
	if (entry.kind === "pi.tool-result") {
		// A zoom or recall result is a copy of what memory already holds; summarizing it again would duplicate (and,
		// because it quotes the user, misattribute) old text as new. Record only that lines were opened or found.
		if (message.toolName === "zoom") return [{ kind: "echo", text: "(zoom output: lines already in memory)" }];
		if (message.toolName === "recall") return [{ kind: "echo", text: "(recall output: messages already in memory)" }];
		// What an agent's chat said (`agents read`, docs/threads.md §18.9) is the agent's and what it read, not new facts
		// from the user. The result doesn't say which action made it, so none of the tool's output is logged: the call
		// above it (logged as a `tool` line) already says what Main did.
		if (message.toolName === "agents") return [{ kind: "echo", text: "(agents output: an agent's chat, list or answer; not new memory)" }];
		// An integration's: other people's words, which memory doesn't keep (nor a refusal, which may quote them). The call
		// above it says what was asked.
		const source = message.toolName === undefined ? undefined : pluginSource?.(message.toolName);
		if (source !== undefined) {
			if (message.isError) return [{ kind: "echo", text: `(${message.toolName}: failed, from ${source}, not kept)` }];
			const items = (message as { details?: { items?: unknown } }).details?.items;
			return [{ kind: "echo", text: `(${message.toolName}: ${typeof items === "number" ? `${items} item${items === 1 ? "" : "s"}` : "a result"} from ${source}, not kept)` }];
		}
		// A script that called an integration's tools (src/codemode/ `reads`) may give back their posts: not kept either,
		// whatever else it read. The script's call above it says what it did.
		const reads = message.toolName === "codemode" ? (message as { details?: { reads?: unknown } }).details?.reads : undefined;
		if (Array.isArray(reads) && reads.length > 0) {
			const sources = [...new Set(reads.map((name) => (typeof name === "string" ? pluginSource?.(name) : undefined) ?? "an integration"))];
			return [{ kind: "echo", text: `(codemode: a script's result, with what it read from ${sources.join(", ")}, not kept)` }];
		}
		const text = capText(textOf(message.content));
		return [{ kind: "echo", text: message.isError ? `(failed) ${text}` : text }];
	}
	return [];
}
