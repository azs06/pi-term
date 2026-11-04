import { Type } from "typebox";
import { type Item, type Plugin, type Precheck, pluginTool, pluginWatch, type ToolCtx, type ToolOutput } from "../types.ts";
import {
	API,
	clamp,
	type GmailHistory,
	type GmailLabel,
	type GmailList,
	type GmailMessage,
	type GmailProfile,
	type GmailThread,
	GmailError,
	getJson,
	header,
	ID,
	itemOf,
	messageUrl,
	metadataUrl,
	rawMessage,
	replySubject,
	unescapeHtml,
} from "./api.ts";

/**
 * Gmail, as the user's own account through the Gmail API: search, a message or its whole conversation read, the
 * labels, and, once the user allows it, a draft saved each time they approve it. It never sends: no send endpoint is
 * declared, so the host refuses one, though Google's compose scope would allow it. The sign-in is the user's own
 * Google Cloud client (Google lets no app register itself), asking for gmail.readonly, and gmail.compose only once
 * drafts are allowed. What it reads is other people's words: the host frames it so, and a run that reads it is
 * untrusted from then on (src/approvals/approvals.ts `untrustedCall`).
 */

/** Messages a search reads at most, and unless Settings say otherwise. */
const SEARCH_MAX = 50;
export const SEARCH_DEFAULT = 10;
/** Gmail's own cap on a search query, near enough. */
const QUERY_CHARS = 500;
/** A message's text read whole, at most; a conversation's newest messages, at most. */
export const BODY_CHARS = 8_000;
export const THREAD_MESSAGES = 20;
/** Messages a watch's first look gives (what is there now), and a later look at most. */
export const WATCH_FIRST = 5;
export const WATCH_MAX = 20;
/** Pages of the history a later look reads at most. */
const HISTORY_PAGES = 3;

/** A refusal for what Gmail answered, else the tool's output (or a precheck's). */
async function answered<T extends ToolOutput | Precheck>(work: () => Promise<T>): Promise<T | { readonly refused: string }> {
	try {
		return await work();
	} catch (error) {
		if (error instanceof GmailError) return { refused: error.message };
		throw error;
	}
}

/** Each message of a list read with its headers and snippet (one request each: Gmail's batch is multipart). Gone ones are skipped. */
async function withMetadata(ids: readonly string[], ctx: ToolCtx): Promise<Item[]> {
	const items: Item[] = [];
	for (const id of ids) {
		if (!ID.test(id)) continue;
		try {
			items.push(itemOf(await getJson<GmailMessage>(ctx, metadataUrl(id)), ctx.me));
		} catch (error) {
			// Deleted between the list and this read.
			if (error instanceof GmailError && error.status === 404) continue;
			throw error;
		}
	}
	return items;
}

const search = pluginTool({
	name: "gmail_search",
	description: `Search the user's Gmail with Gmail's search syntax (from:sam, subject:invoice, is:unread, newer_than:7d, has:attachment, label:work, "a phrase"), newest first. Gives each message's sender, subject, date, labels and a snippet, not its body: read one with gmail_read. The query is sent to Google. At most what Settings allow (${SEARCH_DEFAULT} unless changed).`,
	parameters: Type.Object({
		query: Type.String({ description: "What to search for, as in Gmail's search box", minLength: 1, maxLength: QUERY_CHARS }),
		limit: Type.Optional(Type.Integer({ description: `How many messages (1-${SEARCH_MAX}; never more than Settings allow)`, minimum: 1, maximum: SEARCH_MAX })),
	}),
	effect: "read",
	sendsText: true,
	execute: (args, ctx) =>
		answered(async () => {
			const most = clamp(ctx.settings.searchMax, 1, SEARCH_MAX, SEARCH_DEFAULT);
			const params = new URLSearchParams({ q: args.query, maxResults: String(clamp(args.limit, 1, most, most)) });
			const list = await getJson<GmailList>(ctx, `${API}/messages?${params}`);
			const items = await withMetadata((list.messages ?? []).map((each) => each.id), ctx);
			return { items, ...(items.length === 0 ? { text: "Nothing found." } : {}) };
		}),
});

/** A conversation by its id, or by the id of a message in it. */
async function threadOf(id: string, ctx: ToolCtx): Promise<GmailThread> {
	try {
		return await getJson<GmailThread>(ctx, `${API}/threads/${id}?format=full`);
	} catch (error) {
		if (!(error instanceof GmailError) || error.status !== 404) throw error;
	}
	// A message's id that isn't its conversation's: the message says which conversation it is in.
	const message = await getJson<GmailMessage>(ctx, `${API}/messages/${id}?format=minimal`).catch((error: unknown) => {
		if (error instanceof GmailError && error.status === 404) throw new GmailError(`Gmail has no message or conversation ${id} in this mailbox`, 404);
		throw error;
	});
	if (message.threadId === undefined || !ID.test(message.threadId)) throw new GmailError(`Gmail didn't say which conversation message ${id} is in`);
	return getJson<GmailThread>(ctx, `${API}/threads/${message.threadId}?format=full`);
}

const read = pluginTool({
	name: "gmail_read",
	description: `Read a Gmail message in full (its text, who it went to, attachment names), or the whole conversation it is in (thread: true, the default: its newest ${THREAD_MESSAGES} messages, oldest first). Give the id from gmail_search, or a conversation's id. Each message's text is cut at ${BODY_CHARS.toLocaleString("en")} characters.`,
	parameters: Type.Object({
		id: Type.String({ description: "The message's id (or the conversation's), from gmail_search", pattern: ID.source }),
		thread: Type.Optional(Type.Boolean({ description: "The whole conversation (default true), or only this message (false)" })),
	}),
	effect: "read",
	execute: (args, ctx) =>
		answered(async () => {
			if (args.thread === false) {
				const message = await getJson<GmailMessage>(ctx, `${API}/messages/${args.id}?format=full`).catch((error: unknown) => {
					if (error instanceof GmailError && error.status === 404) throw new GmailError(`Gmail has no message ${args.id} in this mailbox`, 404);
					throw error;
				});
				return { items: [itemOf(message, ctx.me, BODY_CHARS)] };
			}
			const thread = await threadOf(args.id, ctx);
			const messages = (thread.messages ?? []).filter((message) => typeof message?.id === "string" && ID.test(message.id));
			const shown = messages.slice(-THREAD_MESSAGES);
			const items = shown.map((message) => itemOf(message, ctx.me, BODY_CHARS));
			return { items, ...(messages.length > shown.length ? { text: `The conversation has ${messages.length} messages; the newest ${shown.length} are shown.` } : items.length === 0 ? { text: "The conversation has no messages." } : {}) };
		}),
});

const labels = pluginTool({
	name: "gmail_labels",
	description: "The user's Gmail labels, their own and Gmail's (INBOX, STARRED, …), with each one's id: for label: in a search.",
	parameters: Type.Object({}),
	effect: "read",
	execute: (_args, ctx) =>
		answered(async () => {
			const found = (await getJson<{ labels?: GmailLabel[] }>(ctx, `${API}/labels`)).labels ?? [];
			const own = found.filter((label) => label.type === "user").map((label) => label.name ?? label.id);
			const system = found.filter((label) => label.type !== "user").map((label) => label.id);
			return { text: [`Your labels: ${own.length > 0 ? own.sort().join(", ") : "none"}`, `Gmail's: ${system.sort().join(", ")}`].join("\n") };
		}),
});

/** How long the message a reply answers is kept once read: as long as its card may wait (a day, parked), so it is read once. */
const REPLY_TO_MS = 24 * 3_600_000;

/** What a reply needs of the message it answers: who wrote it and what, its subject, and what puts the reply in its thread. */
type Original = { readonly threadId?: string; readonly from?: string; readonly subject?: string; readonly messageId?: string; readonly references?: string; readonly snippet: string };

/** The message a draft replies to, read once (`read`: now, not kept), or why it can't be. */
async function original(id: string, ctx: ToolCtx): Promise<{ readonly found: Original; readonly read: boolean }> {
	// The account's own: another account signed in later never answers from it.
	const key = `reply-to:${ctx.me ?? ""}:${id}`;
	const kept = ctx.cache.get<Original>(key);
	if (kept !== undefined) return { found: kept, read: false };
	const params = new URLSearchParams([["format", "metadata"], ...["From", "Subject", "Message-ID", "References"].map((name) => ["metadataHeaders", name])]);
	const message = await getJson<GmailMessage>(ctx, `${API}/messages/${id}?${params}`).catch((error: unknown) => {
		if (error instanceof GmailError && error.status === 404) throw new GmailError(`Gmail has no message ${id} in this mailbox, so no draft was saved`, 404);
		throw error;
	});
	const messageId = header(message.payload, "Message-ID");
	const found: Original = {
		...(message.threadId !== undefined && ID.test(message.threadId) ? { threadId: message.threadId } : {}),
		...(header(message.payload, "From") ? { from: header(message.payload, "From") } : {}),
		...(header(message.payload, "Subject") ? { subject: header(message.payload, "Subject") } : {}),
		// One Message-ID, as <…>, with no line break: it goes into the draft's headers as it is.
		...(messageId !== undefined && /^<[^<>\s]+>$/.test(messageId.trim()) ? { messageId: messageId.trim() } : {}),
		...(header(message.payload, "References") ? { references: header(message.payload, "References")!.replace(/\s+/g, " ").trim() } : {}),
		snippet: unescapeHtml(message.snippet ?? ""),
	};
	ctx.cache.put(key, found, REPLY_TO_MS);
	return { found, read: true };
}

/** Gmail's own page to write the same email by hand, filled in: nothing is saved or sent until the user does it. */
const composeUrl = (args: { readonly to: string; readonly cc?: string; readonly subject?: string; readonly body: string }) =>
	`https://mail.google.com/mail/?${new URLSearchParams({ view: "cm", fs: "1", to: args.to, ...(args.cc ? { cc: args.cc } : {}), ...(args.subject ? { su: args.subject } : {}), body: args.body })}`;

const draft = pluginTool({
	name: "gmail_draft",
	description: "Save an email as a draft in the user's Gmail, or a reply to a message (reply_to: its id, so it goes in that conversation). Each draft waits for the user's approval of what it says first. It is never sent: the user opens Drafts in Gmail to check it and send it.",
	parameters: Type.Object({
		to: Type.String({ description: 'The recipients, separated by commas ("Sam <sam@example.com>, ann@example.com")', minLength: 3, maxLength: 2_000 }),
		cc: Type.Optional(Type.String({ description: "Copied recipients, the same way", maxLength: 2_000 })),
		subject: Type.Optional(Type.String({ description: "The subject (a reply's defaults to Re: and the original's)", maxLength: 500 })),
		body: Type.String({ description: "The email's text, exactly as it is to be sent (plain text)", minLength: 1, maxLength: 50_000 }),
		reply_to: Type.Optional(Type.String({ description: "The id of the message this replies to, from gmail_search or gmail_read", pattern: ID.source })),
	}),
	effect: "write",
	writes: 1,
	approval: {
		what: (args) => (args.reply_to === undefined ? "Save a draft in Gmail" : "Save a reply draft in Gmail"),
		lead: (args, quote) => ({
			text: args.body,
			short: `draft an email to ${args.to.length > 60 ? `${args.to.slice(0, 57)}…` : args.to}`,
			change: quote === undefined ? "Change the draft: " : `Change the reply to ${quote.author}: `,
		}),
		// Every draft asks: none may be always allowed.
		grantable: false,
	},
	// Before the card: the message a reply answers, quoted on it; a reply to one that isn't there gets no card.
	precheck: (args, ctx) =>
		answered(async () => {
			if (args.reply_to === undefined) return {};
			const { found } = await original(args.reply_to, ctx);
			return { quote: { author: found.from ?? "this message", text: found.snippet, url: messageUrl(args.reply_to, ctx.me) } };
		}),
	handoff: composeUrl,
	execute: (args, ctx) =>
		answered(async () => {
			const reply = args.reply_to === undefined ? undefined : (await original(args.reply_to, ctx)).found;
			const raw = rawMessage({
				to: args.to,
				...(args.cc === undefined ? {} : { cc: args.cc }),
				subject: args.subject ?? (reply === undefined ? "" : replySubject(reply.subject)),
				body: args.body,
				...(reply?.messageId === undefined ? {} : { inReplyTo: reply.messageId, references: [reply.references, reply.messageId].filter(Boolean).join(" ") }),
			});
			const response = await ctx.http(`${API}/drafts`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ message: { raw, ...(reply?.threadId === undefined ? {} : { threadId: reply.threadId }) } }),
			});
			const body = (await response.json().catch(() => undefined)) as { id?: string; message?: { id?: string }; error?: { message?: string } } | undefined;
			const said = body?.error?.message ? `: ${String(body.error.message).slice(0, 300)}` : "";
			// A timeout or Google's own failure may come after the draft was saved: never said to be refused, nor offered again.
			if (response.status === 408 || response.status >= 500) return { refused: `Gmail answered HTTP ${response.status}${said}, so the draft may have been saved anyway: the user looks in Drafts before saving it again` };
			if (!response.ok) return { refused: `Gmail refused it (HTTP ${response.status})${said}` };
			const id = body?.message?.id;
			const link = id !== undefined && ID.test(id) ? ` https://mail.google.com/mail/${ctx.me && /^[^\s/?#@]+@[^\s/?#@]+$/.test(ctx.me) ? `u/${ctx.me}/` : ""}#drafts?compose=${id}` : "";
			return { text: `Saved as a draft in Gmail, not sent: the user checks it in Drafts and sends it.${link}` };
		}),
});

/**
 * New mail in the inbox, for a scheduled check. Its first look gives the newest few (what is there now) and keeps where
 * the mailbox's history is; each later one gives what was added to the inbox since (Gmail's history, page after page),
 * read with its headers. History Gmail no longer has (it keeps about a week) starts afresh from now, with nothing shown.
 */
const inbox = pluginWatch({
	name: "inbox",
	description: "new mail in the Gmail inbox: no params",
	params: Type.Object({}, { additionalProperties: false }),
	minEveryMinutes: 15,
	async read(_params, cursor, ctx) {
		const fresh = async (show: boolean) => {
			const profile = await getJson<GmailProfile>(ctx, `${API}/profile`);
			if (profile.historyId === undefined || !/^\d+$/.test(profile.historyId)) throw new GmailError("Gmail didn't say where the mailbox's history is");
			if (!show) return { items: [], cursor: profile.historyId };
			const list = await getJson<GmailList>(ctx, `${API}/messages?${new URLSearchParams({ labelIds: "INBOX", maxResults: String(WATCH_FIRST) })}`);
			return { items: await withMetadata((list.messages ?? []).map((each) => each.id), ctx), cursor: profile.historyId };
		};
		if (cursor === undefined || !/^\d+$/.test(cursor)) return fresh(true);
		const added: string[] = [];
		let next: string | undefined;
		// Where the next look starts: the mailbox's history now once every page is read, else the last record read.
		let latest: string | undefined;
		let last: string | undefined;
		for (let page = 0; page < HISTORY_PAGES; page++) {
			const params = new URLSearchParams({ startHistoryId: cursor, historyTypes: "messageAdded", labelId: "INBOX", maxResults: "100", ...(next === undefined ? {} : { pageToken: next }) });
			let found: GmailHistory;
			try {
				found = await getJson<GmailHistory>(ctx, `${API}/history?${params}`);
			} catch (error) {
				// Too old for Gmail's history: from now on, nothing shown (what came meanwhile is in the inbox to search).
				if (page === 0 && error instanceof GmailError && error.status === 404) return fresh(false);
				// A later page failing keeps what came before it; the next look reads from the last page it got.
				if (page > 0) break;
				throw error;
			}
			for (const entry of found.history ?? []) {
				if (entry.id !== undefined && /^\d+$/.test(entry.id)) last = entry.id;
				for (const each of entry.messagesAdded ?? []) {
					const id = each.message?.id;
					// Mail the user sent or drafted isn't new mail to them.
					if (id === undefined || added.includes(id) || each.message?.labelIds?.some((label) => label === "SENT" || label === "DRAFT")) continue;
					added.push(id);
				}
			}
			next = found.nextPageToken;
			if (next === undefined) {
				if (found.historyId !== undefined && /^\d+$/.test(found.historyId)) latest = found.historyId;
				break;
			}
		}
		// The newest of a big burst; the rest are in the inbox to search.
		return { items: await withMetadata(added.slice(-WATCH_MAX), ctx), cursor: latest ?? last ?? cursor };
	},
});

export const gmail: Plugin = {
	id: "gmail",
	displayName: "Gmail",
	summary: "your Gmail: search and read mail and conversations, labels, and drafts you approve (never sends)",
	tagline: "Search and read your Gmail. Saves a draft only when you approve it; never sends.",
	// Your own mail: Main only, never a scout or an agent (src/plugins/types.ts).
	private: true,
	links: ["mail.google.com"],
	endpoints: [
		{ host: "gmail.googleapis.com", method: "GET", path: "/gmail/v1/users/me/profile", effect: "read" },
		{ host: "gmail.googleapis.com", method: "GET", path: "/gmail/v1/users/me/messages", effect: "read" },
		{ host: "gmail.googleapis.com", method: "GET", path: "/gmail/v1/users/me/messages/*", effect: "read" },
		{ host: "gmail.googleapis.com", method: "GET", path: "/gmail/v1/users/me/threads/*", effect: "read" },
		{ host: "gmail.googleapis.com", method: "GET", path: "/gmail/v1/users/me/labels", effect: "read" },
		{ host: "gmail.googleapis.com", method: "GET", path: "/gmail/v1/users/me/history", effect: "read" },
		// Drafts only: no send endpoint is declared, so the host refuses one, whatever the compose scope would allow.
		{ host: "gmail.googleapis.com", method: "POST", path: "/gmail/v1/users/me/drafts", effect: "write" },
	],
	auth: {
		kind: "oauth2",
		pkce: true,
		authorizeUrl: "https://accounts.google.com/o/oauth2/v2/auth",
		tokenUrl: "https://oauth2.googleapis.com/token",
		revokeUrl: "https://oauth2.googleapis.com/revoke",
		// A Web application client in the user's own Google Cloud project: its id and secret, pasted in Settings, or Worker
		// secrets, which win.
		clientId: { env: "GMAIL_CLIENT_ID", setting: "clientId" },
		clientSecret: { env: "GMAIL_CLIENT_SECRET", setting: "clientSecret" },
		clientAuth: "body",
		// gmail.compose only once drafts are allowed (the writes setting), with the sign-in after that.
		scopes: { read: ["https://www.googleapis.com/auth/gmail.readonly"], write: ["https://www.googleapis.com/auth/gmail.compose"] },
		// A refresh token comes only with offline access, and a new one on every sign-in only with the consent screen.
		extraAuthorize: { access_type: "offline", prompt: "consent" },
		rotatingRefresh: false,
	},
	settings: {
		// The Google Cloud client's id and secret, sealed; unchanged while signed in.
		clientId: { type: "secret", label: "Client ID" },
		clientSecret: { type: "secret", label: "Client secret" },
		// Off until the user allows it: gmail_draft is refused before any card, and the sign-in asks to read only.
		writes: { type: "boolean", label: "Allow drafts. Each draft still asks you, and nothing is ever sent.", help: "Signing in again then asks Google for permission to write drafts", default: false },
		searchMax: { type: "number", label: "Most messages a search reads", help: `1-${SEARCH_MAX}`, default: SEARCH_DEFAULT },
	},
	// Free, so no spend stop: only a ceiling on requests (a search reads each message it finds).
	limits: { perMinute: 240 },
	setup: {
		console: "https://console.cloud.google.com/auth/clients",
		create:
			'Google lets pi-term read your Gmail only through an app you make. In Google Cloud, create a project and enable the Gmail API. Under Google Auth Platform → Audience, set the app to "In production" (in Testing, the sign-in ends after 7 days), or add yourself as a test user.',
		signIn: "Clients → Create client → Web application, then add:",
	},
	tools: [search, read, labels, draft],
	watches: [inbox],
	async status(ctx) {
		const response = await ctx.http(`${API}/profile`);
		if (!response.ok) return { ok: false, reason: `Gmail answered HTTP ${response.status}` };
		const profile = (await response.json()) as GmailProfile;
		const address = profile.emailAddress;
		if (address === undefined || !/^[^\s/?#@]+@[^\s/?#@]+$/.test(address)) return { ok: false, reason: "Gmail didn't say which account this is" };
		return { ok: true, me: address, handle: address };
	},
};
