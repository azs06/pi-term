import { env } from "cloudflare:workers";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { beforeEach, expect, it } from "vitest";
import { setAgentDepsFactory } from "../src/agent-do.ts";
import { byteRange, SLICE_BYTES } from "../src/file-route.ts";
import type { CallFrame, RunnerHello } from "../src/runner/protocol.ts";
import { mintReservedToken, openRunnerSocket, waitForRunner } from "./helpers.ts";

const faux = fauxProvider({ provider: "faux", models: [{ id: "tools" }] });
const GIF = new Uint8Array([71, 73, 70, 56, 57, 97, 1, 0, 1, 0]);
/** A "video" over two read slices long, so a plain request streams it in pieces. */
const MP4 = new Uint8Array(SLICE_BYTES * 2 + 1234).map((_, i) => (i * 7) % 256);
const FILES: Record<string, Uint8Array> = { "/Users/test/notes/a.gif": GIF, "/Users/test/notes/clip.mp4": MP4 };

beforeEach(() => {
	setAgentDepsFactory(() => {
		const models = createModels();
		models.setProvider(faux.provider);
		return { models, model: { provider: "faux", modelId: "tools" } };
	});
});

const MAC: RunnerHello = { type: "hello", runnerId: "mac", hostname: "file-mac", platform: "darwin", home: "/Users/test", version: "test" };

const CLOUD: RunnerHello = { type: "hello", runnerId: "cloud", hostname: "cloud", platform: "linux", home: "/Users/test", version: "test" };

/** A Mac with FILES; every other path is missing, and /Users/test/secret.png is denied. */
const mac = (stub: DurableObjectStub) => machine(stub, MAC, FILES);

/** A machine with `files`; every other path is missing, /Users/test/secret.png is denied, and so is all of `outside`. */
async function machine(stub: DurableObjectStub, hello: RunnerHello, FILES: Record<string, Uint8Array>, outside?: string) {
	// pi-term mints the cloud machine's credential itself; the user can't.
	const socket = await openRunnerSocket(stub, hello.runnerId, hello.runnerId === "cloud" ? await mintReservedToken(stub) : undefined);
	const MAC = hello;
	const calls: CallFrame[] = [];
	socket.addEventListener("message", (event) => {
		const frame = JSON.parse(event.data as string) as CallFrame;
		if (frame.type !== "call") return;
		calls.push(frame);
		const [path] = frame.args as string[];
		const reply = (body: object) => socket.send(JSON.stringify({ type: "result", id: frame.id, ...body }));
		if (path === "/Users/test/secret.png") return reply({ ok: false, error: { kind: "file", code: "permission_denied", message: "protected" } });
		if (outside !== undefined && path.startsWith(outside)) return reply({ ok: false, error: { kind: "file", code: "permission_denied", message: `${path} is outside the folders granted to the agent` } });
		const bytes = FILES[path];
		if (bytes === undefined) return reply({ ok: false, error: { kind: "file", code: "not_found", message: "missing" } });
		if (frame.method === "fileInfo") return reply({ ok: true, value: { name: path.split("/").at(-1), path, kind: "file", size: bytes.length, mtimeMs: 1000 } });
		if (frame.method === "readRange") {
			const [, offset, length] = frame.args as [string, number, number];
			const slice = bytes.subarray(offset, offset + length);
			let binary = "";
			for (let i = 0; i < slice.length; i += 8192) binary += String.fromCharCode(...slice.subarray(i, i + 8192));
			return reply({ ok: true, value: { $bytes: btoa(binary) } });
		}
	});
	socket.send(JSON.stringify(MAC));
	await waitForRunner(stub, MAC.hostname);
	return calls;
}

const get = (stub: DurableObjectStub, path: string, headers: HeadersInit = {}) =>
	stub.fetch(`https://agent/file?path=${encodeURIComponent(path)}`, { headers });

it("serves an image from the connected machine, by absolute or ~/ path", async () => {
	const stub = env.AGENT.get(env.AGENT.idFromName("file-serve"));
	await mac(stub);
	for (const path of ["/Users/test/notes/a.gif", "~/notes/a.gif"]) {
		const response = await get(stub, path);
		expect(response.status).toBe(200);
		expect(response.headers.get("content-type")).toBe("image/gif");
		expect(response.headers.get("x-content-type-options")).toBe("nosniff");
		expect(new Uint8Array(await response.arrayBuffer())).toEqual(GIF);
	}
});

it("revalidates instead of reading the file again when it has not changed", async () => {
	const stub = env.AGENT.get(env.AGENT.idFromName("file-etag"));
	const calls = await mac(stub);
	const etag = (await get(stub, "/Users/test/notes/a.gif")).headers.get("etag")!;
	const reads = calls.filter((c) => c.method === "readRange").length;
	expect((await get(stub, "/Users/test/notes/a.gif", { "if-none-match": etag })).status).toBe(304);
	expect(calls.filter((c) => c.method === "readRange").length).toBe(reads);
});

/** Large byte arrays compare by hash: a deep equality over millions of elements exhausts the test runtime. */
const digest = async (bytes: ArrayBuffer | Uint8Array) =>
	[...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))].map((b) => b.toString(16).padStart(2, "0")).join("");

it("streams video: ranges for the player, and the whole file in slices", async () => {
	const stub = env.AGENT.get(env.AGENT.idFromName("file-video"));
	const calls = await mac(stub);
	const ranged = await get(stub, "~/notes/clip.mp4", { range: "bytes=100-199" });
	expect(ranged.status).toBe(206);
	expect(ranged.headers.get("content-type")).toBe("video/mp4");
	expect(ranged.headers.get("content-range")).toBe(`bytes 100-199/${MP4.length}`);
	expect(new Uint8Array(await ranged.arrayBuffer())).toEqual(MP4.slice(100, 200));

	// An open-ended range gets one slice; the player asks again from where it ends.
	const open = await get(stub, "~/notes/clip.mp4", { range: "bytes=0-" });
	expect(open.headers.get("content-range")).toBe(`bytes 0-${SLICE_BYTES - 1}/${MP4.length}`);
	await open.arrayBuffer();
	const tail = await get(stub, "~/notes/clip.mp4", { range: "bytes=-10" });
	expect(new Uint8Array(await tail.arrayBuffer())).toEqual(MP4.slice(-10));
	expect((await get(stub, "~/notes/clip.mp4", { range: `bytes=${MP4.length}-` })).status).toBe(416);

	const whole = await get(stub, "~/notes/clip.mp4");
	expect(whole.status).toBe(200);
	expect(await digest(await whole.arrayBuffer())).toBe(await digest(MP4));
	expect(calls.filter((c) => c.method === "readRange").every((c) => (c.args as number[])[2] <= SLICE_BYTES)).toBe(true);
});

it("parses byte ranges", () => {
	expect(byteRange("bytes=0-9", 100)).toEqual({ start: 0, end: 9 });
	expect(byteRange("bytes=90-", 100)).toEqual({ start: 90, end: 99 });
	expect(byteRange("bytes=-5", 100)).toEqual({ start: 95, end: 99 });
	expect(byteRange("bytes=50-500", 100)).toEqual({ start: 50, end: 99 });
	expect(byteRange("bytes=100-", 100)).toBe("unsatisfiable");
	expect(byteRange("bytes=0-1,5-6", 100)).toBeUndefined();
	expect(byteRange(null, 100)).toBeUndefined();
});

it("serves only media, and passes on the machine's refusals", async () => {
	const stub = env.AGENT.get(env.AGENT.idFromName("file-refuse"));
	const calls = await mac(stub);
	expect((await get(stub, "/Users/test/notes/page.html")).status).toBe(415);
	expect((await get(stub, "notes/a.gif")).status).toBe(400);
	expect((await get(stub, "/Users/test/secret.png")).status).toBe(403);
	expect((await get(stub, "/Users/test/notes/gone.png")).status).toBe(404);
	expect(calls.some((c) => (c.args as string[])[0] === "/Users/test/notes/page.html")).toBe(false);
});

it("says when no machine is connected", async () => {
	const stub = env.AGENT.get(env.AGENT.idFromName("file-offline"));
	expect((await get(stub, "/Users/test/notes/a.gif")).status).toBe(503);
});

it("reads a file from whichever running machine has it: the cloud machine's own folder there first, else the Mac and then the other", async () => {
	const stub = env.AGENT.get(env.AGENT.idFromName("file-two-machines"));
	const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
	const OTHER = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 9, 9]);
	// The Mac doesn't grant ~/cloud (as a Mac's access config doesn't); a session on the cloud machine saved its shots there.
	const onMac = await machine(stub, MAC, { ...FILES, "/tmp/both.png": OTHER }, "/Users/test/cloud/");
	const onCloud = await machine(stub, CLOUD, { "/Users/test/cloud/shots/d0.png": PNG, "/tmp/only-cloud.png": PNG, "/tmp/both.png": PNG });
	const bytes = async (path: string) => {
		const response = await get(stub, path);
		return { status: response.status, bytes: [...new Uint8Array(await response.arrayBuffer())] };
	};
	// In ~/cloud: the cloud machine is asked, and the Mac never is (it would refuse the folder).
	for (const path of ["/Users/test/cloud/shots/d0.png", "~/cloud/shots/d0.png"]) expect(await bytes(path)).toEqual({ status: 200, bytes: [...PNG] });
	expect(onMac.filter((call) => String(call.args[0]).includes("/cloud/"))).toEqual([]);
	// Elsewhere the Mac is asked first; what it has not, the cloud machine is asked for.
	expect(await bytes("/Users/test/notes/a.gif")).toEqual({ status: 200, bytes: [...GIF] });
	expect(await bytes("/tmp/both.png")).toEqual({ status: 200, bytes: [...OTHER] });
	expect(await bytes("/tmp/only-cloud.png")).toEqual({ status: 200, bytes: [...PNG] });
	// On neither: the first machine's own answer.
	expect((await get(stub, "/tmp/nowhere.png")).status).toBe(404);
	const denied = await get(stub, "/Users/test/secret.png");
	expect({ status: denied.status, text: await denied.text() }).toEqual({ status: 403, text: "protected" });
	expect(onCloud.length).toBeGreaterThan(0);
});
