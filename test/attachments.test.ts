import { env } from "cloudflare:workers";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { beforeEach, expect, it } from "vitest";
import { setAgentDepsFactory } from "../src/agent-do.ts";
import { receiveAttachment, serveAttachmentDownload } from "../src/attachments.ts";
import type { CallFrame, FromRunner, RunnerHello } from "../src/runner/protocol.ts";
import { openRunnerSocket, waitForRunner } from "./helpers.ts";

const bucket = () => env.FILES!;

it("stores an upload under a new id and serves a download once per token", async () => {
	const response = await receiveAttachment(new Request("https://w/files/upload?name=report.pdf", { method: "POST", body: "PDF!", headers: { "content-length": "4" } }), bucket());
	const { id, name, size } = (await response.json()) as { id: string; name: string; size: number };
	expect([name, size]).toEqual(["report.pdf", 4]);
	expect((await bucket().get(`attachments/${id}/report.pdf`))?.size).toBe(4);
	await bucket().put("attachment-tokens/" + "t".repeat(43), JSON.stringify({ key: `attachments/${id}/report.pdf`, expires: Date.now() + 60_000 }));
	const first = await serveAttachmentDownload(bucket(), "t".repeat(43));
	expect(await first.text()).toBe("PDF!");
	expect((await serveAttachmentDownload(bucket(), "t".repeat(43))).status).toBe(404);
	expect((await receiveAttachment(new Request("https://w/files/upload?name=x", { method: "POST", body: "", headers: { "content-length": "0" } }), bucket())).status).toBe(411);
});

const HELLO: RunnerHello = { type: "hello", runnerId: "mac", hostname: "attach-mac", platform: "darwin", home: "/Users/test", version: "test" };
const main = fauxProvider({ provider: "faux", models: [{ id: "tools" }] });

beforeEach(() => {
	setAgentDepsFactory(() => {
		const models = createModels();
		models.setProvider(main.provider);
		return { models, model: { provider: "faux", modelId: "tools" } };
	});
});

it("saves an attachment onto the run's machine from a one-time URL", async () => {
	await bucket().put("attachments/AAAAAAAAAAAAAAAAAAAAAA/notes.txt", "hello");
	const commands: string[] = [];
	const stub = env.AGENT.get(env.AGENT.idFromName("attach"));
	const socket = await openRunnerSocket(stub, "mac");
	const send = (frame: FromRunner) => socket.send(JSON.stringify(frame));
	socket.addEventListener("message", (event) => {
		const call = JSON.parse(event.data as string) as CallFrame;
		if (call.type !== "call") return;
		if (call.method === "exec") {
			commands.push(call.args[0] as string);
			return send({ type: "result", id: call.id, ok: true, value: { exitCode: 0 } });
		}
		send({ type: "result", id: call.id, thrown: `unexpected ${call.method}` });
	});
	send(HELLO);
	await waitForRunner(stub, HELLO.hostname);

	let result = "";
	main.setResponses([
		fauxAssistantMessage([fauxToolCall("attachment", { id: "AAAAAAAAAAAAAAAAAAAAAA", save_to: "~/notes/attachments/notes.txt" })], { stopReason: "toolUse" }),
		(context) => {
			const last = (context.messages as { role: string; content: { text?: string }[] }[]).findLast((m) => m.role === "toolResult");
			result = last?.content.map((c) => c.text ?? "").join("") ?? "";
			return fauxAssistantMessage("saved");
		},
	]);
	const { submissionId } = (await (await stub.fetch("https://agent/submit", { method: "POST", body: JSON.stringify({ text: "save it" }) })).json()) as { submissionId: number };
	await stub.fetch(`https://agent/wait?submission=${submissionId}`);
	expect(result).toContain("Saved notes.txt (5 bytes) to /Users/test/notes/attachments/notes.txt");
	expect(commands.find((c) => c.includes("curl"))).toMatch(/^mkdir -p '\/Users\/test\/notes\/attachments' && curl -fsS 'https:\/\/[^']+\/runner\/attachment\/[A-Za-z0-9_-]{43}' -o '\/Users\/test\/notes\/attachments\/notes.txt'$/);
	expect((await bucket().list({ prefix: "attachment-tokens/" })).objects).toEqual([]);
});

it("prunes attachments older than 30 days and stale tokens, keeping the rest", async () => {
	const { pruneAttachments, ATTACHMENT_MAX_AGE_MS } = await import("../src/attachments.ts");
	await bucket().put("attachments/BBBBBBBBBBBBBBBBBBBBBB/keep.txt", "k");
	const later = Date.now() + ATTACHMENT_MAX_AGE_MS + 60_000;
	const before = (await bucket().list({ prefix: "attachments/" })).objects.length;
	expect(await pruneAttachments(bucket(), Date.now())).toBe(0);
	expect(await pruneAttachments(bucket(), later)).toBeGreaterThanOrEqual(before);
	expect((await bucket().list({ prefix: "attachments/" })).objects).toEqual([]);
});
