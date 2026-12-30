import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { beforeEach, describe, expect, it } from "vitest";
import { setAgentDepsFactory } from "../src/agent-do.ts";
import type { CallFrame, FromRunner } from "../src/runner/protocol.ts";
import { fakeRunner } from "./helpers.ts";

/** borrow_machine: a chat of the cloud workspace does part of a run on a machine, and is in the workspace again after. */
const faux = fauxProvider({ provider: "faux", models: [{ id: "chat" }] });
const cheap = fauxProvider({ provider: "cheap", models: [{ id: "small" }] });
/** The tokens the cloud machine was started with, and whether it can. */
let starts: string[] = [];
let capacity = false;

beforeEach(() => {
	faux.setResponses([]);
	cheap.setResponses(Array.from({ length: 12 }, () => fauxAssistantMessage("A title")));
	starts = [];
	capacity = false;
	setAgentDepsFactory(() => {
		const models = createModels();
		models.setProvider(faux.provider);
		models.setProvider(cheap.provider);
		return { models, model: { provider: "faux", modelId: "chat" }, jobModel: { provider: "cheap", modelId: "small" }, cloud: {
				start: async ({ token }) => {
					if (!capacity) throw new Error("no capacity");
					starts.push(token);
				},
				touch: async () => {},
			} };
	});
});

const inside = runInDurableObject as unknown as <T>(stub: DurableObjectStub, fn: (instance: any, state: DurableObjectState) => T | Promise<T>) => Promise<T>;
async function call(stub: DurableObjectStub, path: string, method = "GET", body?: unknown) {
	const response = await stub.fetch(`https://agent${path}`, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
	return { status: response.status, body: (await response.json()) as any };
}

/** A machine with files of its own: `make` writes out.txt in the folder it is run in, and any command says where it ran. */
function machine(name: string) {
	const files = new Map<string, string>();
	const commands: string[] = [];
	const onCall = (frame: CallFrame, send: (frame: FromRunner) => void) => {
		const answer = (value?: unknown) => send({ type: "result", id: frame.id, ok: true, value } as FromRunner);
		const [first, second] = frame.args as any[];
		const missing = () => send({ type: "result", id: frame.id, ok: false, error: { kind: "file", code: "not_found", message: `${first} is not there` } } as never);
		const infoOf = (path: string) => ({ name: path.split("/").at(-1), path, kind: files.has(path) ? "file" : "directory", size: files.get(path)?.length ?? 0, mtimeMs: 1 });
		if (frame.method === "exec") {
			commands.push(first);
			const made = /cd (\S+) && make/.exec(first);
			if (made) files.set(`${made[1]}/out.txt`, `built from ${files.get(`${made[1]}/src.txt`)}`);
			send({ type: "output", id: frame.id, text: `ran on ${name}`, stream: "stdout" } as never);
			return answer({ exitCode: 0 });
		}
		if (frame.method === "absolutePath") return answer(first);
		if (frame.method === "createDir") return answer();
		if (frame.method === "writeFile") return files.set(first, typeof second === "string" ? second : atob(second.$bytes)), answer();
		if (frame.method === "fileInfo") return files.has(first) || [...files.keys()].some((path) => path.startsWith(`${first}/`)) ? answer(infoOf(first)) : missing();
		if (frame.method === "listDir") return answer([...new Set([...files.keys()].filter((path) => path.startsWith(`${first}/`)).map((path) => `${first}/${path.slice(first.length + 1).split("/")[0]}`))].map(infoOf));
		if (frame.method === "appendFile") return files.set(first, files.get(first)! + atob(second.$bytes)), answer();
		if (frame.method === "readRange") return files.has(first) ? answer({ $bytes: btoa(files.get(first)!.slice(second, second + (frame.args as any[])[2])) }) : missing();
		return answer({ exitCode: 0 });
	};
	return { files, commands, onCall };
}

async function open() {
	const stub = env.AGENT.get(env.AGENT.idFromName(`borrow-${crypto.randomUUID()}`));
	const made = await call(stub, "/agents", "POST", { name: "Writer", purpose: "Write", model: { provider: "faux", modelId: "chat" }, extensions: ["coding-tools"], place: "cloud" });
	const { conversationId } = made.body as { conversationId: number };
	/** One run of these calls (each made from what was heard before); what each answered. */
	const run = async (...calls: ((heard: string[]) => [string, object])[]) => {
		const heard: string[] = [];
		const last = (context: any) => (context.messages.findLast(({ role }: { role: string }) => role === "toolResult").content as { text?: string }[]).map(({ text }) => text ?? "").join("");
		faux.setResponses([
			...calls.map((next, i) => async (context: unknown) => {
				if (i > 0) heard.push(last(context));
				const [name, args] = next(heard);
				return fauxAssistantMessage([fauxToolCall(name, args as Parameters<typeof fauxToolCall>[1])], { stopReason: "toolUse" });
			}),
			async (context: unknown) => {
				heard.push(last(context));
				return fauxAssistantMessage("Done.");
			},
		]);
		const submitted = await call(stub, `/submit?conversation=${conversationId}`, "POST", { text: "go" });
		await call(stub, `/wait?submission=${submitted.body.submissionId}`);
		await inside(stub, (instance) => instance.harness.waitForIdle(BACKGROUND_CONTEXT));
		return heard;
	};
	const place = async () => (await call(stub, `/conversations/${conversationId}/machine`)).body.machine;
	const cards = async () => (await call(stub, "/approvals")).body.pending as unknown[];
	return { stub, conversationId, run, place, cards };
}
/** The cloud machine comes up once it is started. */
async function cloudUp(stub: DurableObjectStub, onCall: ReturnType<typeof machine>["onCall"]) {
	capacity = true;
	for (let i = 0; i < 500 && starts.length === 0; i++) await new Promise((resolve) => setTimeout(resolve, 10));
	await fakeRunner(stub, { runnerId: "cloud", token: starts[0], onCall });
}
const folderIn = (text: string | undefined) => /\/tmp\/pi-borrow-[0-9a-f]+/.exec(text ?? "")![0];
const build = [
	() => ["write", { path: "job/src.txt", content: "source" }],
	() => ["borrow_machine", { action: "use", files: ["job"] }],
	(heard: string[]) => ["bash", { command: `cd ${folderIn(heard[1])}/job && make` }],
	(heard: string[]) => ["borrow_machine", { action: "return", files: [`${folderIn(heard[1])}/job/out.txt`], to: "~/workspace/results" }],
	() => ["bash", { command: "cat results/out.txt; pwd" }],
] as ((heard: string[]) => [string, object])[];

describe("borrowing a machine", () => {
	it("takes the user's awake machine for a step, with its files, asks nothing, and is back in the workspace", async () => {
		const { stub, run, place, cards } = await open();
		const mac = machine("the mac");
		await fakeRunner(stub, { onCall: mac.onCall });
		const heard = await run(...build);
		expect(heard[2]).toContain("ran on the mac");
		expect(heard[3]).toContain("/home/pi/workspace/results/out.txt");
		expect(heard[4]).toContain("built from source/home/pi/workspace");
		// Its later calls are the workspace's, and say so.
		expect(heard[2]).toContain("Ran on the user's computer");
		expect(heard[4]).toContain("Ran on the cloud workspace");
		expect((await run(() => ["bash", { command: "pwd" }]))[0]).not.toContain("not on");
		expect(await cards()).toEqual([]);
		expect(await place()).toMatchObject({ machine: "cloud.workspace" });
	});

	it("starts the cloud machine when none of the user's is awake", async () => {
		const { stub, run, place, cards } = await open();
		const box = machine("the box");
		const up = cloudUp(stub, box.onCall);
		const heard = await run(...build);
		await up;
		expect(heard[1]).toContain("the cloud machine");
		expect(heard[2]).toContain("ran on the box");
		expect(heard[4]).toContain("built from source");
		expect(await cards()).toEqual([]);
		expect(await place()).toMatchObject({ machine: "cloud.workspace" });
	});

	it("carries a big file in pieces, whole", async () => {
		const { stub, run } = await open();
		const mac = machine("the mac");
		const sizes: number[] = [];
		await fakeRunner(stub, { onCall: (frame, send) => (sizes.push(JSON.stringify(frame).length), mac.onCall(frame, send)) });
		await run(
			() => ["bash", { command: "yes 0123456789abcde | head -c 5000000 > big.txt" }],
			() => ["borrow_machine", { action: "use", files: ["big.txt"] }],
			() => ["borrow_machine", { action: "return", files: [[...mac.files.keys()][0]!], to: "~/workspace/back" }],
		);
		expect([...mac.files.values()].map(({ length }) => length)).toEqual([5_000_000]);
		expect(Math.max(...sizes)).toBeLessThan(3_000_000);
		expect((await run(() => ["bash", { command: "diff -q big.txt back/big.txt && echo same" }]))[0]).toContain("same");
	});

	it("copies nothing more to the user's machine once the run has read others' words", async () => {
		const { stub, run } = await open();
		const mac = machine("the mac");
		await fakeRunner(stub, { onCall: mac.onCall });
		let read = false;
		await inside(stub, (instance) => (instance.untrusted = async () => read));
		const heard = await run(() => ["write", { path: "secret", content: "s" }], () => ["borrow_machine", { action: "use" }], () => ((read = true), ["borrow_machine", { action: "use", files: ["/home/pi/workspace/secret"] }]));
		expect(heard[2]).toContain("nothing more is copied there");
		expect(mac.files.size).toBe(0);
	});

	it("ends with the run: the next one is in the workspace, though nothing was returned", async () => {
		const { stub, run } = await open();
		const mac = machine("the mac");
		await fakeRunner(stub, { onCall: mac.onCall });
		await run(() => ["borrow_machine", { action: "use" }], () => ["bash", { command: "hostname" }]);
		const before = mac.commands.length;
		expect((await run(() => ["bash", { command: "pwd" }]))[0]).toContain("/home/pi/workspace");
		expect(mac.commands.length).toBe(before);
	});

	it("gives a run that read others' words the cloud machine only, never the user's own", async () => {
		const { stub, run } = await open();
		const [mac, box] = [machine("the mac"), machine("the box")];
		await fakeRunner(stub, { onCall: mac.onCall });
		const up = cloudUp(stub, box.onCall);
		await inside(stub, (instance) => (instance.untrusted = async () => true));
		const heard = await run(() => ["borrow_machine", { action: "use", machine: "mac" }], () => ["borrow_machine", { action: "use" }], () => ["bash", { command: "hostname" }]);
		await up;
		expect(heard[0]).toContain("not one of the user's own");
		expect(heard[2]).toContain("ran on the box");
		expect(mac.commands).toEqual([]);
	});

	it("changes nothing when the machine can't start or a file can't be copied", async () => {
		const { stub, run } = await open();
		const failed = await run(() => ["borrow_machine", { action: "use" }], () => ["bash", { command: "pwd" }]);
		expect(failed[0]).toContain("did not start");
		expect(failed[1]).toContain("/home/pi/workspace");
		const mac = machine("the mac");
		await fakeRunner(stub, { onCall: mac.onCall });
		const missing = await run(() => ["borrow_machine", { action: "use", files: ["nope"] }], () => ["bash", { command: "pwd" }], () => ["borrow_machine", { action: "return" }]);
		expect(missing[0]).toContain("could not be copied");
		expect(missing[1]).toContain("/home/pi/workspace");
		expect(missing[2]).toContain("already");
		expect(mac.files.size).toBe(0);
	});

	it("keeps the machine when what it made can't be brought back, and leaves it when it goes offline", async () => {
		const { stub, run } = await open();
		const mac = machine("the mac");
		let lid = () => {};
		const runner = await fakeRunner(stub, { onCall: (frame, send) => (frame.args[0] === "close the lid" ? lid() : mac.onCall(frame, send)) });
		const kept = await run(() => ["borrow_machine", { action: "use" }], () => ["borrow_machine", { action: "return", files: ["/tmp/none"] }], () => ["bash", { command: "hostname" }]);
		expect(kept[1]).toContain("you still have");
		expect(kept[2]).toContain("ran on the mac");
		lid = () => runner.socket.close(1001, "lid closed");
		const gone = await run(() => ["borrow_machine", { action: "use" }], () => ["bash", { command: "close the lid" }], () => ["bash", { command: "pwd" }]);
		expect(gone.join("\n")).toContain("which you borrowed, went offline");
		expect(gone[2]).toContain("/home/pi/workspace");
	});
});
