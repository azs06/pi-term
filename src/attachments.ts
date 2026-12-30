import type { Context } from "@earendil-works/chord/context";
import { type ConversationId, defineExtension, defineTool } from "@earendil-works/pi-durable";
import { Type } from "typebox";
import { contentTypeFor, fileName, randomId } from "./files/shares.ts";
import { WORKSPACE_FOLDER } from "./runner/protocol.ts";
import type { WorkspaceEnv } from "./workspace/env.ts";

/**
 * Files sent from the app (tracker rank 9): uploaded into R2 (`attachments/<id>/<name>`) and named in the message; the
 * agent's `attachment` tool saves one onto the run's machine, which fetches it from a one-time URL
 * (`/runner/attachment/<token>`, under the runners' Access bypass). Photos go inline instead (src/photos.ts).
 */

/** One request to the Worker carries the file; its body limit is 100 MB. */
export const MAX_ATTACHMENT_BYTES = 95 * 1024 * 1024;
const TOKEN_TTL_MS = 10 * 60_000;
export const ATTACHMENT_ID = /^[A-Za-z0-9_-]{22}$/;
/** A message's line naming a file attached to it, as the app writes one (public/app/ui/composer/compose.ts submitText). */
export const ATTACHED_LINE = /^\[Attached file "/;

/** `POST /files/upload?name=…` from the app: store the body, answer its id. */
export async function receiveAttachment(request: Request, bucket: R2Bucket): Promise<Response> {
	const url = new URL(request.url);
	const name = fileName(url.searchParams.get("name") ?? "file");
	const length = Number(request.headers.get("content-length"));
	if (!Number.isSafeInteger(length) || length <= 0) return Response.json({ error: "the upload needs its length" }, { status: 411 });
	if (length > MAX_ATTACHMENT_BYTES) return Response.json({ error: `files up to ${MAX_ATTACHMENT_BYTES / 1024 / 1024} MB` }, { status: 413 });
	const id = randomId();
	const body = request.body === null ? new Uint8Array() : request.body.pipeThrough(new FixedLengthStream(length));
	await bucket.put(`attachments/${id}/${name}`, body, { httpMetadata: { contentType: contentTypeFor(name) }, customMetadata: { uploadedAt: new Date().toISOString() } });
	return Response.json({ id, name, size: length });
}

async function findAttachment(bucket: R2Bucket, id: string): Promise<R2Object | undefined> {
	if (!ATTACHMENT_ID.test(id)) return undefined;
	return (await bucket.list({ prefix: `attachments/${id}/`, limit: 1 })).objects[0];
}

/** `GET /runner/attachment/<token>`: the file, once, for the machine saving it. */
export async function serveAttachmentDownload(bucket: R2Bucket, token: string): Promise<Response> {
	if (!/^[A-Za-z0-9_-]{43}$/.test(token)) return new Response("not found", { status: 404 });
	const ticket = await bucket.get(`attachment-tokens/${token}`);
	if (ticket === null) return new Response("not found", { status: 404 });
	await bucket.delete(`attachment-tokens/${token}`);
	const { key, expires } = (await ticket.json()) as { key: string; expires: number };
	if (expires < Date.now()) return new Response("expired", { status: 410 });
	const object = await bucket.get(key);
	if (object === null) return new Response("gone", { status: 404 });
	return new Response(object.body, { headers: { "content-type": "application/octet-stream", "content-length": String(object.size) } });
}

const quote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

const Parameters = Type.Object({
	id: Type.String({ description: "The attachment's id, from the user's message" }),
	save_to: Type.String({ description: "Where to save it on the machine: a file path (absolute or ~/…), in a folder you may write" }),
});

/** `workspace`: the cloud workspace, when the conversation's tools run there: it takes the file straight from the bucket. */
export function attachmentsExtension(bucket: R2Bucket, baseUrl: string, workspace: (conversationId: ConversationId, context: Context) => Promise<Pick<WorkspaceEnv, "writeStream"> | undefined> = async () => undefined) {
	const attachment = defineTool({
		name: "attachment",
		description: `Save a file the user attached to their message (it names the id) onto the machine, so you can open or use it there. Choose a sensible place they'd expect (e.g. ~/${WORKSPACE_FOLDER}/attachments/<name>), or the folder they asked for.`,
		parameters: Parameters,
		async execute(args, api, context) {
			const out = (text: string, isError = false) => ({ output: [{ type: "text" as const, text }], ...(isError && { isError: true }) });
			if (api.env === undefined) return out("No machine is available to save the file on.", true);
			const object = await findAttachment(bucket, args.id);
			if (object === undefined) return out(`There is no attachment ${args.id}.`, true);
			const path = await api.env.absolutePath(args.save_to, context);
			if (!path.ok) return out(path.error.message, true);
			const name = `Saved ${object.key.split("/").at(-1)} (${object.size} bytes) to ${path.value}.`;
			const cloud = await workspace(api.conversationId, context);
			if (cloud !== undefined) {
				const kept = await bucket.get(object.key);
				if (kept === null) return out(`There is no attachment ${args.id}.`, true);
				const written = await cloud.writeStream(path.value, kept.body, context);
				return written.ok ? out(name) : out(`Could not save it: ${written.error.message}`, true);
			}
			const token = randomId(32);
			await bucket.put(`attachment-tokens/${token}`, JSON.stringify({ key: object.key, expires: Date.now() + TOKEN_TTL_MS }));
			const url = `${baseUrl.replace(/\/$/, "")}/runner/attachment/${token}`;
			const dir = path.value.slice(0, path.value.lastIndexOf("/")) || "/";
			const saved = await api.env.exec(`mkdir -p ${quote(dir)} && curl -fsS ${quote(url)} -o ${quote(path.value)}`, { timeout: 300 }, context);
			await bucket.delete(`attachment-tokens/${token}`);
			if (!saved.ok) return out(`Could not save it: ${saved.error.message}`, true);
			if (saved.value.exitCode !== 0) return out(`Could not save it (the download exited with ${saved.value.exitCode}); is ${dir} a folder you may write?`, true);
			return out(name);
		},
	});
	return defineExtension({ name: "attachments", tools: [attachment] });
}

/** Attachments are kept this long; the agent saves what it needs onto a machine well before. */
export const ATTACHMENT_MAX_AGE_MS = 30 * 24 * 60 * 60_000;

export async function pruneAttachments(bucket: R2Bucket, now = Date.now()): Promise<number> {
	let removed = 0;
	for (const prefix of ["attachments/", "attachment-tokens/"]) {
		let cursor: string | undefined;
		do {
			const page = await bucket.list({ prefix, cursor });
			const old = page.objects.filter((o) => now - o.uploaded.getTime() > (prefix === "attachments/" ? ATTACHMENT_MAX_AGE_MS : 60 * 60_000)).map((o) => o.key);
			if (old.length > 0) await bucket.delete(old);
			removed += old.length;
			cursor = page.truncated ? page.cursor : undefined;
		} while (cursor);
	}
	return removed;
}
