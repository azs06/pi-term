import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Models } from "@earendil-works/pi-ai";
import { type AgentChange, AgentDoc, type Conversation, type ConversationId, type EntryId, type EntryRecord, type Harness, LiveDoc, type ModelRef, ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";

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
 */

const context = BACKGROUND_CONTEXT;

export type ConversationKind = "thread" | "temp";

/** One chat in the sidebar's list (the `conversations` frame, GET /conversations). */
export type ConversationSummary = {
	readonly id: number;
	readonly kind: "thread";
	readonly title: string;
	/** The chat's own model; none until one is set. */
	readonly model?: ModelRef;
	readonly thinkingLevel?: string;
	readonly updatedAt: number;
	readonly pinned: boolean;
	/** A run is going. */
	readonly busy: boolean;
};

/** A search match: where in which chat, with the words around it. */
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
	/** The last entry copied into the search corpus. */
	readonly indexedTo: number;
	/** The last entry of the last run whose end was handled in full (answer pushed, title, compaction, reconcile). */
	readonly handledTo: number;
	/** The last entry the usage reconcile read. */
	readonly reconciledTo: number;
};

/** Ids of deleted chats whose rows a restart removes (docs/threads.md §7, the purge). */
export const PURGE_PENDING_KEY = "purge-pending";

/** How long a title may be, the user's or one made from the first message. */
export const TITLE_CHARS = 60;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS pt_conversations (
	id INTEGER PRIMARY KEY,
	kind TEXT NOT NULL CHECK (kind IN ('thread','temp')),
	title TEXT NOT NULL DEFAULT '',
	title_auto INTEGER NOT NULL DEFAULT 1,
	created_at INTEGER NOT NULL,
	updated_at INTEGER NOT NULL,
	pinned INTEGER NOT NULL DEFAULT 0,
	deleted_at INTEGER,
	expires_at INTEGER,
	indexed_to INTEGER NOT NULL DEFAULT 0,
	handled_to INTEGER NOT NULL DEFAULT 0,
	reconciled_to INTEGER NOT NULL DEFAULT 0,
	forked_from TEXT,
	agent_id TEXT,
	runner_id TEXT
);
CREATE INDEX IF NOT EXISTS pt_conversations_list ON pt_conversations (kind, deleted_at, pinned DESC, updated_at DESC);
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
	indexed_to: number;
	handled_to: number;
	reconciled_to: number;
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
	indexedTo: row.indexed_to,
	handledTo: row.handled_to,
	reconciledTo: row.reconciled_to,
});

/** One line, at most `TITLE_CHARS`, cut with an ellipsis. */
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

/** A search hit's words: the match with some of what is around it, on one line. */
function snippetOf(text: string, query: string): string {
	const line = text.replace(/\s+/g, " ").trim();
	const at = line.toLowerCase().indexOf(query.toLowerCase());
	const start = Math.max(0, at - 60);
	const end = Math.min(line.length, (at < 0 ? 0 : at) + query.length + 100);
	return `${start > 0 ? "…" : ""}${line.slice(start, end)}${end < line.length ? "…" : ""}`;
}

export type ConversationsDeps = {
	readonly storage: DurableObjectStorage;
	readonly harness: () => Harness;
	readonly root: () => Conversation;
	readonly models: () => Pick<Models, "getModel"> | undefined;
	/** What a new chat's conversation gets: its tools and prompt for `kind`, on `model`. */
	readonly agentFor: (kind: ConversationKind, model: ModelRef, thinkingLevel?: string) => AgentChange;
	readonly now?: () => number;
};

export class Conversations {
	private readonly now: () => number;

	constructor(private readonly deps: ConversationsDeps) {
		this.now = deps.now ?? Date.now;
		deps.storage.sql.exec(SCHEMA);
		// A table made before handled_to existed (an early build of this branch).
		if (!deps.storage.sql.exec("SELECT * FROM pt_conversations LIMIT 0").columnNames.includes("handled_to")) {
			deps.storage.sql.exec("ALTER TABLE pt_conversations ADD COLUMN handled_to INTEGER NOT NULL DEFAULT 0");
		}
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

	/** The row of a chat the user still has (not deleted). */
	live(id: number): ConversationRow | undefined {
		const row = this.row(id);
		return row === undefined || row.deletedAt !== undefined ? undefined : row;
	}

	/** Whether this conversation is one of the user's chats, even a deleted one: its spend is the user's, not side work. */
	has(id: ConversationId | number): boolean {
		return this.sql("SELECT 1 FROM pt_conversations WHERE id = ?", id).toArray().length > 0;
	}

	/** Whether this is a normal thread the user still has. */
	isThread(id: ConversationId | number): boolean {
		return this.live(id as number)?.kind === "thread";
	}

	/** The ids of every chat the user still has. */
	liveIds(): number[] {
		return this.sql<{ id: number }>("SELECT id FROM pt_conversations WHERE deleted_at IS NULL").toArray().map((row) => row.id);
	}

	/**
	 * A new chat on `model` (else the main chat's, which is what the app's picker shows), indexed in the same turn as it
	 * is made. A crash between the two leaves a conversation nothing lists, as a helper's does.
	 */
	async create(kind: ConversationKind, options: { model?: ModelRef; thinkingLevel?: string } = {}): Promise<ConversationSummary> {
		if (kind !== "thread") throw new Error(kind === "temp" ? "temporary chats are not available yet" : "kind must be thread");
		const main = await this.deps.root().agent(context);
		const model = options.model ?? main.model;
		if (model === undefined) throw new Error("no model to start the chat on");
		if (typeof model.provider !== "string" || typeof model.modelId !== "string" || this.deps.models()?.getModel(model.provider, model.modelId) === undefined) {
			throw new Error(`model ${String(model.provider)}/${String(model.modelId)} is not available`);
		}
		const thinkingLevel = options.thinkingLevel ?? (options.model === undefined ? main.thinkingLevel : undefined);
		const conversation = await this.deps.harness().createConversation({ ownership: { kind: "ownerless" }, agent: this.deps.agentFor(kind, { provider: model.provider, modelId: model.modelId }, thinkingLevel) }, context);
		const now = this.now();
		this.sql("INSERT INTO pt_conversations (id, kind, created_at, updated_at) VALUES (?, ?, ?, ?)", conversation.id, kind, now, now);
		this.changed();
		return this.summary(this.row(conversation.id as unknown as number)!);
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

	/** A row as the list shows it, with the conversation's model and whether it is working. */
	private async summary(row: ConversationRow): Promise<ConversationSummary> {
		const id = row.id as unknown as ConversationId;
		const [agent, live] = await Promise.all([this.deps.harness().snapshot(AgentDoc, id, context), this.deps.harness().snapshot(LiveDoc, id, context)]);
		return {
			id: row.id,
			kind: "thread",
			title: row.title,
			...(agent?.model === undefined ? {} : { model: { provider: agent.model.provider, modelId: agent.model.modelId } }),
			...(agent?.thinkingLevel === undefined ? {} : { thinkingLevel: agent.thinkingLevel }),
			updatedAt: row.updatedAt,
			pinned: row.pinned,
			busy: live?.run !== undefined,
		};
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
	 * restart. Deleting it again changes nothing.
	 */
	async remove(id: number): Promise<void> {
		if (this.live(id) === undefined) throw new Error(`unknown conversation ${id}`);
		this.sql("UPDATE pt_conversations SET deleted_at = ? WHERE id = ?", this.now(), id);
		const kv = this.deps.storage.kv;
		const pending = kv.get<number[]>(PURGE_PENDING_KEY) ?? [];
		if (!pending.includes(id)) kv.put(PURGE_PENDING_KEY, [...pending, id]);
		this.changed();
		const harness = this.deps.harness();
		const live = await harness.snapshot(LiveDoc, id as ConversationId, context);
		if (live?.run !== undefined) {
			const conversation = await harness.conversation(id as ConversationId, context);
			// Not awaited: an abort waits for the run's tools to stop, which can take a while on a machine.
			void conversation?.abort(context).catch((error: unknown) => console.warn(`deleted chat ${id} not stopped: ${String(error)}`));
		}
	}

	/** Matches in the user's threads, newest first: `instr` over their words, case-insensitively. */
	search(query: string, limit = 20): SearchHit[] {
		const q = query.trim();
		if (q === "") return [];
		const rows = this.sql<{ conversation_id: number; title: string; entry_id: number; text: string; at: number }>(
			`SELECT t.conversation_id, c.title, t.entry_id, t.text, t.at FROM pt_thread_text t JOIN pt_conversations c ON c.id = t.conversation_id
			 WHERE c.kind = 'thread' AND c.deleted_at IS NULL AND instr(lower(t.text), lower(?)) > 0 ORDER BY t.at DESC, t.entry_id DESC LIMIT ?`,
			q,
			Math.max(1, Math.min(100, Math.floor(limit) || 20)),
		).toArray();
		return rows.map((row) => ({ conversationId: row.conversation_id, title: row.title, entryId: row.entry_id, snippet: snippetOf(row.text, q), at: row.at }));
	}

	/** Something happened in the chat (a message, an answer): it moves up the list. */
	touch(id: number): void {
		this.sql("UPDATE pt_conversations SET updated_at = ? WHERE id = ?", this.now(), id);
	}

	/** A made title, unless the user has named the chat since. True when it was set. */
	autoTitle(id: number, title: string): boolean {
		const line = shortTitle(title);
		if (line === "") return false;
		return this.sql("UPDATE pt_conversations SET title = ? WHERE id = ? AND title_auto = 1 AND deleted_at IS NULL", line, id).rowsWritten > 0;
	}

	/**
	 * Copy a thread's new user and assistant words into the search corpus, from the entry after the last one copied up
	 * to `upTo` (a run's last entry; all of them without it). Returns how many were added.
	 */
	async indexText(conversation: Conversation, upTo?: number): Promise<number> {
		const id = conversation.id as unknown as number;
		const row = this.live(id);
		if (row?.kind !== "thread") return 0;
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
	 * handled, or whose handling a restart cut short (other entries, such as a compaction's summary or a reaction, land
	 * after a run's end without one).
	 */
	async unhandled(conversation: Conversation): Promise<boolean> {
		const row = this.live(conversation.id as unknown as number);
		if (row?.kind !== "thread") return false;
		let cursor: Parameters<Conversation["entries"]>[2];
		do {
			const page = await conversation.entries({ minEntryId: (row.handledTo + 1) as EntryId }, 50, cursor, context);
			if (page.items.some((entry) => (entry.id as unknown as number) > row.handledTo && (entry.kind === "pi.user" || entry.kind === "pi.assistant"))) return true;
			cursor = page.next;
		} while (cursor !== undefined);
		return false;
	}

	/** The first thing said in a thread by `role`, from the search corpus. */
	firstText(id: number, role: "user" | "assistant"): string | undefined {
		return this.sql<{ text: string }>("SELECT text FROM pt_thread_text WHERE conversation_id = ? AND role = ? ORDER BY entry_id LIMIT 1", id, role).toArray()[0]?.text;
	}

	/** The last thing said in a thread by `role` after entry `after` and up to entry `upTo`, from the search corpus. */
	lastText(id: number, role: "user" | "assistant", after = 0, upTo = Number.MAX_SAFE_INTEGER): string | undefined {
		return this.sql<{ text: string }>(
			"SELECT text FROM pt_thread_text WHERE conversation_id = ? AND role = ? AND entry_id > ? AND entry_id <= ? ORDER BY entry_id DESC LIMIT 1",
			id,
			role,
			after,
			upTo,
		).toArray()[0]?.text;
	}

	/** A run's end, up to entry `entryId`, was handled in full: a restart doesn't handle it again. */
	setHandledTo(id: number, entryId: number): void {
		this.sql("UPDATE pt_conversations SET handled_to = ? WHERE id = ? AND handled_to < ?", entryId, id, entryId);
	}

	/** The usage reconcile's cursor for a chat. */
	reconciledTo(id: number): number {
		return this.row(id)?.reconciledTo ?? 0;
	}

	setReconciledTo(id: number, entryId: number): void {
		this.sql("UPDATE pt_conversations SET reconciled_to = ? WHERE id = ? AND reconciled_to < ?", entryId, id, entryId);
	}
}
