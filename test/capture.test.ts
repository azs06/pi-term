import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { beforeEach, describe, expect, it } from "vitest";
import { setAgentDepsFactory } from "../src/agent-do.ts";
import { CAPTURE_KIND, inboxLine } from "../src/capture.ts";
import { entryToMessages } from "../src/memory/log.ts";
import type { CallFrame, FromRunner, RunnerHello } from "../src/runner/protocol.ts";
import { openRunnerSocket, waitForRunner } from "./helpers.ts";

const HELLO: RunnerHello = { type: "hello", runnerId: "mac", hostname: "capture-mac", platform: "darwin", home: "/Users/test", version: "test" };

it("writes one inbox line per capture, later lines indented", () => {
	const at = Date.UTC(2026, 9, 10, 3, 15);
	expect(inboxLine("Buy milk", at, "Asia/Dhaka")).toBe("- 2026-10-10 09:15 Buy milk\n");
	expect(inboxLine("Idea:\nship push\nthen reminders\n", at, "UTC")).toBe("- 2026-10-10 03:15 Idea:\n  ship push\n  then reminders\n");
	const entry = { kind: CAPTURE_KIND, data: { captureId: "c", text: "Buy milk", at } } as never;
	expect(entryToMessages(entry)).toEqual([{ kind: "user", text: "(quick note the user saved to workspace/inbox.md; not a request) Buy milk" }]);
});

describe("quick capture", () => {
	const main = fauxProvider({ provider: "faux", models: [{ id: "tools" }] });
	let appended: { path: string; content: string }[];

	beforeEach(() => {
		appended = [];
		setAgentDepsFactory(() => {
			const models = createModels();
			models.setProvider(main.provider);
			return { models, model: { provider: "faux", modelId: "tools" } };
		});
	});

	const agent = (name: string) => env.AGENT.get(env.AGENT.idFromName(name));
	const capture = async (stub: DurableObjectStub, text: string, requestId?: string) =>
		(await (await stub.fetch("https://agent/capture", { method: "POST", body: JSON.stringify({ text, requestId }) })).json()) as any;
	const queued = async (stub: DurableObjectStub) => ((await (await stub.fetch("https://agent/capture")).json()) as any).queued as unknown[];

	async function connectMac(stub: DurableObjectStub, hello: RunnerHello = HELLO) {
		const socket = await openRunnerSocket(stub, "mac");
		const send = (frame: FromRunner) => socket.send(JSON.stringify(frame));
		socket.addEventListener("message", (event) => {
			const frame = JSON.parse(event.data as string) as CallFrame;
			if (frame.type !== "call") return;
			if (frame.method !== "appendFile") return send({ type: "result", id: frame.id, thrown: `unexpected ${frame.method}` });
			appended.push({ path: frame.args[0] as string, content: frame.args[1] as string });
			send({ type: "result", id: frame.id, ok: true, value: undefined });
		});
		send(hello);
		await waitForRunner(stub, hello.hostname);
		return socket;
	}

	it("puts a capture in the chat at once and writes it to the inbox when the Mac connects, once", async () => {
		const stub = agent("capture-queue");
		expect(await capture(stub, "Buy milk", "c1")).toEqual({ id: "c1", written: false });
		expect(await capture(stub, "Buy milk", "c1")).toEqual({ id: "c1", written: false });
		expect(await queued(stub)).toHaveLength(1);

		const run = runInDurableObject as unknown as (stub: DurableObjectStub, fn: (instance: any) => Promise<string>) => Promise<string>;
		const notes = JSON.parse(
			await run(stub, async (instance) => {
				const page = await instance.root.entries({}, 500, undefined, BACKGROUND_CONTEXT);
				return JSON.stringify(page.items.filter((entry: any) => entry.kind === CAPTURE_KIND).map((entry: any) => entry.data.text));
			}),
		);
		expect(notes).toEqual(["Buy milk"]);

		await connectMac(stub);
		// The fake Mac records the append when the call arrives, before the agent has its answer and empties the queue.
		for (let i = 0; i < 250 && (appended.length === 0 || (await queued(stub)).length > 0); i++) await new Promise((resolve) => setTimeout(resolve, 20));
		expect(appended).toHaveLength(1);
		expect(appended[0].path).toBe("/Users/test/workspace/inbox.md");
		expect(appended[0].content).toMatch(/^- \d{4}-\d{2}-\d{2} \d{2}:\d{2} Buy milk\n$/);
		expect(await queued(stub)).toEqual([]);

		// With the Mac connected, a capture is written straight away; a retry of a written one is not written again.
		expect(await capture(stub, "Call Sam", "c2")).toEqual({ id: "c2", written: true });
		expect(await capture(stub, "Buy milk", "c1")).toEqual({ id: "c1", written: true });
		expect(appended.map((a) => a.content.split(" ").slice(3).join(" "))).toEqual(["Buy milk\n", "Call Sam\n"]);
	});

	it("writes to the folder the Mac says it syncs", async () => {
		const stub = agent("capture-elsewhere");
		await capture(stub, "Water plants", "c3");
		await connectMac(stub, { ...HELLO, hostname: "capture-mac-2", workspace: "/Users/test/notes" });
		for (let i = 0; i < 250 && appended.length === 0; i++) await new Promise((resolve) => setTimeout(resolve, 20));
		expect(appended.at(-1)?.path).toBe("/Users/test/notes/inbox.md");
	});

	it("refuses an empty capture", async () => {
		const response = await agent("capture-empty").fetch("https://agent/capture", { method: "POST", body: JSON.stringify({ text: "  " }) });
		expect(response.status).toBe(400);
	});
});
