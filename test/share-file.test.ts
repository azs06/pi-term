import { env, exports } from "cloudflare:workers";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { beforeEach, expect, it } from "vitest";
import { setAgentDepsFactory } from "../src/agent-do.ts";
import { serveFile, shareRoute } from "../src/files/serve.ts";
import { fileName, partSizeFor, PART_BYTES } from "../src/files/shares.ts";
import type { CallFrame, RunnerHello } from "../src/runner/protocol.ts";
import { openRunnerSocket, waitForRunner } from "./helpers.ts";

const faux = fauxProvider({ provider: "faux", models: [{ id: "tools" }] });
const MAC: RunnerHello = { type: "hello", runnerId: "mac", hostname: "share-mac", platform: "darwin", home: "/Users/test", version: "test" };
const BASE = "https://pi-term.atik-aiub.workers.dev";

beforeEach(() => {
	setAgentDepsFactory(() => {
		const models = createModels();
		models.setProvider(faux.provider);
		return { models, model: { provider: "faux", modelId: "tools" } };
	});
});

/**
 * A Mac holding `files` (path → bytes) that uploads as the real runner does: PUTs of `partSize` bytes to the URL it is
 * given, which here reach the AgentDO directly.
 */
async function mac(stub: DurableObjectStub, files: Record<string, Uint8Array>, partSize?: number) {
	const socket = await openRunnerSocket(stub, "mac");
	const calls: CallFrame[] = [];
	socket.addEventListener("message", async (event) => {
		const frame = JSON.parse(event.data as string) as CallFrame;
		if (frame.type !== "call") return;
		calls.push(frame);
		const reply = (body: object) => socket.send(JSON.stringify({ type: "result", id: frame.id, ...body }));
		const [path, url, size] = frame.args as [string, string, number];
		const bytes = files[path];
		if (bytes === undefined) return reply({ ok: false, error: { kind: "file", code: "not_found", message: `${path} not found` } });
		if (frame.method === "fileInfo") return reply({ ok: true, value: { name: path.split("/").at(-1), path, kind: "file", size: bytes.length, mtimeMs: 1 } });
		if (frame.method === "uploadFile") {
			const step = partSize ?? size;
			const count = Math.max(1, Math.ceil(bytes.length / step));
			for (let part = 1; part <= count; part++) {
				const chunk = bytes.slice((part - 1) * step, part * step);
				const response = await stub.fetch(`${url}&part=${part}`, { method: "PUT", body: chunk, headers: { "content-length": String(chunk.length) } });
				if (response.status !== 200) return reply({ ok: false, error: { kind: "file", code: "unknown", message: `part ${part}: ${response.status}` } });
			}
			return reply({ ok: true, value: { size: bytes.length, parts: count } });
		}
	});
	socket.send(JSON.stringify(MAC));
	await waitForRunner(stub, MAC.hostname);
	return calls;
}

/** Runs one share_file call and returns the tool result text. */
async function share(stub: DurableObjectStub, path: string): Promise<{ text: string; isError?: boolean }> {
	let seen: { content: { text?: string }[]; isError?: boolean } | undefined;
	faux.setResponses([
		fauxAssistantMessage([fauxToolCall("share_file", { path })], { stopReason: "toolUse" }),
		(context) => {
			seen = (context.messages as { role: string }[]).findLast((m) => m.role === "toolResult") as typeof seen;
			return fauxAssistantMessage("done");
		},
	]);
	const { submissionId } = (await (await stub.fetch("https://agent/submit", { method: "POST", body: JSON.stringify({ text: "send it" }) })).json()) as {
		submissionId: number;
	};
	await stub.fetch(`https://agent/wait?submission=${submissionId}`);
	return { text: seen?.content.map((c) => c.text ?? "").join("") ?? "", isError: seen?.isError };
}

/** Large byte arrays compare by hash: a deep equality over millions of elements exhausts the test runtime. */
const digest = async (bytes: ArrayBuffer | Uint8Array) =>
	[...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))].map((b) => b.toString(16).padStart(2, "0")).join("");

const linkIn = (text: string) => {
	const match = /\/files\/([A-Za-z0-9_-]{22})\/(\S+)/.exec(text);
	if (!match) throw new Error(`no link in: ${text}`);
	return { id: match[1], name: decodeURIComponent(match[2]) };
};

it("uploads a file from the machine in parts and hands back a private link", async () => {
	const stub = env.AGENT.get(env.AGENT.idFromName("share-upload"));
	// Three parts: R2 takes parts of 5 MiB or more, except the last.
	const gif = new Uint8Array(11 * 1024 * 1024 + 7).map((_, i) => i % 251);
	const calls = await mac(stub, { "/Users/test/notes/clip one.gif": gif }, 5 * 1024 * 1024);
	const result = await share(stub, "~/notes/clip one.gif");
	expect(result.isError).toBeFalsy();
	expect(calls.find((call) => call.method === "uploadFile")?.args[0]).toBe("/Users/test/notes/clip one.gif");
	expect(result.text).toContain(`${BASE}/files/`);
	const { id, name } = linkIn(result.text);
	expect(name).toBe("clip one.gif");

	const response = await serveFile(new Request("https://x/"), env.FILES!, id, name, "private");
	expect(response.status).toBe(200);
	expect(response.headers.get("content-type")).toBe("image/gif");
	expect(response.headers.get("content-disposition")).toMatch(/^inline/);
	expect(await digest(await response.arrayBuffer())).toBe(await digest(gif));

	const ranged = await serveFile(new Request("https://x/", { headers: { range: "bytes=10-19" } }), env.FILES!, id, name, "private");
	expect(ranged.status).toBe(206);
	expect(ranged.headers.get("content-range")).toBe(`bytes 10-19/${gif.length}`);
	expect(new Uint8Array(await ranged.arrayBuffer())).toEqual(gif.slice(10, 20));
});

it("is public only while the user says so", async () => {
	const stub = env.AGENT.get(env.AGENT.idFromName("share-public"));
	await mac(stub, { "/Users/test/notes/report.html": new TextEncoder().encode("<script>alert(1)</script>") });
	const { id, name } = linkIn((await share(stub, "/Users/test/notes/report.html")).text);
	const publicPath = `https://pi-term.atik-aiub.workers.dev/s/${id}/${encodeURIComponent(name)}`;

	expect((await exports.default.fetch(publicPath)).status).toBe(404);
	const shared = (await (await shareRoute(new Request("https://x/", { method: "POST" }), env.FILES!, BASE, id)).json()) as { url: string };
	expect(shared.url).toBe(publicPath);
	const open = await exports.default.fetch(publicPath);
	expect(open.status).toBe(200);
	// Never rendered as a page on the app's origin.
	expect(open.headers.get("content-disposition")).toMatch(/^attachment/);
	expect(open.headers.get("content-security-policy")).toContain("sandbox");
	await open.arrayBuffer();
	expect(await (await shareRoute(new Request("https://x/"), env.FILES!, BASE, id)).json()).toEqual({ public: true, url: publicPath });

	await shareRoute(new Request("https://x/", { method: "DELETE" }), env.FILES!, BASE, id);
	expect((await exports.default.fetch(publicPath)).status).toBe(404);
});

it("keeps private links and share controls behind sign-in", async () => {
	const id = "A".repeat(22);
	expect((await exports.default.fetch(`https://x/files/${id}/a.gif`)).status).toBe(401);
	expect((await exports.default.fetch(`https://x/share/${id}`, { method: "POST" })).status).toBe(401);
	expect((await exports.default.fetch("https://x/runner/upload/nope?part=1", { method: "PUT", body: "x" })).status).toBe(404);
});

it("says why a file cannot be shared", async () => {
	const stub = env.AGENT.get(env.AGENT.idFromName("share-missing"));
	await mac(stub, {});
	const result = await share(stub, "/Users/test/notes/gone.pdf");
	expect(result.isError).toBe(true);
	expect(result.text).toContain("not found");
});

it("sizes parts for R2's limits", () => {
	expect(partSizeFor(1)).toBe(PART_BYTES);
	expect(partSizeFor(10_000 * PART_BYTES + 1)).toBeGreaterThan(PART_BYTES);
	expect(partSizeFor(2 ** 50)).toBeUndefined();
	expect(fileName("/Users/test/a\nb.txt")).toBe("a_b.txt");
});
