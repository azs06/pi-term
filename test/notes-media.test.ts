import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import { MEDIA_PREFIX } from "../src/notes/media.ts";
import { mintRunnerToken } from "./helpers.ts";

const sha256 = async (bytes: Uint8Array) =>
	[...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))].map((b) => b.toString(16).padStart(2, "0")).join("");

/** A runner's media request, as runner/media.ts sends it, with its own credential. */
const ask = async (stub: DurableObjectStub, token: string, body: object) =>
	(await (
		await stub.fetch("https://agent/runner/media?runner=mac", { method: "POST", headers: { authorization: `Bearer ${token}` }, body: JSON.stringify(body) })
	).json()) as Record<string, unknown>;

it("stores a runner's video in R2 under its hash, once, and serves it back through a one-time link", async () => {
	const stub = env.AGENT.get(env.AGENT.idFromName("notes-media"));
	const token = await mintRunnerToken(stub, "mac");
	const video = new TextEncoder().encode("frames of a video\n".repeat(1000));
	const hash = await sha256(video);

	const begun = (await ask(stub, token, { op: "put", sha256: hash, size: video.length })) as { token: string; url: string; partSize: number };
	expect(begun.url).toMatch(/\/runner\/upload\//);
	// One part: R2 needs 5 MB in every part but the last, and the runner's are 64 MB or more.
	const sent = await stub.fetch(`${begun.url}&part=1`, { method: "PUT", body: video, headers: { "content-length": String(video.length) } });
	expect(sent.status).toBe(200);
	expect(await ask(stub, token, { op: "finish", token: begun.token, sha256: hash, size: video.length, parts: 1 })).toEqual({ stored: true });
	expect((await env.FILES!.head(MEDIA_PREFIX + hash))?.size).toBe(video.length);

	// The other machine's copy is the same video: nothing to send.
	expect(await ask(stub, token, { op: "put", sha256: hash, size: video.length })).toEqual({ exists: true });

	const link = (await ask(stub, token, { op: "get", sha256: hash })) as { url: string; size: number };
	expect(link.size).toBe(video.length);
	const path = new URL(link.url).pathname + new URL(link.url).search;
	const fetched = await stub.fetch(`https://agent${path}`);
	expect(await sha256(new Uint8Array(await fetched.arrayBuffer()))).toBe(hash);
	expect((await stub.fetch(`https://agent${path}`)).status).toBe(404); // once
});

it("refuses a request without the runner's credential, or with a bad hash, size, or count", async () => {
	const stub = env.AGENT.get(env.AGENT.idFromName("notes-media-refusals"));
	const token = await mintRunnerToken(stub, "mac");
	const unauthenticated = await stub.fetch("https://agent/runner/media?runner=mac", { method: "POST", body: JSON.stringify({ op: "get", sha256: "a".repeat(64) }) });
	expect(unauthenticated.status).toBe(401);
	expect(await ask(stub, token, { op: "get", sha256: "../files/x" })).toMatchObject({ error: expect.stringContaining("sha256") });
	expect(await ask(stub, token, { op: "get", sha256: "b".repeat(64) })).toMatchObject({ error: expect.stringContaining("no media") });
	expect(await ask(stub, token, { op: "put", sha256: "c".repeat(64), size: -1 })).toMatchObject({ error: expect.stringContaining("size") });

	// A size that does not match what arrived is not kept.
	const bytes = new TextEncoder().encode("short");
	const hash = await sha256(bytes);
	const begun = (await ask(stub, token, { op: "put", sha256: hash, size: 99 })) as { token: string; url: string };
	await stub.fetch(`${begun.url}&part=1`, { method: "PUT", body: bytes, headers: { "content-length": String(bytes.length) } });
	expect(await ask(stub, token, { op: "finish", token: begun.token, sha256: hash, size: 99, parts: 1 })).toMatchObject({ error: expect.stringContaining("expected 99") });
	expect(await env.FILES!.head(MEDIA_PREFIX + hash)).toBeNull();

	// Bytes that are not what the hash names (the file changed while uploading) are never stored under it.
	const claimed = await sha256(new TextEncoder().encode("what was hashed"));
	const other = new TextEncoder().encode("what arrived!!!");
	const swapped = (await ask(stub, token, { op: "put", sha256: claimed, size: other.length })) as { token: string; url: string };
	await stub.fetch(`${swapped.url}&part=1`, { method: "PUT", body: other, headers: { "content-length": String(other.length) } });
	expect(await ask(stub, token, { op: "finish", token: swapped.token, sha256: claimed, size: other.length, parts: 1 })).toMatchObject({ error: expect.stringContaining("not kept") });
	expect(await env.FILES!.head(MEDIA_PREFIX + claimed)).toBeNull();
	expect((await env.FILES!.list({ prefix: "notes-media-staging/" })).objects).toEqual([]);
	expect((await stub.fetch("https://agent/runner/media/not-a-token")).status).toBe(404);
});
