import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import { Type } from "typebox";
import { contentTypeFor, sharedFileId } from "../files/shares.ts";
import { addressList, ME, onlyOwner, validAddress } from "./recipients.ts";

/**
 * `send_email`: the agent sends email through Cloudflare Email Sending (the EMAIL binding), from EMAIL_FROM. That
 * address has no inbox, so when anyone but the user gets the message, replies go to the user (Reply-To). Emails to
 * anyone else wait for the user's approval, which shows the whole message (src/approvals/approvals.ts).
 */

/** Recipients across To and Cc. (Cloudflare allows 50; an agent's email rarely needs more than a few.) */
export const MAX_RECIPIENTS = 10;
export const MAX_ATTACHMENTS = 5;
/** Cloudflare's limit for the whole message, attachments included. */
export const MAX_MESSAGE_BYTES = 5 * 1024 * 1024;
/**
 * What the attachments can come to together, before encoding: base64 makes them a third larger, so 3.5 MiB encodes to
 * about 4.7 MiB, leaving the body some room. The exact check (encoded attachments plus the body) is in `attachments`.
 */
export const MAX_ATTACHMENT_BYTES = 3.5 * 1024 * 1024;

/** How many bytes `bytes` of raw data take in base64. */
const base64Bytes = (bytes: number) => Math.ceil(bytes / 3) * 4;

/** Sends one message: the EMAIL binding's `send`, or a fake in tests. */
export type EmailSender = (message: EmailMessageBuilder) => Promise<EmailSendResult>;

export type EmailDeps = {
	readonly send: EmailSender;
	/** The address mail comes from (EMAIL_FROM), one the binding allows. */
	readonly from: string;
	/** The user's own address, when known (src/email/recipients.ts). */
	readonly owner: () => string | undefined;
	/** Shared files, for attachments (src/files/). */
	readonly files?: R2Bucket;
	/**
	 * Whether anyone but the user may be emailed: only when approvals are on, since those emails wait for the user's
	 * approval (src/approvals/approvals.ts). Without approvals the agent can still email the user.
	 */
	readonly others: boolean;
};

const Addresses = (description: string) => Type.Array(Type.String({ minLength: 1 }), { description, minItems: 1, maxItems: MAX_RECIPIENTS });

const SendParameters = Type.Object({
	to: Addresses(`Recipients' plain addresses (no display names), or "${ME}" for the user`),
	cc: Type.Optional(Addresses(`Copied addresses; to and cc together at most ${MAX_RECIPIENTS}`)),
	subject: Type.String({ description: "One line", minLength: 1, maxLength: 200 }),
	text: Type.String({ description: "The body as plain text (light Markdown reads fine as text)", minLength: 1 }),
	html: Type.Optional(Type.String({ description: "An HTML version of the body, only when formatting matters; text is still sent" })),
	attach: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { description: "Shared files' ids or links (share_file, shared_files) to attach", maxItems: MAX_ATTACHMENTS })),
});

/** What each of Email Sending's error codes means, in a line the agent can pass on. */
const ERRORS: Record<string, string> = {
	E_VALIDATION_ERROR: "Cloudflare refused the message as malformed",
	E_TOO_MANY_RECIPIENTS: "Too many recipients for one message",
	E_SENDER_NOT_VERIFIED: "The sending address isn't set up for Email Sending on its domain (the user has to fix this in Cloudflare)",
	E_RECIPIENT_SUPPRESSED: "A recipient is on Cloudflare's suppression list (an earlier bounce or spam complaint), so nothing is sent to them",
	E_CONTENT_TOO_LARGE: "The message is too large (5 MiB at most, attachments included)",
	E_DELIVERY_FAILED: "Delivery failed",
	E_RATE_LIMIT_EXCEEDED: "Sending too fast; try again in a minute",
	E_DAILY_LIMIT_EXCEEDED: "Today's sending limit is reached; try again tomorrow",
};

/** A thrown send error as one plain line. */
export function sendError(error: unknown): string {
	const code = (error as { code?: unknown } | undefined)?.code;
	const message = error instanceof Error ? error.message : String(error);
	const known = typeof code === "string" ? ERRORS[code] : undefined;
	return known === undefined ? `Could not send: ${message}` : `Could not send: ${known}${message ? ` (${message})` : ""}.`;
}

function failed(text: string) {
	return { content: [{ type: "text" as const, text }], isError: true };
}

/** The shared files to attach, read from R2; a reason instead when one is missing or they are too large together. */
async function attachments(files: R2Bucket | undefined, wanted: readonly string[], bodyBytes: number): Promise<EmailAttachment[] | string> {
	if (wanted.length === 0) return [];
	if (files === undefined) return "File storage is not configured on this deployment, so nothing can be attached.";
	const found: { key: string; name: string; size: number }[] = [];
	for (const text of wanted) {
		const id = sharedFileId(text);
		if (id === undefined) return `${text} is not a shared file's id or link (see shared_files).`;
		const object = (await files.list({ prefix: `files/${id}/` })).objects[0];
		if (object === undefined) return `There is no shared file ${id}.`;
		found.push({ key: object.key, name: object.key.slice(`files/${id}/`.length), size: object.size });
	}
	const total = found.reduce((sum, file) => sum + file.size, 0);
	if (total > MAX_ATTACHMENT_BYTES || base64Bytes(total) + bodyBytes > MAX_MESSAGE_BYTES) {
		return `The attachments come to ${(total / 1024 / 1024).toFixed(1)} MiB, too much for one email (about ${MAX_ATTACHMENT_BYTES / 1024 / 1024} MiB together, as base64 makes them a third larger within the 5 MiB limit): send their links instead.`;
	}
	const read: EmailAttachment[] = [];
	for (const file of found) {
		const object = await files.get(file.key);
		if (object === null) return `The shared file ${file.name} is gone.`;
		read.push({ disposition: "attachment", filename: file.name, type: object.httpMetadata?.contentType ?? contentTypeFor(file.name), content: await object.arrayBuffer() });
	}
	return read;
}

export function emailExtension({ send, from, owner, files, others }: EmailDeps) {
	const who = others
		? `An email to anyone but the user waits for the user's approval, which shows them the whole message, recipients and attachments; one only to the user goes at once.`
		: `Only the user can be emailed on this deployment (approvals are off, so nobody else).`;
	const sendEmail = defineTool({
		name: "send_email",
		description: `Send an email from ${from}. Use it when the user asks you to email someone, or to send them something by email; in a scheduled job, email a report only if the user asked for that. Write "${ME}" for the user's own address. ${who} Replies can't come back to you: ${from} has no inbox, so when others get the email their replies go to the user. Attach shared files by id or link (share_file first for a file on the machine), ${MAX_ATTACHMENTS} at most and about ${MAX_ATTACHMENT_BYTES / 1024 / 1024} MiB together; for larger ones send the link.`,
		parameters: SendParameters,
		async execute(args) {
			const user = owner();
			const to = addressList(args.to, user);
			const cc = addressList(args.cc, user);
			const everyone = [...to, ...cc];
			if (everyone.length > MAX_RECIPIENTS) return failed(`At most ${MAX_RECIPIENTS} recipients across to and cc.`);
			if (everyone.includes(ME)) {
				return failed(`The user's address isn't known, so "${ME}" can't be emailed: ask them to open the app once signed in through Cloudflare Access, or to set the EMAIL_OWNER variable, or to give you the address.`);
			}
			const bad = everyone.filter((address) => !validAddress(address));
			if (bad.length > 0) return failed(`Not a plain email address: ${bad.map((address) => JSON.stringify(address)).join(", ")}. Give bare addresses, no names or brackets.`);
			if (!others && !onlyOwner(everyone, user)) {
				return failed("Only the user can be emailed here: approvals are off on this deployment, so an email to anyone else can't be approved. Send it to the user instead.");
			}
			if (/[\r\n]/.test(args.subject) || args.subject.trim() === "") return failed("The subject must be one line of 1 to 200 characters.");
			const encoder = new TextEncoder();
			const bodyBytes = encoder.encode(args.text).byteLength + encoder.encode(args.html ?? "").byteLength + encoder.encode(args.subject).byteLength;
			const attached = await attachments(files, args.attach ?? [], bodyBytes);
			if (typeof attached === "string") return failed(attached);
			// Replies to the sending address are dropped, so others' replies go to the user.
			const replyTo = user !== undefined && !onlyOwner(everyone, user) ? user : undefined;
			const message: EmailMessageBuilder = {
				from: { email: from, name: "Pi" },
				to,
				...(cc.length > 0 ? { cc } : {}),
				subject: args.subject,
				text: args.text,
				...(args.html ? { html: args.html } : {}),
				...(replyTo ? { replyTo } : {}),
				...(attached.length > 0 ? { attachments: attached } : {}),
			};
			try {
				const { messageId } = await send(message);
				const copied = cc.length > 0 ? `, cc ${cc.join(", ")}` : "";
				return { content: [{ type: "text", text: `Sent to ${to.join(", ")}${copied} (message id ${messageId}).` }], details: { messageId } };
			} catch (error) {
				return failed(sendError(error));
			}
		},
	});
	return defineExtension({ name: "email", tools: [sendEmail] });
}
