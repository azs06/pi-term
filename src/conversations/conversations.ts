import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Models } from "@earendil-works/pi-ai";
import { type AgentChange, AgentDoc, type Conversation, type ConversationId, type EntryId, type EntryRecord, type Harness, LiveDoc, type ModelRef, ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { AGENT_NAME_CHARS, type AgentFace, AgentInputError, avatarOf, faceInput, storedFace } from "../agents/agents.ts";
import { MENTION_ANSWER_KIND, type MentionAnswerData } from "../agents/mentions.ts";
import { parseMessage } from "../agents/messages.ts";

/**
 * The user's other chats (docs/threads.md): threads are ownerless pi-durable conversations in the root AgentDO, like a
 * helper's or a job's, and this index is what makes one a chat of the user's. The main chat (root) is never in it.
 *
 * `pt_conversations` holds one row per chat: its title, when it last changed, whether it is pinned or deleted, and the
 * cursors of the work done after its runs (search indexing, usage reconcile). Its model is the conversation's own
 * (`pi.agent`), read when the list is built. `pt_thread_text` is the search corpus: the user's and the agent's words in
 * normal threads, never tool output.
 *
 * Deleting hides a chat at once (the list, search, `open` and approvals stop seeing it) and queues its id in KV
 * `purge-pending`; pi-durable can't delete a conversation, so its rows go at a later restart (docs/threads.md §7).
 *
 * A dedicated agent's one ongoing conversation is a row of `kind='agent'` with `agent_id` set (docs/threads.md §18.1);
 * what the agent is lives in `pt_agents` (src/agents/agents.ts). Its title is the agent's name, never a made one.
 *
 * A coding session is a row of `kind='session'` (docs/coding-sessions.md): a lasting chat like a thread, listed under its
 * project rather than with the threads; its project, repo, branch and PR are in `pt_sessions` (src/sessions/sessions.ts).
 */

const context = BACKGROUND_CONTEXT;

export type ConversationKind = "thread" | "temp" | "agent" | "session";

/** The last thing said in a conversation, for its row in the sidebar (KV `pt.last:<id>`). */
export type LastMessage = {
	/** One line, at most `LAST_CHARS`; "Photo" for photos alone. */
	readonly text: string;
	readonly at: number;
	readonly from: "user" | "assistant";
	/** Its transcript entry: a client keeps the newest it has shown, and a reply past it is unread. */
	readonly entryId: number;
	/**
	 * Another agent's or Main's words, the row showing "<name>: …", not "You: …". A message from one (docs/threads.md
	 * §18.5) came in as an input, so `from` is "user", its header left out of `text`; an answer of an agent the user
	 * tagged here (`mentionAnswerLast`) is a reply, so `from` is "assistant" and it counts as unread.
	 */
	readonly agent?: { readonly id: string; readonly name: string };
};

/**
 * One conversation in the sidebar: a thread in the `conversations` frame and GET /conversations, or any of the rows of
 * the `summaries` frame (the main chat's first, then threads, then agents). Temporary chats are in no list: "temp" is
 * only what POST /conversations answers for one it made.
 */
export type ConversationSummary = {
	readonly id: number;
	readonly kind: "main" | "thread" | "temp" | "agent" | "session";
	readonly title: string;
	readonly model?: ModelRef;
	readonly thinkingLevel?: string;
	readonly updatedAt: number;
	readonly pinned: boolean;
	readonly busy: boolean;
	/** The project a thread is about (src/projects/chats.ts): listed with that project, not among the user's chats. */
	readonly project?: string;
	/** The session such a thread's only message went to: that is listed in its place (src/projects/chats.ts handedTo). */
	readonly handed?: number;
	readonly last?: LastMessage;
	/**
	 * The newest entry the user has had on screen in it, on any device (KV `seen:<id>`, docs/threads.md §18.8): a reply
	 * after it is unread. None until an app says it showed the conversation.
	 */
	readonly seen?: number;
	/**
	 * "Mark as unread" put `seen` back (KV `unread-mark:<id>`): `at` names that reset, so each device lowers its own mark
	 * to `seen` once, though it had read further. Gone once any device shows the conversation past it.
	 */
	readonly unreadMark?: UnreadMark;
	/**
	 * Main's row only: the face Main wears instead of its "M" tile (KV `main-face`, set by `PATCH /main`), one of
	 * AGENT_FACES; none for the letter. Not under `agent`: the app reads a row with `agent` as a dedicated agent's.
	 */
	readonly face?: string;
	/** Main's row only: the name the user gave Main (KV `main-name`, set by `PATCH /main`); none for "Main". */
	readonly name?: string;
	/**
	 * Main's row only: the letters or emoji on its tile when it wears no face (KV `main-avatar`, set by `PATCH /main`,
	 * checked as an agent's `avatar` is); none for its name's first letter.
	 */
	readonly avatar?: string;
	/** Main's row only: where it works (KV `main-place`, set by `PATCH /main`), as an agent's `place`; none for the primary machine. */
	readonly place?: string;
	/** An agent's row (kind "agent", docs/threads.md §18.8): who it is, and whether the user or a limit paused it. */
	readonly agent?: {
		readonly id: string;
		readonly name: string;
		readonly avatar: string;
		/** Its tile's colour, one of AGENT_COLORS ("" for the plain tile). */
		readonly color: string;
		/** The face it wears instead of the tile, one of AGENT_FACES; none for the tile. */
		readonly face?: string;
		readonly paused: boolean;
		readonly pausedReason?: string;
		/** Its limits (docs/threads.md §18.3); null for none. */
		readonly dailyUsd: number | null;
		readonly runsPerDay: number | null;
		/** The models its picker offers, when it has a list of its own; none for the list in Settings. */
		readonly pickerModels?: readonly string[];
		/** When Main last set its brief (docs/threads.md §18.4); none before. */
		readonly briefAt?: number;
		/** Its day so far (docs/threads.md §18.3): spend, the runs it started on its own, and whether it is over a limit. */
		readonly today?: { readonly usd: number; readonly runs: number; readonly overLimit: boolean };
	};
	/** A coding session's row (kind "session", src/sessions/sessions.ts): which project, branch and PR it belongs to. */
	readonly session?: {
		readonly projectId: string;
		readonly branch: string;
		readonly pr?: number;
	};
};

export type UserConversation = { readonly kind: "main" | ConversationKind; readonly agentId?: string };

export type SearchHit = { readonly conversationId: number; readonly title: string; readonly entryId: number; readonly snippet: string; readonly at: number };

export type ConversationRow = {
	readonly id: number;
	readonly kind: ConversationKind;
	readonly title: string;
	/** The title is still the one made for it (not the user's), so the first answer may name the chat. */
	readonly titleAuto: boolean;
	readonly createdAt: number;
	readonly updatedAt: number;
	readonly pinned: boolean;
	readonly deletedAt?: number;
	/** A temporary chat's deadline: unwatched past it, it ends. */
	readonly expiresAt?: number;
	/** When the last client showing this temporary chat left: its grace period runs, and nothing said in it extends it. */
	readonly unwatchedAt?: number;
	/** Being kept as a chat ("Keep it as a chat"), with steps of that left to do: a retry or the next start finishes it. */
	readonly keeping: boolean;
	readonly indexedTo: number;
	/** The last entry of the last run whose end was handled in full (answer pushed, title, reconcile). */
	readonly handledTo: number;
	readonly reconciledTo: number;
	readonly agentId?: string;
};

/** Ids of deleted chats whose rows a restart removes (docs/threads.md §7, the purge). */
export const PURGE_PENDING_KEY = "purge-pending";
/** When the oldest id in `purge-pending` was queued, for the alarm's restart check. */
export const PURGE_SINCE_KEY = "purge-pending-since";

export const TITLE_CHARS = 60;

export const LAST_CHARS = 140;

export const LAST_PREFIX = "pt.last:";
export const lastKey = (id: number) => `${LAST_PREFIX}${id}`;
/** The newest entry the user has seen in a conversation (`ConversationSummary.seen`). */
export const SEEN_PREFIX = "seen:";
/** "Mark as unread"'s reset of a conversation's seen marker, until it is seen past (ConversationSummary.unreadMark). */
export type UnreadMark = { readonly at: number; readonly seen: number };
export const unreadMarkKey = (id: number) => `unread-mark:${id}`;
export const seenKey = (id: number) => `${SEEN_PREFIX}${id}`;
/**
 * The face Main wears (ConversationSummary.face on Main's row): one owner-level value, kept beside the seen markers and
 * read on every device from the `summaries` frame. Main has no `pt_agents` row to keep it in.
 */
export const MAIN_FACE_KEY = "main-face";
/** The name the user gave Main, beside its face; none for "Main". */
export const MAIN_NAME_KEY = "main-name";
/** The letters or emoji on Main's tile, as an agent's `avatar`; none for its name's first letter. */
export const MAIN_AVATAR_KEY = "main-avatar";
/** Where Main works, as an agent's `place` (src/agents/agents.ts `placeInput`); none for the primary machine. */
export const MAIN_PLACE_KEY = "main-place";
/** Set once the markers kept before `markSeen` checked them were brought into range (`repairSeen`). */
export const SEEN_CHECKED_KEY = "seen-checked";

/** A temporary chat nobody writes in ends after this long (docs/threads.md §7)... */
export const TEMP_TTL_MS = 24 * 60 * 60 * 1000;
/** ...and one no client shows any more, after this: a dropped connection that comes back keeps it. */
export const TEMP_GRACE_MS = 2 * 60 * 1000;

const TABLE = (name: string) => `
CREATE TABLE IF NOT EXISTS ${name} (
	id INTEGER PRIMARY KEY,
	kind TEXT NOT NULL CHECK (kind IN ('thread','temp','agent','session')),
	title TEXT NOT NULL DEFAULT '',
	title_auto INTEGER NOT NULL DEFAULT 1,
	created_at INTEGER NOT NULL,
	updated_at INTEGER NOT NULL,
	pinned INTEGER NOT NULL DEFAULT 0,
	deleted_at INTEGER,
	expires_at INTEGER,
	unwatched_at INTEGER,
	keeping INTEGER NOT NULL DEFAULT 0,
	indexed_to INTEGER NOT NULL DEFAULT 0,
	handled_to INTEGER NOT NULL DEFAULT 0,
	reconciled_to INTEGER NOT NULL DEFAULT 0,
	forked_from TEXT,
	agent_id TEXT,
	runner_id TEXT
);`;
const LIST_INDEX = "CREATE INDEX IF NOT EXISTS pt_conversations_list ON pt_conversations (kind, deleted_at, pinned DESC, updated_at DESC)";
const COLUMNS = "id, kind, title, title_auto, created_at, updated_at, pinned, deleted_at, expires_at, unwatched_at, keeping, indexed_to, handled_to, reconciled_to, forked_from, agent_id, runner_id";

const SCHEMA = `
${TABLE("pt_conversations")}
${LIST_INDEX};
CREATE TABLE IF NOT EXISTS pt_thread_text (
	conversation_id INTEGER NOT NULL,
	entry_id INTEGER NOT NULL,
	role TEXT NOT NULL,
	at INTEGER NOT NULL,
	text TEXT NOT NULL,
	PRIMARY KEY (conversation_id, entry_id)
);
`;

type Row = {
	id: number;
	kind: ConversationKind;
	title: string;
	title_auto: number;
	created_at: number;
	updated_at: number;
	pinned: number;
	deleted_at: number | null;
	expires_at: number | null;
	unwatched_at: number | null;
	keeping: number;
	indexed_to: number;
	handled_to: number;
	reconciled_to: number;
	agent_id: string | null;
};

const fromRow = (row: Row): ConversationRow => ({
	id: row.id,
	kind: row.kind,
	title: row.title,
	titleAuto: row.title_auto === 1,
	createdAt: row.created_at,
	updatedAt: row.updated_at,
	pinned: row.pinned === 1,
	...(row.deleted_at === null ? {} : { deletedAt: row.deleted_at }),
	...(row.expires_at === null ? {} : { expiresAt: row.expires_at }),
	...(row.unwatched_at === null ? {} : { unwatchedAt: row.unwatched_at }),
	keeping: row.keeping === 1,
	indexedTo: row.indexed_to,
	handledTo: row.handled_to,
	reconciledTo: row.reconciled_to,
	...(row.agent_id === null ? {} : { agentId: row.agent_id }),
});

export function shortTitle(text: string): string {
	const line = text.replace(/\s+/g, " ").trim();
	return line.length <= TITLE_CHARS ? line : `${line.slice(0, TITLE_CHARS - 1).trimEnd()}…`;
}

/** The words of a user or assistant entry: its text blocks (no thinking, tool calls, or images). */
export function entryText(entry: EntryRecord): string {
	const content = (entry.model?.[0] as { content?: unknown } | undefined)?.content;
	if (typeof content === "string") return content.trim();
	if (!Array.isArray(content)) return "";
	return content.flatMap((part) => (part?.type === "text" && typeof part.text === "string" ? [part.text] : [])).join("\n").trim();
}

export function lastLine(text: string): string {
	const line = text.replace(/\s+/g, " ").trim();
	return line.length <= LAST_CHARS ? line : `${line.slice(0, LAST_CHARS - 1).trimEnd()}…`;
}

/**
 * Markdown as the words it shows: no fences, headings' and quotes' marks, bullets, emphasis, code ticks, or link
 * targets (a link shows its text, an image its alt text). A preview is one line, so this need not be exact.
 */
export function plainText(markdown: string): string {
	return markdown
		.replace(/^\s*(```|~~~).*$/gm, "")
		.replace(/^\s{0,3}(#{1,6}\s+|>\s?|[-*+]\s+(\[[ xX]\]\s+)?|\d+[.)]\s+)/gm, "")
		.replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
		.replace(/(\*\*|__)(?=\S)(.+?)(?<=\S)\1/g, "$2")
		.replace(/(?<![\w*])([*_])(?=\S)(.+?)(?<=\S)\1(?![\w*])/g, "$2")
		.replace(/~~(?=\S)(.+?)(?<=\S)~~/g, "$1")
		.replace(/`+([^`]+)`+/g, "$1");
}

/**
 * What a user or assistant entry shows in the sidebar as the last thing said: the agent's words (not a failed reply's),
 * or the user's (photos alone say so); a tagged agent's answer written back is its words. None for anything else.
 */
export function lastOf(entry: EntryRecord): LastMessage | undefined {
	if (entry.kind === MENTION_ANSWER_KIND) {
		const data = entry.data as Partial<MentionAnswerData> | undefined;
		return typeof data?.text === "string" ? mentionAnswerLast(data as MentionAnswerData, entry.id as unknown as number) : undefined;
	}
	if (entry.kind !== "pi.user" && entry.kind !== "pi.assistant") return undefined;
	const message = entry.model?.[0] as { content?: unknown; timestamp?: unknown; stopReason?: unknown } | undefined;
	if (message === undefined) return undefined;
	const from = entry.kind === "pi.user" ? "user" : "assistant";
	if (from === "assistant" && message.stopReason === "error") return undefined;
	const at = Number(message.timestamp) || Date.now();
	const entryId = entry.id as unknown as number;
	const said = entryText(entry);
	// Its header parsed before the line is cut, which would cut the words and keep the header.
	const sent = from === "user" ? parseMessage(said) : undefined;
	// Another agent's words are Markdown as often as a reply's: its words, not its marks.
	if (sent !== undefined) return { text: lastLine(plainText(sent.body)), at, from, entryId, agent: { id: sent.id, name: sent.name } };
	const text = lastLine(from === "assistant" ? plainText(said) : said);
	if (text !== "") return { text, at, from, entryId };
	const photo = from === "user" && Array.isArray(message.content) && message.content.some((part) => part?.type === "image");
	return photo ? { text: "Photo", at, from, entryId } : undefined;
}

/**
 * An answer of an agent the user tagged in this chat (src/agents/mentions.ts), as its last thing said: the agent's reply,
 * unread until shown, "<name>: …" in the row.
 */
export function mentionAnswerLast(data: MentionAnswerData, entryId: number): LastMessage | undefined {
	const text = lastLine(plainText(data.text));
	return text === "" ? undefined : { text, at: data.at || Date.now(), from: "assistant", entryId, agent: { id: data.agentId, name: data.name } };
}

/** A search hit's words: the match with some of what is around it, on one line, without Markdown's marks. */
export function snippetOf(text: string, query: string): string {
	const plain = plainText(text).replace(/\s+/g, " ").trim();
	// Matched only where formatting hides it (a link's address, a mark): the words as written, so the match shows.
	const line = plain.toLowerCase().includes(query.toLowerCase()) ? plain : text.replace(/\s+/g, " ").trim();
	const at = line.toLowerCase().indexOf(query.toLowerCase());
	const start = Math.max(0, at - 60);
	const end = Math.min(line.length, (at < 0 ? 0 : at) + query.length + 100);
	return `${start > 0 ? "…" : ""}${line.slice(start, end)}${end < line.length ? "…" : ""}`;
}

/**
 * The kind migration (docs/threads.md §18.1, docs/coding-sessions.md §2): a table made before agents or sessions has a
 * narrower `CHECK (kind IN (...))`, which SQLite can't alter, so it is rebuilt with every kind allowed, every row copied,
 * and its index made again. One transaction: one cut short leaves the old table, and the next start does it again. Runs
 * before the harness opens (the constructor).
 */
export function allowNewKinds(storage: DurableObjectStorage): void {
	const table = storage.sql.exec<{ sql: string }>("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'pt_conversations'").toArray()[0];
	if (table === undefined || table.sql.includes("'session'")) return;
	storage.transactionSync(() => {
		storage.sql.exec("DROP TABLE IF EXISTS pt_conversations_new");
		storage.sql.exec(TABLE("pt_conversations_new"));
		storage.sql.exec(`INSERT INTO pt_conversations_new (${COLUMNS}) SELECT ${COLUMNS} FROM pt_conversations`);
		storage.sql.exec("DROP TABLE pt_conversations");
		storage.sql.exec("ALTER TABLE pt_conversations_new RENAME TO pt_conversations");
		storage.sql.exec(LIST_INDEX);
	});
}

export type ConversationsDeps = {
	readonly storage: DurableObjectStorage;
	readonly harness: () => Harness;
	readonly root: () => Conversation;
	readonly models: () => Pick<Models, "getModel"> | undefined;
	readonly agentFor: (kind: ConversationKind, model: ModelRef, thinkingLevel?: string) => AgentChange;
	/** The project a thread is about, if any (src/projects/chats.ts). */
	readonly projectOf?: (conversationId: number) => string | undefined;
	/** The session a project's thread was handed to, if any. */
	readonly handedTo?: (conversationId: number) => number | undefined;
	readonly now?: () => number;
};

export class Conversations {
	private readonly now: () => number;

	constructor(private readonly deps: ConversationsDeps) {
		this.now = deps.now ?? Date.now;
		deps.storage.sql.exec(SCHEMA);
		// A table made before these columns existed (an early build of this branch).
		const columns = deps.storage.sql.exec("SELECT * FROM pt_conversations LIMIT 0").columnNames;
		if (!columns.includes("handled_to")) deps.storage.sql.exec("ALTER TABLE pt_conversations ADD COLUMN handled_to INTEGER NOT NULL DEFAULT 0");
		if (!columns.includes("unwatched_at")) deps.storage.sql.exec("ALTER TABLE pt_conversations ADD COLUMN unwatched_at INTEGER");
		if (!columns.includes("keeping")) deps.storage.sql.exec("ALTER TABLE pt_conversations ADD COLUMN keeping INTEGER NOT NULL DEFAULT 0");
		// A thread an earlier build of this branch made one before the rest of its keep: a thread like any other.
		deps.storage.sql.exec("UPDATE pt_conversations SET keeping = 0 WHERE keeping = 1 AND kind <> 'temp'");
		allowNewKinds(deps.storage);
	}

	/** Set by the AgentDO: the list changed (a chat was made, renamed, deleted, answered, or started or stopped working). */
	changed: () => void = () => {};

	private sql<T extends Record<string, SqlStorageValue>>(query: string, ...bindings: unknown[]) {
		return this.deps.storage.sql.exec<T>(query, ...bindings);
	}

	/** The row of a chat, deleted or not. */
	row(id: number): ConversationRow | undefined {
		const found = this.sql<Row>("SELECT * FROM pt_conversations WHERE id = ?", id).toArray()[0];
		return found === undefined ? undefined : fromRow(found);
	}

	live(id: number): ConversationRow | undefined {
		const row = this.row(id);
		return row === undefined || row.deletedAt !== undefined ? undefined : row;
	}

	/** Whether this conversation is one of the user's chats, even a deleted one: its spend is the user's, not side work. */
	has(id: ConversationId | number): boolean {
		return this.sql("SELECT 1 FROM pt_conversations WHERE id = ?", id).toArray().length > 0;
	}

	/**
	 * Whether a conversation is one the user has, and which (docs/threads.md §18.1): the main chat, a live thread, agent
	 * or temporary chat. None for a helper's or job's conversation, or a deleted chat. Callers ask this, then decide what
	 * the kind means for them (listed, searchable, parks, a page of its own), so an agent never falls through to a
	 * helper's treatment.
	 */
	userConversation(id: ConversationId | number): UserConversation | undefined {
		if (id === ROOT_CONVERSATION_ID) return { kind: "main" };
		const row = this.live(id as number);
		return row === undefined ? undefined : { kind: row.kind, ...(row.agentId === undefined ? {} : { agentId: row.agentId }) };
	}

	/** Whether this is a live thread, agent or coding session: a chat of the user's that lasts, with a page of its own. */
	lasting(id: ConversationId | number): boolean {
		const kind = this.userConversation(id)?.kind;
		return kind === "thread" || kind === "agent" || kind === "session";
	}

	isSession(id: ConversationId | number): boolean {
		return this.live(id as number)?.kind === "session";
	}

	/** The agent whose conversation this is, deleted or not (its spend stays the agent's). */
	agentOf(id: ConversationId | number): string | undefined {
		const row = this.row(id as number);
		return row?.kind === "agent" ? row.agentId : undefined;
	}

	isTemp(id: ConversationId | number): boolean {
		return this.live(id as number)?.kind === "temp";
	}

	liveTemps(): ConversationRow[] {
		return this.sql<Row>("SELECT * FROM pt_conversations WHERE kind = 'temp' AND deleted_at IS NULL").toArray().map(fromRow);
	}

	nextExpiry(): number | undefined {
		const at = this.sql<{ at: number | null }>("SELECT MIN(expires_at) AS at FROM pt_conversations WHERE kind = 'temp' AND deleted_at IS NULL").one().at;
		return at ?? undefined;
	}

	/** A client shows this temporary chat (again): its grace period, if one ran, is over, and it lasts a day more. */
	refresh(id: number): void {
		this.sql("UPDATE pt_conversations SET expires_at = ?, unwatched_at = NULL WHERE id = ? AND kind = 'temp' AND deleted_at IS NULL", this.now() + TEMP_TTL_MS, id);
	}

	/** No client shows this temporary chat any more: it ends after the grace period, unless one comes back. */
	unwatched(id: number): number | undefined {
		const now = this.now();
		const at = now + TEMP_GRACE_MS;
		this.sql(
			"UPDATE pt_conversations SET expires_at = MIN(COALESCE(expires_at, ?), ?), unwatched_at = COALESCE(unwatched_at, ?) WHERE id = ? AND kind = 'temp' AND deleted_at IS NULL",
			at,
			at,
			now,
			id,
		);
		return this.live(id)?.expiresAt;
	}

	/**
	 * "Keep it as a chat", begun: the row is marked `keeping` while the caller does the rest (indexes its words, tells its
	 * agent), and stays a temporary chat until `kept` makes it a thread, so a keep that fails partway leaves it temporary
	 * as its error says, with a day more like any shown again. A keep cut short (a deploy, a failure) is finished by a retry
	 * or the next start. False for one that isn't a temporary chat still going (a keep left unfinished is one).
	 */
	keep(id: number): boolean {
		const marked = this.sql("UPDATE pt_conversations SET keeping = 1, expires_at = ?, unwatched_at = NULL WHERE id = ? AND kind = 'temp' AND deleted_at IS NULL", this.now() + TEMP_TTL_MS, id).rowsWritten > 0;
		return marked;
	}

	/** The chats whose keep was cut short, for the next start to finish. */
	keepingIds(): number[] {
		return this.sql<{ id: number }>("SELECT id FROM pt_conversations WHERE keeping = 1 AND deleted_at IS NULL").toArray().map((row) => row.id);
	}

	/** Every other step of this chat's keep is done: it is a thread now, listed and searchable. False when it was deleted meanwhile. */
	kept(id: number): boolean {
		const flipped = this.sql("UPDATE pt_conversations SET kind = 'thread', expires_at = NULL, unwatched_at = NULL, keeping = 0 WHERE id = ? AND keeping = 1 AND deleted_at IS NULL", id).rowsWritten > 0;
		if (flipped) this.changed();
		return flipped;
	}

	/** The threads, temporary chats and coding sessions still going: the chats whose agent is a chat's, not an agent's. */
	liveChats(): ConversationRow[] {
		return this.sql<Row>("SELECT * FROM pt_conversations WHERE kind IN ('thread', 'temp', 'session') AND deleted_at IS NULL ORDER BY id").toArray().map(fromRow);
	}

	liveIds(): number[] {
		return this.sql<{ id: number }>("SELECT id FROM pt_conversations WHERE deleted_at IS NULL").toArray().map((row) => row.id);
	}

	/**
	 * A new chat on `model` (else the main chat's, which is what the app's picker shows), indexed in the same turn as it
	 * is made. A crash between the two leaves a conversation nothing lists, as a helper's does. `added` writes what goes
	 * with its row, before anyone can send to it.
	 */
	async create(kind: ConversationKind, options: { model?: ModelRef; thinkingLevel?: string; added?: (id: number) => void } = {}): Promise<ConversationSummary> {
		if (kind !== "thread" && kind !== "temp") throw new Error("kind must be thread or temp");
		const main = await this.deps.root().agent(context);
		const model = options.model ?? main.model;
		if (model === undefined) throw new Error("no model to start the chat on");
		if (typeof model.provider !== "string" || typeof model.modelId !== "string" || this.deps.models()?.getModel(model.provider, model.modelId) === undefined) {
			throw new Error(`model ${String(model.provider)}/${String(model.modelId)} is not available`);
		}
		const thinkingLevel = options.thinkingLevel ?? (options.model === undefined ? main.thinkingLevel : undefined);
		const conversation = await this.deps.harness().createConversation({ ownership: { kind: "ownerless" }, agent: this.deps.agentFor(kind, { provider: model.provider, modelId: model.modelId }, thinkingLevel) }, context);
		const now = this.now();
		this.deps.storage.transactionSync(() => {
			this.sql("INSERT INTO pt_conversations (id, kind, created_at, updated_at, expires_at) VALUES (?, ?, ?, ?, ?)", conversation.id, kind, now, now, kind === "temp" ? now + TEMP_TTL_MS : null);
			options.added?.(conversation.id as unknown as number);
		});
		// A temporary chat is in no list: nobody needs telling.
		if (kind === "thread") this.changed();
		return this.summary(this.row(conversation.id as unknown as number)!);
	}

	/**
	 * The index row of a new agent's conversation (src/agents/agents.ts makes the conversation, then calls this in the
	 * transaction that adds its `pt_agents` row). Titled with the agent's name, which no made title replaces.
	 */
	insertAgent(conversationId: number, agentId: string, name: string): void {
		const now = this.now();
		this.sql("INSERT INTO pt_conversations (id, kind, title, title_auto, created_at, updated_at, agent_id) VALUES (?, 'agent', ?, 0, ?, ?, ?)", conversationId, name, now, now, agentId);
	}

	/**
	 * A new coding session's conversation (docs/coding-sessions.md), on `model` (else the main chat's), titled `title`
	 * unless none is given (its first answer names it then). `added` writes its `pt_sessions` row, before the sidebar is
	 * told of it. `thread`: a project's chat instead (src/projects/chats.ts), whose `title` is only until its first answer.
	 */
	async createSession(
		agent: (model: ModelRef, thinkingLevel?: string) => AgentChange,
		added: (id: number) => void,
		options: { title?: string; model?: ModelRef; thinkingLevel?: string; thread?: true } = {},
	): Promise<ConversationSummary> {
		const main = await this.deps.root().agent(context);
		const model = options.model ?? main.model;
		if (model === undefined) throw new Error(`no model to start the ${options.thread ? "chat" : "session"} on`);
		if (typeof model.provider !== "string" || typeof model.modelId !== "string" || this.deps.models()?.getModel(model.provider, model.modelId) === undefined) {
			throw new Error(`model ${String(model.provider)}/${String(model.modelId)} is not available`);
		}
		const thinkingLevel = options.thinkingLevel ?? (options.model === undefined ? main.thinkingLevel : undefined);
		const conversation = await this.deps.harness().createConversation({ ownership: { kind: "ownerless" }, agent: agent({ provider: model.provider, modelId: model.modelId }, thinkingLevel) }, context);
		const now = this.now();
		const title = options.title?.trim().slice(0, 120) ?? "";
		const id = conversation.id as unknown as number;
		this.deps.storage.transactionSync(() => {
			this.sql("INSERT INTO pt_conversations (id, kind, title, title_auto, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)", id, options.thread ? "thread" : "session", title, title === "" || options.thread ? 1 : 0, now, now);
			added(id);
		});
		this.changed();
		return this.summary(this.row(conversation.id as unknown as number)!);
	}

	/** An agent was renamed: its conversation's title follows (search hits and pushes show it). */
	retitle(conversationId: number, name: string): void {
		this.sql("UPDATE pt_conversations SET title = ?, title_auto = 0 WHERE id = ?", name, conversationId);
	}

	liveAgents(): ConversationRow[] {
		return this.sql<Row>("SELECT * FROM pt_conversations WHERE kind = 'agent' AND deleted_at IS NULL ORDER BY updated_at DESC, id DESC").toArray().map(fromRow);
	}

	/** Most recently active coding sessions (for live busy/approval state in the `summaries` frame). */
	liveSessions(limit = 50): ConversationRow[] {
		return this.sql<Row>("SELECT * FROM pt_conversations WHERE kind = 'session' AND deleted_at IS NULL ORDER BY updated_at DESC, id DESC LIMIT ?", limit).toArray().map(fromRow);
	}

	/**
	 * The conversation a client may watch or write to: the main chat for none, "main", or its id; else a chat the user
	 * still has. Throws for anything else (a deleted chat, a helper's or job's conversation, an unknown id).
	 */
	async resolve(id: number | "main" | undefined): Promise<Conversation> {
		if (id === undefined || id === "main" || id === (ROOT_CONVERSATION_ID as unknown as number)) return this.deps.root();
		if (!Number.isSafeInteger(id) || id <= 0) throw new Error("unknown conversation");
		const row = this.live(id);
		if (row === undefined) throw new Error(this.row(id)?.deletedAt !== undefined ? `chat ${id} was deleted` : `unknown conversation ${id}`);
		const conversation = await this.deps.harness().conversation(id as ConversationId, context);
		if (conversation === undefined) throw new Error(`unknown conversation ${id}`);
		return conversation;
	}

	/** The user's threads, pinned first, then the most recently active; a page of `limit` from `cursor`. */
	async list(options: { limit?: number; cursor?: string } = {}): Promise<{ conversations: ConversationSummary[]; next?: string }> {
		const limit = Math.max(1, Math.min(200, Math.floor(options.limit ?? 50) || 50));
		const offset = Math.max(0, Math.floor(Number(options.cursor ?? 0)) || 0);
		const rows = this.sql<Row>(
			"SELECT * FROM pt_conversations WHERE kind = 'thread' AND deleted_at IS NULL ORDER BY pinned DESC, updated_at DESC, id DESC LIMIT ? OFFSET ?",
			limit + 1,
			offset,
		).toArray();
		const page = await Promise.all(rows.slice(0, limit).map((row) => this.summary(fromRow(row))));
		return { conversations: page, ...(rows.length > limit ? { next: String(offset + limit) } : {}) };
	}

	async summary(row: ConversationRow): Promise<ConversationSummary> {
		const id = row.id as unknown as ConversationId;
		const [agent, live] = await Promise.all([this.deps.harness().snapshot(AgentDoc, id, context), this.deps.harness().snapshot(LiveDoc, id, context)]);
		const last = row.kind === "temp" ? undefined : await this.last(id);
		const seen = row.kind === "temp" ? undefined : this.seen(row.id);
		const unreadMark = row.kind === "temp" ? undefined : this.deps.storage.kv.get<UnreadMark>(unreadMarkKey(row.id));
		const project = row.kind === "thread" ? this.deps.projectOf?.(row.id) : undefined;
		const handed = project === undefined ? undefined : this.deps.handedTo?.(row.id);
		return {
			id: row.id,
			kind: row.kind,
			title: row.title,
			...(agent?.model === undefined ? {} : { model: { provider: agent.model.provider, modelId: agent.model.modelId } }),
			...(agent?.thinkingLevel === undefined ? {} : { thinkingLevel: agent.thinkingLevel }),
			updatedAt: row.updatedAt,
			pinned: row.pinned,
			busy: live?.run !== undefined,
			...(project === undefined ? {} : { project }),
			...(handed === undefined ? {} : { handed }),
			...(last === undefined ? {} : { last }),
			...(seen === undefined ? {} : { seen }),
			...(unreadMark === undefined ? {} : { unreadMark }),
		};
	}

	async mainSummary(): Promise<ConversationSummary> {
		const id = ROOT_CONVERSATION_ID;
		const [agent, live, last] = await Promise.all([this.deps.harness().snapshot(AgentDoc, id, context), this.deps.harness().snapshot(LiveDoc, id, context), this.last(id)]);
		const seen = this.seen(id as unknown as number);
		const face = this.mainFace();
		const name = this.mainName();
		const avatar = this.mainAvatar();
		const place = this.mainPlace();
		return {
			id: id as unknown as number,
			kind: "main",
			title: "",
			...(face === undefined ? {} : { face }),
			...(name === undefined ? {} : { name }),
			...(avatar === undefined ? {} : { avatar }),
			...(place === undefined ? {} : { place }),
			...(agent?.model === undefined ? {} : { model: { provider: agent.model.provider, modelId: agent.model.modelId } }),
			...(agent?.thinkingLevel === undefined ? {} : { thinkingLevel: agent.thinkingLevel }),
			updatedAt: last?.at ?? 0,
			pinned: true,
			busy: live?.run !== undefined,
			...(last === undefined ? {} : { last }),
			...(seen === undefined ? {} : { seen }),
		};
	}

	/** The face Main wears, if any: one a later build no longer draws reads as none (the letter). */
	mainFace(): AgentFace | undefined {
		return storedFace(this.deps.storage.kv.get(MAIN_FACE_KEY));
	}

	/**
	 * Main's face from `PATCH /main`'s `face`: left out, the one worn stays; null or "" is the letter again; else one of
	 * AGENT_FACES (anything else throws AgentInputError, a 400). The face worn after it.
	 */
	setMainFace(value: unknown): AgentFace | undefined {
		const face = faceInput(value, this.mainFace());
		if (face === undefined) this.deps.storage.kv.delete(MAIN_FACE_KEY);
		else this.deps.storage.kv.put(MAIN_FACE_KEY, face);
		return face;
	}

	/** The letters or emoji on Main's tile, if any (its name's first letter without). */
	mainAvatar(): string | undefined {
		const avatar = this.deps.storage.kv.get(MAIN_AVATAR_KEY);
		return typeof avatar === "string" && avatar !== "" ? avatar : undefined;
	}

	/**
	 * Main's tile text from `PATCH /main`'s `avatar`, checked as an agent's is (one emoji or two letters: avatarOf): left
	 * out, the one it has stays; null or "" is its name's first letter again. The one after it.
	 */
	setMainAvatar(value: unknown): string | undefined {
		if (value === undefined) return this.mainAvatar();
		const avatar = value === null ? "" : avatarOf(value);
		if (avatar === "") this.deps.storage.kv.delete(MAIN_AVATAR_KEY);
		else this.deps.storage.kv.put(MAIN_AVATAR_KEY, avatar);
		return avatar || undefined;
	}

	/** Where Main works, if set: "cloud" or a machine's id. */
	mainPlace(): string | undefined {
		return this.deps.storage.kv.get<string>(MAIN_PLACE_KEY);
	}

	/** Main's place, as `placeInput` checked it. */
	setMainPlace(place: string | undefined): void {
		if (place === undefined) this.deps.storage.kv.delete(MAIN_PLACE_KEY);
		else this.deps.storage.kv.put(MAIN_PLACE_KEY, place);
	}

	/** The name the user gave Main, if any (the app says "Main" without one). */
	mainName(): string | undefined {
		const name = this.deps.storage.kv.get(MAIN_NAME_KEY);
		return typeof name === "string" && name !== "" ? name : undefined;
	}

	/**
	 * Main's name from `PATCH /main`'s `name`, checked as an agent's name is (src/agents/agents.ts checkAgent): one line,
	 * trimmed, at most AGENT_NAME_CHARS, and not another agent's (`taken`). Left out, the one it has stays; null, "" or
	 * "Main" (any case) is "Main" again. Anything else throws AgentInputError (a 400). The name after it.
	 */
	setMainName(value: unknown, taken: (name: string) => boolean): string | undefined {
		if (value === undefined) return this.mainName();
		if (value !== null && typeof value !== "string") throw new AgentInputError("name must be text, or null for Main");
		const line = (value ?? "").replace(/\s+/g, " ").trim();
		if (line === "" || line.toLowerCase() === "main") {
			this.deps.storage.kv.delete(MAIN_NAME_KEY);
			return undefined;
		}
		if (line.length > AGENT_NAME_CHARS) throw new AgentInputError(`a name can be at most ${AGENT_NAME_CHARS} characters`);
		if (taken(line)) throw new AgentInputError(`there is already an agent named ${line}`);
		this.deps.storage.kv.put(MAIN_NAME_KEY, line);
		return line;
	}

	/**
	 * "Mark as unread" (an agent's menu): the marker goes back to just before the conversation's last reply, so every
	 * device counts that reply unread until it is shown again. False when the last message isn't a reply.
	 */
	markUnread(id: number): boolean {
		const last = this.deps.storage.kv.get<LastMessage>(lastKey(id));
		if (last === undefined || last.from !== "assistant") return false;
		const seen = Math.max(0, last.entryId - 1);
		this.deps.storage.kv.put(seenKey(id), seen);
		// Every device lowers its own mark to it once (a device that read further keeps its mark otherwise).
		this.deps.storage.kv.put(unreadMarkKey(id), { at: this.now(), seen } satisfies UnreadMark);
		return true;
	}

	/** The newest entry the user has had on screen in a conversation, on any device; none until an app said so. */
	seen(id: number): number | undefined {
		return this.deps.storage.kv.get<number>(seenKey(id));
	}

	/**
	 * An app showed the user a conversation up to `entryId` (the `seen` frame): kept unless a newer one is, so devices
	 * agree on what is unread. Only the main chat, threads and agents: a temporary chat is in no list. True when it moved.
	 * A marker past the conversation's newest entry is taken as that entry (a client can't hide replies yet to come),
	 * and one kept past it (stored before markers were checked) counts as none, so an ordinary marker replaces it.
	 */
	async markSeen(id: number, entryId: number): Promise<boolean> {
		if (!Number.isSafeInteger(entryId) || entryId < 0) throw new Error("entryId must be an entry's id");
		const kind = this.userConversation(id)?.kind;
		if (kind === undefined || kind === "temp") throw new Error(`unknown conversation ${id}`);
		const newest = await this.newestEntry(id);
		if (newest === undefined) return false;
		const marker = Math.min(entryId, newest);
		const kept = this.seen(id);
		if (kept !== undefined && kept <= newest && kept >= marker) return false;
		this.deps.storage.kv.put(seenKey(id), marker);
		// Shown past a "Mark as unread": that reset is over, on every device.
		const reset = this.deps.storage.kv.get<UnreadMark>(unreadMarkKey(id));
		if (reset !== undefined && marker > reset.seen) this.deps.storage.kv.delete(unreadMarkKey(id));
		return true;
	}

	/**
	 * Once, at startup (KV `seen-checked`): markers kept past their conversation's newest entry, stored before
	 * `markSeen` checked them, are lowered to it, so replies from now on show as unread again. One that isn't a number
	 * goes; one that can't be checked is left, for the next marker to replace.
	 */
	async repairSeen(): Promise<void> {
		const kv = this.deps.storage.kv;
		if (kv.get<boolean>(SEEN_CHECKED_KEY) === true) return;
		for (const [key, kept] of [...kv.list<unknown>({ prefix: SEEN_PREFIX })]) {
			try {
				if (typeof kept !== "number") {
					kv.delete(key);
					continue;
				}
				const newest = await this.newestEntry(Number(key.slice(SEEN_PREFIX.length)));
				// A chat with nothing in it (or gone) can have no real marker: one kept there would hide its first replies.
				if (newest === undefined) kv.delete(key);
				else if (kept > newest) kv.put(key, newest);
			} catch (error) {
				console.warn(`${key}: not checked (${String(error)})`);
			}
		}
		kv.put(SEEN_CHECKED_KEY, true);
	}

	private async newestEntry(id: number): Promise<number | undefined> {
		const conversation = await this.deps.harness().conversation(id as ConversationId, context);
		// Newest first.
		return (await conversation?.entries({}, 1, undefined, context))?.items[0]?.id as number | undefined;
	}

	/**
	 * The last thing said in a conversation, from KV `pt.last:<id>`. A conversation that has none kept yet (one from
	 * before it was kept) has its newest entries read once, and what they hold (or that they hold nothing) is kept.
	 */
	async last(id: ConversationId): Promise<LastMessage | undefined> {
		const key = lastKey(id as unknown as number);
		const kept = this.deps.storage.kv.get<LastMessage | { readonly none: true }>(key);
		if (kept !== undefined) return "none" in kept ? undefined : kept;
		const conversation = await this.deps.harness().conversation(id, context);
		if (conversation === undefined) return undefined;
		// Newest first.
		const page = await conversation.entries({}, 50, undefined, context);
		const found = page.items.map(lastOf).find((last) => last !== undefined);
		// A message that came while the entries were read was kept meanwhile, and is newer.
		const now = this.deps.storage.kv.get<LastMessage | { readonly none: true }>(key);
		if (now !== undefined) return "none" in now ? undefined : now;
		this.deps.storage.kv.put(key, found ?? { none: true });
		return found;
	}

	/** Keep `last` as the conversation's last message, unless a newer one is kept already. True when it was kept. */
	setLast(id: number, last: LastMessage): boolean {
		const key = lastKey(id);
		const kept = this.deps.storage.kv.get<LastMessage | { readonly none: true }>(key);
		if (kept !== undefined && !("none" in kept) && kept.entryId >= last.entryId) return false;
		this.deps.storage.kv.put(key, last);
		return true;
	}

	/** The user names the chat; a title of theirs is never replaced by a made one. */
	rename(id: number, title: string): void {
		if (this.live(id) === undefined) throw new Error(`unknown conversation ${id}`);
		const line = typeof title === "string" ? title.replace(/\s+/g, " ").trim() : "";
		if (line === "") throw new Error("a title can't be empty");
		this.sql("UPDATE pt_conversations SET title = ?, title_auto = 0 WHERE id = ?", line.slice(0, 120), id);
		this.changed();
	}

	pin(id: number, on: boolean): void {
		if (this.live(id) === undefined) throw new Error(`unknown conversation ${id}`);
		this.sql("UPDATE pt_conversations SET pinned = ? WHERE id = ?", on ? 1 : 0, id);
		this.changed();
	}

	/**
	 * Delete a chat: hidden at once, its run stopped, and its id queued for the purge, which removes its rows at a later
	 * restart. Deleting it again (a delete cut short, retried) hides nothing more, and queues and stops it again.
	 */
	async remove(id: number): Promise<void> {
		const row = this.row(id);
		if (row === undefined) throw new Error(`unknown conversation ${id}`);
		if (row.deletedAt === undefined) this.sql("UPDATE pt_conversations SET deleted_at = ? WHERE id = ?", this.now(), id);
		this.queuePurge(id);
		if (row.deletedAt === undefined && (row.kind === "thread" || row.kind === "agent" || row.kind === "session")) this.changed();
		const harness = this.deps.harness();
		const live = await harness.snapshot(LiveDoc, id as ConversationId, context);
		if (live?.run !== undefined) {
			const conversation = await harness.conversation(id as ConversationId, context);
			// Not awaited: an abort waits for the run's tools to stop, which can take a while on a machine.
			void conversation?.abort(context).catch((error: unknown) => console.warn(`deleted chat ${id} not stopped: ${String(error)}`));
		}
	}

	/**
	 * Queue a conversation for the purge: a chat deleted, or a side conversation that goes with one (a background
	 * helper it started). The purge takes it with everything it owns, once nothing of it is in flight.
	 */
	queuePurge(id: number): void {
		const kv = this.deps.storage.kv;
		const pending = kv.get<number[]>(PURGE_PENDING_KEY) ?? [];
		if (pending.length === 0) kv.put(PURGE_SINCE_KEY, this.now());
		if (!pending.includes(id)) kv.put(PURGE_PENDING_KEY, [...pending, id]);
	}

	/** Matches in the user's threads and agents' chats, newest first: `instr` over their words, case-insensitively. */
	search(query: string, limit = 20): SearchHit[] {
		const q = query.trim();
		if (q === "") return [];
		const rows = this.sql<{ conversation_id: number; title: string; entry_id: number; text: string; at: number }>(
			`SELECT t.conversation_id, c.title, t.entry_id, t.text, t.at FROM pt_thread_text t JOIN pt_conversations c ON c.id = t.conversation_id
			 WHERE c.kind IN ('thread','agent','session') AND c.deleted_at IS NULL AND instr(lower(t.text), lower(?)) > 0 ORDER BY t.at DESC, t.entry_id DESC LIMIT ?`,
			q,
			Math.max(1, Math.min(100, Math.floor(limit) || 20)),
		).toArray();
		return rows.map((row) => ({ conversationId: row.conversation_id, title: row.title, entryId: row.entry_id, snippet: snippetOf(row.text, q), at: row.at }));
	}

	/**
	 * Something happened in the chat (a message, an answer): it moves up the list, and a temporary chat lasts a day more,
	 * unless its grace period is running (the user left it: a run ending after that doesn't keep it). Only `unwatched`
	 * starts a grace period, so one used without a client (over HTTP) is extended however near its deadline is.
	 */
	touch(id: number): void {
		const now = this.now();
		this.sql(
			"UPDATE pt_conversations SET updated_at = ?, expires_at = CASE WHEN kind = 'temp' AND unwatched_at IS NULL THEN ? ELSE expires_at END WHERE id = ?",
			now,
			now + TEMP_TTL_MS,
			id,
		);
	}

	/**
	 * Whether a temporary chat said something between entries `after` and `upTo`: the agent's words, for the push that
	 * tells the user it answered (a temporary chat has no search corpus to read them from, and no push shows them).
	 */
	async answered(conversation: Conversation, after: number, upTo: number): Promise<boolean> {
		let cursor: Parameters<Conversation["entries"]>[2];
		do {
			const page = await conversation.entries({ minEntryId: (after + 1) as EntryId, maxEntryId: upTo as EntryId }, 50, cursor, context);
			if (page.items.some((entry) => entry.kind === "pi.assistant" && lastOf(entry) !== undefined)) return true;
			cursor = page.next;
		} while (cursor !== undefined);
		return false;
	}

	/** A made title, unless the user has named the chat since. True when it was set. */
	autoTitle(id: number, title: string): boolean {
		const line = shortTitle(title);
		if (line === "") return false;
		return this.sql("UPDATE pt_conversations SET title = ? WHERE id = ? AND title_auto = 1 AND deleted_at IS NULL", line, id).rowsWritten > 0;
	}

	/**
	 * Copy a thread's or agent's new user and assistant words into the search corpus, from the entry after the last one copied up
	 * to `upTo` (a run's last entry; all of them without it). Returns how many were added.
	 */
	async indexText(conversation: Conversation, upTo?: number): Promise<number> {
		const id = conversation.id as unknown as number;
		const row = this.live(id);
		// A temporary chat being kept is indexed before it becomes a thread (search shows threads and agents only).
		if (row?.kind !== "thread" && row?.kind !== "agent" && row?.kind !== "session" && row?.keeping !== true) return 0;
		if (upTo !== undefined && upTo <= row.indexedTo) return 0;
		const query = { ...(row.indexedTo > 0 ? { minEntryId: (row.indexedTo + 1) as EntryId } : {}), ...(upTo === undefined ? {} : { maxEntryId: upTo as EntryId }) };
		let last = row.indexedTo;
		let added = 0;
		let cursor: Parameters<Conversation["entries"]>[2];
		do {
			// Newest first; the cursor is the highest id seen, whatever the page order.
			const page = await conversation.entries(query, 200, cursor, context);
			for (const entry of page.items) {
				const entryId = entry.id as unknown as number;
				if (entryId <= row.indexedTo || (upTo !== undefined && entryId > upTo)) continue;
				last = Math.max(last, entryId);
				if (entry.kind !== "pi.user" && entry.kind !== "pi.assistant") continue;
				const text = entryText(entry);
				if (text === "") continue;
				const at = Number((entry.model?.[0] as { timestamp?: unknown } | undefined)?.timestamp) || this.now();
				added += this.sql(
					"INSERT OR IGNORE INTO pt_thread_text (conversation_id, entry_id, role, at, text) VALUES (?, ?, ?, ?, ?)",
					id,
					entryId,
					entry.kind === "pi.user" ? "user" : "assistant",
					at,
					text,
				).rowsWritten;
			}
			cursor = page.next;
		} while (cursor !== undefined);
		if (last > row.indexedTo) this.sql("UPDATE pt_conversations SET indexed_to = ? WHERE id = ? AND indexed_to < ?", last, id, last);
		return added;
	}

	/**
	 * Whether a thread has user or assistant words past the last run end handled in full: a run whose end nobody
	 * handled, or whose handling a restart cut short (other entries, such as a reaction, land after a run's end without
	 * one).
	 */
	async unhandled(conversation: Conversation): Promise<boolean> {
		const row = this.live(conversation.id as unknown as number);
		if (row === undefined) return false;
		let cursor: Parameters<Conversation["entries"]>[2];
		do {
			const page = await conversation.entries({ minEntryId: (row.handledTo + 1) as EntryId }, 50, cursor, context);
			if (page.items.some((entry) => (entry.id as unknown as number) > row.handledTo && (entry.kind === "pi.user" || entry.kind === "pi.assistant"))) return true;
			cursor = page.next;
		} while (cursor !== undefined);
		return false;
	}

	firstText(id: number, role: "user" | "assistant"): string | undefined {
		return this.sql<{ text: string }>("SELECT text FROM pt_thread_text WHERE conversation_id = ? AND role = ? ORDER BY entry_id LIMIT 1", id, role).toArray()[0]?.text;
	}

	lastText(id: number, role: "user" | "assistant", after = 0, upTo = Number.MAX_SAFE_INTEGER): string | undefined {
		return this.sql<{ text: string }>(
			"SELECT text FROM pt_thread_text WHERE conversation_id = ? AND role = ? AND entry_id > ? AND entry_id <= ? ORDER BY entry_id DESC LIMIT 1",
			id,
			role,
			after,
			upTo,
		).toArray()[0]?.text;
	}

	texts(id: number, role: "user" | "assistant", after: number, upTo: number): string[] {
		return this.sql<{ text: string }>("SELECT text FROM pt_thread_text WHERE conversation_id = ? AND role = ? AND entry_id > ? AND entry_id <= ? ORDER BY entry_id", id, role, after, upTo)
			.toArray()
			.map((row) => row.text);
	}

	/** A run's end, up to entry `entryId`, was handled in full: a restart doesn't handle it again. */
	setHandledTo(id: number, entryId: number): void {
		this.sql("UPDATE pt_conversations SET handled_to = ? WHERE id = ? AND handled_to < ?", entryId, id, entryId);
	}

	reconciledTo(id: number): number {
		return this.row(id)?.reconciledTo ?? 0;
	}

	setReconciledTo(id: number, entryId: number): void {
		this.sql("UPDATE pt_conversations SET reconciled_to = ? WHERE id = ? AND reconciled_to < ?", entryId, id, entryId);
	}
}
