import { createHash, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { type CallFrame, encode, type FromRunner, type ResultFrame } from "../src/runner/protocol.ts";
import { AccessControl, probeBubblewrap } from "./access.ts";
import { RunnerServer } from "./server.ts";
import { downloadFile, mediaTiming } from "./media-files.ts";
import { MAX_RANGE_BYTES, partTiming, readRange, uploadFile } from "./upload.ts";

/**
 * File methods run in the confined file helper, and commands in the sandbox: Seatbelt on macOS; on Linux, bubblewrap,
 * where it can make one (CI installs it). Without it, the runner refuses both rather than run them unconfined.
 */
const sandboxed = it.runIf(process.platform === "darwin" || (process.platform === "linux" && probeBubblewrap().ok));

let dir: string;
let server: Server;
let url: string;
/** Parts received, by number; `failOnce` makes the first try of those parts fail. */
let parts: Map<number, Buffer>;
let failOnce: Set<number>;

beforeEach(async () => {
	dir = await mkdtemp(join(tmpdir(), "pi-term-upload-"));
	parts = new Map();
	failOnce = new Set();
	server = createServer((request, response) => {
		const part = Number(new URL(request.url!, "http://x").searchParams.get("part"));
		const chunks: Buffer[] = [];
		request.on("data", (chunk) => chunks.push(chunk));
		request.on("end", () => {
			if (failOnce.delete(part)) {
				response.writeHead(500).end("try again");
				return;
			}
			parts.set(part, Buffer.concat(chunks));
			response.writeHead(200).end();
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address() as { port: number };
	url = `http://127.0.0.1:${address.port}/runner/upload/token?agent=root`;
});

afterEach(async () => {
	partTiming.minMs = 120_000;
	mediaTiming.stallMs = 60_000;
	server.closeAllConnections();
	await new Promise((resolve) => server.close(resolve));
	await rm(dir, { recursive: true, force: true });
});

it("sends a file in parts from one open descriptor, retrying a failed part", async () => {
	const bytes = randomBytes(2500);
	await writeFile(join(dir, "big.bin"), bytes);
	failOnce.add(2);
	expect(await uploadFile(join(dir, "big.bin"), url, 1000)).toEqual({ ok: true, value: { size: 2500, parts: 3 } });
	expect([...parts.keys()].sort((a, b) => a - b)).toEqual([1, 2, 3]);
	expect(Buffer.concat([parts.get(1)!, parts.get(2)!, parts.get(3)!]).equals(bytes)).toBe(true);
});

it("sends an empty file as one empty part, and refuses what is not a file", async () => {
	await writeFile(join(dir, "empty.txt"), "");
	expect(await uploadFile(join(dir, "empty.txt"), url, 1000)).toEqual({ ok: true, value: { size: 0, parts: 1 } });
	expect(parts.get(1)?.length).toBe(0);
	await mkdir(join(dir, "folder"));
	expect(await uploadFile(join(dir, "folder"), url, 1000)).toMatchObject({ ok: false, error: { code: "invalid" } });
	expect(await uploadFile(join(dir, "missing"), url, 1000)).toMatchObject({ ok: false, error: { code: "not_found" } });
});

it("gives up after repeated failures and says which part", async () => {
	await writeFile(join(dir, "a.txt"), "hello");
	server.removeAllListeners("request");
	server.on("request", (_request, response) => response.writeHead(503).end("down"));
	const result = await uploadFile(join(dir, "a.txt"), url, 1000);
	expect(result).toMatchObject({ ok: false, error: { message: expect.stringContaining("part 1 of 1") } });
});

it("gives up on a part that gets no answer and sends it again, so a stalled upload never holds the sync", async () => {
	await writeFile(join(dir, "a.txt"), "hello");
	partTiming.minMs = 200;
	let tries = 0;
	server.removeAllListeners("request");
	server.on("request", (request, response) => {
		const chunks: Buffer[] = [];
		request.on("data", (chunk) => chunks.push(chunk));
		// The first try is taken in and never answered.
		request.on("end", () => ++tries > 1 && (parts.set(1, Buffer.concat(chunks)), response.writeHead(200).end()));
	});
	expect(await uploadFile(join(dir, "a.txt"), url, 1000)).toEqual({ ok: true, value: { size: 5, parts: 1 } });
	expect(tries).toBe(2);
	expect(parts.get(1)?.toString()).toBe("hello");
});

it("gives up on a download that stops sending, however large the file", async () => {
	const bytes = Buffer.from("video\n");
	const expected = { sha256: createHash("sha256").update(bytes).digest("hex"), size: 1_000_000 };
	server.removeAllListeners("request");
	// Headers and a first piece, then nothing more.
	server.on("request", (_request, response) => {
		response.writeHead(200, { "content-length": String(expected.size) });
		response.write(bytes);
	});
	mediaTiming.stallMs = 200;
	const started = Date.now();
	const result = await downloadFile(url, join(dir, "clip.mp4"), expected, null);
	expect(result).toMatchObject({ ok: false, error: { message: expect.stringContaining("stalled") } });
	expect(Date.now() - started).toBeLessThan(10_000);
	expect(existsSync(join(dir, "clip.mp4"))).toBe(false);
});

sandboxed("uploads through the runner only what the agent may read", async () => {
	const granted = join(dir, "granted");
	await mkdir(join(granted, "private"), { recursive: true });
	await writeFile(join(granted, "note.md"), "shared\n");
	await writeFile(join(granted, "private/secret.md"), "secret\n");
	await writeFile(join(dir, "access.jsonc"), JSON.stringify({ folders: [{ path: granted, access: "read" }], deny: [join(granted, "private")] }));
	const frames: FromRunner[] = [];
	const runner = new RunnerServer((frame) => frames.push(frame), new AccessControl(join(dir, "access.jsonc"), join(dir, "state")));
	const call = async (id: number, path: string) => {
		await runner.handle({ type: "call", id, method: "uploadFile", cwd: granted, args: encode([path, url, 1000]) as unknown[] } satisfies CallFrame);
		return frames.find((f): f is ResultFrame => f.type === "result" && f.id === id);
	};
	expect(await call(1, "note.md")).toMatchObject({ ok: true, value: { size: 7, parts: 1 } });
	expect(parts.get(1)?.toString()).toBe("shared\n");
	expect(await call(2, "private/secret.md")).toMatchObject({ ok: false, error: { code: "permission_denied" } });
	runner.close();
});

it("reads a slice of a file, short at the end and capped in size", async () => {
	await writeFile(join(dir, "clip.mp4"), Buffer.from("0123456789"));
	expect(await readRange(join(dir, "clip.mp4"), 2, 3)).toEqual({ ok: true, value: new Uint8Array(Buffer.from("234")) });
	expect(await readRange(join(dir, "clip.mp4"), 8, 100)).toEqual({ ok: true, value: new Uint8Array(Buffer.from("89")) });
	expect(await readRange(join(dir, "clip.mp4"), 50, 5)).toEqual({ ok: true, value: new Uint8Array() });
	expect(await readRange(join(dir, "clip.mp4"), -1, 5)).toMatchObject({ ok: false, error: { code: "invalid" } });
	await writeFile(join(dir, "big.bin"), Buffer.alloc(MAX_RANGE_BYTES + 10));
	const big = await readRange(join(dir, "big.bin"), 0, MAX_RANGE_BYTES * 2);
	expect(big.ok && big.value.length).toBe(MAX_RANGE_BYTES);
});
