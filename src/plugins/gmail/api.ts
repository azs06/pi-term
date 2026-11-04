import type { Item, ToolCtx } from "../types.ts";

/**
 * The Gmail API (https://developers.google.com/workspace/gmail/api/reference/rest), read as the signed-in account
 * (OAuth 2.0 with PKCE, the user's own Google Cloud client): any Google account, a personal @gmail.com one too, unlike
 * Google's Workspace-only MCP servers. Free to call, so nothing here is priced. Message and thread ids are Gmail's hex
 * ids; `users/me` is Gmail's own name for the signed-in account.
 */

export const API = "https://gmail.googleapis.com/gmail/v1/users/me";

/** A message's or a thread's id, before it goes into a path: Gmail's are hex, a few more characters allowed. */
export const ID = /^[A-Za-z0-9]{1,64}$/;

/** The headers a search or a watch asks for with each message (`format=metadata`). */
export const METADATA_HEADERS = ["From", "To", "Cc", "Subject", "Date"] as const;

export type GmailHeader = { readonly name?: string; readonly value?: string };

export type GmailPart = {
	readonly partId?: string;
	readonly mimeType?: string;
	readonly filename?: string;
	readonly headers?: readonly GmailHeader[];
	readonly body?: { readonly size?: number; readonly data?: string; readonly attachmentId?: string };
	readonly parts?: readonly GmailPart[];
};

export type GmailMessage = {
	readonly id: string;
	readonly threadId?: string;
	readonly labelIds?: readonly string[];
	readonly snippet?: string;
	/** When Gmail received it, ms since the epoch, as text. */
	readonly internalDate?: string;
	readonly payload?: GmailPart;
};

export type GmailList = { readonly messages?: readonly { readonly id: string; readonly threadId?: string }[]; readonly nextPageToken?: string; readonly resultSizeEstimate?: number };
export type GmailThread = { readonly id: string; readonly messages?: readonly GmailMessage[] };
export type GmailProfile = { readonly emailAddress?: string; readonly historyId?: string; readonly messagesTotal?: number };
export type GmailLabel = { readonly id: string; readonly name?: string; readonly type?: string };
export type GmailHistory = {
	readonly history?: readonly { readonly id?: string; readonly messagesAdded?: readonly { readonly message?: { readonly id?: string; readonly labelIds?: readonly string[] } }[] }[];
	readonly historyId?: string;
	readonly nextPageToken?: string;
};

/** Why an answer can't be used, for the tool's refusal. */
export class GmailError extends Error {
	constructor(
		message: string,
		readonly status?: number,
	) {
		super(message);
	}
}

/** GET `url` and parse its JSON; anything but a 200 is a GmailError saying what Gmail said (cut short). */
export async function getJson<T>(ctx: ToolCtx, url: string): Promise<T> {
	const response = await ctx.http(url);
	if (response.status === 429) throw new GmailError("Gmail's rate limit for this is used up: try again in a minute", 429);
	if (!response.ok) {
		const body = (await response.json().catch(() => undefined)) as { error?: { message?: string } } | undefined;
		const said = body?.error?.message;
		throw new GmailError(`Gmail answered HTTP ${response.status} for ${new URL(url).pathname.replace("/gmail/v1/users/me", "")}${said ? `: ${String(said).slice(0, 200)}` : ""}`, response.status);
	}
	return (await response.json()) as T;
}

/** One message with the headers a list shows, its snippet and labels, not its body. */
export const metadataUrl = (id: string) => `${API}/messages/${id}?${new URLSearchParams([["format", "metadata"], ...METADATA_HEADERS.map((name) => ["metadataHeaders", name])])}`;

/** A header's value (the first of that name), or undefined. */
export function header(part: GmailPart | undefined, name: string): string | undefined {
	const wanted = name.toLowerCase();
	return part?.headers?.find((each) => each.name?.toLowerCase() === wanted)?.value;
}

/** A part's body as text: Gmail gives it base64url, in the charset its Content-Type names (UTF-8 when it names none). */
export function decodeBody(data: string, contentType?: string): string {
	const bytes = Uint8Array.from(atob(data.replace(/-/g, "+").replace(/_/g, "/")), (char) => char.charCodeAt(0));
	const charset = /charset="?([\w.:-]+)"?/i.exec(contentType ?? "")?.[1] ?? "utf-8";
	try {
		return new TextDecoder(charset).decode(bytes);
	} catch {
		return new TextDecoder("utf-8").decode(bytes);
	}
}

const ENTITIES: Readonly<Record<string, string>> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", "#39": "'" };

/** HTML entities as characters: the named few mail uses most, and numeric ones. */
export function unescapeHtml(text: string): string {
	return text.replace(/&(#x[0-9a-f]{1,6}|#\d{1,7}|[a-z]+\d*);/gi, (whole, name: string) => {
		const lower = name.toLowerCase();
		if (lower.startsWith("#x") || lower.startsWith("#")) {
			const code = lower.startsWith("#x") ? Number.parseInt(lower.slice(2), 16) : Number.parseInt(lower.slice(1), 10);
			return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
		}
		return ENTITIES[lower] ?? whole;
	});
}

/** An HTML mail as plain text: its paragraphs, line breaks and list items kept; scripts, styles and markup gone. */
export function htmlText(html: string): string {
	const text = html
		.replace(/<(head|script|style|noscript|svg|template)\b[\s\S]*?<\/\1\s*>/gi, " ")
		.replace(/<!--[\s\S]*?-->/g, " ")
		.replace(/<br\s*\/?>/gi, "\n")
		.replace(/<li\b[^>]*>/gi, "\n- ")
		.replace(/<\/(p|div|tr|h[1-6]|blockquote|table|ul|ol)\s*>/gi, "\n")
		.replace(/<[^>]+>/g, " ");
	return unescapeHtml(text)
		.split("\n")
		.map((line) => line.replace(/[ \t\u00a0]+/g, " ").trim())
		.join("\n")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
}

/** Whether a part is an attachment: it has a file name, or says so. */
const isAttachment = (part: GmailPart) => Boolean(part.filename) || /^\s*attachment/i.test(header(part, "Content-Disposition") ?? "");

/** Every part of a message, depth first. */
function partsOf(part: GmailPart | undefined): GmailPart[] {
	if (part === undefined) return [];
	return [part, ...(part.parts ?? []).flatMap(partsOf)];
}

/** A message's text: its plain-text parts, else its HTML ones as text. Attachments are left out. */
export function bodyText(payload: GmailPart | undefined): string {
	const parts = partsOf(payload).filter((part) => !isAttachment(part) && part.body?.data);
	const of = (type: string) => parts.filter((part) => part.mimeType?.toLowerCase() === type).map((part) => decodeBody(part.body!.data!, header(part, "Content-Type")));
	const plain = of("text/plain");
	if (plain.length > 0) return plain.join("\n\n").replace(/\r\n/g, "\n").trim();
	return of("text/html").map(htmlText).join("\n\n");
}

/** The names of a message's attachments. */
export function attachmentsOf(payload: GmailPart | undefined): string[] {
	return partsOf(payload)
		.filter(isAttachment)
		.map((part) => part.filename || "(unnamed)");
}

/** A message's page in Gmail on the web, in the signed-in account's mailbox when its address is known. */
export function messageUrl(id: string, me?: string): string {
	const account = me !== undefined && /^[^\s/?#@]+@[^\s/?#@]+$/.test(me) ? `u/${me}/` : "";
	return `https://mail.google.com/mail/${account}#all/${id}`;
}

/** Labels a message's line shows: its own and Gmail's main ones, not the category tabs or the read state. */
const shownLabels = (labels: readonly string[] | undefined) => (labels ?? []).filter((label) => !label.startsWith("CATEGORY_") && label !== "UNREAD");

/**
 * A message as the host renders it: who sent it and when, its subject, link and labels, then its text: the body
 * (cut to `bodyChars`) when it was read whole, else Gmail's snippet.
 */
export function itemOf(message: GmailMessage, me?: string, bodyChars?: number): Item {
	const payload = message.payload;
	const meta: Record<string, string> = {};
	const to = header(payload, "To");
	const cc = header(payload, "Cc");
	if (to) meta.to = to;
	if (cc) meta.cc = cc;
	if (message.threadId && message.threadId !== message.id) meta.thread = message.threadId;
	const labels = shownLabels(message.labelIds);
	if (labels.length > 0) meta.labels = labels.join(", ");
	if (message.labelIds?.includes("UNREAD")) meta.unread = "yes";
	const attachments = bodyChars === undefined ? [] : attachmentsOf(payload);
	if (attachments.length > 0) meta.attachments = attachments.join(", ");
	const at = Number(message.internalDate);
	let text = bodyChars === undefined ? unescapeHtml(message.snippet ?? "") : bodyText(payload);
	if (bodyChars !== undefined && text.length > bodyChars) text = `${text.slice(0, bodyChars)}\n[… cut: ${text.length - bodyChars} more characters]`;
	const from = header(payload, "From");
	const subject = header(payload, "Subject");
	return {
		id: message.id,
		url: messageUrl(message.id, me),
		...(from ? { author: from } : {}),
		...(Number.isFinite(at) && at > 0 ? { at } : {}),
		title: subject || "(no subject)",
		text,
		meta,
	};
}

/** `value` within [min, max], whole; `fallback` when it isn't a number. */
export function clamp(value: unknown, min: number, max: number, fallback: number): number {
	const number = typeof value === "number" && Number.isFinite(value) ? Math.round(value) : fallback;
	return Math.min(max, Math.max(min, number));
}

function base64(bytes: Uint8Array): string {
	let text = "";
	for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
	return btoa(text);
}

const base64Url = (bytes: Uint8Array) => base64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

/** A header's words for the wire: as they are in ASCII, else RFC 2047's UTF-8 encoded word. */
function encodeWords(text: string): string {
	return /^[\x20-\x7e]*$/.test(text) ? text : `=?UTF-8?B?${base64(new TextEncoder().encode(text))}?=`;
}

/** An address (no spaces, one @, none of `<>,;"`). */
const ADDRESS = /^[^\s@<>,;"]+@[^\s@<>,;"]+$/;

/**
 * A list of recipients as given ("Sam <sam@example.com>, ann@example.com") for a header, with a non-ASCII name
 * encoded; undefined when one of them isn't an address.
 */
export function addressList(list: string): string | undefined {
	const out: string[] = [];
	// Commas outside quotes only: "Doe, Jane" <jane@example.com> is one recipient.
	for (const raw of list.match(/(?:"[^"]*"|[^,"])+/g) ?? []) {
		const each = raw.trim();
		if (each === "") continue;
		const named = /^(.*?)\s*<([^<>]+)>$/.exec(each);
		const address = (named?.[2] ?? each).trim();
		if (!ADDRESS.test(address)) return undefined;
		const name = named?.[1]?.trim().replace(/^"(.*)"$/, "$1");
		out.push(name ? `${/^[\x20-\x7e]*$/.test(name) ? `"${name.replace(/["\\]/g, "")}"` : encodeWords(name)} <${address}>` : address);
	}
	return out.length > 0 ? out.join(", ") : undefined;
}

/** A draft as Gmail takes it: what the user approved, plus the headers that put a reply in its thread. */
export type Draft = { readonly to: string; readonly cc?: string; readonly subject: string; readonly body: string; readonly inReplyTo?: string; readonly references?: string };

/**
 * The draft as an RFC 2822 message, base64url as Gmail's `raw` wants it: plain text in UTF-8, its body base64 so any
 * line or character goes through as written. Throws on recipients that aren't addresses, or a line break in a header.
 */
export function rawMessage(draft: Draft): string {
	const to = addressList(draft.to);
	if (to === undefined) throw new GmailError("to must be email addresses, separated by commas");
	const cc = draft.cc === undefined || draft.cc.trim() === "" ? undefined : addressList(draft.cc);
	if (draft.cc !== undefined && draft.cc.trim() !== "" && cc === undefined) throw new GmailError("cc must be email addresses, separated by commas");
	for (const [name, value] of [
		["subject", draft.subject],
		["In-Reply-To", draft.inReplyTo],
		["References", draft.references],
	] as const) {
		if (value !== undefined && /[\r\n]/.test(value)) throw new GmailError(`${name} can't have a line break in it`);
	}
	const body = base64(new TextEncoder().encode(draft.body.replace(/\r?\n/g, "\r\n")))
		.match(/.{1,76}/g)
		?.join("\r\n");
	const lines = [
		`To: ${to}`,
		...(cc === undefined ? [] : [`Cc: ${cc}`]),
		`Subject: ${encodeWords(draft.subject)}`,
		...(draft.inReplyTo ? [`In-Reply-To: ${draft.inReplyTo}`] : []),
		...(draft.references ? [`References: ${draft.references}`] : []),
		"MIME-Version: 1.0",
		'Content-Type: text/plain; charset="UTF-8"',
		"Content-Transfer-Encoding: base64",
		"",
		body ?? "",
	];
	return base64Url(new TextEncoder().encode(lines.join("\r\n")));
}

/** A reply's subject: the original's with "Re: " before it, unless it has one. */
export const replySubject = (subject: string | undefined) => (subject === undefined || subject.trim() === "" ? "Re:" : /^re:/i.test(subject.trim()) ? subject.trim() : `Re: ${subject.trim()}`);
