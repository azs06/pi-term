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
		if (frame.method === "renameFile") return files.set(second, files.get(first)!), files.delete(first), answer();
		if (frame.method === "remove") return files.delete(first), answer();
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
	const run = (...calls: ((heard: string[]) => [string, object])[]) => runAs(undefined, ...calls);
	/** The same, for a message sent under this requestId (one that isn't the user's). */
	const runAs = async (requestId: string | undefined, ...calls: ((heard: string[]) => [string, object])[]) => {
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
		if (requestId === undefined) {
			const submitted = await call(stub, `/submit?conversation=${conversationId}`, "POST", { text: "go" });
			await call(stub, `/wait?submission=${submitted.body.submissionId}`);
		} else
			await inside(stub, async (instance) => {
				const chat = await instance.harness.conversation(conversationId, BACKGROUND_CONTEXT);
				await (await chat.submit({ type: "input", content: "go", requestId }, BACKGROUND_CONTEXT)).wait(BACKGROUND_CONTEXT);
			});
		await inside(stub, (instance) => instance.harness.waitForIdle(BACKGROUND_CONTEXT));
		return heard;
	};
	const place = async () => (await call(stub, `/conversations/${conversationId}/machine`)).body.machine;
	const cards = async () => (await call(stub, "/approvals")).body.pending as unknown[];
	return { stub, conversationId, run, runAs, place, cards };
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

	it("tries a sandbox whose last start failed once more, in the next run, without a card", async () => {
		const { stub, run, cards } = await open();
		expect((await run(() => ["borrow_machine", { action: "use" }]))[0]).toContain("did not start");
		const box = machine("the box");
		const up = cloudUp(stub, box.onCall);
		const heard = await run(...build);
		await up;
		expect(heard[4]).toContain("built from source");
		expect(await cards()).toEqual([]);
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
		// Its pieces are no versions of anything.
		const kept = await runInDurableObject(env.WORKSPACE!.get(env.WORKSPACE!.idFromName(stub.name ?? "root")), (_object, state) => state.storage.sql.exec("SELECT path FROM versions WHERE path LIKE '%carry%' OR path LIKE '%/back/%'").toArray());
		expect(kept).toEqual([]);
		expect((await run(() => ["bash", { command: "diff -q big.txt back/big.txt && echo same" }]))[0]).toContain("same");
	});

	it("takes the user's machine back from a run that read others' words, and copies nothing either way", async () => {
		const { stub, run } = await open();
		const mac = machine("the mac");
		await fakeRunner(stub, { onCall: mac.onCall });
		let read = false;
		await inside(stub, (instance) => (instance.untrusted = async () => read));
		const heard = await run(() => ["write", { path: "secret", content: "s" }], () => ["borrow_machine", { action: "use" }], () => ((read = true), ["borrow_machine", { action: "return", files: ["/etc/hosts"] }]), () => ["bash", { command: "pwd" }], () => ["borrow_machine", { action: "use", machine: "mac", files: ["/home/pi/workspace/secret"] }]);
		expect(heard[2]).toContain("isn't yours any more");
		expect(heard[3]).toContain("/home/pi/workspace");
		expect(heard[3]).toContain("read what other people wrote");
		expect(heard[4]).toContain("not one of the user's own");
		expect([mac.files.size, mac.commands]).toEqual([0, []]);
	});

	it("never lends the user's machine to a run another agent, a schedule or a helper's report started", async () => {
		const { stub, runAs } = await open();
		const mac = machine("the mac");
		await fakeRunner(stub, { onCall: mac.onCall });
		for (const id of ["agent-msg:x1", "background-report:x2", "tick:x3", "event:x4"]) expect((await runAs(id, () => ["borrow_machine", { action: "use", machine: "mac" }]))[0], id).toContain("not one of the user's own");
		expect((await runAs("the-users-own", () => ["borrow_machine", { action: "use" }]))[0]).toContain("From your next call");
	});

	it("never lends the user's machine to an agent's run that read a connector", async () => {
		const { stub, conversationId, run } = await open();
		await fakeRunner(stub, { onCall: machine("the mac").onCall });
		const heard = await run(() => ["write", { path: "a", content: "a" }], () => ["borrow_machine", { action: "use" }]);
		expect(heard[1]).toContain("From your next call");
		// The model answers inside the object, so it can act on it.
		let agent: any;
		await inside(stub, (instance) => void (agent = instance));
		const after = await run(
			() => ["bash", { command: "true" }],
			() => (void agent.readIn(String(conversationId), []), ["bash", { command: "sleep 0.2" }]),
			() => ["borrow_machine", { action: "use", machine: "mac" }],
		);
		expect(after[2]).toContain("not one of the user's own");
		// The run after that is a new one.
		expect((await run(() => ["borrow_machine", { action: "use" }]))[0]).toContain("From your next call");
	});

	it("ends a loan that may not go on though a command the user approved is still running there", async () => {
		const { stub, conversationId, run } = await open();
		const mac = machine("the mac");
		await fakeRunner(stub, { onCall: mac.onCall });
		let agent: any;
		await inside(stub, (instance) => void (agent = instance));
		let read = false;
		await inside(stub, (instance) => (instance.untrusted = async () => read));
		const heard = await run(
			() => ["borrow_machine", { action: "use" }],
			() => {
				const pin = agent.ctx.storage.kv.get(`pinned-runner:${conversationId}`) ?? [...agent.ctx.storage.kv.list({ prefix: "pinned-runner" })].map(([, value]: any) => value).find((value: any) => value.borrowed);
				agent.approvedCalls.set(conversationId, new Map([["t", { runnerId: "mac", run: pin.run }]]));
				read = true;
				return ["read", { path: "/home/pi/workspace/none" }];
			},
			() => (agent.approvedCalls.delete(conversationId), ["bash", { command: "pwd" }]),
		);
		expect(heard[2]).toContain("/home/pi/workspace");
		expect(heard[1]).toContain("cloud workspace");
		expect(mac.commands).toEqual([]);
	});

	it("sends nothing to a machine it lost through an environment resolved before, nor copies from it once the chat is being moved", async () => {
		const { stub, conversationId, run } = await open();
		const mac = machine("the mac");
		let reached = 0;
		await fakeRunner(stub, { onCall: (frame, send) => (reached++, mac.onCall(frame, send)) });
		let agent: any;
		await inside(stub, (instance) => void (agent = instance));
		const pins = () => [...agent.ctx.storage.kv.list({ prefix: "pinned-runner" })].find(([, value]: any) => value.borrowed) as [string, any];
		let read = false;
		await inside(stub, (instance) => (instance.untrusted = async () => read));
		let first = 0;
		const heard = await run(
			() => ["borrow_machine", { action: "use" }],
			() => ["bash", { command: "one" }],
			() => {
				const [key, pin] = pins();
				agent.ctx.storage.kv.put(key, { ...pin, rechoose: true });
				read = true;
				first = reached;
				return ["borrow_machine", { action: "return", files: ["/etc/hosts"] }];
			},
		);
		expect(heard[2]).toContain("being moved");
		expect(reached).toBe(first);
		read = false;
		// The run's gate, as a tool that resolved the machine earlier still holds it.
		await run(
			() => ["borrow_machine", { action: "use" }],
			() => {
				const [key, pin] = pins();
				void (async () => {
					expect(await agent.loanOver(conversationId, pin)).toBeUndefined();
					read = true;
					expect(await agent.loanOver(conversationId, pin)).toContain("other people wrote");
					read = false;
					agent.ctx.storage.kv.put(key, { runnerId: "cloud.workspace", run: pin.run });
					expect(await agent.loanOver(conversationId, pin)).toContain("isn't yours");
					agent.checked = true;
				})();
				return ["bash", { command: "sleep 0.1" }];
			},
		);
		expect(await inside(stub, (instance) => instance.checked)).toBe(true);
	});

	it("stops a copy from the user's machine midway once the run reads others' words, and keeps the workspace's file", async () => {
		const { stub, run } = await open();
		const mac = machine("the mac");
		let read = false;
		let pieces = 0;
		await fakeRunner(stub, { onCall: (frame, send) => (frame.method === "readRange" && ++pieces === 1 && (read = true), mac.onCall(frame, send)) });
		await inside(stub, (instance) => (instance.untrusted = async () => read));
		mac.files.set("/tmp/big.txt", "x".repeat(5_000_000));
		const heard = await run(() => ["bash", { command: "echo mine > big.txt" }], () => ["borrow_machine", { action: "use" }], () => ["borrow_machine", { action: "return", files: ["/tmp/big.txt"] }], () => ["bash", { command: "cat big.txt" }]);
		expect(heard[2]).toContain("read what other people wrote");
		expect(heard[3]).toMatch(/^mine/);
		expect(pieces).toBe(1);
	});

	it("does nothing on a machine that was returned while a tool was finding it, and the next call is in the workspace", async () => {
		const { stub, run } = await open();
		const mac = machine("the mac");
		await fakeRunner(stub, { onCall: mac.onCall });
		let agent: any;
		await inside(stub, (instance) => void (agent = instance));
		const heard = await run(
			() => ["borrow_machine", { action: "use" }],
			() => ["borrow_machine", { action: "return" }],
			() => {
				const machineFor = agent.machineFor;
				agent.machineFor = async () => ((agent.machineFor = machineFor), "mac");
				return ["bash", { command: "pwd" }];
			},
			() => ["bash", { command: "pwd" }],
		);
		expect(heard[2]).toContain("Call it again");
		expect(heard[3]).toContain("/home/pi/workspace");
		expect(heard.slice(2).join()).not.toContain("Ran on the user's computer");
		expect(mac.commands).toEqual([]);
	});

	it("ends a loan when its machine is Restricted or another is paired under its name", async () => {
		for (const change of ["caps", "stamp"] as const) {
			const { stub, run } = await open();
			const mac = machine("the mac");
			await fakeRunner(stub, { onCall: mac.onCall });
			let agent: any;
			await inside(stub, (instance) => void (agent = instance));
			const heard = await run(
				() => ["borrow_machine", { action: "use" }],
				() => ["bash", { command: "one" }],
				() => ((agent.tokens[change] = () => (change === "caps" ? { github: false } : 1)), ["read", { path: "/home/pi/workspace/none" }]),
				() => ["bash", { command: "pwd" }],
			);
			expect(heard[3], change).toContain("/home/pi/workspace");
			expect(mac.commands, change).toEqual(["one"]);
		}
	});

	it("keeps the workspace's file when the machine's can't be brought back whole, and never writes through a link", async () => {
		const { stub, run } = await open();
		const mac = machine("the mac");
		let broken = true;
		await fakeRunner(stub, {
			onCall: (frame, send) => (broken && frame.method === "readRange" && Number(frame.args[1]) > 0 ? send({ type: "result", id: frame.id, ok: false, error: { kind: "file", code: "unknown", message: "gone" } } as never) : mac.onCall(frame, send)),
		});
		mac.files.set("/tmp/big.txt", "x".repeat(3_000_000));
		const heard = await run(
			() => ["bash", { command: "echo mine > big.txt; mkdir links; echo kept > target; ln -s ../target links/big.txt; ln -s links dir" }],
			() => ["borrow_machine", { action: "use" }],
			() => ["borrow_machine", { action: "return", files: ["/tmp/big.txt"] }],
			() => ((broken = false), ["borrow_machine", { action: "return", files: ["/tmp/big.txt"], to: "~/workspace/links" }]),
			() => ["borrow_machine", { action: "return", files: ["/tmp/big.txt"], to: "~/workspace/dir" }],
			() => ["borrow_machine", { action: "return" }],
			() => ["bash", { command: "cat big.txt target; ls -a . links" }],
		);
		expect(heard[2]).toContain("gone");
		expect(heard[3]).toContain("is a link there");
		expect(heard[4]).toContain("in, a link");
		expect(heard[6]).toMatch(/^mine\nkept\n/);
		expect(heard[6]).not.toContain(".carry-");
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
