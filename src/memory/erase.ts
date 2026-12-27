import { CompactionEntry } from "@earendil-works/pi-durable";
import { parseMessage } from "../agents/messages.ts";
import { AGENT_REPORT_KIND } from "../agents/reports.ts";
import { REACTION_KIND } from "../reactions.ts";
import { deleteToolImagesByIds, deleteToolImagesForConversation, isPlainObject, stripToolImageRefs, toolImageIdsInEntry } from "../tool-images.ts";
import type { MemoryStore } from "./store.ts";
import { splitUnbuilt } from "./view.ts";

/**
 * Forgetting: erasing conversation content the user asked pi-term to forget from its storage, pi-durable's tables
 * beside OptChat's. pi-durable treats transcript entries as immutable and has no delete, so their rows are rewritten.
 *
 * This runs only while pi-durable is not loaded (the AgentDO applies a planned forget at startup, before opening the
 * harness, and restarts itself to get there): no cached conversation view, document tracker, run, or transaction of
 * pi-durable's can see the old content or interleave with the rewrite. Rows are parsed and rewritten value by value,
 * never edited as text, so identifiers, numbers, and structure are left alone, and every table checks `json_valid`.
 *
 * It covers the main chat, its helpers and its jobs (docs/threads.md §16): the user's threads, and the helpers they
 * started, are never searched or rewritten; deleting a thread is how its content goes. It covers their storage. Files are separate: notes (including the standing instructions), shared R2
 * files, and anything a tool wrote on a machine. Text already sent to a model provider cannot be recalled.
 *
 * Dedicated agents are in its reach too (§18.10, §18.15 2): an agent's chat, the conversations working for it (helpers,
 * `ask_main` readers), its search text, and its record's brief and notes. There, only what matches is erased: each
 * forgotten string where it appears, and a recall or zoom result's line (or a zoom of one message) showing a forgotten
 * message. An agent's own words around them stay, and no agent entry is forgotten whole.
 */

export const FORGOTTEN = "(forgotten at the user's request)";

/**
 * Content strings shorter than this are erased only inside the forgotten entries themselves: elsewhere they could be
 * anything ("ok", a common path), and erasing them everywhere would damage unrelated content.
 */
export const MIN_SCRUB = 24;

/**
 * Text pi-term itself puts on tool results: the harness's rendered diagnostics block, and the structured list under
 * `diagnostics`. Labels like "Ran on the cloud machine." repeat on hundreds of results, so hunting them elsewhere would
 * sweep unrelated messages into a forget. The forgotten entries are still redacted whole.
 */
const HARNESS_BLOCK = /^<harness>\n[\s\S]*\n<\/harness>$/;
const LABELS = "diagnostics";

/** A forget that would also take more entries that repeat the text than this is refused, so a common text cannot sweep memory. */
export const MAX_CASCADE = 50;

/** Keys whose values are identifiers, enums, or bookkeeping, never the user's content: kept as they are. */
const METADATA = new Set([
	"id",
	"conversationId",
	"toolCallId",
	"byTaskId",
	"head",
	"type",
	"role",
	"name",
	"toolName",
	"kind",
	"model",
	"provider",
	"api",
	"signature",
	"thinkingSignature",
	"stopReason",
	"responseId",
	"severity",
	"code",
	"status",
	"level",
	"reason",
	"mimeType",
	"timestamp",
]);

type Message = { role?: string; content?: unknown; details?: unknown; [key: string]: unknown };

/** The message with its content replaced by FORGOTTEN, keeping what ties it to the rest (role, ids, timestamps). */
export function redactMessage(message: Message): Message {
	if (message.role === "user") return { ...message, content: FORGOTTEN };
	if (message.role === "assistant") {
		const blocks = Array.isArray(message.content) ? (message.content as { type?: string; [key: string]: unknown }[]) : [];
		const content = blocks.flatMap((block): Record<string, unknown>[] => {
			if (block.type === "thinking" || block.type === "redactedThinking") return []; // a kept signature over blank text would not verify
			if (block.type === "toolCall") return [{ type: "toolCall", id: block.id, name: block.name, arguments: {} }];
			if (block.type === "text") return [{ type: "text", text: FORGOTTEN }];
			return [];
		});
		return { ...message, content };
	}
	if (message.role === "toolResult") {
		const { details: _details, ...rest } = message;
		return { ...rest, content: [{ type: "text", text: FORGOTTEN }] };
	}
	return message;
}

const isMessage = (value: unknown): value is Message =>
	value !== null && typeof value === "object" && !Array.isArray(value) && ["user", "assistant", "toolResult"].includes((value as Message).role ?? "");

/** Every message in `value` redacted and every other content string replaced by FORGOTTEN, metadata kept. */
export function redactDeep(value: unknown, key?: string): unknown {
	if (typeof value === "string") return key !== undefined && METADATA.has(key) ? value : FORGOTTEN;
	if (Array.isArray(value)) return value.map((item) => redactDeep(item, key));
	if (isMessage(value)) return redactMessage(value);
	if (value !== null && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, item]) => [k, redactDeep(item, k)]));
	return value;
}

/** A transcript entry with all its content forgotten: messages, payload, and context edits; its identity kept. */
export function redactEntry(record: Record<string, unknown>): Record<string, unknown> {
	const out: Record<string, unknown> = { ...record };
	if (Array.isArray(record.model)) out.model = (record.model as Message[]).map(redactMessage);
	if (record.data !== undefined) out.data = redactDeep(record.data, "data");
	if (record.edits !== undefined) out.edits = redactDeep(record.edits, "edits");
	return out;
}

/**
 * The content strings of `value` long enough to erase everywhere they appear. A message between agents (its header and
 * words, src/agents/messages.ts) gives its words alone too: the sender's tool call, its notes and a message passed on
 * hold them under no header or another one.
 */
export function contentStrings(value: unknown, out = new Set<string>(), key?: string): Set<string> {
	if (key === LABELS) return out;
	if (typeof value === "string") {
		if (value.length >= MIN_SCRUB && value !== FORGOTTEN && !(key !== undefined && METADATA.has(key)) && !HARNESS_BLOCK.test(value)) {
			out.add(value);
			const body = parseMessage(value)?.body;
			if (body !== undefined && body.length >= MIN_SCRUB) out.add(body);
		}
	} else if (Array.isArray(value)) {
		for (const item of value) contentStrings(item, out, key);
	} else if (value !== null && typeof value === "object") {
		for (const [k, item] of Object.entries(value)) contentStrings(item, out, k);
	}
	return out;
}

/** Whether a content string of `value` contains any of `strings`. */
export function quotes(value: unknown, strings: readonly string[], key?: string): boolean {
	if (typeof value === "string") return !(key !== undefined && METADATA.has(key)) && strings.some((text) => value.includes(text));
	if (Array.isArray(value)) return value.some((item) => quotes(item, strings, key));
	if (value !== null && typeof value === "object") return Object.entries(value).some(([k, item]) => quotes(item, strings, k));
	return false;
}

/** `value` with each of `strings` replaced by FORGOTTEN inside its content strings; identifiers and numbers untouched. */
export function scrub(value: unknown, strings: readonly string[], key?: string): unknown {
	if (typeof value === "string") {
		if (key !== undefined && METADATA.has(key)) return value;
		let out = value;
		for (const text of strings) out = out.split(text).join(FORGOTTEN);
		return out;
	}
	if (Array.isArray(value)) return value.map((item) => scrub(item, strings, key));
	if (value !== null && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, item]) => [k, scrub(item, strings, k)]));
	return value;
}

/** How `text` appears inside a JSON-encoded row: a cheap prefilter before a row is parsed and checked properly. */
export function needle(text: string): string {
	return JSON.stringify(text).slice(1, -1);
}

/** Rows beside the transcript that hold JSON copies of conversation content. */
const COPIES = [
	{ table: "submissions", column: "record" },
	{ table: "tasks", column: "record" },
	{ table: "document_revisions", column: "content" },
	{ table: "conversations", column: "record" },
] as const;

export type ForgetRequest = { readonly from: number; readonly n: number; readonly by: "user" | "agent"; readonly at: number };

export type ForgetPlan = {
	/** Transcript entries of the requested messages. */
	readonly entries: readonly number[];
	/** Other entries whose content repeats the forgotten text word for word, and reactions to forgotten replies: forgotten too, whole. */
	readonly repeating: readonly number[];
	/** Content strings erased wherever else they appear. */
	readonly strings: readonly string[];
	/** Log messages blanked. */
	readonly messages: readonly number[];
	/** Dates of the first and last message forgotten (ms). */
	readonly first: number;
	readonly last: number;
	/** Agents' entries, briefs and notes that hold a copy: only the copy is erased in each. */
	readonly agentCopies: number;
};

const hasTable = (storage: DurableObjectStorage, name: string) => storage.sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", name).toArray().length > 0;

/** These conversations and every one under them (inline helpers, owned by one of their tasks, and so on down). */
function under(storage: DurableObjectStorage, roots: readonly number[]): Set<number> {
	const out = new Set<number>();
	for (const id of roots) {
		if (out.has(id)) continue;
		const rows = storage.sql.exec<{ id: number }>(
			`WITH RECURSIVE tree(id) AS (
				SELECT ?
				UNION SELECT c.id FROM conversations c JOIN tasks t ON c.owner_task_id = t.id JOIN tree ON t.conversation_id = tree.id
				UNION SELECT c.id FROM conversations c JOIN tree ON c.owner_conversation_id = tree.id
			) SELECT id FROM tree`,
			id,
		);
		for (const row of rows) out.add(row.id);
	}
	return out;
}

/**
 * The conversations a forget leaves alone: the user's threads and temporary chats (`pt_conversations`, deleted ones too,
 * whose rows wait for the purge), Main's and not an agent's, and every conversation under them.
 */
export function threadConversations(storage: DurableObjectStorage): Set<number> {
	if (!hasTable(storage, "pt_conversations")) return new Set();
	const roots = storage.sql.exec<{ id: number }>("SELECT id FROM pt_conversations WHERE kind != 'agent' AND agent_id IS NULL").toArray();
	return under(storage, roots.map((row) => row.id));
}

/** Where an agent's helper's or reader's conversation is recorded as its (src/agents/caps.ts `conversationAgentKey`). */
const CONVERSATION_AGENT_PREFIX = "conversation-agent:";

/**
 * The agents' conversations, where a forget erases only what matches (docs/threads.md §18.10): each agent's chat (and
 * a chat an agent owns), deleted ones too, the conversations recorded as working for an agent (its background helpers,
 * which no task owns), and every conversation under them (inline helpers, `ask_main` readers).
 */
export function agentConversations(storage: DurableObjectStorage): Set<number> {
	if (!hasTable(storage, "pt_conversations")) return new Set();
	const roots = storage.sql.exec<{ id: number }>("SELECT id FROM pt_conversations WHERE kind = 'agent' OR agent_id IS NOT NULL").toArray().map((row) => row.id);
	for (const [key] of storage.kv.list({ prefix: CONVERSATION_AGENT_PREFIX })) {
		const id = Number(key.slice(CONVERSATION_AGENT_PREFIX.length));
		if (Number.isSafeInteger(id)) roots.push(id);
	}
	return under(storage, roots);
}

type ToolMessage = { toolName?: string; content?: { type?: string; text?: string }[] };

/**
 * A recall or zoom result in an agent's conversation with what it shows of forgotten messages (`ids`) erased, and the
 * rest as it was. A line `<a>+<k>|…` shows messages a..a+k-1 (a recall hit, `<id>+1|`, or a zoom's summary lines,
 * whose summary may keep a fragment of a long message that no forgotten string matches whole), and is blanked when one
 * of them is forgotten; a one-message zoom (`<id>+0|…`, the message whole, over many lines) is blanked whole. A summary
 * line over several messages goes whole when any one of them is forgotten, as Main's summary over it does. Undefined
 * when it shows none of them.
 */
export function forgetShown(message: ToolMessage, ids: ReadonlySet<number>): ToolMessage | undefined {
	if ((message.toolName !== "recall" && message.toolName !== "zoom") || !Array.isArray(message.content)) return undefined;
	const covers = (start: number, span: number) => {
		for (let i = start; i < start + Math.max(span, 1); i++) if (ids.has(i)) return true;
		return false;
	};
	let changed = false;
	const content = message.content.map((block) => {
		if (block?.type !== "text" || typeof block.text !== "string") return block;
		if (message.toolName === "zoom") {
			const one = /^(\d+)\+0\|/.exec(block.text);
			if (one !== null) {
				if (!ids.has(Number(one[1])) || block.text === `${one[1]}+0|${FORGOTTEN}`) return block;
				changed = true;
				return { ...block, text: `${one[1]}+0|${FORGOTTEN}` };
			}
		}
		const text = block.text.replace(/^(\d+)\+(\d+)\|.*$/gm, (line, start: string, span: string) => {
			const blank = `${start}+${span}|${FORGOTTEN}`;
			return Number(span) > 0 && line !== blank && covers(Number(start), Number(span)) ? blank : line;
		});
		if (text === block.text) return block;
		changed = true;
		return { ...block, text };
	});
	return changed ? { ...message, content } : undefined;
}

/** The conversation each row of a JSON-copy table belongs to (none: not any one conversation's, so in scope). */
const COPY_OWNER: Record<(typeof COPIES)[number]["table"], string> = {
	submissions: "conversation_id",
	tasks: "conversation_id",
	conversations: "id",
	document_revisions: `(SELECT CASE d.scope_kind WHEN 'conversation' THEN d.owner_id WHEN 'task' THEN (SELECT t.conversation_id FROM tasks t WHERE t.id = d.owner_id) END
		FROM documents d WHERE d.id = document_revisions.document_id)`,
};

function entryRecord(storage: DurableObjectStorage, id: number): Record<string, unknown> | undefined {
	const row = storage.sql.exec<{ record: string }>("SELECT record FROM entries WHERE id = ?", id).next();
	return row.done ? undefined : (JSON.parse(row.value.record) as Record<string, unknown>);
}

/** What forgetting log messages from..from+n-1 would erase. Reads only; throws when the request can't be done. */
export function planForget(storage: DurableObjectStorage, store: MemoryStore, from: number, n: number): ForgetPlan {
	if (!Number.isInteger(from) || !Number.isInteger(n) || from < 0 || n < 1 || from + n > store.total) {
		throw new Error(`no messages ${from}..${from + n - 1}: memory holds messages 0..${store.total - 1}`);
	}
	const entries = store.entriesInRange(from, from + n);
	const strings = new Set<string>();
	for (const id of entries) contentStrings(entryRecord(storage, id), strings);
	const selected = new Set(entries);
	const repeating = new Set<number>();
	const threads = threadConversations(storage);
	// An agent's entries that repeat the text keep the rest of what they say: the text alone is erased there (applyForget).
	const agents = agentConversations(storage);
	const copies = new Set<number>();
	for (const text of strings) {
		for (const row of storage.sql.exec<{ id: number; conversation_id: number; record: string }>("SELECT id, conversation_id, record FROM entries WHERE instr(record, ?) > 0", needle(text))) {
			if (selected.has(row.id) || repeating.has(row.id) || threads.has(row.conversation_id)) continue;
			if (agents.has(row.conversation_id)) {
				if (quotes(JSON.parse(row.record), [text])) copies.add(row.id);
				continue;
			}
			if (quotes(JSON.parse(row.record), [text])) repeating.add(row.id);
			if (repeating.size > MAX_CASCADE) throw new Error(`that text is repeated in more than ${MAX_CASCADE} other messages; forget a narrower stretch, or those first`);
		}
	}
	// A reaction to a forgotten message goes with it: it quotes the message's start, cut and respaced, so the search for
	// its text would miss it.
	const gone = new Set([...selected, ...repeating]);
	for (const row of storage.sql.exec<{ id: number; conversation_id: number; record: string }>("SELECT id, conversation_id, record FROM entries WHERE instr(record, ?) > 0", `"${REACTION_KIND}"`)) {
		if (threads.has(row.conversation_id) || agents.has(row.conversation_id)) continue;
		const record = JSON.parse(row.record) as { kind?: string; data?: { entry?: unknown } };
		if (record.kind === REACTION_KIND && gone.has(record.data?.entry as number) && !gone.has(row.id)) repeating.add(row.id);
	}
	// So does the card data beside a forgotten agent's message (src/agents/reports.ts), by the ref in the message's
	// header: its chips name what the message cited, by titles too short for the search above.
	const refs = new Set([...gone].flatMap((id) => {
		const content = (entryRecord(storage, id)?.model as { content?: unknown }[] | undefined)?.[0]?.content;
		const text = typeof content === "string" ? content : Array.isArray(content) ? content.map((block) => (block?.type === "text" ? String(block.text ?? "") : "")).join("") : "";
		const ref = parseMessage(text)?.ref;
		return ref === undefined ? [] : [ref];
	}));
	if (refs.size > 0) {
		for (const row of storage.sql.exec<{ id: number; conversation_id: number; record: string }>("SELECT id, conversation_id, record FROM entries WHERE instr(record, ?) > 0", `"${AGENT_REPORT_KIND}"`)) {
			if (threads.has(row.conversation_id) || agents.has(row.conversation_id)) continue;
			const record = JSON.parse(row.record) as { kind?: string; data?: { ref?: unknown } };
			if (record.kind === AGENT_REPORT_KIND && refs.has(record.data?.ref as string) && !gone.has(row.id)) repeating.add(row.id);
		}
	}
	// So does a recall result that lists a forgotten message: it shows the text respaced and cut around a word, which the
	// search for the whole text would miss. Each of its lines starts with the message's id. The call that found it goes
	// too: its words were looking for what is forgotten. (Entries one at a time: a query takes at most 100 bound values.)
	const forgottenIds = new Set([...selected, ...repeating].flatMap((id) => store.messagesOfEntries([id])));
	for (const row of storage.sql.exec<{ id: number; conversation_id: number; record: string }>("SELECT id, conversation_id, record FROM entries WHERE instr(record, ?) > 0", '"toolName":"recall"')) {
		if (selected.has(row.id) || repeating.has(row.id) || threads.has(row.conversation_id) || agents.has(row.conversation_id)) continue;
		const message = (JSON.parse(row.record) as { model?: { toolName?: string; toolCallId?: string; content?: { type?: string; text?: string }[] }[] }).model?.[0];
		if (message?.toolName !== "recall") continue;
		const text = (message.content ?? []).map((block) => (block.type === "text" ? (block.text ?? "") : "")).join("\n");
		if (![...text.matchAll(/^(\d+)\+1\|/gm)].some((match) => forgottenIds.has(Number(match[1])))) continue;
		repeating.add(row.id);
		if (message.toolCallId === undefined) continue;
		for (const call of storage.sql.exec<{ id: number; record: string }>("SELECT id, record FROM entries WHERE id < ? AND conversation_id = ? AND instr(record, ?) > 0", row.id, row.conversation_id, JSON.stringify(message.toolCallId))) {
			const content = (JSON.parse(call.record) as { model?: { content?: { type?: string; id?: string }[] }[] }).model?.[0]?.content;
			if (Array.isArray(content) && content.some((block) => block.type === "toolCall" && block.id === message.toolCallId) && !selected.has(call.id)) repeating.add(call.id);
		}
	}
	const all = [...selected, ...repeating];
	const messages = all.flatMap((id) => store.messagesOfEntries([id])).sort((a, b) => a - b);
	const dates = messages.map((i) => store.message(i)?.date ?? 0);
	// What an agent's readers (or the agent) were shown of the forgotten messages, by recall or zoom.
	const shown = new Set(messages);
	for (const row of agentShowing(storage, agents)) if (forgetShown(toolMessage(row.record), shown) !== undefined) copies.add(row.id);
	return {
		entries,
		repeating: [...repeating].sort((a, b) => a - b),
		strings: [...strings],
		messages,
		first: dates.length > 0 ? Math.min(...dates) : 0,
		last: dates.length > 0 ? Math.max(...dates) : 0,
		agentCopies: copies.size + agentRecords(storage, [...strings]).length,
	};
}

const toolMessage = (record: string) => ((JSON.parse(record) as { model?: ToolMessage[] }).model?.[0] ?? {}) as ToolMessage;

/** The recall and zoom results in agents' conversations. */
function agentShowing(storage: DurableObjectStorage, agents: ReadonlySet<number>): { id: number; record: string }[] {
	if (agents.size === 0) return [];
	return storage.sql
		.exec<{ id: number; conversation_id: number; record: string }>("SELECT id, conversation_id, record FROM entries WHERE instr(record, ?) > 0 OR instr(record, ?) > 0", '"toolName":"recall"', '"toolName":"zoom"')
		.toArray()
		.filter((row) => agents.has(row.conversation_id));
}

/** Agents (deleted ones too, until the purge) whose brief or notes hold one of the strings. */
function agentRecords(storage: DurableObjectStorage, strings: readonly string[]): { id: string; brief: string; notes: string }[] {
	if (strings.length === 0 || !hasTable(storage, "pt_agents")) return [];
	const found = new Map<string, { id: string; brief: string; notes: string }>();
	for (const text of strings) {
		for (const row of storage.sql.exec<{ id: string; brief: string; notes: string }>("SELECT id, brief, notes FROM pt_agents WHERE instr(brief, ?) > 0 OR instr(notes, ?) > 0", text, text)) found.set(row.id, row);
	}
	return [...found.values()];
}

const scrubText = (text: string, strings: readonly string[]) => strings.reduce((out, each) => out.split(each).join(FORGOTTEN), text);

/**
 * The agents' copies (docs/threads.md §18.10): in their conversations' entries, each string erased where it appears and
 * the recall lines and zooms that showed a forgotten message; in their search text and their records' brief and notes,
 * each string. Nothing else of theirs changes. Returns how many rows changed.
 */
function forgetInAgents(storage: DurableObjectStorage, agents: ReadonlySet<number>, plan: ForgetPlan): number {
	let rows = 0;
	if (agents.size > 0) {
		const changed = new Map<number, string>();
		for (const text of plan.strings) {
			for (const row of storage.sql.exec<{ id: number; conversation_id: number; record: string }>("SELECT id, conversation_id, record FROM entries WHERE instr(record, ?) > 0", needle(text))) {
				if (!agents.has(row.conversation_id)) continue;
				const current = changed.get(row.id) ?? row.record;
				const scrubbed = JSON.stringify(scrub(JSON.parse(current), plan.strings));
				if (scrubbed !== current) changed.set(row.id, scrubbed);
			}
		}
		const shown = new Set(plan.messages);
		for (const row of agentShowing(storage, agents)) {
			const current = changed.get(row.id) ?? row.record;
			const record = JSON.parse(current) as { model?: ToolMessage[] };
			const message = record.model?.[0] === undefined ? undefined : forgetShown(record.model[0], shown);
			if (message !== undefined) changed.set(row.id, JSON.stringify({ ...record, model: [message, ...record.model!.slice(1)] }));
		}
		for (const [id, record] of changed) {
			const parsed = JSON.parse(record) as Record<string, unknown>;
			// If a scrubbed agent entry carried offloaded tool images, delete their blobs and drop the refs too.
			const ids = toolImageIdsInEntry(parsed);
			let next = record;
			if (ids.length > 0 && Array.isArray(parsed.model)) {
				deleteToolImagesByIds(storage, ids);
				const stripped = {
					...parsed,
					model: parsed.model.map((message) => {
						if (!isPlainObject(message) || !("details" in message)) return message;
						const details = stripToolImageRefs(message.details);
						const { details: _prev, ...rest } = message;
						return details === undefined ? rest : { ...rest, details };
					}),
				};
				next = JSON.stringify(stripped);
			}
			storage.sql.exec("UPDATE entries SET record = ? WHERE id = ?", next, id);
		}
		rows += changed.size;
		// Search's copy of their words (src/conversations/conversations.ts `indexText`), plain text.
		if (hasTable(storage, "pt_thread_text")) {
			const found = new Map<string, { conversation_id: number; entry_id: number; text: string }>();
			for (const text of plan.strings) {
				for (const row of storage.sql.exec<{ conversation_id: number; entry_id: number; text: string }>("SELECT conversation_id, entry_id, text FROM pt_thread_text WHERE instr(text, ?) > 0", text)) {
					if (agents.has(row.conversation_id)) found.set(`${row.conversation_id}:${row.entry_id}`, row);
				}
			}
			for (const row of found.values()) storage.sql.exec("UPDATE pt_thread_text SET text = ? WHERE conversation_id = ? AND entry_id = ?", scrubText(row.text, plan.strings), row.conversation_id, row.entry_id);
			rows += found.size;
		}
	}
	for (const agent of agentRecords(storage, plan.strings)) {
		storage.sql.exec("UPDATE pt_agents SET brief = ?, notes = ? WHERE id = ?", scrubText(agent.brief, plan.strings), scrubText(agent.notes, plan.strings), agent.id);
		rows++;
	}
	return rows;
}

/**
 * Blank the compaction summaries (docs/threads.md §6) written after a forgotten entry of the same conversation: a
 * summary says it in other words, which the search for its text would miss. One may cover a later part only, but it can
 * have been written from an earlier summary, and nothing needs it: Main's next run starts from its memory view.
 */
function forgetSummaries(storage: DurableObjectStorage, forgotten: readonly number[], spared: (conversationId: number) => boolean): number {
	const oldest = new Map<number, number>();
	for (const id of forgotten) {
		const row = storage.sql.exec<{ conversation_id: number }>("SELECT conversation_id FROM entries WHERE id = ?", id).toArray()[0];
		if (row !== undefined) oldest.set(row.conversation_id, Math.min(id, oldest.get(row.conversation_id) ?? id));
	}
	let rows = 0;
	for (const [conversation, first] of oldest) {
		if (spared(conversation)) continue;
		const found = storage.sql.exec<{ id: number; record: string }>("SELECT id, record FROM entries WHERE conversation_id = ? AND id > ? AND instr(record, ?) > 0", conversation, first, `"${CompactionEntry.kind}"`).toArray();
		for (const row of found) {
			const record = JSON.parse(row.record) as Record<string, unknown>;
			if (record.kind !== CompactionEntry.kind) continue;
			storage.sql.exec("UPDATE entries SET record = ? WHERE id = ?", JSON.stringify(redactEntry(record)), row.id);
			rows++;
		}
	}
	return rows;
}

/**
 * Carry out a plan, in one transaction: rewrite the entries (all their content forgotten), erase the strings from every
 * other JSON copy outside the user's threads, blank the log messages, drop the summaries over them (and any that quote the strings) so the
 * compactor rebuilds them, open the view over what was dropped, and forget the views shown to past runs. Returns how
 * many rows of pi-durable's tables changed.
 */
export function applyForget(storage: DurableObjectStorage, store: MemoryStore, plan: ForgetPlan): number {
	let rows = 0;
	storage.transactionSync(() => {
		const threads = threadConversations(storage);
		const agents = agentConversations(storage);
		const imageIds = new Set<string>();
		const forgottenTasks = new Set<number>();
		const forgottenSideConversations = new Set<number>();
		for (const id of [...plan.entries, ...plan.repeating]) {
			const record = entryRecord(storage, id);
			if (record === undefined) continue;
			// Read tool-image refs before redactEntry blanks details.
			for (const imageId of toolImageIdsInEntry(record)) imageIds.add(imageId);
			if (typeof record.byTaskId === "number") forgottenTasks.add(record.byTaskId);
			if (typeof record.conversationId === "number" && record.conversationId !== 1 && !threads.has(record.conversationId) && !agents.has(record.conversationId)) {
				forgottenSideConversations.add(record.conversationId);
			}
			storage.sql.exec("UPDATE entries SET record = ? WHERE id = ?", JSON.stringify(redactEntry(record)), id);
			rows++;
		}
		if (forgottenTasks.size > 0 && hasTable(storage, "conversations")) {
			const taskIds = [...forgottenTasks];
			for (let i = 0; i < taskIds.length; i += 90) {
				const chunk = taskIds.slice(i, i + 90);
				const placeholders = chunk.map(() => "?").join(",");
				for (const row of storage.sql.exec<{ id: number }>(`SELECT id FROM conversations WHERE owner_task_id IN (${placeholders})`, ...chunk)) {
					if (!threads.has(row.id) && !agents.has(row.id)) forgottenSideConversations.add(row.id);
				}
			}
		}
		deleteToolImagesByIds(storage, [...imageIds]);
		if (forgottenSideConversations.size > 0) {
			for (const convId of under(storage, [...forgottenSideConversations])) {
				if (!threads.has(convId) && !agents.has(convId)) deleteToolImagesForConversation(storage, convId);
			}
		}
		rows += forgetSummaries(storage, [...plan.entries, ...plan.repeating], (id) => threads.has(id) || agents.has(id));
		for (const { table, column } of COPIES) {
			const changed = new Map<number, string>();
			for (const text of plan.strings) {
				for (const row of storage.sql.exec<{ rowid: number; value: string; owner: number | null }>(`SELECT rowid, ${column} AS value, ${COPY_OWNER[table]} AS owner FROM ${table} WHERE instr(${column}, ?) > 0`, needle(text))) {
					if (row.owner !== null && threads.has(row.owner)) continue;
					const current = changed.get(row.rowid) ?? row.value;
					const scrubbed = JSON.stringify(scrub(JSON.parse(current), plan.strings));
					if (scrubbed !== current) changed.set(row.rowid, scrubbed);
				}
			}
			for (const [rowid, value] of changed) storage.sql.exec(`UPDATE ${table} SET ${column} = ? WHERE rowid = ?`, value, rowid);
			rows += changed.size;
		}
		rows += forgetInAgents(storage, agents, plan);
		store.blankMessages(plan.messages, FORGOTTEN);
		for (const i of plan.messages) store.unbuildUp(0, i);
		for (const text of plan.strings) for (const { l, i } of store.nodesQuoting(text)) store.unbuildUp(l, i);
		store.clearRunViews();
		store.setView(splitUnbuilt(store.view() ?? [], store));
	});
	return rows;
}
