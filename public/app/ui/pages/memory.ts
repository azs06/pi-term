/*
 * What the Memory page shows, worked out from GET /memory?view (src/memory/): the view the agent carries into every
 * turn, a list of lines `id+n|text`, oldest first, each standing for messages id..id+n-1.
 *
 * A line is one of two things. Written by the compactor, it is the agent's own summary of its messages: prose, with no
 * kind in front (and a line not built yet reads PLACEHOLDER). Short enough to keep as it is, it is the messages
 * themselves, word for word: `user: …`, `talk: …`, `tool: name {args}`, `echo: result`, `note: …` (src/memory/log.ts),
 * several joined into one line when two short ones were merged (the render turns their newlines into spaces).
 *
 * The page leads with the summaries and notes, the memory in the agent's words; under them the word-for-word messages,
 * grouped into exchanges (a message of yours and what followed it until your next one), a tool call and its result as
 * one item. Everything here is the data, sorted and labelled; nothing is summarized that the data doesn't say.
 */

/** One line of the view. */
export type MemoryLine = { id: number; n: number; text: string };
export type Kind = "user" | "talk" | "tool" | "echo" | "note";

/** src/memory/view.ts PLACEHOLDER: a line whose summary isn't written yet. */
export const PLACEHOLDER = "(not summarized yet: zoom it)";
/** src/memory/erase.ts FORGOTTEN: what a forgotten message reads as. */
export const FORGOTTEN = "(forgotten at the user's request)";

const PREFIX = /^(user|talk|tool|echo|note): /;
/** Where a merged line's next message starts: a space, then a kind and its colon. */
const JOIN = / (?=(?:user|talk|tool|echo|note): )/g;

/** One message, and the line of the view it is in (what Correct and Forget act on). */
export type Message = { id: number; kind: Kind; text: string; line: MemoryLine };

/** A summary or note: the agent's memory in its own words. */
export type Summary = { line: MemoryLine; text: string; state: "summary" | "note" | "pending" };

/** A tool call and its result, as one thing; `name` and `brief` come from the call's own words. */
export type ToolItem = { type: "tool"; call: Message; result?: Message; name: string; brief: string; args: string };
export type Item = { type: "message"; message: Message } | ToolItem;

/** An exchange: a message of yours and what followed it, oldest first inside; `label` and `detail` say what is in it. */
export type Group = { key: string; items: Item[]; first: number; last: number; lead?: Message; tag: string; label: string; detail: string };

/** The messages a word-for-word line holds: one, or the several a merge joined (only when they split into exactly n). */
export function messagesOf(line: MemoryLine): Message[] | undefined {
	const found = line.text.match(PREFIX);
	if (!found) return undefined;
	if (line.n > 1) {
		const parts = line.text.split(JOIN);
		if (parts.length === line.n && parts.every((part) => PREFIX.test(part))) {
			return parts.map((part, k) => {
				const kind = part.match(PREFIX)![1] as Kind;
				return { id: line.id + k, kind, text: part.replace(PREFIX, ""), line };
			});
		}
	}
	return [{ id: line.id, kind: found[1] as Kind, text: line.text.slice(found[0].length), line }];
}

/** The keys a call's arguments are most often told by, in the order they read best. */
const BRIEF_KEYS = ["action", "title", "text", "query", "q", "path", "url", "command", "name", "repo", "message"];

/** A tool call's line, `name {json}`: its name, a few words from its arguments, and the arguments as they came. */
export function toolCall(text: string): { name: string; brief: string; args: string } {
	const space = text.indexOf(" ");
	const name = space < 0 ? text : text.slice(0, space);
	const args = space < 0 ? "" : text.slice(space + 1);
	let brief = "";
	try {
		const parsed = JSON.parse(args) as unknown;
		if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
			const values = BRIEF_KEYS.map((key) => (parsed as Record<string, unknown>)[key])
				.filter((value): value is string | number => (typeof value === "string" && value.trim() !== "") || typeof value === "number")
				.slice(0, 2)
				.map((value) => clip(String(value), 60));
			brief = values.join(" · ");
		}
	} catch {
		brief = clip(args, 80);
	}
	return { name, brief, args };
}

/** `text` on one line, cut at `most` characters with an ellipsis. */
export function clip(text: string, most: number): string {
	const line = text.replace(/\s+/g, " ").trim();
	return line.length <= most ? line : `${line.slice(0, most - 1).trimEnd()}…`;
}

/** What a kind of message is, in the person's words. */
export const KIND_LABELS: Record<Kind, string> = { user: "You", talk: "Reply", tool: "Tool", echo: "Result", note: "Note" };

/** Pair each result with the first call before it still waiting for one (several calls answer in order). */
function itemsOf(messages: Message[]): Item[] {
	const items: Item[] = [];
	const waiting: ToolItem[] = [];
	for (const message of messages) {
		if (message.kind === "tool") {
			const item: ToolItem = { type: "tool", call: message, ...toolCall(message.text) };
			items.push(item);
			waiting.push(item);
		} else if (message.kind === "echo" && waiting.length > 0) {
			waiting.shift()!.result = message;
		} else {
			items.push({ type: "message", message });
		}
	}
	return items;
}

/** "Used date, remind and schedule · replied": what an exchange did, from its items. */
export function describe(items: Item[]): string {
	const tools = [...new Set(items.filter((item): item is ToolItem => item.type === "tool").map((item) => item.name))];
	const replies = items.filter((item) => item.type === "message" && item.message.kind === "talk").length;
	const results = items.filter((item) => item.type === "message" && item.message.kind === "echo").length;
	const named = tools.length <= 3 ? listed(tools) : `${listed(tools.slice(0, 3))} and ${tools.length - 3} more`;
	return [tools.length ? `Used ${named}` : "", results ? `${results} ${results === 1 ? "notice" : "notices"}` : "", replies ? (replies === 1 ? "replied" : `replied ${replies} times`) : ""]
		.filter(Boolean)
		.join(" · ")
		.replace(/^./, (first) => first.toUpperCase());
}

/** "a", "a and b", "a, b and c". */
function listed(words: string[]): string {
	return words.length <= 1 ? (words[0] ?? "") : `${words.slice(0, -1).join(", ")} and ${words.at(-1)}`;
}

/**
 * The page's two parts from the view: the summaries and notes, newest first, and the word-for-word messages in
 * exchanges, newest first (oldest first inside each), along with how many UTF-8 bytes each half takes in the live view.
 * An exchange starts at each message of yours; messages before the first (a job's report, a reminder) make one of their own.
 */
export function buildMemory(lines: MemoryLine[]): { summaries: Summary[]; groups: Group[]; summaryBytes: number; verbatimBytes: number } {
	const summaries: Summary[] = [];
	const messages: Message[] = [];
	let summaryBytes = 0;
	let verbatimBytes = 0;
	for (const line of lines) {
		const size = byteSize(line.text);
		if (line.text === PLACEHOLDER) {
			summaries.push({ line, text: line.text, state: "pending" });
			summaryBytes += size;
			continue;
		}
		const found = messagesOf(line);
		if (found === undefined) {
			summaries.push({ line, text: line.text, state: "summary" });
			summaryBytes += size;
		} else if (found.length === 1 && found[0]!.kind === "note") {
			summaries.push({ line, text: found[0]!.text, state: "note" });
			summaryBytes += size;
		} else {
			messages.push(...found);
			verbatimBytes += size;
		}
	}
	const runs: Message[][] = [];
	for (const message of messages) {
		if (message.kind === "user" || runs.length === 0 || onItsOwn(message)) runs.push([message]);
		else runs.at(-1)!.push(message);
	}
	const groups = runs.map((run): Group => {
		const items = itemsOf(run);
		const lead = run[0]!.kind === "user" ? run[0] : undefined;
		const first = run[0]!.id;
		const last = run.at(-1)!.id;
		// Headed by your message, else by the first message that came on its own (or the first there is).
		const head = labelOf(lead ?? run[0]!);
		const rest = items.slice(1);
		return { key: `${first}-${last}`, items, first, last, lead, tag: lead ? "You" : head.label, label: clip(head.body, 120), detail: describe(rest) };
	});
	return { summaries: summaries.reverse(), groups: groups.reverse(), summaryBytes, verbatimBytes };
}

/**
 * A message that came on its own, not in answer to you (src/memory/log.ts marks each so: a job's report, a reminder, a
 * ticker, a GitHub or integration notice): it starts an exchange of its own.
 */
const ON_ITS_OWN = /^\((?:scheduled job .*reported on its own|reminder the user asked for, delivered on its own|live ticker, posted on its own|GitHub notice, posted on its own|notice from .*posted on its own)/;
export function onItsOwn(message: Message): boolean {
	return (message.kind === "talk" || message.kind === "echo") && ON_ITS_OWN.test(message.text);
}

/**
 * What a message is called on the page, and its words: "You", "Reply"; for one that came on its own, what its marker
 * says it is ("Report from Kyoto daily weather brief", "Reminder", "Notice from X") and the words after the marker.
 */
export function labelOf(message: Message): { label: string; body: string } {
	if (!onItsOwn(message)) return { label: message.kind === "echo" ? "Notice" : KIND_LABELS[message.kind], body: message.text };
	const text = message.text;
	const body = text.slice(text.indexOf(") ") + 2);
	const job = text.match(/^\(scheduled job "([^"]*)"/);
	const from = text.match(/^\(notice from (.*?), posted on its own/);
	const label = job ? `Report from ${job[1] || "a scheduled job"}` : from ? `Notice from ${from[1]}` : text.startsWith("(reminder") ? "Reminder" : text.startsWith("(live ticker") ? "Live ticker" : "GitHub notice";
	return { label, body };
}

/** Whether a message or summary holds the filter's words (any case). */
export function matches(text: string, wanted: string): boolean {
	return !wanted || text.toLowerCase().includes(wanted);
}

/** Whether a group holds the filter's words anywhere in it. */
export function groupMatches(group: Group, wanted: string): boolean {
	return (
		!wanted ||
		group.items.some((item) => (item.type === "tool" ? matches(item.call.text, wanted) || (item.result !== undefined && matches(item.result.text, wanted)) : matches(item.message.text, wanted)))
	);
}

/** How many messages a line covers, in words: "1 message", "8 messages". */
export const messageCount = (n: number) => `${n.toLocaleString()} ${n === 1 ? "message" : "messages"}`;

const encoder = new TextEncoder();

/** UTF-8 byte length of a string, matching the server's view budget calculation. */
export const byteSize = (text: string): number => encoder.encode(text).byteLength;

/** Approximate UTF-8 bytes held by all messages and tool calls inside a recent turn. */
export function groupBytes(group: Group): number {
	let total = 0;
	for (const item of group.items) {
		if (item.type === "tool") {
			total += byteSize(item.call.text) + 6;
			if (item.result) total += byteSize(item.result.text) + 6;
		} else {
			total += byteSize(item.message.text) + 6;
		}
	}
	return total;
}

/** Format bytes as KB: whole KB by default ("15 KB"), or one decimal place when `precise` ("3.2 KB", "0 KB"). */
export function formatKB(value: number, precise = false): string {
	if (value <= 0) return "0 KB";
	if (!precise) return `${Math.max(1, Math.round(value / 1024))} KB`;
	const kb = value / 1024;
	if (kb < 0.1) return "<0.1 KB";
	const rounded = Math.round(kb * 10) / 10;
	return `${Number.isInteger(rounded) ? rounded : rounded.toFixed(1)} KB`;
}

/**
 * Split a dense compactor summary into scannable `;`-separated clauses when it holds at least 3 top-level clauses
 * (ignoring semicolons inside parentheses or double quotes). Plain prose returns undefined and stays a paragraph.
 */
export function summaryClauses(text: string): string[] | undefined {
	const clauses: string[] = [];
	let start = 0;
	let depth = 0;
	let inQuote = false;
	for (let i = 0; i < text.length; i++) {
		const ch = text[i]!;
		if (ch === '"' && text[i - 1] !== "\\") inQuote = !inQuote;
		else if (!inQuote) {
			if (ch === "(" || ch === "[" || ch === "{") depth++;
			else if ((ch === ")" || ch === "]" || ch === "}") && depth > 0) depth--;
			else if (ch === ";" && depth === 0) {
				const part = text.slice(start, i).trim();
				if (part) clauses.push(part);
				start = i + 1;
			}
		}
	}
	const tail = text.slice(start).trim();
	if (tail) clauses.push(tail);
	return clauses.length >= 3 ? clauses : undefined;
}

/** Coarse source bucket for filtering verbatim exchanges. */
export type SourceKind = "you" | "github" | "job" | "other";

export function sourceKind(group: Group): SourceKind {
	if (group.lead || group.tag === "You") return "you";
	if (group.tag === "GitHub notice") return "github";
	if (group.tag.startsWith("Report from ") || group.tag === "Reminder") return "job";
	return "other";
}

/** Short badge label shown beside a verbatim exchange's headline. */
export function sourceBadge(group: Group): { label: string; kind: SourceKind } {
	const kind = sourceKind(group);
	if (kind === "you") return { label: "You", kind };
	if (kind === "github") return { label: "GitHub", kind };
	if (group.tag === "Reminder") return { label: "Reminder", kind };
	if (group.tag.startsWith("Report from ")) return { label: group.tag.slice("Report from ".length), kind };
	return { label: group.tag, kind };
}

/** Distinct tool names called after the lead item, plus overflow count and non-tool activity text. */
export function groupSummaryParts(group: Group): { tools: string[]; moreTools: number; rest: string } {
	const tail = group.items.slice(1);
	const allTools = [...new Set(tail.filter((item): item is ToolItem => item.type === "tool").map((item) => item.name))];
	const tools = allTools.slice(0, 3);
	const moreTools = Math.max(0, allTools.length - tools.length);
	const replies = tail.filter((item) => item.type === "message" && item.message.kind === "talk").length;
	const results = tail.filter((item) => item.type === "message" && item.message.kind === "echo").length;
	const parts = [
		moreTools > 0 ? `+${moreTools} more` : "",
		results ? `${results} ${results === 1 ? "notice" : "notices"}` : "",
		replies ? (replies === 1 ? "replied" : `replied ${replies} times`) : "",
	].filter(Boolean);
	return { tools, moreTools, rest: parts.join(" · ") };
}
