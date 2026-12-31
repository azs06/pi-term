import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import { type Conversation, type ConversationId, type Harness, type ModelRef, ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { CLI_LOGIN_ENDED, CLI_MESSAGES, type CliLogin } from "./cli-auth.ts";
import type { CloudAlert } from "./cloud/storage.ts";
import { type AgentEvent, type AgentEventStream, type SnapshotEvent, watchEvents } from "./conversations/events.ts";
import type { AgentInput, AgentRecord } from "./agents/agents.ts";
import type { ConversationSummary } from "./conversations/conversations.ts";
import { MAIN_MENTION, MAX_MENTIONED_AGENTS } from "./agents/mentions.ts";
import { isSizeId, type SizeId } from "./cloud/providers.ts";
import { cleanDraft, type DraftContent, type DraftRecord, Drafts, isEmptyDraft } from "./drafts.ts";
import { type Photo, validPhotos } from "./photos.ts";
import { cleanLabel, deviceId, type DeviceKind, deviceKind, labelFromUserAgent } from "./push/devices.ts";
import { type RunnerOs, UPDATE_REQUIRED } from "./runner/protocol.ts";
import { olderThan, versions } from "./runner/versions.ts";
import type { SandboxView } from "./runner/where.ts";
import { userReaction } from "./reactions.ts";
import type { SignIn } from "./runner/protocol.ts";

/**
 * Live clients (web app, `pt` CLI) on hibernatable WebSockets. Each socket gets its own pi-durable event stream:
 * a snapshot of the conversation, then batches of events derived from each commit.
 *
 * Streams live in memory, so they are lost when the object hibernates. Nothing changes while it sleeps, though, and
 * whatever wakes it calls `reattach()`, which gives every open socket a fresh snapshot (clients replace their state).
 *
 * Each socket watches one conversation, its focus, kept in the socket's attachment so it outlives hibernation. A socket
 * without one (every socket so far: old clients never ask for another) watches the main chat. Messages that act on a
 * conversation may name one (`conversationId`); otherwise they act on the socket's focus. Frames that belong to one
 * conversation (snapshot, events, ack) say which, so a client that switched can drop frames still in flight.
 *
 * A client changes its focus with `open` (a thread by id, the main chat, or a new thread), or picks it when it
 * connects (`/client?c=<id>`); either way it hears `opened`, then the snapshot. The user's chats, as the sidebar lists
 * them, go to every client as `conversations` whenever the list changes (docs/threads.md §4); the sidebar's live rows
 * (the main chat's first, with the last thing said in each) as `summaries`.
 *
 * A temporary chat (`open {new: "temp"}`) is watched like a thread but listed nowhere. It ends on `end`, or once no
 * socket has watched it for a grace period (`onUnwatched`), and `keep` makes it a thread (docs/threads.md §7).
 *
 * A client names its device (`?device=<id>&kind=web|pwa|pt`), and says whether it is on screen (`presence`); a device
 * is viewing while one of its sockets is visible and was heard from lately. Notifications skip devices that are viewing.
 *
 * A client that hands drafts between devices says so (`?drafts=1`): it sends a chat's draft as the user types (`draft`),
 * and hears the draft of the chat it shows, on attach and whenever another socket writes it (src/drafts.ts).
 *
 * A socket opened with a CLI login (`/cli/client`, src/cli-auth.ts) carries the login's id in its attachment: only the
 * messages CLI_MESSAGES lists are taken from it, and it is closed once the login ends.
 */

export type SandboxResult = { readonly moved?: boolean; readonly error?: string };

export type TaggedMessage = {
	readonly origin: ConversationId;
	readonly agentIds: readonly string[];
	readonly text: string;
	readonly ref: string;
	readonly photos: boolean;
	readonly submission: unknown;
	/** Apply the sender's size tag after each chat accepts its copy. Feedback goes only to the sender. */
	readonly sizeChat?: (chat: ConversationId, submission: unknown, name?: string) => Promise<void>;
};

export type ClientToServer =
	/**
	 * `mentions.agents`: the agents tagged with "@" (src/agents/mentions.ts), by id; each gets the message in its own chat
	 * too. `clearsDraft`: sent from the chat's composer, so its draft is used up, on every device, once the message is
	 * in: the time (`at`) of the chat's draft as the client last heard it, 0 for none. A draft written after that on
	 * another device is newer than the message, and stays; so does one written while the message was on its way in.
	 */
	| { readonly type: "submit"; readonly text: string; readonly requestId?: string; readonly steer?: boolean; readonly images?: readonly Photo[]; readonly conversationId?: number; readonly mentions?: { readonly agents?: readonly string[]; readonly sandbox?: string }; readonly clearsDraft?: number }
	/**
	 * Chat `conversationId`'s draft as the user left it (blank text and no files: emptied); answered by a `draft` with
	 * `mine`. `base`: kept only if the chat's draft was written no later than that (a write from before a reload).
	 */
	| ({ readonly type: "draft"; readonly conversationId: number; readonly base?: number } & DraftContent)
	| { readonly type: "abort"; readonly conversationId?: number }
	/** Run the chat again from where its last run failed: no new message, and the tool work it had done is kept. */
	| { readonly type: "retry"; readonly conversationId?: number }
	/** React to one of the agent's replies (transcript entry `entry`), or take it back (`on: false`); no run starts. */
	| { readonly type: "react"; readonly entry: number; readonly emoji: string; readonly on: boolean; readonly key?: string; readonly requestId?: string; readonly conversationId?: number }
	/** Ask for current runner status: a Mac falling asleep sends no event, so clients poll while visible. */
	| { readonly type: "status" }
	/** Stop a live ticker and unpin its card (src/ticker/), from its × button. */
	| { readonly type: "ticker_stop"; readonly id: string; readonly requestId?: string }
	/** Whether the client is on screen: sent on connect and whenever that changes (tab hidden, window blurred, page left). */
	| { readonly type: "presence"; readonly visible: boolean }
	| { readonly type: "configure"; readonly model?: { provider: string; modelId: string }; readonly thinkingLevel?: string | null; readonly conversationId?: number }
	/**
	 * Watch another conversation: a thread or temporary chat by id, the main chat, or a new thread or temporary chat (on
	 * `model`, else the main chat's).
	 */
	| { readonly type: "open"; readonly conversation: OpenTarget; readonly requestId?: string }
	/** End a temporary chat now ("End and delete"): it is deleted, and sockets showing it show the main chat. */
	| { readonly type: "end"; readonly conversationId?: number; readonly requestId?: string }
	/** "Keep it as a chat": a temporary chat becomes a thread (listed, searchable, titled). */
	| { readonly type: "keep"; readonly conversationId?: number; readonly requestId?: string }
	/**
	 * Make a dedicated agent (docs/threads.md §18.2), with POST /agents's body: answered by `agent_created`. Sent again
	 * with the same requestId (a reconnect), it answers with the agent the first one made.
	 */
	| ({ readonly type: "create-agent"; readonly requestId?: string } & AgentInput)
	/**
	 * The user has had this conversation on screen up to `entryId` (docs/threads.md §18.8): kept as its seen marker, so
	 * every device counts what is unread alike. Answered by an ack only when it carries a requestId.
	 */
	| { readonly type: "seen"; readonly conversationId: number; readonly entryId: number; readonly requestId?: string };

export type OpenTarget = number | "main" | { readonly new: "thread" | "temp"; readonly model?: ModelRef; readonly thinkingLevel?: string; /** A new thread's place, as src/runner/where.ts parses it. */ readonly where?: string };

export type FocusKind = "main" | "thread" | "temp" | "agent" | "session";

export type Opened = { readonly conversation: Conversation; readonly kind: FocusKind; readonly title: string; readonly agentId?: string; /** The project a thread is about (src/projects/chats.ts). */ readonly project?: string };

/**
 * Where the threads made for new-thread `open`s are kept by requestId, for how long (a client asks again only on
 * reconnecting, well within it), and at most how many (the latest), however many chats are made in that time.
 */
const NEW_OPENS_KEY = "clients.new-thread-opens";
const NEW_OPENS_LIFETIME_MS = 24 * 60 * 60 * 1000;
const NEW_OPENS_KEPT = 1000;

type NewOpens = Record<string, { readonly id: number; readonly at: number }>;

export type RunnerStatus = {
	readonly runnerId: string;
	readonly hostname: string;
	readonly online: boolean;
	readonly models: readonly string[];
	readonly name?: string;
	/** The machine tools and the workspace default to. */
	readonly primary?: boolean;
	/** "asleep": paired and heard from before, not now; "never": paired but never connected. */
	readonly state?: "online" | "asleep" | "never";
	readonly os?: RunnerOs;
	/** When the machine last said hello or went away (ms). */
	readonly lastSeenAt?: number;
	/** The machine lacks some powers (workspace, relay, GitHub, instructions, Claude Code): only tools run there. */
	readonly restricted?: boolean;
	/** Granted folders from the machine's local access.jsonc (informational, shown read-only in Settings → Machines). */
	readonly folders?: readonly { readonly path: string; readonly access: "read" | "read-write"; readonly note?: string; readonly projects?: number; readonly use?: "notes" | "copies" }[];
	/** Whether the machine can host coding-session checkouts (Personal and grants a read-write folder outside ~/workspace). */
	readonly canHostSessions?: boolean;
	/** Its runner's version, as it last said hello. */
	readonly version?: string;
	/** The newest release, when the machine runs an older one. */
	readonly newVersion?: string;
	/** Its runner is too old for this Worker (src/runner/versions.ts): it counts as offline, connected or not, until it is updated. */
	readonly needsUpdate?: true;
};

export type ModelChoice = {
	/** `provider/modelId`. */
	readonly value: string;
	readonly label: string;
	readonly contextWindow?: number;
	/** The context past which a chat on it is compacted (src/conversations/compaction.ts); Main's never is. */
	readonly compactsAt?: number;
	/** Reasoning levels this model supports (pi-ai `getSupportedThinkingLevels`), in ascending order. */
	readonly thinkingLevels?: readonly string[];
	/** Runs through the Mac's own login (a ChatGPT subscription), with a fallback while it sleeps. */
	readonly viaMac: boolean;
	/** For a model via the Mac: the models that answer instead, in order, while the Mac can't (their labels). */
	readonly fallbacks?: readonly string[];
	/**
	 * For a model via the Mac: its provider's sign-in in pi there, as the Mac last reported it (kept while it sleeps).
	 * Absent until a Mac new enough to say has connected. The app hides a choice whose sign-in isn't `ok`.
	 */
	readonly signIn?: SignIn;
	/** Turned off in Settings → Models: the pickers leave it out, but an agent's own list (`pickerModels`) may have it. */
	readonly off?: boolean;
};

/**
 * Where one chat's tools run, as the app's machine chip shows it (docs/multi-device.md, PR4), and which machine relays
 * each relayed model for it: the server's own routing and relay order, so the app doesn't guess. Sent for the chat a
 * socket watches (the `machine` frame), on attach and whenever the machines or the chat's runs change.
 */
export type ChatMachine = {
	/** Where its next run's tools go now: its own machine while that is awake, else where a chat whose machine sleeps goes. */
	readonly machine: string;
	/** Its own machine: the one it was moved to, else the primary. */
	readonly home: string;
	/** Where its work is, awake or not: a fallback's machine while it lasts, else its own (the sheet marks this one). */
	readonly work: string;
	/** A chat can be kept on the cloud machine here (there is one, and it keeps ~/cloud between starts). */
	readonly cloud?: true;
	/** With `cloud`: the state of the sandbox (the cloud machine), whichever chats use it. */
	readonly sandbox?: SandboxView;
	/** How it got `machine` (src/runner/routing.ts Decision `why`). */
	readonly why: string;
	/** Its agent is set to the cloud workspace: "auto" is there, not the primary machine. */
	readonly place?: "cloud";
	/** Its agent is set to this machine, not the primary: what "auto" follows. */
	readonly own?: string;
	/** What its run waits on now, before its tools can run: the cloud machine starting, its saved ~/cloud coming back, or a session's checkout. */
	readonly stage?: "machine" | "files" | "checkout";
	/** "pin": the user or the agent moved it; "fallback" or "pending": a fallback card's; "primary": it follows the primary. */
	readonly pref: "pin" | "fallback" | "pending" | "primary";
	/**
	 * It can't be moved now: an open project keeps it on the cloud machine; a helper or a job doesn't choose; an agent
	 * without files and shell ("tools") runs nothing on a machine.
	 */
	readonly locked?: "project" | "helper" | "tools";
	/** A coding session, which works through GitHub, so never moves to a Restricted machine. */
	readonly session?: true;
	/** Runner ids that cannot host this coding session (e.g. no working folder and no granted local path for its project). */
	readonly unfit?: readonly string[];
	/**
	 * A coding session's folder on `machine`, once it was made there. `own`: the user's own clone; else a copy, with `why`
	 * it isn't the user's clone (docs/folder-access.md): it had changes (or a merge under way), another session is in it,
	 * the project always uses copies there, the runner is too old to guard git, it has
	 * too many repos to ("many"), a repo in the clone could run
	 * programs ("planted"), it can't for another reason ("unguarded"), or the session had to leave the folder.
	 */
	readonly checkout?: { readonly dir: string; readonly own: boolean; readonly why?: "dirty" | "busy" | "chosen" | "outdated" | "many" | "planted" | "unguarded" | "moved" };
	/** Its work is on the cloud machine (not so for one put there that hasn't come up since): a move off it first copies that work, which the agent does after the user's card. */
	readonly handoff?: true;
	/** For each relayed model the picker offers: the machine that relays it for this chat now, null when none does. */
	readonly relay: Readonly<Record<string, string | null>>;
};

export type PluginChoice = { readonly id: string; readonly label: string };

export type ServerToClient =
	| {
			readonly type: "snapshot";
			readonly conversationId: number;
			readonly snapshot: AgentEvent & { type: "snapshot" };
			readonly truncated: number;
			/** Only the newest entries, sent first so the chat draws without waiting on the rest: the whole snapshot follows. */
			readonly partial?: true;
			readonly runners: readonly RunnerStatus[];
			readonly choices: readonly ModelChoice[];
			/** The integrations this build has (src/plugins/), by id and name, for the chips of an agent that has one. */
			readonly plugins: readonly PluginChoice[];
	  }
	| { readonly type: "events"; readonly conversationId: number; readonly events: readonly AgentEvent[] }
	| { readonly type: "runners"; readonly runners: readonly RunnerStatus[]; readonly choices: readonly ModelChoice[] }
	/** Where the chat a socket watches runs its tools, and who relays its models (ChatMachine); none for a chat without one. */
	| { readonly type: "machine"; readonly conversationId: number; readonly machine: ChatMachine | null }
	| {
			readonly type: "ack";
			readonly conversationId: number;
			readonly requestId?: string;
			readonly submissionId?: number;
			/** A submit's status as acked, and its entry once placed: the app settles its own copy of the message by them. */
			readonly status?: string;
			readonly entry?: number;
	  }
	/** `attach`: the conversation the socket couldn't be sent (its snapshot won't come; the app offers to try again). */
	| { readonly type: "error"; readonly requestId?: string; readonly message: string; readonly attach?: number }
	/** Something the user should know that is not an error of theirs, e.g. a notes sync conflict. */
	| { readonly type: "notice"; readonly message: string }
	/** Outward actions waiting for the user's approval (src/approvals/), sent on attach and whenever the list changes. */
	| { readonly type: "approvals"; readonly pending: readonly unknown[] }
	| { readonly type: "handoffs"; readonly list: readonly unknown[] }
	/** What needs the user about the cloud machine's disk and saves (src/cloud/storage.ts), or nothing: on attach and as it changes. */
	| { readonly type: "cloud_alert"; readonly alert: CloudAlert | null }
	/** What memory's compactor has spent in all (dollars), outside the chat's own usage; on attach and as it grows. */
	| { readonly type: "memory_spend"; readonly usd: number }
	| { readonly type: "activity" }
	/** The live ticker cards (src/ticker/) of the chat shown (`conversationId`), on attach and whenever one changes; `now` is the server's clock, for "updated Xs ago". */
	| { readonly type: "tickers"; readonly conversationId: number; readonly tickers: readonly unknown[]; readonly now: number }
	/** The socket watches this conversation now (after `open`, `?c=`, or a fallback to the main chat); its snapshot follows. */
	| { readonly type: "opened"; readonly conversationId: number; readonly kind: FocusKind; readonly title: string; readonly agentId?: string; readonly project?: string; readonly requestId?: string }
	/** The agent a `create-agent` made (or had made already, for its requestId). */
	| { readonly type: "agent_created"; readonly agent: AgentRecord; readonly requestId?: string }
	/** The user's threads, as the sidebar lists them, on attach and whenever the list changes. */
	| { readonly type: "conversations"; readonly list: readonly ConversationSummary[] }
	/**
	 * A chat's draft (src/drafts.ts), to a client that takes them (`?drafts=1`): the chat shown's on attach (`at` 0 and no
	 * draft for one never written), and whenever another socket writes it; `from` names the device that did. `sent`: a
	 * message used it up. `mine` answers this socket's own write (or its send's) with the time it was kept at, no draft
	 * repeated; `refused` says it wasn't kept (refused for its `base`, it is followed by the chat's draft as it is).
	 */
	| { readonly type: "draft"; readonly conversationId: number; readonly at: number; readonly draft: SentDraft | null; readonly sent?: true; readonly mine?: true; readonly refused?: string }
	/**
	 * A coding session was renamed (on any device): its title as saved. Sessions aren't in `conversations` or `summaries`,
	 * so this is how a device showing it, or listing its project's sessions, hears of the new name.
	 */
	| { readonly type: "renamed"; readonly conversationId: number; readonly kind: "session"; readonly title: string }
	/**
	 * The sidebar's rows, live: the main chat's first, then the user's threads, then their agents (kind "agent", with
	 * name, avatar and paused state), each with the last thing said and whether it is working. On attach, and when a message or answer lands, a run starts or ends, or the list changes. Never a
	 * temporary chat's.
	 */
	| { readonly type: "summaries"; readonly list: readonly ConversationSummary[] };

/** A draft as a client hears it: its content, the device that wrote it, and that device's name. */
export type SentDraft = DraftContent & { readonly device?: string; readonly from?: string };

export const CLIENT_TAG = "client";
/** Offered by the web app; the server selects it (other offered protocols may carry a bearer token). */
export const CLIENT_SUBPROTOCOL = "pi-term";

/** The close code for a socket whose device the user removed in Settings; the client may connect again, and is then new. */
export const DEVICE_REMOVED_CLOSE = 4010;

/**
 * How recently a visible socket must have been heard from to count as viewing. The app asks for runner status every 30s
 * while on screen, and `pt` attach pings every 30s (answered without waking the object), so this allows two misses.
 */
export const VIEWING_MS = 90_000;

export const deviceTag = (id: string) => `device:${id}`;

/** Snapshots above this are trimmed from the oldest entries; WebSocket frames have a size limit. */
const MAX_SNAPSHOT_BYTES = 768 * 1024;

/**
 * A snapshot above this goes in two frames: first its newest entries, up to about this many bytes, then the whole one.
 * The app draws only a long chat's newest rows (public/app/ui/transcript/tail.ts), and on a phone the whole snapshot (up
 * to MAX_SNAPSHOT_BYTES) took seconds to come.
 */
export const FIRST_SNAPSHOT_BYTES = 64 * 1024;

const context = BACKGROUND_CONTEXT;

/**
 * A submit's tagged agents: their ids (Main's `MAIN_MENTION`), each once, at most `MAX_MENTIONED_AGENTS` (anything else is ignored), and how
 * many past that didn't get it (the app offers no more, so only another client sends them; it is told).
 */
export function mentionedAgents(mentions: unknown): { agents: string[]; over: number } {
	const agents = (mentions as { agents?: unknown } | null | undefined)?.agents;
	if (!Array.isArray(agents)) return { agents: [], over: 0 };
	const ids = [...new Set(agents.filter((id): id is string => typeof id === "string" && (id === MAIN_MENTION || /^a[a-z0-9]{1,40}$/.test(id))))];
	return { agents: ids.slice(0, MAX_MENTIONED_AGENTS), over: Math.max(0, ids.length - MAX_MENTIONED_AGENTS) };
}

/**
 * What a client socket keeps across hibernation: the conversation it watches (none means the main chat), and its device
 * and presence. A socket without `heardAt` comes from before devices: nothing says whether it is on screen.
 */
type ClientAttachment = {
	readonly focus?: ConversationId;
	/** The client takes a large snapshot in two frames (snapshotParts): the web app says so (`?parts=1`); the CLI doesn't. */
	readonly parts?: true;
	/** None for an old client, which works as before. */
	readonly deviceId?: string;
	readonly kind?: DeviceKind;
	readonly autoLabel?: string;
	readonly visible?: boolean;
	readonly heardAt?: number;
	/** Set as a removed device's socket is closed, so its close doesn't write the record back. */
	readonly removed?: true;
	/** The client hands drafts between devices (`?drafts=1`): it is sent the drafts of the chat it shows. */
	readonly drafts?: true;
	/** The last draft this socket wrote: a message it sends next empties it even before the client hears it was kept. */
	readonly drafted?: { readonly conversationId: number; readonly at: number };
	/** Opened with this CLI login (its token's id). */
	readonly cliLogin?: string;
};

const attachmentOf = (socket: WebSocket) => socket.deserializeAttachment() as ClientAttachment | null;

function setFocus(socket: WebSocket, focus: ConversationId | undefined): void {
	const { focus: _old, ...rest } = attachmentOf(socket) ?? {};
	const attachment: ClientAttachment = { ...rest, ...(focus === undefined ? {} : { focus }) };
	socket.serializeAttachment(Object.keys(attachment).length === 0 ? null : attachment);
}

function takesParts(socket: WebSocket): boolean {
	return attachmentOf(socket)?.parts === true;
}

function takesDrafts(socket: WebSocket): boolean {
	return attachmentOf(socket)?.drafts === true;
}

function focusOf(socket: WebSocket): ConversationId {
	return attachmentOf(socket)?.focus ?? ROOT_CONVERSATION_ID;
}

function send(socket: WebSocket, message: ServerToClient): void {
	try {
		socket.send(JSON.stringify(message));
	} catch (error) {
		if (socket.readyState === WebSocket.OPEN) {
			console.warn(`client send failed (${message.type}): ${error instanceof Error ? error.message : String(error)}`);
			try {
				socket.close(4011, "frame send failed");
			} catch {
				// Closed already.
			}
		}
	}
}

const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).byteLength;

type Entry = (AgentEvent & { type: "snapshot" })["entries"][number];

/**
 * An entry as clients get it: a tool result's images without their data. No client draws them (the app shows a tool's
 * text; a photo the user sent is a user message's, and kept), and one screenshot is hundreds of KB of base64: two of
 * them filled a snapshot, and the chat's older messages were cut off (MAX_SNAPSHOT_BYTES). The stored transcript keeps
 * them; the model still sees them.
 */
export function lightEntry(entry: Entry): Entry {
	if (entry.kind !== "pi.tool-result") return entry;
	const model = (entry as { model?: unknown }).model;
	if (!Array.isArray(model)) return entry;
	let changed = false;
	const lighter = model.map((message: { content?: unknown }) => {
		if (!Array.isArray(message?.content) || !message.content.some(heavyImage)) return message;
		changed = true;
		return { ...message, content: message.content.map((block: unknown) => (heavyImage(block) ? { type: "image", mimeType: (block as { mimeType?: unknown }).mimeType, data: "", omitted: true } : block)) };
	});
	return changed ? ({ ...entry, model: lighter } as unknown as Entry) : entry;
}

function heavyImage(block: unknown): boolean {
	const image = block as { type?: unknown; data?: unknown } | null;
	return image?.type === "image" && typeof image.data === "string" && image.data !== "";
}

function lightSnapshot(snapshot: AgentEvent & { type: "snapshot" }): AgentEvent & { type: "snapshot" } {
	const entries = snapshot.entries.map(lightEntry);
	return entries.every((entry, i) => entry === snapshot.entries[i]) ? snapshot : { ...snapshot, entries };
}

function lightMessage<T>(message: T): T {
	const content = (message as { role?: unknown; content?: unknown } | null)?.content;
	if ((message as { role?: unknown } | null)?.role !== "toolResult" || !Array.isArray(content) || !content.some(heavyImage)) return message;
	return { ...message, content: content.map((block: unknown) => (heavyImage(block) ? { type: "image", mimeType: (block as { mimeType?: unknown }).mimeType, data: "", omitted: true } : block)) };
}

/** An event batch's entries as clients get them (lightEntry), and a tool result's message_start (it carries the result too). */
export function lightEvents(events: readonly AgentEvent[]): readonly AgentEvent[] {
	return events.map((event) => {
		if (event.type === "snapshot") return lightSnapshot(event);
		if (event.type === "message_start") {
			const message = lightMessage(event.message);
			return message === event.message ? event : { ...event, message };
		}
		if ((event.type === "message_end" || event.type === "entry_appended" || event.type === "tool_execution_end") && event.entry !== undefined) {
			const entry = lightEntry(event.entry);
			return entry === event.entry ? event : { ...event, entry };
		}
		return event;
	});
}

/** The most bytes of entries one page of a chat's history (GET /conversations/<id>/entries) carries. */
export const HISTORY_PAGE_BYTES = 256 * 1024;

const HISTORY_READ = 100;

/**
 * A page of a chat's history: the entries before entry `before` (newest first, up to `limit` bytes, at least one),
 * oldest first as clients keep them, light (lightEntry), and whether older ones are left. A snapshot past
 * MAX_SNAPSHOT_BYTES leaves its oldest entries out; the app reads them from here as the reader goes back. The whole
 * transcript's, a compaction being one entry of it: what the model has only in summary, the user can still read. Only
 * the page's own entries are read from storage, and one more to know that older ones are left.
 */
export async function readHistoryPage(conversation: Pick<Conversation, "entries">, before: number, limit = HISTORY_PAGE_BYTES): Promise<{ entries: Entry[]; more: boolean }> {
	const newestFirst: Entry[] = [];
	let size = 0;
	let more = false;
	let cursor: Parameters<Conversation["entries"]>[2];
	if (before > 1) {
		scan: do {
			const read = await conversation.entries({ maxEntryId: (before - 1) as never }, HISTORY_READ, cursor, context);
			for (const entry of read.items) {
				const next = lightEntry(entry);
				const length = bytes(next) + 1;
				if (newestFirst.length > 0 && size + length > limit) {
					more = true;
					break scan;
				}
				size += length;
				newestFirst.push(next);
			}
			cursor = read.next;
		} while (cursor !== undefined);
	}
	return { entries: newestFirst.reverse(), more };
}

function wireSnapshot(snapshot: SnapshotEvent, entries: readonly Entry[]): SnapshotEvent {
	const { tail: _tail, before: _before, ...rest } = snapshot;
	return { ...rest, entries };
}

export type BoundedSnapshotOptions = {
	readonly parts?: boolean;
	readonly stale?: () => boolean;
	readonly onPartial?: (frame: { snapshot: SnapshotEvent; truncated: number }) => void;
	readonly maxBytes?: number;
	readonly firstBytes?: number;
};

/**
 * Build a client-ready bounded snapshot from an observation's window (`raw.entries`, `raw.tail`, `raw.before`), reading
 * older entries from storage only up to `maxBytes`. When `parts` is true and the snapshot is larger than `firstBytes`
 * or requires storage backfill, `onPartial` is invoked immediately from the window before any backfill read.
 */
export async function buildBoundedSnapshot(
	conversation: Pick<Conversation, "entries">,
	raw: SnapshotEvent,
	options: BoundedSnapshotOptions = {},
): Promise<{ snapshot: SnapshotEvent; truncated: number; pages: number; backfillMs: number } | undefined> {
	const { parts = false, stale = () => false, onPartial, maxBytes = MAX_SNAPSHOT_BYTES, firstBytes = FIRST_SNAPSHOT_BYTES } = options;
	const window = raw.entries.map(lightEntry);
	const envelope = bytes(wireSnapshot(raw, []));
	const keptReversed: Entry[] = [];
	const keptSizesReversed: number[] = [];
	let totalBytes = envelope;
	let windowDropped = 0;
	for (let i = window.length - 1; i >= 0; i--) {
		const entry = window[i]!;
		const size = bytes(entry) + 1;
		if (keptReversed.length > 0 && totalBytes + size > maxBytes) {
			windowDropped = i + 1;
			break;
		}
		totalBytes += size;
		keptReversed.push(entry);
		keptSizesReversed.push(size);
	}
	const windowTruncated = windowDropped > 0;
	const hasBeforeWindow = raw.before !== undefined;

	// Tail-first partial frame straight from the window, before any backfill read from storage.
	if (parts && onPartial !== undefined && keptReversed.length > 0) {
		let partBytes = envelope;
		let partCount = 0;
		for (let i = 0; i < keptReversed.length; i++) {
			const size = keptSizesReversed[i]!;
			if (partCount > 0 && partBytes + size > firstBytes) break;
			partBytes += size;
			partCount++;
		}
		const partialOmittedInWindow = keptReversed.length - partCount + windowDropped;
		if (partialOmittedInWindow > 0 || (!windowTruncated && hasBeforeWindow)) {
			const partialEntries = keptReversed.slice(0, partCount).reverse();
			const partialTruncated = hasBeforeWindow ? Math.max(1, partialOmittedInWindow) : partialOmittedInWindow;
			onPartial({ snapshot: wireSnapshot(raw, partialEntries), truncated: partialTruncated });
		}
	}

	let more = false;
	let pages = 0;
	const backfillStart = Date.now();
	if (!windowTruncated && hasBeforeWindow) {
		if (keptReversed.length > 0 && totalBytes >= maxBytes) {
			more = true;
		} else {
			let cursor: Parameters<Conversation["entries"]>[2];
			scan: do {
				if (stale()) return undefined;
				const read = await conversation.entries({ maxEntryId: raw.before }, HISTORY_READ, cursor, context);
				pages++;
				if (stale()) return undefined;
				for (const entry of read.items) {
					const next = lightEntry(entry);
					const length = bytes(next) + 1;
					if (keptReversed.length > 0 && totalBytes + length > maxBytes) {
						more = true;
						break scan;
					}
					totalBytes += length;
					keptReversed.push(next);
				}
				cursor = read.next;
			} while (cursor !== undefined);
		}
	}
	const backfillMs = Date.now() - backfillStart;

	const truncated = windowTruncated ? windowDropped + (hasBeforeWindow ? 1 : 0) : more ? 1 : 0;
	return { snapshot: wireSnapshot(raw, keptReversed.reverse()), truncated, pages, backfillMs };
}

/**
 * The frames a snapshot goes in: itself when small; else its newest entries that fit FIRST_SNAPSHOT_BYTES (at least the
 * last), marked partial, with how many older entries it leaves out (`left`), then itself. Everything but the entries (the run, the live reply, the tools) is in both.
 */
export function snapshotParts(snapshot: AgentEvent & { type: "snapshot" }, limit = FIRST_SNAPSHOT_BYTES): { snapshot: AgentEvent & { type: "snapshot" }; partial: boolean; left: number }[] {
	const whole = { snapshot, partial: false, left: 0 };
	if (bytes(snapshot) <= limit) return [whole];
	const entries = snapshot.entries;
	let size = bytes({ ...snapshot, entries: [] });
	let from = entries.length;
	while (from > 0) {
		const next = bytes(entries[from - 1]) + 1;
		if (from < entries.length && size + next > limit) break;
		size += next;
		from--;
	}
	if (from === 0) return [whole];
	return [{ snapshot: { ...snapshot, entries: entries.slice(from) }, partial: true, left: from }, whole];
}

/** Opened and closed again with why: a WebSocket client is never shown the status of an upgrade that was refused. */
function refusedSocket(code: number, reason: string): Response {
	const [client, server] = Object.values(new WebSocketPair());
	server.accept();
	server.close(code, reason);
	return new Response(null, { status: 101, webSocket: client });
}

const LOGIN_ENDED_REASON = "this login has ended; run: pt login";
/** The answer to a CLI that connects with a login that ended while it was away. */
export const loginEndedSocket = () => refusedSocket(CLI_LOGIN_ENDED, LOGIN_ENDED_REASON);

export class ClientHub {
	private readonly streams = new Map<WebSocket, AgentEventStream>();
	/** Sockets not yet sent what isn't any one conversation's (approvals, the chat list, notices). */
	private readonly owesGlobals = new Set<WebSocket>();
	/** Each socket's `open` in progress: a message that names no conversation waits for it, so it goes to the new focus. */
	private readonly opening = new Map<WebSocket, Promise<void>>();
	/**
	 * Each socket's latest attach, and the `open` it answers: an older one still under way changes nothing (not the focus,
	 * not what it shows).
	 */
	private readonly attaching = new Map<WebSocket, { readonly generation: number; readonly requestId?: string }>();
	private attaches = 0;
	readonly drafts: Drafts;

	constructor(
		private readonly ctx: DurableObjectState,
		private readonly harness: () => Harness,
		/** The conversation with this id a client may watch or act on; throws for one it may not (unknown, deleted). */
		private readonly resolve: (id: ConversationId) => Promise<Conversation>,
		private readonly runners: () => RunnerStatus[],
		private readonly choices: () => ModelChoice[] = () => [],
	) {
		this.drafts = new Drafts(ctx.storage.kv);
	}

	/** `login`: the CLI login it was opened with, which says whose device it is. */
	accept(request: Request, login?: CliLogin): Response {
		const params = new URL(request.url).searchParams;
		// A `pt` too old for this Worker is told so and shown nothing. One that doesn't say its version is the oldest.
		if ((login !== undefined || params.get("kind") === "pt") && olderThan(params.get("version") ?? "0.0.0", versions.minPt)) {
			return refusedSocket(UPDATE_REQUIRED, "this pt is too old for your PiTerm; run: pt update");
		}
		const [client, server] = Object.values(new WebSocketPair());
		// The chat to show first (`?c=<id>`), so a client opening a thread isn't sent the main chat's snapshot before it.
		const asked = Number(params.get("c") ?? "");
		const focus = Number.isSafeInteger(asked) && asked > 0 && asked !== (ROOT_CONVERSATION_ID as unknown as number) ? asked : undefined;
		const watches: ClientAttachment = { ...(focus === undefined ? {} : { focus: focus as ConversationId }), ...(params.get("parts") === "1" ? { parts: true as const } : {}), ...(params.get("drafts") === "1" && login === undefined ? { drafts: true as const } : {}), ...(login !== undefined && { cliLogin: login.tokenId }) };
		const id = login?.deviceId ?? deviceId(params.get("device"));
		if (id === undefined) {
			this.ctx.acceptWebSocket(server, [CLIENT_TAG]);
			server.serializeAttachment({ ...watches, visible: true, heardAt: Date.now() } satisfies ClientAttachment);
		} else {
			const kind = login === undefined ? deviceKind(params.get("kind")) : "pt";
			// pt names its host; a browser is known by its user agent.
			const autoLabel = cleanLabel(params.get("label"), 80) || (login && `pt on ${login.host ?? login.label}`) || labelFromUserAgent(request.headers.get("user-agent") ?? "");
			this.ctx.acceptWebSocket(server, [CLIENT_TAG, deviceTag(id)]);
			// Visible until it says otherwise: the app reports presence as soon as it connects.
			server.serializeAttachment({ ...watches, deviceId: id, kind, autoLabel, visible: true, heardAt: Date.now() } satisfies ClientAttachment);
			this.onDevice(id, kind, autoLabel);
		}
		void this.attach(server, { announce: focus !== undefined });
		// Browsers fail the handshake unless the server picks one of the subprotocols they offered.
		const offered = (request.headers.get("sec-websocket-protocol") ?? "").split(",").map((p) => p.trim());
		const headers = offered.includes(CLIENT_SUBPROTOCOL) ? { "sec-websocket-protocol": CLIENT_SUBPROTOCOL } : undefined;
		return new Response(null, { status: 101, webSocket: client, headers });
	}

	/** Give every open client socket a fresh stream; call after the object wakes. */
	reattach(): void {
		for (const socket of this.ctx.getWebSockets(CLIENT_TAG)) {
			const login = attachmentOf(socket)?.cliLogin;
			if (login !== undefined && !this.cliLive(login)) this.endCli(login);
			else if (!this.streams.has(socket)) void this.attach(socket);
		}
	}

	/** Set by the AgentDO: whether a CLI login still stands, and the same with its use noted. */
	cliLive: (tokenId: string) => boolean = () => false;
	cliUsed: (tokenId: string) => boolean = () => false;

	/** The CLI logins with a socket open. */
	cliOpen(): Set<string | undefined> {
		return new Set(this.ctx.getWebSockets(CLIENT_TAG).map((socket) => attachmentOf(socket)?.cliLogin));
	}

	/** A CLI login ended: its sockets hear nothing more. */
	endCli(tokenId: string): void {
		for (const socket of this.ctx.getWebSockets(CLIENT_TAG)) {
			if (attachmentOf(socket)?.cliLogin !== tokenId) continue;
			this.unwatch(socket);
			this.attaching.delete(socket);
			try {
				socket.close(CLI_LOGIN_ENDED, LOGIN_ENDED_REASON);
			} catch {
				// Closing already.
			}
		}
	}

	isClient(socket: WebSocket): boolean {
		return this.ctx.getTags(socket).includes(CLIENT_TAG);
	}

	/**
	 * Whether an open client socket watches this conversation (so its answer is on someone's screen already); `except`
	 * one (a socket closing, or moving elsewhere).
	 */
	focused(id: ConversationId, except?: WebSocket): boolean {
		return this.ctx.getWebSockets(CLIENT_TAG).some((socket) => socket !== except && focusOf(socket) === id);
	}

	/**
	 * Whether the user is looking at this conversation now, so a push about it would only repeat what is on screen
	 * (docs/threads.md §18.8): a socket watches it, and its device is on screen (`present`). A tab in the background, a
	 * locked phone or a laptop gone to sleep watches it but doesn't count.
	 */
	viewing(id: ConversationId, now = Date.now()): boolean {
		return this.ctx.getWebSockets(CLIENT_TAG).some((socket) => focusOf(socket) === id && this.present(socket, now));
	}

	/**
	 * Whether a socket is on screen: visible, and heard from within VIEWING_MS (a message, or a ping the runtime
	 * answered). A socket from before devices (no `heardAt`) counts, since there is nothing to judge it by.
	 */
	private present(socket: WebSocket, now: number): boolean {
		const attachment = attachmentOf(socket);
		if (attachment?.heardAt === undefined) return true;
		const pinged = this.ctx.getWebSocketAutoResponseTimestamp(socket)?.getTime() ?? 0;
		return attachment.visible === true && now - Math.max(attachment.heardAt, pinged) < VIEWING_MS;
	}

	/** Set by the AgentDO: keep a conversation's seen marker (the `seen` frame); true when it moved. Throws for one the user doesn't have. */
	markSeen: (id: number, entryId: number) => Promise<boolean> = async () => false;

	/** Set by the AgentDO: no socket watches this conversation any more (a temporary chat's grace period starts). */
	onUnwatched: (id: ConversationId) => void = () => {};

	/** Set by the AgentDO: a socket watches this conversation now (a temporary chat is shown again). */
	onWatched: (id: ConversationId) => void = () => {};

	/** Set by the AgentDO. */
	end: (id: ConversationId) => Promise<void> = async () => {
		throw new Error("only a temporary chat can be ended");
	};

	/** Set by the AgentDO. */
	keep: (id: ConversationId) => Promise<void> = async () => {
		throw new Error("only a temporary chat can be kept");
	};

	/** Set by the AgentDO: the sidebar's rows, the main chat's first (the `summaries` frame). */
	summaries: () => Promise<readonly ConversationSummary[]> = async () => [];

	/**
	 * Tell every client the sidebar's rows changed. Coalesced: several changes in one turn send one frame. One build at a
	 * time, so an older list never lands after a newer one: a change while one is built builds again after it. A socket
	 * already sent the same list is not sent it again.
	 */
	broadcastSummaries(): void {
		this.summariesDirty = true;
		if (this.summarizing) return;
		this.summarizing = true;
		queueMicrotask(() => void this.buildSummaries());
	}
	private summarizing = false;
	private summariesDirty = false;
	/** The list each socket was sent last, as JSON (lost on hibernation, which costs one resend). */
	private readonly summariesSent = new WeakMap<WebSocket, string>();

	private async buildSummaries(): Promise<void> {
		try {
			while (this.summariesDirty) {
				this.summariesDirty = false;
				if (this.ctx.getWebSockets(CLIENT_TAG).length === 0) continue;
				try {
					const list = await this.summaries();
					const json = JSON.stringify(list);
					for (const socket of this.ctx.getWebSockets(CLIENT_TAG)) {
						if (this.summariesSent.get(socket) === json) continue;
						this.summariesSent.set(socket, json);
						send(socket, { type: "summaries", list });
					}
					// A run started or ended, or a message landed: where a chat runs may have changed with it.
					this.broadcastMachines();
				} catch (error: unknown) {
					console.warn(`summaries not sent: ${String(error)}`);
				}
			}
		} finally {
			this.summarizing = false;
		}
	}

	/** Set by the AgentDO: a device connected or reported presence (its record's last-seen time). */
	onDevice: (id: string, kind: DeviceKind, autoLabel: string) => void = () => {};

	/**
	 * The devices viewing now, whatever chat they show: a socket of theirs is on screen (`present`). `undefined` in the
	 * set stands for an old client without a device id. Pushes skip these devices: the user is at them.
	 */
	viewingDevices(now = Date.now()): Set<string | undefined> {
		const out = new Set<string | undefined>();
		for (const socket of this.ctx.getWebSockets(CLIENT_TAG)) if (this.present(socket, now)) out.add(attachmentOf(socket)?.deviceId);
		return out;
	}

	/** The devices with a socket open, and when each was last heard from. */
	online(): Map<string, number> {
		const out = new Map<string, number>();
		for (const socket of this.ctx.getWebSockets(CLIENT_TAG)) {
			const attachment = attachmentOf(socket);
			if (attachment?.deviceId === undefined) continue;
			const heard = Math.max(attachment.heardAt ?? 0, this.ctx.getWebSocketAutoResponseTimestamp(socket)?.getTime() ?? 0);
			out.set(attachment.deviceId, Math.max(out.get(attachment.deviceId) ?? 0, heard));
		}
		return out;
	}

	/** Close a removed device's sockets. Its client may reconnect; that registers it again, as a new device. */
	disconnectDevice(id: string): void {
		for (const socket of this.ctx.getWebSockets(deviceTag(id))) {
			try {
				const attachment = attachmentOf(socket);
				if (attachment !== null) socket.serializeAttachment({ ...attachment, removed: true } satisfies ClientAttachment);
				socket.close(DEVICE_REMOVED_CLOSE, "device removed");
			} catch {
				// Already closing.
			}
		}
	}

	/** Note that the socket was heard from, and what a presence message says; any message shows the client is there. */
	private heard(socket: WebSocket, visible?: boolean): void {
		const attachment = attachmentOf(socket);
		// From before devices: it stays judged as it was (on screen while open).
		if (attachment?.heardAt === undefined) return;
		socket.serializeAttachment({ ...attachment, heardAt: Date.now(), ...(visible !== undefined && { visible }) } satisfies ClientAttachment);
		if (visible !== undefined && attachment.deviceId !== undefined && !attachment.removed) this.onDevice(attachment.deviceId, attachment.kind ?? "web", attachment.autoLabel ?? "Browser");
	}

	/**
	 * Set by the AgentDO: whether chat `id` keeps its draft for the user's other devices: one the user has (the main
	 * chat, a thread, an agent's chat, a coding session), never a temporary chat. Synchronous, so a draft is kept or
	 * refused in the order its socket sent it, before a submit after it empties it.
	 */
	draftable: (id: number) => boolean = (id) => id === (ROOT_CONVERSATION_ID as unknown as number);

	/** Set by the AgentDO: what the user calls device `id` (Settings → Devices), for "Newer draft from <device>". */
	deviceName: (id: string) => string | undefined = () => undefined;

	/** A draft as sockets hear it: none once emptied; else its content and the device that wrote it, by id and name. */
	private sentDraft(record: DraftRecord): SentDraft | null {
		if (isEmptyDraft(record)) return null;
		const { at: _at, sent: _sent, device, ...content } = record;
		const from = device === undefined ? undefined : this.deviceName(device);
		return { ...content, ...(device !== undefined && { device }), ...(from !== undefined && { from }) };
	}

	private draftFrame(conversationId: number, record: DraftRecord | undefined): ServerToClient {
		return { type: "draft", conversationId, at: record?.at ?? 0, draft: record === undefined ? null : this.sentDraft(record), ...(record?.sent && { sent: true as const }) };
	}

	private broadcastDraft(conversationId: number, record: DraftRecord, except: WebSocket): void {
		const frame = this.draftFrame(conversationId, record);
		for (const socket of this.ctx.getWebSockets(CLIENT_TAG)) {
			if (socket !== except && takesDrafts(socket) && (focusOf(socket) as unknown as number) === conversationId) send(socket, frame);
		}
	}

	/**
	 * A `draft` from a socket: kept (the last write wins), answered with the time it was kept at, and passed on. One with
	 * a `base` (a page's write from before a reload or a reconnect, which may have got here already) is kept only if the
	 * chat's draft is no newer than that, or is a draft the same device wrote (its own write it never heard was kept; not
	 * a send, which may be another tab's of what this one held): otherwise it is refused, and the writer hears the draft
	 * as it is now, to choose.
	 */
	private takeDraft(socket: WebSocket, message: { readonly conversationId?: unknown; readonly base?: unknown }): void {
		const id = message.conversationId;
		if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0) return send(socket, { type: "error", message: "a draft names its chat" });
		const refuse = (why: string) => send(socket, { type: "draft", conversationId: id, at: this.drafts.get(id)?.at ?? 0, draft: null, mine: true, refused: why });
		if (!this.draftable(id)) return refuse("that chat keeps no draft");
		const content = cleanDraft(message);
		if (content === undefined) return refuse("that draft is too big to hand on");
		const attachment = attachmentOf(socket);
		const before = this.drafts.get(id);
		const mine = before?.device !== undefined && before.device === attachment?.deviceId && !before.sent;
		if (typeof message.base === "number" && (before?.at ?? 0) > message.base && !mine) {
			refuse("that chat's draft changed since");
			return send(socket, this.draftFrame(id, before));
		}
		const record = this.drafts.put(id, content, { device: attachment?.deviceId });
		socket.serializeAttachment({ ...attachment, drafted: { conversationId: id, at: record.at } } satisfies ClientAttachment);
		send(socket, { type: "draft", conversationId: id, at: record.at, draft: null, mine: true });
		this.broadcastDraft(id, record, socket);
	}

	/**
	 * A message from chat `id`'s composer uses its draft up: the draft it empties, read before anything is awaited, so
	 * that a draft the same socket sends after the message is kept after it (emptyDraft then leaves it). None for a chat
	 * with no draft kept, or one written after `heard` (the draft as the client knew it) by another socket: typed on
	 * another device since, or after the message it replays (a socket that closed before its ack, a page reloaded), and
	 * newer than it. This socket's own last write the client may not have heard was kept yet, so that is used up too.
	 */
	private draftUsed(socket: WebSocket, id: number, heard: number): number | undefined {
		const kept = this.draftable(id) ? this.drafts.get(id) : undefined;
		// Nothing to use up: an empty record is left as it is, so its time still matches a write based on it.
		if (kept === undefined || isEmptyDraft(kept)) return undefined;
		const drafted = attachmentOf(socket)?.drafted;
		const own = drafted?.conversationId === id && drafted.at === kept.at;
		return kept.at > heard && !own ? undefined : kept.at;
	}

	/**
	 * The message is in its chat: the draft it used up (written at `at`) is emptied as sent, on every device (one whose
	 * own copy changed since keeps it). Not before: a message refused leaves the draft where it was. Nothing if the draft
	 * was written again meanwhile.
	 */
	private emptyDraft(socket: WebSocket, id: number, at: number): void {
		if (this.drafts.get(id)?.at !== at) return;
		const record = this.drafts.put(id, { text: "" }, { device: attachmentOf(socket)?.deviceId, sent: true });
		if (takesDrafts(socket)) send(socket, { type: "draft", conversationId: id, at: record.at, draft: null, sent: true, mine: true });
		this.broadcastDraft(id, record, socket);
	}

	forgetDraft(id: number): void {
		this.drafts.delete(id);
	}

	broadcastApprovals(pending: readonly unknown[]): void {
		for (const socket of this.ctx.getWebSockets(CLIENT_TAG)) send(socket, { type: "approvals", pending });
	}

	/** Set by the AgentDO. */
	pendingApprovals: () => readonly unknown[] = () => [];

	/** What became of each message between agents (src/agents/handoffs.ts), for the cards: every device, on each change. */
	broadcastHandoffs(list: readonly unknown[]): void {
		for (const socket of this.ctx.getWebSockets(CLIENT_TAG)) send(socket, { type: "handoffs", list });
	}

	/** Set by the AgentDO. */
	handoffs: () => readonly unknown[] = () => [];

	/** Set by the AgentDO. */
	cloudAlert: () => CloudAlert | undefined = () => undefined;

	broadcastCloudAlert(): void {
		const alert = this.cloudAlert() ?? null;
		for (const socket of this.ctx.getWebSockets(CLIENT_TAG)) send(socket, { type: "cloud_alert", alert });
	}

	/** Set by the AgentDO. */
	memorySpend: () => number = () => 0;

	/** Something was recorded in the activity (src/activity/activity.ts): Today and its count ask for it again. */
	broadcastActivity(): void {
		for (const socket of this.ctx.getWebSockets(CLIENT_TAG)) send(socket, { type: "activity" });
	}

	broadcastMemorySpend(): void {
		const usd = this.memorySpend();
		for (const socket of this.ctx.getWebSockets(CLIENT_TAG)) send(socket, { type: "memory_spend", usd });
	}

	/** Set by the AgentDO. */
	plugins: () => readonly PluginChoice[] = () => [];

	/** Set by the AgentDO: the live ticker cards pinned in a conversation (each chat shows its own), for a client that attaches. */
	tickers: (conversationId: ConversationId) => readonly unknown[] = () => [];

	/** Set by the AgentDO. */
	stopTicker: (id: string) => Promise<unknown> = async () => undefined;

	broadcastTickers(): void {
		for (const socket of this.ctx.getWebSockets(CLIENT_TAG)) {
			const conversationId = focusOf(socket);
			send(socket, { type: "tickers", conversationId: conversationId as unknown as number, tickers: this.tickers(conversationId), now: Date.now() });
		}
	}

	broadcastRenamed(conversationId: number, title: string): void {
		for (const socket of this.ctx.getWebSockets(CLIENT_TAG)) send(socket, { type: "renamed", conversationId, kind: "session", title });
	}

	broadcastNotice(message: string): void {
		for (const socket of this.ctx.getWebSockets(CLIENT_TAG)) send(socket, { type: "notice", message });
	}

	/** Set by the AgentDO. */
	conversations: () => Promise<readonly ConversationSummary[]> = async () => [];

	/** Set by the AgentDO: the conversation `open` asks for, made first for a new thread; throws for one it may not open. */
	open: (target: OpenTarget) => Promise<Opened> = async (target) => {
		if (target !== "main" && target !== (ROOT_CONVERSATION_ID as unknown as number)) throw new Error("unknown conversation");
		return { conversation: await this.resolve(ROOT_CONVERSATION_ID), kind: "main", title: "" };
	};

	/** Set by the AgentDO. */
	describe: (id: ConversationId) => Pick<Opened, "kind" | "title" | "agentId"> = () => ({ kind: "main", title: "" });

	/** Set by the AgentDO: make an agent for `create-agent` (once per requestId). */
	createAgent: (input: AgentInput, requestId?: string) => Promise<AgentRecord> = async () => {
		throw new Error("agents aren't available");
	};

	/** Set by the AgentDO: `configure` a conversation's model or thinking level (an agent's is checked first, and its record follows). */
	configure: (conversation: Conversation, change: { readonly model?: ModelRef; readonly thinkingLevel?: string | null }) => Promise<void> = async (conversation, change) => {
		await conversation.configure({ model: change.model, thinkingLevel: change.thinkingLevel as never }, context);
	};

	/** Tell every client the list changed. Coalesced: several changes in one turn send one list. */
	broadcastConversations(): void {
		if (this.listing) return;
		this.listing = true;
		queueMicrotask(() => {
			this.listing = false;
			if (this.ctx.getWebSockets(CLIENT_TAG).length === 0) return;
			void this.conversations()
				.then((list) => {
					for (const socket of this.ctx.getWebSockets(CLIENT_TAG)) send(socket, { type: "conversations", list });
				})
				.catch((error: unknown) => console.warn(`conversations not sent: ${String(error)}`));
		});
	}
	private listing = false;

	broadcastRunners(): void {
		const runners = this.runners();
		const choices = this.choices();
		for (const socket of this.ctx.getWebSockets(CLIENT_TAG)) send(socket, { type: "runners", runners, choices });
		this.broadcastMachines();
	}

	/** Set by the AgentDO. */
	chatMachine: (id: ConversationId) => ChatMachine | undefined = () => undefined;

	/** The `machine` frame each socket was sent last, as JSON (lost on hibernation, which costs one resend). */
	private readonly machineSent = new WeakMap<WebSocket, string>();

	/**
	 * Tell each socket where the chat it watches runs, if that changed since it was last told: after the machines change
	 * (a hello, a sleep, a new primary), a run starts or ends, or a chat moves. A socket not yet streaming its chat waits
	 * for its attach, which sends it.
	 */
	broadcastMachines(): void {
		for (const socket of this.ctx.getWebSockets(CLIENT_TAG)) if (this.streams.has(socket)) this.sendMachine(socket, focusOf(socket));
	}

	private sendMachine(socket: WebSocket, id: ConversationId, force = false): void {
		let machine: ChatMachine | undefined;
		try {
			machine = this.chatMachine(id);
		} catch (error) {
			// Only the chip and the picker's words read it: a chat is never failed for it.
			console.warn(`machine not sent: ${String(error)}`);
			return;
		}
		const frame: ServerToClient = { type: "machine", conversationId: id as unknown as number, machine: machine ?? null };
		const json = JSON.stringify(frame);
		if (!force && this.machineSent.get(socket) === json) return;
		this.machineSent.set(socket, json);
		send(socket, frame);
	}

	async message(socket: WebSocket, data: string | ArrayBuffer): Promise<void> {
		let message: ClientToServer;
		const login = attachmentOf(socket)?.cliLogin;
		if (login !== undefined && !this.cliUsed(login)) return this.endCli(login);
		try {
			message = JSON.parse(typeof data === "string" ? data : new TextDecoder().decode(data));
		} catch {
			this.heard(socket);
			return send(socket, { type: "error", message: "malformed message" });
		}
		if (login !== undefined && !CLI_MESSAGES.has(message?.type)) {
			const requestId = (message as { requestId?: unknown } | null)?.requestId;
			return send(socket, { type: "error", ...(typeof requestId === "string" && { requestId }), message: "a CLI login can't do that; use the app" });
		}
		if (message?.type === "presence") return this.heard(socket, message.visible === true);
		this.heard(socket);
		// Never waits on an `open`: a draft names its chat, and is kept before anything sent after it is handled.
		if (message?.type === "draft") return this.takeDraft(socket, message);
		const requestId = "requestId" in message ? message.requestId : undefined;
		const pending = this.opening.get(socket);
		if (message.type === "open") {
			// One after another, so the last `open` sent is the focus the socket ends on.
			const switched = (pending ?? Promise.resolve()).catch(() => {}).then(() => this.switchTo(socket, message.conversation, requestId));
			this.opening.set(socket, switched);
			return switched.finally(() => {
				if (this.opening.get(socket) === switched) this.opening.delete(socket);
			});
		}
		// The chat whose draft a submit from its composer uses up, once read: what the page hears again if it fails.
		let draftOf: number | undefined;
		try {
			// The conversation the message names, else the one this socket watches (once an `open` sent before it is done).
			const named = "conversationId" in message ? message.conversationId : undefined;
			if (named === undefined && pending !== undefined) await pending.catch(() => {});
			if (named !== undefined && !(Number.isSafeInteger(named) && named > 0)) throw new Error("unknown conversation");
			const target = named === undefined ? focusOf(socket) : (named as ConversationId);
			const conversation = () => this.resolve(target);
			const conversationId = target as unknown as number;
			if (message.type === "submit") {
				// A CLI login has no drafts, so none of its messages uses one up.
				const clears = login === undefined && typeof message.clearsDraft === "number" ? message.clearsDraft : undefined;
				if (clears !== undefined) draftOf = conversationId;
				const photos = validPhotos(message.images);
				if (typeof message.text !== "string" || (message.text.trim() === "" && photos.length === 0)) throw new Error("empty message");
				// A schedule runs on after the login is revoked, and what is forgotten doesn't come back: both are confirmed in the app.
				if (login !== undefined && target === ROOT_CONVERSATION_ID && this.confirms(message.text)) throw new Error("a CLI login can't confirm a schedule or a forget; do it in the app");
				// Read before the message's own awaits (a message naming its chat, as the app's do, has had none): a draft the
				// same socket sends after this message is kept after it is emptied.
				const used = clears !== undefined ? this.draftUsed(socket, conversationId, clears) : undefined;
				let into = await conversation();
				const admitted = await this.admitInput(into, requestId, message.steer === true);
				await this.beforeInput(into.id, message.text, photos);
				const content = photos.length > 0 ? await this.prepareInput(message.text, photos, into) : message.text;
				// The photos took a while: a thread deleted meanwhile takes no message (nothing comes between this and the submit).
				if (photos.length > 0) into = await conversation();
				const submission = await into.submit({ type: "input", content, requestId, whenBusy: message.steer ? "steer" : undefined }, context);
				admitted();
				if (used !== undefined) this.emptyDraft(socket, conversationId, used);
				// A size tagged alone is this chat's; beside agents, theirs (onMentions). Before anything starts a machine for the message.
				const { agents: tagged, over } = mentionedAgents(message.mentions);
				const asked = message.mentions?.sandbox;
				const sizeChat = isSizeId(asked) ? this.sandboxTag(socket, asked, message.steer === true) : undefined;
				if (tagged.length === 0 && sizeChat) await sizeChat(into.id, submission.id);
				await this.onSubmitted(into.id);
				// The agents tagged get it in their own chats; one that can't is said, while the message stands where it was sent.
				if (over > 0) send(socket, { type: "error", message: `A message hands on to ${MAX_MENTIONED_AGENTS} tagged agents at most: the first ${MAX_MENTIONED_AGENTS} got it, ${over} more didn't.` });
				if (tagged.length > 0) {
					const ref = requestId ?? String(submission.id);
					const refused = await this.onMentions({ origin: into.id, agentIds: tagged, text: message.text, ref, photos: photos.length > 0, submission: submission.id, sizeChat }).catch((error: unknown) => [`The tagged agents didn't get it: ${error instanceof Error ? error.message : String(error)}`]);
					for (const why of refused) send(socket, { type: "error", message: why });
				}
				// Proposals (a forget, a scheduled job) come from the main chat's tools, so only its messages confirm them.
				if (target === ROOT_CONVERSATION_ID) await this.afterSubmit(message.text, requestId, login === undefined);
				// What became of it, read now: a replayed submit the server already had gets no events to say so.
				const record = await submission.status(context).catch(() => undefined);
				const placed = record?.entry === undefined ? {} : { entry: record.entry as unknown as number };
				return send(socket, { type: "ack", conversationId, requestId, submissionId: submission.id as unknown as number, ...(record && { status: record.status }), ...placed });
			}
			if (message.type === "react") {
				// Outside the main chat no memory logs a reaction for the model, so the entry carries its own line.
				await userReaction(await conversation(), message.entry, message.emoji, message.on, message.key, context, target !== ROOT_CONVERSATION_ID);
				return send(socket, { type: "ack", conversationId, requestId });
			}
			if (message.type === "ticker_stop") {
				await this.stopTicker(String(message.id));
				return send(socket, { type: "ack", conversationId, requestId });
			}
			if (message.type === "status") return send(socket, { type: "runners", runners: this.runners(), choices: this.choices() });
			if (message.type === "abort") {
				await (await conversation()).abort(context);
				return send(socket, { type: "ack", conversationId });
			}
			if (message.type === "retry") {
				const into = await conversation();
				await this.onRetry(into);
				await this.onSubmitted(into.id);
				return send(socket, { type: "ack", conversationId });
			}
			if (message.type === "configure") {
				await this.configure(await conversation(), { model: message.model, thinkingLevel: message.thinkingLevel });
				return send(socket, { type: "ack", conversationId });
			}
			if (message.type === "end") {
				await this.end(target);
				return send(socket, { type: "ack", conversationId, requestId });
			}
			if (message.type === "keep") {
				await this.keep(target);
				return send(socket, { type: "ack", conversationId, requestId });
			}
			if (message.type === "seen") {
				// A marker that moved changes what other devices count as unread: they get the rows again.
				if (await this.markSeen(conversationId, message.entryId)) this.broadcastSummaries();
				return requestId === undefined ? undefined : send(socket, { type: "ack", conversationId, requestId });
			}
			if (message.type === "create-agent") {
				const { type: _type, requestId: _requestId, ...input } = message;
				const agent = await this.createAgent(input, requestId);
				return send(socket, { type: "agent_created", agent, ...(requestId === undefined ? {} : { requestId }) });
			}
			send(socket, { type: "error", message: `unknown message type` });
		} catch (error) {
			send(socket, { type: "error", requestId, message: error instanceof Error ? error.message : String(error) });
			// A message from a composer that wasn't taken: its draft is as it was, and the page that emptied its box hears it
			// again (after the error, which tells it to listen: store/drafts.ts draftUnsent).
			if (draftOf !== undefined && takesDrafts(socket) && this.draftable(draftOf)) send(socket, this.draftFrame(draftOf, this.drafts.get(draftOf)));
		}
	}

	/**
	 * Set by the AgentDO: what a conversation needs done before a message of the user's is put into it (a coding session
	 * started with nothing to name its branch from is named from its first message). Never throws.
	 */
	beforeInput: (conversationId: ConversationId, text: string, photos: readonly Photo[]) => Promise<void> = async () => {};

	/**
	 * Set by the AgentDO: whether a message of the user's is taken (an agent over its day's spend limit takes none until
	 * the user says so). Throws what the user is told; else returns what to call once the message is in.
	 */
	admitInput: (conversation: Conversation, requestId: string | undefined, steer: boolean) => Promise<() => void> = async () => () => {};

	/**
	 * Set by the AgentDO: the content of a message with photos for the conversation it goes to (described first for a
	 * model that can't see them).
	 */
	prepareInput: (text: string, photos: readonly Photo[], conversation: Conversation) => Promise<string | (TextContent | ImageContent)[]> = async (text, photos) => [
		{ type: "text", text },
		...photos.map((p) => ({ type: "image" as const, data: p.data, mimeType: p.mimeType })),
	];

	/**
	 * Set by the AgentDO: a message the user sent tagged these agents (src/agents/mentions.ts), once admitted where it was
	 * sent. Resolves with what couldn't be done, for the sender.
	 */
	onMentions: (mention: TaggedMessage) => Promise<string[]> = async () => [];
	/** Set by the AgentDO. A steer can move future runs while the current one stays on the computer. */
	onSandbox: (conversationId: ConversationId, submission: unknown, size: SizeId, steer: boolean) => Promise<SandboxResult | undefined> = async () => undefined;

	/** A tag failure after acceptance must neither restore the draft (an error with requestId) nor stop later tags. */
	private sandboxTag(socket: WebSocket, size: SizeId, steer: boolean) {
		return async (chat: ConversationId, id: unknown, name?: string) => {
			let result: SandboxResult | undefined;
			try {
				result = await this.onSandbox(chat, id, size, name === undefined && steer);
			} catch (error) {
				console.error(`sandbox size ${size} not applied to chat ${chat}: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
				result = { error: "Message sent, but PiTerm couldn't apply the sandbox size." };
			}
			if (result?.error) send(socket, { type: "error", message: name === undefined ? result.error : `${name}: ${result.error}` });
			if (result?.moved) {
				const subject = name === undefined ? "This chat" : `${name}'s chat`;
				send(socket, { type: "notice", message: `${subject} moved to the sandbox and stays there until you move it back.` });
			}
		};
	}

	/** Set by the AgentDO: sees each message the user sent to the main chat, once admitted (a confirmation, unless it came from a CLI login). */
	afterSubmit: (text: string, requestId: string | undefined, confirms: boolean) => Promise<unknown> | undefined = () => undefined;

	/** Set by the AgentDO: whether a message would confirm a proposed schedule or forget. */
	confirms: (text: string) => boolean = () => false;

	/** Set by the AgentDO: notices waiting for the next client to attach (a forget's outcome, after the restart). */
	takeNotices: () => string[] = () => [];

	/** Set by the AgentDO: a message was admitted to this conversation; keeps the object alive while its run works. */
	onSubmitted: (conversationId: ConversationId) => Promise<void> = async () => {};

	/** Set by the AgentDO: the user asks for a chat's failed run again. Throws, in words for the user, when it can't be. */
	onRetry: (conversation: Conversation) => Promise<void> = async () => {
		throw new Error("This can't be retried here.");
	};

	closed(socket: WebSocket): void {
		// Invalidate any in-flight attach so backfill stops immediately on disconnect.
		this.attaching.delete(socket);
		// Its close is when it was last seen: a session open for hours sends no presence, and only presence touches the record.
		const attachment = attachmentOf(socket);
		if (attachment?.deviceId !== undefined && !attachment.removed) this.onDevice(attachment.deviceId, attachment.kind ?? "web", attachment.autoLabel ?? "Browser");
		const focus = focusOf(socket);
		if (!this.focused(focus, socket)) this.onUnwatched(focus);
		this.unwatch(socket);
		this.owesGlobals.delete(socket);
		this.opening.delete(socket);
		this.attaching.delete(socket);
	}

	/**
	 * Sockets watching a thread just deleted show the main chat instead, told so as when their chat is found gone on
	 * attaching (an `opened` with no requestId). One whose `open` of it is still attaching (it found the thread just
	 * before) is moved too: that attach goes stale, and the `opened` answers the `open` with the main chat. `why`: the
	 * error they are sent first; none for a temporary chat ended as asked (the `opened` says enough).
	 */
	evict(id: ConversationId, why: string | null = "that chat was deleted; showing the main chat"): void {
		for (const socket of this.ctx.getWebSockets(CLIENT_TAG)) {
			if (focusOf(socket) !== id) continue;
			const requestId = this.streams.has(socket) ? undefined : this.attaching.get(socket)?.requestId;
			if (why !== null) send(socket, { type: "error", message: why });
			this.unwatch(socket);
			setFocus(socket, undefined);
			void this.attach(socket, { announce: true, requestId, globals: false }).catch((error: unknown) => console.warn(`attach after delete failed: ${String(error)}`));
		}
	}

	/**
	 * Sockets watching this conversation are told again what it is (an `opened` with no requestId, then a snapshot): a
	 * temporary chat kept as a thread.
	 */
	refocus(id: ConversationId): void {
		for (const socket of this.ctx.getWebSockets(CLIENT_TAG)) {
			if (focusOf(socket) !== id || !this.streams.has(socket)) continue;
			this.unwatch(socket);
			void this.attach(socket, { announce: true, globals: false }).catch((error: unknown) => console.warn(`attach after keep failed: ${String(error)}`));
		}
	}

	/** The clock new-thread `open`s are kept by; tests move it. */
	now: () => number = () => Date.now();

	/** New threads made for an `open`'s requestId still under way, so one sent again (on a new socket) waits for it. */
	private readonly making = new Map<string, Promise<number>>();

	/**
	 * `open` for a new thread makes one per requestId: a client asks again on reconnecting when the socket closed before
	 * its `opened` came, and gets the thread the first one made, not another (docs/threads.md §4.1).
	 */
	private async openOnce(target: OpenTarget, requestId: string | undefined): Promise<Opened> {
		if (typeof target !== "object" || target === null || requestId === undefined) return this.open(target);
		const kv = this.ctx.storage.kv;
		const made = kv.get<NewOpens>(NEW_OPENS_KEY)?.[requestId];
		if (made !== undefined && this.now() - made.at < NEW_OPENS_LIFETIME_MS) return this.open(made.id);
		const making = this.making.get(requestId);
		if (making !== undefined) return this.open(await making);
		const opening = this.open(target);
		const id = opening.then((o) => o.conversation.id as unknown as number);
		id.catch(() => {});
		this.making.set(requestId, id);
		try {
			const opened = await opening;
			// Those past their lifetime go, and the oldest beyond the cap.
			const at = this.now();
			const kept = Object.entries(kv.get<NewOpens>(NEW_OPENS_KEY) ?? {})
				.filter(([r, made]) => r !== requestId && at - made.at < NEW_OPENS_LIFETIME_MS)
				.sort(([, a], [, b]) => a.at - b.at)
				.slice(-(NEW_OPENS_KEPT - 1));
			kv.put(NEW_OPENS_KEY, Object.fromEntries([...kept, [requestId, { id: opened.conversation.id as unknown as number, at }]]) satisfies NewOpens);
			return opened;
		} finally {
			this.making.delete(requestId);
		}
	}

	/**
	 * GET /conversations/<id>/entries?before=<entry>: the page of a chat's history before an entry (readHistoryPage), for
	 * a chat whose snapshot left its oldest entries out. Any chat a client may open (the main chat's id is 1).
	 */
	async history(id: number, before: number): Promise<{ entries: Entry[]; more: boolean }> {
		const conversation = await this.resolve(id as unknown as ConversationId);
		return readHistoryPage(conversation, before);
	}

	private unwatch(socket: WebSocket): void {
		const stream = this.streams.get(socket);
		this.streams.delete(socket);
		void stream?.stop();
	}

	/**
	 * `open`: resolve and commit the socket's new focus (serialized by `this.opening` so unnamed submits after `open`
	 * target the right chat), then start streaming it under an abortable generation without blocking later `open`s behind
	 * an abandoned chat's snapshot backfill.
	 */
	private async switchTo(socket: WebSocket, target: OpenTarget, requestId: string | undefined): Promise<void> {
		let opened: Opened;
		try {
			const valid =
				target === "main" ||
				(typeof target === "number" && Number.isSafeInteger(target) && target > 0) ||
				(typeof target === "object" && target !== null && (target.new === "thread" || target.new === "temp"));
			if (!valid) throw new Error("unknown conversation");
			opened = await this.openOnce(target, requestId);
		} catch (error) {
			send(socket, { type: "error", requestId, message: `can't open that chat (${error instanceof Error ? error.message : String(error)}); showing the main chat` });
			opened = { conversation: await this.resolve(ROOT_CONVERSATION_ID), kind: "main", title: "" };
		}
		this.unwatch(socket);
		// Bump generation before starting attach so any earlier attach (on connect or previous `open`) aborts at once.
		const generation = ++this.attaches;
		this.attaching.set(socket, { generation, requestId });
		const before = focusOf(socket);
		const main = opened.conversation.id === ROOT_CONVERSATION_ID;
		setFocus(socket, main ? undefined : opened.conversation.id);
		if (before !== opened.conversation.id && !this.focused(before)) this.onUnwatched(before);
		void this.attach(socket, { announce: true, requestId, globals: false, generation });
	}

	/**
	 * Stream the socket's focus to it, from a bounded snapshot; a focus it may no longer watch falls back to the main chat.
	 * `announce`: say which conversation it is first (`opened`), for a client that asked for one; a fallback always does.
	 * `globals`: also send what isn't any one conversation's (approvals, the chat list), as on connecting.
	 * `generation`: pre-allocated generation from `switchTo` so snapshot delivery runs off the serialized `opening` chain.
	 */
	private async attach(socket: WebSocket, options: { announce?: boolean; requestId?: string; globals?: boolean; generation?: number } = {}): Promise<void> {
		const { requestId, globals = true } = options;
		let announce = options.announce === true;
		// Owed until an attach gets through: one that turns out stale leaves them to the `open` that overtook it.
		if (globals) this.owesGlobals.add(socket);
		const generation = options.generation ?? ++this.attaches;
		if (options.generation === undefined) this.attaching.set(socket, { generation, requestId });
		// The chat the client is shown until an `opened` says otherwise: what a failure names, even after a fallback.
		const asked = focusOf(socket) as unknown as number;
		const stale = () => this.attaching.get(socket)?.generation !== generation;
		const startedAt = Date.now();
		let stream: AgentEventStream | undefined;
		try {
			let conversation: Conversation;
			try {
				conversation = await this.resolve(focusOf(socket));
			} catch (error) {
				if (stale()) return;
				if (focusOf(socket) === ROOT_CONVERSATION_ID) throw error;
				send(socket, { type: "error", message: `that chat is gone (${error instanceof Error ? error.message : String(error)}); showing the main chat` });
				setFocus(socket, undefined);
				conversation = await this.resolve(ROOT_CONVERSATION_ID);
				announce = true;
			}
			if (stale()) return;
			const conversationId = conversation.id as unknown as number;
			const observeStart = Date.now();
			stream = await watchEvents(this.harness(), conversation.id, context);
			const observeMs = Date.now() - observeStart;
			// An `open` that came in meanwhile has its own stream now; this one is stale.
			if (stale() || this.streams.has(socket) || focusOf(socket) !== conversation.id) {
				void stream.stop();
				stream = undefined;
				return;
			}
			this.streams.set(socket, stream);
			this.onWatched(conversation.id);
			const attached = stream;
			let announced = false;
			const announceNow = () => {
				if (!announce || announced) return;
				announced = true;
				send(socket, { type: "opened", conversationId, ...this.describe(conversation.id), ...(requestId === undefined ? {} : { requestId }) });
			};
			let partialSentAt: number | undefined;
			const built = await buildBoundedSnapshot(conversation, attached.snapshot, {
				parts: takesParts(socket),
				stale: () => stale() || this.streams.get(socket) !== attached,
				onPartial: ({ snapshot, truncated }) => {
					announceNow();
					partialSentAt = Date.now() - startedAt;
					send(socket, { type: "snapshot", conversationId, snapshot, truncated, partial: true, runners: this.runners(), choices: this.choices(), plugins: this.plugins() });
				},
			});
			if (built === undefined || stale() || this.streams.get(socket) !== attached) {
				if (this.streams.get(socket) === attached) this.unwatch(socket);
				else void attached.stop();
				stream = undefined;
				return;
			}
			announceNow();
			send(socket, { type: "snapshot", conversationId, snapshot: built.snapshot, truncated: built.truncated, runners: this.runners(), choices: this.choices(), plugins: this.plugins() });
			const totalMs = Date.now() - startedAt;
			if (totalMs >= 150) {
				console.log(`[attach] c=${conversationId} total=${totalMs}ms observe=${observeMs}ms backfill=${built.backfillMs}ms pages=${built.pages} entries=${built.snapshot.entries.length}${partialSentAt === undefined ? "" : ` partial=${partialSentAt}ms`}`);
			}
			// Each chat's own cards, on every attach (an `open` too): the app drops the last chat's when it switches.
			send(socket, { type: "tickers", conversationId, tickers: this.tickers(conversation.id), now: Date.now() });
			// Its machine, on every attach: the app drops the last chat's when it switches.
			this.sendMachine(socket, conversation.id, true);
			// And its draft as last written on any device, or that it has none: read now, after anything sent before it.
			if (takesDrafts(socket) && this.draftable(conversationId)) send(socket, this.draftFrame(conversationId, this.drafts.get(conversationId)));
			if (this.owesGlobals.delete(socket)) {
				for (const message of this.takeNotices()) send(socket, { type: "notice", message });
				send(socket, { type: "approvals", pending: this.pendingApprovals() });
				send(socket, { type: "handoffs", list: this.handoffs() });
				send(socket, { type: "cloud_alert", alert: this.cloudAlert() ?? null });
				send(socket, { type: "memory_spend", usd: this.memorySpend() });
				void this.conversations()
					.then((list) => send(socket, { type: "conversations", list }))
					.catch((error: unknown) => console.warn(`conversations not sent: ${String(error)}`));
				// Through the one queue of builds, so it can't land after a newer list (the others skip an unchanged one).
				this.summariesSent.delete(socket);
				this.broadcastSummaries();
			}
			attached.start(async (events) => {
				if (stale() || this.streams.get(socket) !== attached) return;
				// A stream that fell behind restarts from a snapshot; rebuild it bounded like the first, then send what follows.
				const restart = events.findLastIndex((event) => event.type === "snapshot");
				if (restart >= 0) {
					const restarted = events[restart] as SnapshotEvent;
					const rebuilt = await buildBoundedSnapshot(conversation, restarted, {
						parts: false,
						stale: () => stale() || this.streams.get(socket) !== attached,
					});
					if (rebuilt === undefined || stale() || this.streams.get(socket) !== attached) return;
					send(socket, { type: "snapshot", conversationId, snapshot: rebuilt.snapshot, truncated: rebuilt.truncated, runners: this.runners(), choices: this.choices(), plugins: this.plugins() });
				}
				const rest = events.slice(restart + 1);
				if (rest.length > 0 && !stale() && this.streams.get(socket) === attached) send(socket, { type: "events", conversationId, events: lightEvents(rest) });
			});
			// A stream that stopped unexpectedly sends nothing more, and the client would show a chat that stands still.
			// Its socket closes instead: the app connects again and starts from a snapshot.
			void attached.closed.then((end) => {
				if (end.kind === "stopped" || end.kind === "aborted" || this.streams.get(socket) !== attached) return;
				this.unwatch(socket);
				try {
					socket.close(4011, "event stream stopped");
				} catch {
					// Closed already.
				}
			});
		} catch (error) {
			if (stream !== undefined) {
				if (this.streams.get(socket) === stream) this.unwatch(socket);
				else void stream.stop();
			}
			if (stale()) return;
			send(socket, { type: "error", attach: asked, message: `could not attach: ${error instanceof Error ? error.message : String(error)}` });
		}
	}
}
