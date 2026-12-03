import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cloudTiming, fallbackTiming, setAgentDepsFactory } from "../src/agent-do.ts";
import { approvalTiming } from "../src/approvals/approvals.ts";
import type { CallFrame, RunnerHello } from "../src/runner/protocol.ts";
import { hello, mintRunnerToken, openRunnerSocket, waitForRunner, waitForRunnerGone } from "./helpers.ts";

/*
 * Per-chat machines (docs/multi-device.md, PR 2): a chat's pin, the fallback card while its machine sleeps, use_machine,
 * and everything that has to follow the chat to the machine it is on.
 */

const faux = fauxProvider({ provider: "faux", models: [{ id: "tools" }] });
let starts: { token: string; home: string }[];

beforeEach(() => {
	starts = [];
	cloudTiming.startMs = 5_000;
	fallbackTiming.cardMs = 2 * 60_000;
	approvalTiming.waitMs = 30 * 60_000;
	setAgentDepsFactory(() => {
		const models = createModels();
		models.setProvider(faux.provider);
		return {
			models,
			model: { provider: "faux", modelId: "tools" },
			memory: { settleMs: 0 },
			cloud: { start: async (options) => void starts.push(options), touch: async () => {} },
		};
	});
});

afterEach(() => {
	fallbackTiming.cardMs = 2 * 60_000;
	approvalTiming.waitMs = 30 * 60_000;
});

type Message = { role: string; content: unknown; isError?: boolean };
/** A message's words, as the model read them. */
const text = (message: Message | undefined) => {
	const content = message?.content ?? "";
	return Array.isArray(content) ? content.map((part: { text?: string }) => part.text ?? "").join("") : String(content);
};
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const agent = (name: string) => env.AGENT.get(env.AGENT.idFromName(name));

/** Run code inside the object; typed loosely, since the object's own types are too deep for inference here. */
function inside<R>(stub: DurableObjectStub, fn: (instance: any, state: DurableObjectState) => R | Promise<R>): Promise<R> {
	const run = runInDurableObject as unknown as (stub: DurableObjectStub, fn: (instance: any, state: DurableObjectState) => unknown) => Promise<unknown>;
	return run(stub, fn) as Promise<R>;
}
const kvGet = (stub: DurableObjectStub, key: string) => inside(stub, (_instance, state) => state.storage.kv.get(key));
const kvPut = (stub: DurableObjectStub, key: string, value: unknown) => inside(stub, (_instance, state) => state.storage.kv.put(key, value));

/**
 * A fake machine: answers checks, answers each call with "on <id>" (exit 0), and fails the cloud machine's own
 * housekeeping (saving ~/cloud), as cloud.test.ts's does. `calls`: the agent's calls, in order. `sleepAt`: the machine
 * goes to sleep (its socket closes, unanswered) when that command of the agent's arrives.
 */
async function machine(stub: DurableObjectStub, runnerId: string, extra: Partial<RunnerHello> = {}, token?: string, sleepAt?: number) {
	const socket = await openRunnerSocket(stub, runnerId, token);
	const calls: CallFrame[] = [];
	const send = socket.send.bind(socket);
	socket.send = (data: string) => (socket.readyState === WebSocket.OPEN ? send(data) : undefined);
	socket.addEventListener("message", (event) => {
		if (event.data === "pong") return;
		const frame = JSON.parse(event.data as string);
		if (frame.type === "check") return socket.send(JSON.stringify({ type: "result", id: frame.id, ok: true, value: null }));
		if (frame.type !== "call") return;
		const args = JSON.stringify(frame.args);
		if (/\.pi-term-|\.tmp-repos|find \/tmp\/|remote get-url/.test(args) && !args.includes("curl -fsS")) {
			return socket.send(JSON.stringify({ type: "result", id: frame.id, ok: false, error: { message: "not in this test" } }));
		}
		calls.push(frame);
		if (sleepAt !== undefined && calls.filter((call) => call.method === "exec").length === sleepAt) return socket.close(1001, "lid closed");
		socket.send(JSON.stringify({ type: "output", id: frame.id, text: `on ${runnerId}\n` }));
		socket.send(JSON.stringify({ type: "result", id: frame.id, ok: true, value: { exitCode: 0 } }));
	});
	const greeting = hello(runnerId, extra);
	socket.send(JSON.stringify(greeting));
	await waitForRunner(stub, greeting.hostname);
	const commands = () => calls.filter((call) => call.method === "exec").map((call) => String(call.args[0]));
	return { socket, calls, commands, hostname: greeting.hostname };
}

/** A machine that went to sleep: paired and seen, not connected. */
async function asleep(stub: DurableObjectStub, runnerId: string, extra: Partial<RunnerHello> = {}) {
	const m = await machine(stub, runnerId, extra);
	m.socket.close(1001, "lid closed");
	await waitForRunnerGone(stub, m.hostname);
}

/** The cloud machine the fake start was asked for, once a run reaches its first tool call. */
async function cloudStarted(stub: DurableObjectStub) {
	for (let i = 0; i < 500 && starts.length === 0; i++) await sleep(10);
	if (starts.length === 0) throw new Error("the cloud machine was never started");
	return machine(stub, "cloud", { platform: "linux", home: starts[0]!.home, hostname: "cloud" }, starts[0]!.token);
}

/** Each step a tool call in its own reply, then an answer; returns the tool results the model saw. */
function script(steps: { name: string; args: Record<string, string> }[]) {
	const results: Message[] = [];
	faux.setResponses([
		...steps.map((step, i) => (context: { messages: unknown[] }) => {
			const last = (context.messages as Message[]).findLast((m) => m.role === "toolResult");
			if (i > 0 && last) results.push(last);
			return fauxAssistantMessage([fauxToolCall(step.name, step.args)], { stopReason: "toolUse" });
		}),
		(context: { messages: unknown[] }) => {
			const last = (context.messages as Message[]).findLast((m) => m.role === "toolResult");
			if (last) results.push(last);
			return fauxAssistantMessage("done");
		},
	]);
	return results;
}
const bash = (command: string) => ({ name: "bash", args: { command } });
const useMachine = (machine: string) => ({ name: "use_machine", args: { machine } });

async function submit(stub: DurableObjectStub, text: string, conversation?: number) {
	const response = await stub.fetch(`https://agent/submit${conversation === undefined ? "" : `?conversation=${conversation}`}`, { method: "POST", body: JSON.stringify({ text }) });
	return ((await response.json()) as { submissionId: number }).submissionId;
}
async function wait(stub: DurableObjectStub, submissionId: number) {
	return (await (await stub.fetch(`https://agent/wait?submission=${submissionId}`)).json()) as { status: string };
}

type Card = { id: string; what?: string; detail?: string; runnerId?: string; parkedAt?: number; untrusted?: true; conversationId: string };
const pending = async (stub: DurableObjectStub) => ((await (await stub.fetch("https://agent/approvals")).json()) as { pending: Card[] }).pending;
async function cardFor(stub: DurableObjectStub, match: (card: Card) => boolean): Promise<Card> {
	for (let i = 0; i < 500; i++) {
		const found = (await pending(stub)).find(match);
		if (found !== undefined) return found;
		await sleep(10);
	}
	throw new Error("no such card was asked");
}
const answer = (stub: DurableObjectStub, id: string, approve: boolean) => stub.fetch(`https://agent/approvals/${encodeURIComponent(id)}`, { method: "POST", body: JSON.stringify({ approve }) });
/** The agent's own move asks the user first: says yes to that card once it is asked. */
const approveMove = async (stub: DurableObjectStub) => {
	const card = await cardFor(stub, (c) => c.id.startsWith("machine-move:"));
	await answer(stub, card.id, true);
	return card;
};
const machineOf = (stub: DurableObjectStub, conversation = 1) => inside<string>(stub, (instance) => instance.machineOf(conversation));
/** Every approval record kept, answered or not, by id. */
const approvalIds = (stub: DurableObjectStub) => inside<string[]>(stub, (_instance, state) => [...state.storage.kv.list({ prefix: "approval:" })].map(([key]) => key.slice("approval:".length)));
const stop = (stub: DurableObjectStub, conversation = 1) => inside(stub, async (instance) => (await instance.harness.conversation(conversation, BACKGROUND_CONTEXT)).abort(BACKGROUND_CONTEXT));
const pinOf = (stub: DurableObjectStub, conversation = 1) => inside<{ runnerId: string } | undefined>(stub, (_instance, state) => state.storage.kv.get(conversation === 1 ? "pinned-runner" : `pinned-runner:${conversation}`));

describe("the fallback card", () => {
	it("asks to use another awake machine while the chat's own sleeps; Approve runs there, and the chat stays there once its machine wakes", async () => {
		const stub = agent("pin-fallback-approve");
		const before = await machine(stub, "mac");
		script([bash("git pull")]);
		expect((await wait(stub, await submit(stub, "pull"))).status).toBe("done");
		expect(before.commands()).toEqual(["git pull"]);
		before.socket.close(1001, "lid closed");
		await waitForRunnerGone(stub, before.hostname);
		const work = await machine(stub, "work", { home: "/home/me", platform: "linux", os: "linux" });
		const results = script([bash("make"), bash("make test")]);
		const run = submit(stub, "build it");
		const card = await cardFor(stub, (c) => c.id.startsWith("machine-fallback:"));
		expect(card.what).toBe("Use work-host?");
		expect(card.detail).toContain("is asleep or offline");
		expect(card.detail).toContain("If you don't answer within 2 minutes, the chat uses the cloud machine.");
		// While the card waits, the chat counts as going where the card says.
		expect(await machineOf(stub)).toBe("work");
		expect(await kvGet(stub, "machine-pref")).toMatchObject({ kind: "pending", machine: "work", from: "mac", card: card.id });
		await answer(stub, card.id, true);
		expect((await wait(stub, await run)).status).toBe("done");
		expect(work.commands()).toEqual(["make", "make test"]);
		// Its commands start in the machine's own folder, not the Mac's home the run guessed before it was chosen.
		expect(work.calls.map((call) => call.cwd)).toEqual(["/home/me", "/home/me"]);
		expect(text(results[0])).toContain('This chat\'s tools now run on the user\'s machine "work-host", not the user\'s machine "mac-host"');
		expect(text(results[0])).toContain("Commands start in /home/me here.");
		expect(text(results[0])).toContain('Ran on the user\'s machine "work-host".');
		expect(starts).toEqual([]);
		expect(await kvGet(stub, "machine-pref")).toMatchObject({ kind: "fallback", machine: "work", from: "mac" });

		// The Mac wakes: the chat stays on the work machine, and the agent hears so once, with how to go back.
		const mac = await machine(stub, "mac");
		const next = script([bash("git status")]);
		expect((await wait(stub, await submit(stub, "and now?"))).status).toBe("done");
		expect(mac.commands()).toEqual([]);
		expect(work.commands()).toContain("git status");
		expect(text(next[0])).toContain('is online again, but this chat stays on the user\'s machine "work-host"');
		expect(text(next[0])).toContain('call use_machine with "primary" (it asks the user; from the next run)');

		// Moving back to the primary asks the user too (the agent never moves a chat by itself), and takes effect from the next run.
		const moved = script([bash("pwd"), useMachine("primary"), bash("git log")]);
		const back = submit(stub, "back to the Mac");
		expect((await approveMove(stub)).what).toBe("Move this chat to mac-host?");
		expect((await wait(stub, await back)).status).toBe("done");
		expect(text(moved[1])).toContain("From your next run, this chat's tools use the user's machine \"mac-host\", the primary machine. This run's stay where they are.");
		// What is left behind is on the machine it moves from, not the one it moves to.
		expect(text(moved[1])).toContain('What was made on "work-host" outside ~/workspace is not there.');
		expect(work.commands()).toContain("git log"); // no switch midway
		expect(work.commands()).toContain("pwd"); // this run stayed where it was
		expect(await pending(stub)).toEqual([]);
		const last = script([bash("ls")]);
		expect((await wait(stub, await submit(stub, "list"))).status).toBe("done");
		expect(mac.commands()).toEqual(["ls"]);
		expect(text(last[0])).toContain("the user approved moving it back to the primary machine");
	});

	it("sends the run to the cloud machine on Deny, or with no answer in two minutes", async () => {
		const stub = agent("pin-fallback-deny");
		const before = await machine(stub, "mac");
		script([bash("git pull")]);
		expect((await wait(stub, await submit(stub, "pull"))).status).toBe("done");
		before.socket.close(1001, "lid closed");
		await waitForRunnerGone(stub, before.hostname);
		const work = await machine(stub, "work");
		const results = script([bash("make")]);
		const run = submit(stub, "build it");
		const card = await cardFor(stub, (c) => c.id.startsWith("machine-fallback:"));
		await answer(stub, card.id, false);
		const cloud = await cloudStarted(stub);
		expect((await wait(stub, await run)).status).toBe("done");
		expect(cloud.commands()).toEqual(["make"]);
		expect(work.commands()).toEqual([]);
		expect(text(results[0])).toContain("the user said no to using the user's machine \"work-host\" meanwhile");
		// The chat's work is on the cloud machine now, as when no other machine was awake.
		expect(await kvGet(stub, "machine-pref")).toMatchObject({ kind: "fallback", machine: "cloud", from: "mac" });
		expect(await pending(stub)).toEqual([]);

		// Unanswered, a card is denied after its two minutes (shortened here), never parked for a late approval.
		const other = agent("pin-fallback-timeout");
		fallbackTiming.cardMs = 200;
		await asleep(other, "mac");
		await machine(other, "work");
		const said = script([bash("make")]);
		starts = [];
		const late = submit(other, "build it");
		const cloudToo = await cloudStarted(other);
		expect((await wait(other, await late)).status).toBe("done");
		expect(cloudToo.commands()).toEqual(["make"]);
		expect(text(said[0])).toContain("Ran on the cloud machine.");
		expect(await pending(other)).toEqual([]);
	});

	it("keeps a chat put on a machine there while it sleeps: the cloud machine only on the user's say-so, and nowhere on a no", async () => {
		const stub = agent("pin-stays-home");
		await asleep(stub, "mac");
		await asleep(stub, "work");
		await kvPut(stub, "machine-pref", { kind: "pin", machine: "work", at: Date.now() });
		// No: the run stays on the work laptop, whose tools fail, saying it stays there. Nothing starts.
		const refused = script([bash("make")]);
		const first = submit(stub, "build");
		const card = await cardFor(stub, (c) => c.id.startsWith("machine-fallback:"));
		expect(card.id.endsWith(":cloud")).toBe(true);
		expect(card.detail).toContain("If you say no, or don't answer within 2 minutes, the chat stays on");
		await answer(stub, card.id, false);
		expect((await wait(stub, await first)).status).toBe("done");
		expect(starts).toEqual([]);
		expect(text(refused[0])).toContain("offline");
		expect(text(refused[0])).toContain("stays there: PiTerm does not move it elsewhere by itself");
		expect(await kvGet(stub, "machine-pref")).toMatchObject({ kind: "pin", machine: "work" });
		// No answer: the same.
		fallbackTiming.cardMs = 200;
		const silent = script([bash("make")]);
		expect((await wait(stub, await submit(stub, "build, unanswered"))).status).toBe("done");
		expect(text(silent[0])).toContain("stays there: PiTerm does not move it elsewhere by itself");
		expect(starts).toEqual([]);
		expect(await kvGet(stub, "machine-pref")).toMatchObject({ kind: "pin", machine: "work" });
		expect((await pending(stub)).filter((c) => c.id.startsWith("machine-fallback:"))).toEqual([]);
		fallbackTiming.cardMs = 120_000;
		// Yes: the cloud machine, where the chat's work then is, with the work laptop to come back to.
		script([bash("make")]);
		const second = submit(stub, "build again");
		await answer(stub, (await cardFor(stub, (c) => c.id.startsWith("machine-fallback:"))).id, true);
		const cloud = await cloudStarted(stub);
		expect((await wait(stub, await second)).status).toBe("done");
		expect(cloud.commands()).toEqual(["make"]);
		expect(await kvGet(stub, "machine-pref")).toMatchObject({ kind: "fallback", machine: "cloud", from: "work", pinned: true });
	});

	it("never asks while no other Personal machine is awake: a Restricted one is not offered", async () => {
		const stub = agent("pin-fallback-restricted");
		await asleep(stub, "mac");
		await mintRunnerToken(stub, "office", { preset: "restricted" });
		await machine(stub, "office");
		// Where a run would go now: the cloud machine, with no card.
		expect(await machineOf(stub)).toBe("cloud");
		expect(await pending(stub)).toEqual([]);
	});

	it("keeps machineOf and choose in step, a late approval after a pending card included", async () => {
		const stub = agent("pin-agree-late");
		approvalTiming.waitMs = 300; // the push's card parks before the user gets to it
		const push = "cd ~/code/app && git push -u origin pi/fix 2>&1 | tail -5";
		await asleep(stub, "mac");
		const work = await machine(stub, "work");
		// One reply with the push and a command: the push is asked while the run waits on the fallback card.
		faux.setResponses([fauxAssistantMessage([fauxToolCall("bash", { command: push }), fauxToolCall("bash", { command: "make" })], { stopReason: "toolUse" }), fauxAssistantMessage("Waiting for your OK.")]);
		const run = submit(stub, "push and build");
		const fallback = await cardFor(stub, (c) => c.id.startsWith("machine-fallback:"));
		const asked = await cardFor(stub, (c) => c.what !== undefined && /push/i.test(c.what) && c.parkedAt !== undefined);
		// Asked where the run will go once the user takes the card.
		expect(asked.runnerId).toBe("work");
		expect(await machineOf(stub)).toBe("work");
		await answer(stub, fallback.id, true);
		expect((await wait(stub, await run)).status).toBe("done");
		expect((await pinOf(stub))?.runnerId).toBe("work");
		expect(work.commands()).toContain("make");
		expect(work.commands()).not.toContain(push);

		// The user approves the parked push later: its rerun goes through, on the machine it was asked on.
		let rerun = "";
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("bash", { command: push })], { stopReason: "toolUse" }),
			(context: { messages: unknown[] }) => {
				rerun = text((context.messages as Message[]).findLast((m) => m.role === "toolResult"));
				return fauxAssistantMessage("Pushed.");
			},
		]);
		expect(await machineOf(stub)).toBe("work");
		expect((await answer(stub, asked.id, true)).status).toBe(200);
		for (let i = 0; i < 300 && rerun === ""; i++) await sleep(10);
		expect(work.commands()).toContain(push);
		expect(rerun).toContain("Ran on the user's machine \"work-host\".");
		expect(starts).toEqual([]);
	});
});

describe("use_machine", () => {
	it("moves to another machine only after the user approves it, from the next run; stay_on_cloud stays its alias", async () => {
		const stub = agent("pin-use-machine");
		const mac = await machine(stub, "mac");
		await mintRunnerToken(stub, "work", { name: "Work laptop" });
		const work = await machine(stub, "work");
		const results = script([bash("ls"), useMachine("Work laptop"), bash("ls -a")]);
		const run = submit(stub, "work on the laptop");
		const card = await cardFor(stub, (c) => c.id.startsWith("machine-move:"));
		expect(card.what).toBe("Move this chat to Work laptop?");
		await answer(stub, card.id, true);
		expect((await wait(stub, await run)).status).toBe("done");
		expect(text(results[1])).toContain('Moved: from your next run, this chat\'s tools use the user\'s machine "Work laptop", until moved again. This run\'s stay where they are.');
		expect(mac.commands()).toEqual(["ls", "ls -a"]); // this run stayed
		expect(await kvGet(stub, "machine-pref")).toMatchObject({ kind: "pin", machine: "work" });
		const next = script([bash("make")]);
		expect((await wait(stub, await submit(stub, "build"))).status).toBe("done");
		expect(work.commands()).toEqual(["make"]);
		expect(text(next[0])).toContain("the user approved moving it there");

		// An unknown machine is refused with the names it may use; "cloud" asks the user as any move does.
		const unknown = script([useMachine("toaster"), useMachine("cloud")]);
		const elsewhere = submit(stub, "elsewhere");
		expect((await approveMove(stub)).what).toBe("Move this chat to the cloud machine?");
		expect((await wait(stub, await elsewhere)).status).toBe("done");
		expect(text(unknown[0])).toContain('There is no machine "toaster". Use "primary", "auto", "cloud", or one of the user\'s machines: "mac-host" (mac), "Work laptop" (work).');
		// Nothing ran on a machine yet in that run, so it took effect at once.
		expect(text(unknown[1])).toContain("From your next tool call, this chat's tools use the cloud machine");
		expect(text(unknown[1])).toContain('What was made on "Work laptop" outside ~/workspace is not there.');
		expect(await kvGet(stub, "machine-pref")).toMatchObject({ kind: "pin", machine: "cloud" });
		expect(await pending(stub)).toEqual([]);
	});

	it("never moves a chat without the user's yes, to the primary or the cloud machine either", async () => {
		const stub = agent("pin-use-asks-always");
		await machine(stub, "mac");
		const work = await machine(stub, "work");
		await kvPut(stub, "machine-pref", { kind: "pin", machine: "work", at: Date.now() });
		for (const [to, what] of [
			["primary", "Move this chat to mac-host?"],
			["cloud", "Move this chat to the cloud machine?"],
		] as const) {
			const results = script([useMachine(to), bash("ls")]);
			const run = submit(stub, `move to ${to}`);
			const card = await cardFor(stub, (c) => c.id.startsWith("machine-move:"));
			expect(card.what).toBe(what);
			await answer(stub, card.id, false);
			expect((await wait(stub, await run)).status).toBe("done");
			expect(results[0].isError).toBe(true);
			expect(text(results[0])).toContain("The user said no: this chat stays where it is.");
			expect(await kvGet(stub, "machine-pref")).toMatchObject({ kind: "pin", machine: "work" });
		}
		expect(work.commands()).toEqual(["ls", "ls"]);
		expect(starts).toEqual([]);

		// "primary" puts the chat on the primary, where it stays; "auto" has it follow the primary again. Both ask.
		const named = script([useMachine("primary")]);
		const first = submit(stub, "on my Mac");
		await approveMove(stub);
		expect((await wait(stub, await first)).status).toBe("done");
		expect(text(named[0])).toContain("It stays there, while that sleeps too, until moved again");
		expect(await kvGet(stub, "machine-pref")).toMatchObject({ kind: "pin", machine: "mac" });
		const auto = script([useMachine("auto")]);
		const second = submit(stub, "wherever");
		expect((await approveMove(stub)).what).toBe("Have this chat follow your primary machine?");
		expect((await wait(stub, await second)).status).toBe("done");
		expect(text(auto[0])).toContain("It follows the primary again, and goes to the cloud machine while that sleeps.");
		expect(await kvGet(stub, "machine-pref")).toBeUndefined();
	});

	it("is refused while an open project keeps the chat on the cloud machine, and for a helper", async () => {
		const stub = agent("pin-use-machine-project");
		await machine(stub, "mac");
		await machine(stub, "work");
		await inside(stub, (instance) => {
			instance.projects.opened = () => ({ id: "p1", name: "Site" });
		});
		const refused = await inside<{ text: string; isError?: boolean }>(stub, (instance) => instance.useMachine(1, "work", false, "7", undefined));
		expect(refused).toMatchObject({ isError: true, text: expect.stringContaining('The project "Site" is open, which keeps this chat on the cloud machine') });
		expect(await kvGet(stub, "machine-pref")).toBeUndefined();
		// A helper (a conversation that is none of the user's chats) follows the chat it works for.
		const helper = await inside<{ text: string; isError?: boolean }>(stub, (instance) => instance.useMachine(42, "work", false, "8", undefined));
		expect(helper).toMatchObject({ isError: true, text: expect.stringContaining("A helper or a scheduled job doesn't choose its machine") });
	});

	it("says a Restricted machine is Restricted on its card", async () => {
		const stub = agent("pin-use-restricted");
		await machine(stub, "mac");
		await mintRunnerToken(stub, "office", { preset: "restricted", name: "Office PC" });
		await machine(stub, "office");
		script([useMachine("office")]);
		const run = submit(stub, "use the office PC");
		const card = await cardFor(stub, (c) => c.id.startsWith("machine-move:"));
		expect(card.detail).toContain("Office PC is Restricted: only the agent's file and shell tools run there");
		await answer(stub, card.id, false);
		expect((await wait(stub, await run)).status).toBe("done");
		expect(await kvGet(stub, "machine-pref")).toBeUndefined();
	});
});

describe("following the chat to its machine", () => {
	it("lists every paired machine in the prompt, and the prompt doesn't change when one sleeps or wakes", async () => {
		const stub = agent("pin-prompt");
		const mac = await machine(stub, "mac", { os: "darwin", access: { folders: [{ path: "~/workspace", access: "read-write" }] } });
		await mintRunnerToken(stub, "work", { name: "Work laptop", preset: "restricted" });
		await machine(stub, "work", { platform: "linux", os: "linux", home: "/home/me", access: { folders: [{ path: "~/src", access: "read" }] } });
		const seen: string[] = [];
		const section = (context: { messages: unknown[] }) => {
			const system = JSON.stringify((context.messages as Message[]).filter((m) => m.role === "system"));
			seen.push(system.slice(system.indexOf("Your tools (read, write, edit, bash)"), system.indexOf("A path alone is not shown.")));
			return fauxAssistantMessage("hi");
		};
		faux.setResponses([section]);
		await wait(stub, await submit(stub, "hello"));
		expect(seen[0]).toContain("The user's machines:");
		expect(seen[0]).toContain('- \\"mac-host\\" (id \\"mac\\"; macOS; home /Users/mac; primary): you may use only ~/workspace (read-write).');
		expect(seen[0]).toContain('- \\"Work laptop\\" (id \\"work\\"; Linux; home /home/me; Restricted: only the file and shell tools work there');
		expect(seen[0]).toContain("you may use only ~/src (read).");
		expect(seen[0]).toContain('\\"mac-host\\" is a Mac, so its shell tools are BSD');
		expect(seen[0]).not.toMatch(/online|asleep now|awake now/);

		mac.socket.close(1001, "lid closed");
		await waitForRunnerGone(stub, "mac-host");
		faux.setResponses([section]);
		await wait(stub, await submit(stub, "hello again"));
		expect(seen[1]).toBe(seen[0]);
	});

	it("sends a helper to the machine its chat runs on", async () => {
		const stub = agent("pin-helper");
		const mac = await machine(stub, "mac");
		const work = await machine(stub, "work");
		await kvPut(stub, "machine-pref", { kind: "pin", machine: "work", at: Date.now() });
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("bash", { command: "main step" })], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxToolCall("helper", { task: "build it", machine: true })], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxToolCall("bash", { command: "helper step" })], { stopReason: "toolUse" }),
			fauxAssistantMessage("built"),
			fauxAssistantMessage("done"),
		]);
		expect((await wait(stub, await submit(stub, "have a helper build it"))).status).toBe("done");
		expect(work.commands()).toEqual(["main step", "helper step"]);
		expect(mac.commands()).toEqual([]);
	});

	it("doesn't run a late approval asked on one machine once the chat's work moved to another", async () => {
		const stub = agent("pin-late-elsewhere");
		approvalTiming.waitMs = 300;
		const push = "cd ~/code/app && git push -u origin pi/fix 2>&1 | tail -5";
		const mac = await machine(stub, "mac");
		const work = await machine(stub, "work");
		await kvPut(stub, "machine-pref", { kind: "pin", machine: "work", at: Date.now() });
		faux.setResponses([fauxAssistantMessage([fauxToolCall("bash", { command: push })], { stopReason: "toolUse" }), fauxAssistantMessage("Waiting for your OK.")]);
		expect((await wait(stub, await submit(stub, "push it"))).status).toBe("done");
		const parked = await cardFor(stub, (c) => c.parkedAt !== undefined);
		expect(parked.runnerId).toBe("work");
		// The chat moves back to the primary meanwhile.
		await inside(stub, (_instance, state) => state.storage.kv.delete("machine-pref"));
		let told = "";
		faux.setResponses([
			(context: { messages: unknown[] }) => {
				told = JSON.stringify((context.messages as Message[]).findLast((m) => m.role === "user")?.content ?? "");
				return fauxAssistantMessage("Told the user.");
			},
		]);
		await answer(stub, parked.id, true);
		for (let i = 0; i < 300 && told === ""; i++) await sleep(10);
		expect(told).toContain('It was not run: it was asked on the user\'s machine \\"work-host\\", and this chat\'s tools now run on the user\'s machine \\"mac-host\\"');
		expect(told).toContain('use_machine with machine \\"work\\"');
		expect(work.commands()).not.toContain(push);
		expect(mac.commands()).not.toContain(push);
	});

	it("reads files, folders and repos from the machine ?runner= names, and from the Mac without it", async () => {
		const stub = agent("pin-routes");
		const folders = { access: { folders: [{ path: "~/src", access: "read" as const }] } };
		const mac = await machine(stub, "mac", folders);
		const work = await machine(stub, "work", { home: "/home/me", ...folders });
		await stub.fetch(`https://agent/browse?runner=work&path=${encodeURIComponent("~/src")}`);
		expect(work.calls.length).toBeGreaterThan(0);
		expect(mac.calls).toEqual([]);
		const before = work.calls.length;
		await stub.fetch(`https://agent/browse?path=${encodeURIComponent("~/src")}`);
		expect(mac.calls.length).toBeGreaterThan(0);
		expect(work.calls.length).toBe(before);
		const git = (await (await stub.fetch("https://agent/git?runner=work")).json()) as { machine: string; runnerId: string };
		expect(git).toMatchObject({ machine: "work-host", runnerId: "work" });
		expect(((await (await stub.fetch("https://agent/git?runner=nobody")).json()) as { machine: null }).machine).toBeNull();
		const asked = work.calls.length;
		await stub.fetch(`https://agent/file?runner=work&path=${encodeURIComponent("/tmp/shot.png")}`);
		expect(work.calls.length).toBeGreaterThan(asked);
		// Without ?runner=, a path under only one machine's home is asked of that machine first.
		const theirs = work.calls.length;
		await stub.fetch(`https://agent/file?path=${encodeURIComponent("/home/me/workspace/chart.png")}`);
		expect(work.calls.length).toBeGreaterThan(theirs);
	});

	it("freezes the cloud machine's home at its first start, whichever machine is primary later", async () => {
		const stub = agent("pin-cloud-home");
		await asleep(stub, "mac");
		const homes = await inside(stub, (instance, state) => {
			const first = instance.freezeCloudHome();
			state.storage.kv.put("runner-hello:mac", { ...state.storage.kv.get<RunnerHello>("runner-hello:mac"), home: "/Users/renamed" });
			return [first, instance.freezeCloudHome(), state.storage.kv.get("cloud-home")];
		});
		expect(homes).toEqual(["/Users/mac", "/Users/mac", "/Users/mac"]);
	});

	it("clears a chat's machine when that machine is removed", async () => {
		const stub = agent("pin-revoke");
		await machine(stub, "mac");
		const work = await machine(stub, "work");
		await kvPut(stub, "machine-pref", { kind: "pin", machine: "work", at: Date.now() });
		await kvPut(stub, "machine-pref:9", { kind: "fallback", machine: "work", from: "mac", since: Date.now(), usedAt: Date.now() });
		await kvPut(stub, "machine-move:4", { to: "work", why: "moved" });
		await stub.fetch("https://agent/runner-tokens?runner=work", { method: "DELETE" });
		expect(await work.socket.readyState).not.toBe(WebSocket.CONNECTING);
		expect(await kvGet(stub, "machine-pref")).toBeUndefined();
		expect(await kvGet(stub, "machine-pref:9")).toBeUndefined();
		expect(await kvGet(stub, "machine-move:4")).toBeUndefined();
	});

	it("reads a cloud task from before machine preferences as a fallback to the cloud machine", async () => {
		const stub = agent("pin-migrate");
		const since = Date.now() - 3_600_000;
		const migrated = await inside(stub, (instance, state) => {
			state.storage.kv.put("cloud-task", { since, usedAt: since });
			state.storage.kv.put("cloud-task:7", { since, usedAt: since });
			instance.migrateCloudTasks();
			return [state.storage.kv.get("machine-pref"), state.storage.kv.get("machine-pref:7"), state.storage.kv.get("cloud-task"), state.storage.kv.get("cloud-task:7")];
		});
		expect(migrated).toEqual([{ kind: "fallback", machine: "cloud", from: "mac", since, usedAt: since }, { kind: "fallback", machine: "cloud", from: "mac", since, usedAt: since }, undefined, undefined]);
	});

	it("lets an approved fallback go after three days, back to the chat's own machine, saying so", async () => {
		const stub = agent("pin-fallback-expiry");
		const mac = await machine(stub, "mac");
		await machine(stub, "work");
		await kvPut(stub, "machine-last:1", "work");
		await kvPut(stub, "machine-pref", { kind: "fallback", machine: "work", from: "mac", since: Date.now() - 80 * 3_600_000, usedAt: Date.now() - 60_000 });
		const results = script([bash("ls")]);
		expect((await wait(stub, await submit(stub, "list"))).status).toBe("done");
		expect(mac.commands()).toEqual(["ls"]);
		expect(text(results[0])).toContain("has run out (a day unused, or three days)");
		expect(await kvGet(stub, "machine-pref")).toBeUndefined();
	});
});

describe("a run that loses its machine, a card left waiting, and a removed machine", () => {
	it("moves a run whose machine went away midway to the cloud machine with no card, though another machine is awake", async () => {
		const stub = agent("pin-lost-midrun");
		fallbackTiming.cardMs = 300; // a card asked by mistake times out rather than holding the test
		const mac = await machine(stub, "mac", {}, undefined, 2);
		const work = await machine(stub, "work");
		const results = script([bash("one"), bash("two"), bash("three")]);
		const run = submit(stub, "build");
		const cloud = await cloudStarted(stub);
		expect((await wait(stub, await run)).status).toBe("done");
		expect(mac.commands()).toEqual(["one", "two"]);
		expect(cloud.commands()).toEqual(["three"]);
		expect(work.commands()).toEqual([]);
		expect(text(results[2])).toContain("went offline during this task, so its tools now run on the cloud machine");
		expect(await approvalIds(stub)).not.toContainEqual(expect.stringMatching(/^machine-fallback:/));
	});

	it("leaves a run where it is when its machine goes away midway and the chat was put there: its calls fail, nothing starts", async () => {
		const stub = agent("pin-lost-midrun-stays");
		fallbackTiming.cardMs = 300;
		const mac = await machine(stub, "mac", {}, undefined, 2);
		await kvPut(stub, "machine-pref", { kind: "pin", machine: "mac", at: Date.now() });
		const results = script([bash("one"), bash("two"), bash("three")]);
		expect((await wait(stub, await submit(stub, "build"))).status).toBe("done");
		expect(mac.commands()).toEqual(["one", "two"]);
		expect(starts).toEqual([]);
		expect(text(results[2])).toContain("stays there: PiTerm does not move it elsewhere by itself");
		expect(await kvGet(stub, "machine-pref")).toMatchObject({ kind: "pin", machine: "mac" });
	});

	it("moves a run off a fallback machine that went away midway, though the chat's own machine is awake", async () => {
		const stub = agent("pin-lost-fallback");
		const mac = await machine(stub, "mac");
		const work = await machine(stub, "work", {}, undefined, 2);
		await kvPut(stub, "machine-pref", { kind: "fallback", machine: "work", from: "mac", since: Date.now(), usedAt: Date.now(), told: true });
		await kvPut(stub, "machine-last:1", "work");
		const results = script([bash("one"), bash("two"), bash("three")]);
		const run = submit(stub, "build");
		const cloud = await cloudStarted(stub);
		expect((await wait(stub, await run)).status).toBe("done");
		expect(work.commands()).toEqual(["one", "two"]);
		expect(cloud.commands()).toEqual(["three"]);
		expect(mac.commands()).toEqual([]);
		expect(text(results[2])).toContain("went offline during this task, so its tools now run on the cloud machine");
	});

	it("withdraws a fallback card when the run is stopped while it waits, and the next run asks its own", async () => {
		const stub = agent("pin-fallback-stop");
		await asleep(stub, "mac");
		const work = await machine(stub, "work");
		script([bash("make")]);
		const run = submit(stub, "build it");
		const card = await cardFor(stub, (c) => c.id.startsWith("machine-fallback:"));
		await stop(stub);
		await wait(stub, await run);
		expect(await pending(stub)).toEqual([]);
		expect(await kvGet(stub, "machine-pref")).toBeUndefined();
		script([bash("make")]);
		const next = submit(stub, "build it now");
		const again = await cardFor(stub, (c) => c.id.startsWith("machine-fallback:"));
		expect(again.id).not.toBe(card.id);
		await answer(stub, again.id, true);
		expect((await wait(stub, await next)).status).toBe("done");
		expect(work.commands()).toEqual(["make"]);
	});

	it("never takes an earlier run's card as this run's answer, and drops a card whose wait ran out unanswered", async () => {
		const stub = agent("pin-fallback-orphan");
		await asleep(stub, "mac");
		const work = await machine(stub, "work");
		const at = Date.now() - 3 * 60_000;
		const old = (id: string, extra: object = {}) => ({ id, what: "Use work-host?", detail: "", conversationId: "1", at, waitMs: 2 * 60_000, noPark: true, ...extra });
		// A run the object restarted away from: its card was denied since, and the pending preference still names it.
		await kvPut(stub, "approval:machine-fallback:1:99", old("machine-fallback:1:99", { decision: "denied", decidedAt: Date.now() }));
		await kvPut(stub, "machine-pref", { kind: "pending", machine: "work", from: "mac", card: "machine-fallback:1:99", at: Date.now() - 60_000 });
		// Another such run's card, never answered, past its two minutes.
		await kvPut(stub, "approval:machine-fallback:1:98", old("machine-fallback:1:98"));
		expect(await pending(stub)).toEqual([]);
		script([bash("make")]);
		const run = submit(stub, "build");
		const card = await cardFor(stub, (c) => c.id.startsWith("machine-fallback:") && !c.id.startsWith("machine-fallback:1:9"));
		await answer(stub, card.id, true);
		expect((await wait(stub, await run)).status).toBe("done");
		expect(work.commands()).toEqual(["make"]);
	});

	it("follows a move made while the fallback card waits, rather than the cloud machine", async () => {
		const stub = agent("pin-move-while-card");
		fallbackTiming.cardMs = 1_000;
		const mac = await machine(stub, "mac");
		await asleep(stub, "lab");
		await kvPut(stub, "machine-pref", { kind: "pin", machine: "lab", at: Date.now() });
		script([bash("make")]);
		const run = submit(stub, "build");
		const card = await cardFor(stub, (c) => c.id.startsWith("machine-fallback:"));
		expect(card.what).toBe("Use mac-host?");
		// The user's own move, from the app's sheet.
		const moved = await inside<{ text: string }>(stub, (instance) => instance.useMachine(1, "primary", false, "x", BACKGROUND_CONTEXT, true));
		expect(moved.text).toContain("From your next tool call, this chat's tools use the user's machine \"mac-host\", the primary machine.");
		expect((await wait(stub, await run)).status).toBe("done");
		expect(mac.commands()).toEqual(["make"]);
		expect(starts).toEqual([]);
		expect(await pending(stub)).toEqual([]);
	});

	it("doesn't send the run to a machine that went to sleep while its card waited, though the user approved it", async () => {
		const stub = agent("pin-card-machine-slept");
		await asleep(stub, "mac");
		await kvPut(stub, "machine-last:1", "mac");
		const work = await machine(stub, "work");
		const results = script([bash("make")]);
		const run = submit(stub, "build");
		const card = await cardFor(stub, (c) => c.id.startsWith("machine-fallback:"));
		work.socket.close(1001, "lid closed");
		await waitForRunnerGone(stub, work.hostname);
		await answer(stub, card.id, true);
		const cloud = await cloudStarted(stub);
		expect((await wait(stub, await run)).status).toBe("done");
		expect(cloud.commands()).toEqual(["make"]);
		expect(text(results[0])).toContain("went to sleep before the user approved it");
		expect(await kvGet(stub, "machine-pref")).toMatchObject({ kind: "fallback", machine: "cloud", from: "mac" });
	});

	it("keeps a chat on the cloud machine when the machine it fell back from is removed, and denies the cards that name it", async () => {
		const stub = agent("pin-revoke-from");
		await machine(stub, "mac");
		await machine(stub, "work");
		const since = Date.now() - 60_000;
		await kvPut(stub, "machine-pref:9", { kind: "fallback", machine: "cloud", from: "work", pinned: true, since, usedAt: since });
		const card = (id: string, extra: object = {}) => ({ id, what: "Move?", detail: "", conversationId: "1", at: Date.now(), ...extra });
		await kvPut(stub, "approval:cloud-release:5:to:work", card("cloud-release:5:to:work"));
		await kvPut(stub, "approval:cloud-leave:6:to:work", card("cloud-leave:6:to:work"));
		await kvPut(stub, "approval:7", card("7", { runnerId: "work" }));
		await kvPut(stub, "approval:8", card("8", { runnerId: "mac" }));
		expect((await pending(stub)).map((c) => c.id).sort()).toEqual(["7", "8", "cloud-leave:6:to:work", "cloud-release:5:to:work"]);
		await stub.fetch("https://agent/runner-tokens?runner=work", { method: "DELETE" });
		expect(await kvGet(stub, "machine-pref:9")).toEqual({ kind: "fallback", machine: "cloud", from: "mac", since, usedAt: since });
		expect((await pending(stub)).map((c) => c.id)).toEqual(["8"]);
	});

	it("doesn't move a coding session off the cloud machine to a Restricted machine", async () => {
		const stub = agent("pin-session-restricted");
		approvalTiming.waitMs = 200; // a card asked by mistake times out rather than holding the test
		await machine(stub, "mac");
		await mintRunnerToken(stub, "office", { preset: "restricted", name: "Office PC" });
		await machine(stub, "office");
		await kvPut(stub, "machine-pref", { kind: "fallback", machine: "cloud", from: "mac", since: Date.now(), usedAt: Date.now() });
		const said = await inside<{ text: string; isError?: boolean }>(stub, async (instance) => {
			instance.conversations.isSession = () => true;
			return instance.useMachine(1, "office", false, "7", BACKGROUND_CONTEXT);
		});
		expect(said).toMatchObject({ isError: true, text: expect.stringContaining("Office PC is Restricted (no GitHub), and a coding session pushes its branch through GitHub") });
		expect(await approvalIds(stub)).toEqual([]);
		expect(await kvGet(stub, "machine-pref")).toMatchObject({ kind: "fallback", machine: "cloud" });
	});

	it("is refused in a run an integration's watch woke, and its card in an untrusted run carries that on", async () => {
		const stub = agent("pin-use-machine-watch");
		approvalTiming.waitMs = 200; // a card asked by mistake times out rather than holding the test
		await machine(stub, "mac");
		await machine(stub, "work");
		const refused = await inside<{ text: string; isError?: boolean }[]>(stub, async (instance) => {
			instance.watchWoken = async () => true;
			try {
				return [await instance.useMachine(1, "cloud", false, "7", BACKGROUND_CONTEXT), await instance.useMachine(1, "work", false, "8", BACKGROUND_CONTEXT)];
			} finally {
				delete instance.watchWoken;
			}
		});
		for (const said of refused) expect(said).toMatchObject({ isError: true, text: expect.stringContaining("an integration's watch woke") });
		expect(await kvGet(stub, "machine-pref")).toBeUndefined();
		expect(await approvalIds(stub)).toEqual([]);

		approvalTiming.waitMs = 30 * 60_000;
		await inside(stub, (instance) => {
			instance.untrusted = async () => true;
		});
		script([useMachine("work")]);
		const run = submit(stub, "move to the work machine");
		const card = await cardFor(stub, (c) => c.id.startsWith("machine-move:"));
		expect(card.untrusted).toBe(true);
		await answer(stub, card.id, false);
		expect((await wait(stub, await run)).status).toBe("done");
	});
});

describe("second review: stale cards, approvals that mean another move, and moves while the cloud machine starts", () => {
	it("doesn't let a fallback card another run left outweigh the chat's own machine once it is awake", async () => {
		const stub = agent("pin-stale-pending");
		fallbackTiming.cardMs = 300; // a card asked by mistake times out rather than holding the test
		const mac = await machine(stub, "mac");
		await machine(stub, "work");
		const at = Date.now() - 30_000;
		const old = (decision?: "denied") => ({ id: "machine-fallback:1:99:work", what: "Use work-host?", detail: "", conversationId: "1", at, waitMs: 2 * 60_000, noPark: true, ...(decision && { decision, decidedAt: at }) });
		await kvPut(stub, "machine-pref", { kind: "pending", machine: "work", from: "mac", card: "machine-fallback:1:99:work", at });
		// Denied: where a run would go is the chat's own machine, awake.
		await kvPut(stub, "approval:machine-fallback:1:99:work", old("denied"));
		expect(await machineOf(stub)).toBe("mac");
		// Still waiting, but on a run the object restarted away from: this run's own machine is awake, and no card is asked.
		await kvPut(stub, "approval:machine-fallback:1:99:work", old());
		script([bash("make")]);
		expect((await wait(stub, await submit(stub, "build"))).status).toBe("done");
		expect(mac.commands()).toEqual(["make"]);
		expect(starts).toEqual([]);
		expect(await approvalIds(stub)).toEqual(["machine-fallback:1:99:work"]);
		// The old card is withdrawn, and with it the pending preference.
		expect(await pending(stub)).toEqual([]);
		expect(await kvGet(stub, "machine-pref")).toBeUndefined();
	});

	it("doesn't take a late approval of a plain move as the move off the cloud machine to the same machine", async () => {
		const stub = agent("pin-move-digest");
		approvalTiming.waitMs = 300; // nobody answers in time, so the cards park
		await machine(stub, "mac");
		await machine(stub, "work");
		faux.setResponses([fauxAssistantMessage("hi")]);
		await wait(stub, await submit(stub, "hi"));
		const parked = await inside<{ text: string }>(stub, (instance) => instance.useMachine(1, "work", false, "7", BACKGROUND_CONTEXT));
		expect(parked.text).toContain("The request still waits in the app");
		// The chat goes to the cloud machine meanwhile; then the user approves the old card.
		await kvPut(stub, "machine-pref", { kind: "fallback", machine: "cloud", from: "mac", since: Date.now(), usedAt: Date.now() });
		const results = script([useMachine("work")]);
		await answer(stub, "machine-move:7:work", true);
		for (let i = 0; i < 500 && results.length === 0; i++) await sleep(10);
		// The move off the cloud machine is asked on its own card (which says what the hand-off copies), not taken as approved.
		expect(text(results[0])).toContain("No answer from the user within");
		expect(text(results[0])).toContain("this chat stays on the cloud machine");
		const handoff = await inside<{ resumedFrom?: unknown; what: string } | undefined>(stub, (_instance, state) => [...state.storage.kv.list<{ id: string; resumedFrom?: unknown; what: string }>({ prefix: "approval:cloud-release:" })][0]?.[1]);
		expect(handoff).toMatchObject({ what: "Move this chat to work-host?" });
		expect(handoff?.resumedFrom).toBeUndefined();
		expect(starts).toEqual([]);
		expect(await kvGet(stub, "machine-pref")).toMatchObject({ kind: "fallback", machine: "cloud" });
	});

	it("withdraws a fallback card asked once an approved call may go, when the run is stopped while it waits", async () => {
		const stub = agent("pin-hook-card-stop");
		const push = "cd ~/code/app && git push -u origin pi/fix 2>&1 | tail -5";
		await asleep(stub, "mac");
		await machine(stub, "work");
		faux.setResponses([fauxAssistantMessage([fauxToolCall("bash", { command: push })], { stopReason: "toolUse" }), fauxAssistantMessage("Stopped.")]);
		const run = submit(stub, "push it");
		const asked = await cardFor(stub, (c) => c.what !== undefined && /push/i.test(c.what));
		await answer(stub, asked.id, true);
		const card = await cardFor(stub, (c) => c.id.startsWith("machine-fallback:"));
		await stop(stub);
		await wait(stub, await run);
		for (let i = 0; i < 100 && (await pending(stub)).some((c) => c.id === card.id); i++) await sleep(10);
		expect((await pending(stub)).map((c) => c.id)).not.toContain(card.id);
		expect(await kvGet(stub, "machine-pref")).toBeUndefined();
	});

	it("refuses stay_on_cloud stay=true in a run an integration's watch woke, and otherwise withdraws a fallback card still waiting", async () => {
		const stub = agent("pin-stay-watch");
		await asleep(stub, "mac");
		await machine(stub, "work");
		const refused = await inside<{ text: string; isError?: boolean }>(stub, async (instance) => {
			instance.watchWoken = async () => true;
			try {
				return await instance.stayOnCloud(1, true, false, "7", BACKGROUND_CONTEXT);
			} finally {
				delete instance.watchWoken;
			}
		});
		expect(refused).toMatchObject({ isError: true, text: expect.stringContaining("an integration's watch woke") });
		expect(await kvGet(stub, "machine-pref")).toBeUndefined();

		script([bash("make")]);
		const run = submit(stub, "build");
		const card = await cardFor(stub, (c) => c.id.startsWith("machine-fallback:"));
		const moving = inside<{ text: string; isError?: boolean }>(stub, (instance) => instance.stayOnCloud(1, true, false, "8", BACKGROUND_CONTEXT));
		await approveMove(stub);
		const moved = await moving;
		expect(moved.isError).toBeUndefined();
		expect((await pending(stub)).map((c) => c.id)).not.toContain(card.id);
		const cloud = await cloudStarted(stub);
		expect((await wait(stub, await run)).status).toBe("done");
		expect(cloud.commands()).toEqual(["make"]);
		expect(await kvGet(stub, "machine-pref")).toMatchObject({ kind: "pin", machine: "cloud" });
	});

	it("refuses use_machine while this run's cloud machine is starting, rather than move with its work left behind", async () => {
		const stub = agent("pin-move-while-starting");
		await asleep(stub, "mac");
		await asleep(stub, "work");
		await kvPut(stub, "machine-pref", { kind: "pin", machine: "work", at: Date.now() });
		script([bash("make")]);
		const run = submit(stub, "build");
		// Put on the work laptop, the chat goes to the cloud machine only on the user's say-so.
		await answer(stub, (await cardFor(stub, (c) => c.id.startsWith("machine-fallback:"))).id, true);
		for (let i = 0; i < 500 && starts.length === 0; i++) await sleep(10);
		const said = await inside<{ text: string; isError?: boolean }>(stub, (instance) => instance.useMachine(1, "primary", false, "x", BACKGROUND_CONTEXT));
		expect(said).toMatchObject({ isError: true, text: expect.stringContaining("This run's tools are moving to the cloud machine (it is starting, about a minute)") });
		expect(said.text).toContain("Nothing changed. Call use_machine again after your next tool call there");
		const cloud = await cloudStarted(stub);
		expect((await wait(stub, await run)).status).toBe("done");
		expect(cloud.commands()).toEqual(["make"]);
		// The chat's work is on the cloud machine now: a move off it is the hand-off.
		expect(await kvGet(stub, "machine-pref")).toMatchObject({ kind: "fallback", machine: "cloud", from: "work", pinned: true });
		expect(await kvGet(stub, "machine-move:1")).toBeUndefined();
	});

	it("follows a move made while an approved card's machine is checked, rather than the cloud machine", async () => {
		const stub = agent("pin-move-during-check");
		const mac = await machine(stub, "mac");
		await asleep(stub, "lab");
		await kvPut(stub, "machine-pref", { kind: "pin", machine: "lab", at: Date.now() });
		script([bash("make")]);
		const run = submit(stub, "build");
		const card = await cardFor(stub, (c) => c.id.startsWith("machine-fallback:"));
		// The check made once the user approves is where the move lands.
		await inside(stub, (instance) => {
			const link = instance.link("mac");
			const check = link.check.bind(link);
			link.check = async (...args: unknown[]) => {
				link.check = check;
				instance.movePref("machine-pref", undefined);
				return check(...args);
			};
		});
		await answer(stub, card.id, true);
		expect((await wait(stub, await run)).status).toBe("done");
		expect(mac.commands()).toEqual(["make"]);
		expect(starts).toEqual([]);
	});

	it("sends a helper that chooses before its chat's run has used a machine where the chat's run goes, after the chat's card", async () => {
		const stub = agent("pin-helper-first");
		await asleep(stub, "mac");
		await asleep(stub, "lab");
		await machine(stub, "work");
		// The chat's run is under way and has used no machine: it waits on a move card of its own.
		script([useMachine("lab")]);
		const run = submit(stub, "move to the lab, and have a background helper build it");
		const move = await cardFor(stub, (c) => c.id.startsWith("machine-move:"));
		// A background helper of the chat (as a watch-woken report's or a background start's) chooses its machine now.
		await kvPut(stub, "helper-owner:42", 1);
		const chosen = inside<string>(stub, (instance) => instance.machineFor(42, undefined));
		const card = await cardFor(stub, (c) => c.id.startsWith("machine-fallback:"));
		expect(card.conversationId).toBe("1");
		await answer(stub, card.id, true);
		expect(await chosen).toBe("work");
		expect((await pinOf(stub))?.runnerId).toBe("work");
		expect(starts).toEqual([]);
		await answer(stub, move.id, false);
		expect((await wait(stub, await run)).status).toBe("done");
	});

	it("on revoking the primary, drops a fallback to the machine that becomes primary, and that machine's repos from Main's list", async () => {
		const stub = agent("pin-revoke-primary");
		await machine(stub, "mac");
		await machine(stub, "work");
		await kvPut(stub, "machine-pref:9", { kind: "fallback", machine: "work", from: "mac", since: Date.now(), usedAt: Date.now() });
		await kvPut(stub, "project-seen-repos", { mac: ["me/old"], work: ["me/app"] });
		await stub.fetch("https://agent/runner-tokens?runner=mac", { method: "DELETE" });
		expect(await inside(stub, (instance) => instance.primaryRunner())).toBe("work");
		expect(await kvGet(stub, "machine-pref:9")).toBeUndefined();
		expect(await kvGet(stub, "project-seen-repos")).toEqual({ mac: [], work: ["me/app"] });
	});

	it("names a machine by its id on a card when another shows the same name, and asks for the id when a name is shared", async () => {
		const stub = agent("pin-shared-label");
		approvalTiming.waitMs = 200; // nobody answers
		await machine(stub, "mac");
		await mintRunnerToken(stub, "work", { name: "Box" });
		await mintRunnerToken(stub, "lab", { name: "Box" });
		await machine(stub, "work");
		await machine(stub, "lab");
		const said = await inside<{ text: string; isError?: boolean }[]>(stub, async (instance) => [await instance.useMachine(1, "Box", false, "7", BACKGROUND_CONTEXT), await instance.useMachine(1, "lab", false, "8", BACKGROUND_CONTEXT)]);
		expect(said[0]).toMatchObject({ isError: true, text: expect.stringContaining('More than one of the user\'s machines is called "Box", so name it by its id') });
		expect(await approvalIds(stub)).toEqual(["machine-move:8:lab"]);
		expect(await inside(stub, (_instance, state) => state.storage.kv.get<{ what: string }>("approval:machine-move:8:lab")?.what)).toBe("Move this chat to Box (lab)?");
	});
});
