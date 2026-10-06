import { env } from "cloudflare:workers";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { beforeEach, expect, it } from "vitest";
import { setAgentDepsFactory } from "../src/agent-do.ts";
import type { CallFrame, RunnerHello } from "../src/runner/protocol.ts";
import { openRunnerSocket, waitForRunner } from "./helpers.ts";

const faux = fauxProvider({ provider: "faux", models: [{ id: "tools" }] });
const GIF = new Uint8Array([71, 73, 70, 56, 57, 97, 1, 0, 1, 0]);

beforeEach(() => {
	setAgentDepsFactory(() => {
		const models = createModels();
		models.setProvider(faux.provider);
		return { models, model: { provider: "faux", modelId: "tools" } };
	});
});

const MAC: RunnerHello = { type: "hello", runnerId: "mac", hostname: "file-mac", platform: "darwin", home: "/Users/test", version: "test" };

/** A Mac with one file, /Users/test/notes/a.gif; every other path is missing, and /Users/test/secret.png is denied. */
async function mac(stub: DurableObjectStub) {
	const socket = await openRunnerSocket(stub, "mac");
	const calls: CallFrame[] = [];
	socket.addEventListener("message", (event) => {
		const frame = JSON.parse(event.data as string) as CallFrame;
		if (frame.type !== "call") return;
		calls.push(frame);
		const [path] = frame.args as string[];
		const reply = (body: object) => socket.send(JSON.stringify({ type: "result", id: frame.id, ...body }));
		if (path === "/Users/test/secret.png") return reply({ ok: false, error: { kind: "file", code: "permission_denied", message: "protected" } });
		if (path !== "/Users/test/notes/a.gif") return reply({ ok: false, error: { kind: "file", code: "not_found", message: "missing" } });
		if (frame.method === "fileInfo") return reply({ ok: true, value: { name: "a.gif", path, kind: "file", size: GIF.length, mtimeMs: 1000 } });
		if (frame.method === "readBinaryFile") return reply({ ok: true, value: { $bytes: btoa(String.fromCharCode(...GIF)) } });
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
	const reads = calls.filter((c) => c.method === "readBinaryFile").length;
	expect((await get(stub, "/Users/test/notes/a.gif", { "if-none-match": etag })).status).toBe(304);
	expect(calls.filter((c) => c.method === "readBinaryFile").length).toBe(reads);
});

it("serves only images, and passes on the machine's refusals", async () => {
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
