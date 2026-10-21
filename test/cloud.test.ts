import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { createModels } from "@earendil-works/pi-ai/models";
import type { Message as ModelMessage, SystemMessage } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { beforeEach, expect, it } from "vitest";
import { cloudRecheck, cloudTaskTiming, cloudTiming, setAgentDepsFactory } from "../src/agent-do.ts";
import { approvalTiming } from "../src/approvals/approvals.ts";
import { DELTA_PREFIX } from "../src/cloud/workspace.ts";
import { mergeSystemMessages } from "../src/memory/extension.ts";
import type { CallFrame, RunnerHello } from "../src/runner/protocol.ts";
import { openRunnerSocket, waitForRunner, waitForRunnerGone } from "./helpers.ts";

const faux = fauxProvider({ provider: "faux", models: [{ id: "tools" }] });

/** Each start of the fake cloud machine: the credential it was given, for the test to connect with. */
let starts: { token: string; home: string }[];
/** Set to make the fake cloud machine's starts throw, as a Box that could not start its container does. */
let startError: string | undefined;
/** How many times the fake cloud machine was asked to stop (a re-check that woke it does). */
let stops: number;

beforeEach(() => {
	starts = [];
	startError = undefined;
	stops = 0;
	cloudRecheck.ms = 30 * 60_000;
	cloudTiming.startMs = 5_000;
	cloudTiming.retryMs = 15_000;
	cloudTaskTiming.idleMs = 24 * 3_600_000;
	cloudTaskTiming.maxMs = 72 * 3_600_000;
	approvalTiming.waitMs = 30 * 60_000;
	setAgentDepsFactory(() => {
		const models = createModels();
		models.setProvider(faux.provider);
		return {
			models,
			model: { provider: "faux", modelId: "tools" },
			// No compactor model here: a long run's view goes ahead unsummarized at once rather than after 90 s.
			memory: { settleMs: 0 },
			cloud: {
				start: async (options) => {
					starts.push(options);
					if (startError !== undefined) throw new Error(startError);
				},
				touch: async () => {},
				stop: async () => void stops++,
			},
		};
	});
});

const MAC: RunnerHello = {
	type: "hello",
	runnerId: "mac",
	hostname: "test-mac",
	platform: "darwin",
	home: "/Users/test",
	version: "test",
	defaultCwd: "/Users/test/notes",
};
const CLOUD: RunnerHello = {
	type: "hello",
	runnerId: "cloud",
	hostname: "cloud",
	platform: "linux",
	home: "/Users/test",
	version: "test",
	access: { folders: [{ path: "~/notes", access: "read-write" }] },
	defaultCwd: "/Users/test/notes",
};

type Message = { role: string; content: unknown; isError?: boolean };
const text = (message: Message | undefined) => JSON.stringify(message?.content ?? "");

/**
 * A fake runner that records each call and answers it, or holds answers until released. With `dieOn`, it drops its
 * connection without answering that call (1-based), as a machine that ran out of memory does.
 */
async function runner(stub: DurableObjectStub, hello: RunnerHello, token?: string, paused = false, dieOn?: number, holdSaves = false, fails?: (command: string) => boolean) {
	const socket = await openRunnerSocket(stub, hello.runnerId, token);
	const calls: CallFrame[] = [];
	const saves: CallFrame[] = [];
	/** Every call, in the order it came, the machine's own housekeeping included. */
	const all: CallFrame[] = [];
	let releaseSaves!: () => void;
	const savesHeld = holdSaves ? new Promise<void>((resolve) => (releaseSaves = resolve)) : Promise.resolve();
	let release!: () => void;
	let hold: Promise<void> = paused ? new Promise((resolve) => (release = resolve)) : Promise.resolve();
	let died!: () => void;
	const dead = new Promise<void>((resolve) => (died = resolve));
	// A test may close the socket while an answer is on its way; that answer just goes nowhere.
	const send = socket.send.bind(socket);
	socket.send = (data: string) => (socket.readyState === WebSocket.OPEN ? send(data) : undefined);
	socket.addEventListener("message", async (event) => {
		const frame = JSON.parse(event.data as string);
		if (frame.type !== "call") return;
		all.push(frame);
		// Saving ~/cloud after a run (src/cloud/workspace.ts) is the machine's housekeeping, not the agent's calls.
		// So is reading where a push goes, before it is approved.
		const args = JSON.stringify(frame.args);
		if (fails?.(String(frame.args[0]))) {
			all.push(frame);
			socket.send(JSON.stringify({ type: "result", id: frame.id, ok: true, value: { exitCode: 3 } }));
			return;
		}
		if (/\.pi-term-|\.tmp-repos|find \/tmp\/|remote get-url/.test(args) && !args.includes("curl -fsS")) {
			saves.push(frame);
			await savesHeld;
			socket.send(JSON.stringify({ type: "result", id: frame.id, ok: false, error: { message: "not in this test" } }));
			return;
		}
		calls.push(frame);
		if (calls.length === dieOn) {
			socket.close(1011, "out of memory");
			return died();
		}
		await hold;
		socket.send(JSON.stringify({ type: "output", id: frame.id, text: `on ${hello.runnerId}\n` }));
		socket.send(JSON.stringify({ type: "result", id: frame.id, ok: true, value: { exitCode: 0 } }));
	});
	// Cut off by pi-term (its ~/cloud restore threw) before the test saw it connected.
	socket.addEventListener("close", () => died());
	socket.send(JSON.stringify(hello));
	await Promise.race([waitForRunner(stub, hello.hostname), dead]); // it may die on a call sent as soon as it said hello
	return {
		socket,
		calls,
		saves,
		all,
		/** Answer the held housekeeping calls (each fails, so the save gives up). */
		releaseSaves: () => releaseSaves?.(),
		/** Answer the calls held so far, and later ones at once. */
		resume() {
			release?.();
			hold = Promise.resolve();
		},
	};
}

/** The cloud machine the fake start asked for (its `nth` start), once the run reaches its first tool call. */
async function cloudStarted(stub: DurableObjectStub, paused = false, { nth = 1, dieOn, holdSaves, fails }: { nth?: number; dieOn?: number; holdSaves?: boolean; fails?: (command: string) => boolean } = {}) {
	for (let i = 0; i < 500 && starts.length < nth; i++) await new Promise((resolve) => setTimeout(resolve, 10));
	if (starts.length < nth) throw new Error(`the cloud machine was never started (${nth})`);
	return runner(stub, CLOUD, starts[nth - 1].token, paused, dieOn, holdSaves, fails);
}

/** Scripts `count` bash calls, then an answer; returns the tool results the model saw. */
function scriptBash(count: number) {
	const results: Message[] = [];
	faux.setResponses([
		...Array.from({ length: count }, (_, i) => (context: { messages: unknown[] }) => {
			const last = (context.messages as Message[]).findLast((m) => m.role === "toolResult");
			if (i > 0 && last) results.push(last);
			return fauxAssistantMessage([fauxToolCall("bash", { command: `step ${i}` })], { stopReason: "toolUse" });
		}),
		(context: { messages: unknown[] }) => {
			const last = (context.messages as Message[]).findLast((m) => m.role === "toolResult");
			if (last) results.push(last);
			return fauxAssistantMessage("done");
		},
	]);
	return results;
}

async function submit(stub: DurableObjectStub, text: string) {
	const response = await stub.fetch("https://agent/submit", { method: "POST", body: JSON.stringify({ text }) });
	return ((await response.json()) as { submissionId: number }).submissionId;
}

async function wait(stub: DurableObjectStub, submissionId: number) {
	return (await (await stub.fetch(`https://agent/wait?submission=${submissionId}`)).json()) as { status: string };
}

const busy = (stub: DurableObjectStub) => (stub as unknown as { cloudBusy(): Promise<boolean> }).cloudBusy();

it("runs tools on the cloud machine while the Mac is away, and says where they ran", async () => {
	const stub = env.AGENT.get(env.AGENT.idFromName("cloud-fallback"));
	const mac = await runner(stub, MAC);
	mac.socket.close(1001, "lid closed"); // the Mac has been here before, then fell asleep
	await waitForRunnerGone(stub, MAC.hostname);
	const results = scriptBash(1);
	const run = submit(stub, "write a note");
	const cloud = await cloudStarted(stub);
	const id = await run;
	expect((await wait(stub, id)).status).toBe("done");

	expect(cloud.calls.map((call) => call.cwd)).toEqual(["/Users/test/notes"]);
	expect(text(results[0])).toContain("on cloud");
	expect(text(results[0])).toContain("Ran on the cloud machine.");
	expect(await busy(stub)).toBe(false); // released when the run ended
});

it("uses the Mac when it is awake, without starting the cloud machine", async () => {
	const stub = env.AGENT.get(env.AGENT.idFromName("cloud-mac-first"));
	const mac = await runner(stub, MAC);
	const results = scriptBash(1);
	expect((await wait(stub, await submit(stub, "list files"))).status).toBe("done");

	expect(mac.calls).toHaveLength(1);
	expect(starts).toEqual([]);
	expect(text(results[0])).toContain("Ran on the user's computer.");
});

it("keeps a task on the cloud machine when the Mac wakes, for this run and the next, until the agent lets it go", async () => {
	const stub = env.AGENT.get(env.AGENT.idFromName("cloud-pinned"));
	const results = scriptBash(2);
	const run = submit(stub, "two steps");
	const cloud = await cloudStarted(stub, true);
	for (let i = 0; i < 200 && cloud.calls.length === 0; i++) await new Promise((resolve) => setTimeout(resolve, 10));
	expect(await busy(stub)).toBe(true); // the Box must not stop the machine mid-run

	const mac = await runner(stub, MAC); // the lid opens while step 0 is still running
	cloud.resume();
	expect((await wait(stub, await run)).status).toBe("done");
	expect(cloud.calls).toHaveLength(2);
	expect(mac.calls).toHaveLength(0);
	expect(results.map(text).every((t) => t.includes("Ran on the cloud machine."))).toBe(true);
	expect(await busy(stub)).toBe(false); // sticking to it does not keep the machine awake between runs

	// The next run (the user's "push it") goes where the work is, and the agent is told why.
	const next = scriptBash(1);
	expect((await wait(stub, await submit(stub, "push it"))).status).toBe("done");
	expect(mac.calls).toHaveLength(0);
	expect(cloud.calls).toHaveLength(3);
	expect(text(next[0])).toContain("this task stays on the cloud machine");

	// Done with it there: the run that lets go finishes on the cloud machine, and the one after uses the Mac.
	faux.setResponses([
		fauxAssistantMessage([fauxToolCall("bash", { command: "git status" })], { stopReason: "toolUse" }),
		fauxAssistantMessage([fauxToolCall("stay_on_cloud", { stay: false })], { stopReason: "toolUse" }),
		fauxAssistantMessage([fauxToolCall("bash", { command: "after" })], { stopReason: "toolUse" }),
		fauxAssistantMessage("done"),
	]);
	expect((await wait(stub, await submit(stub, "push and finish"))).status).toBe("done");
	expect(cloud.calls).toHaveLength(5);
	expect(mac.calls).toHaveLength(0);
	scriptBash(1);
	expect((await wait(stub, await submit(stub, "again"))).status).toBe("done");
	expect(mac.calls).toHaveLength(1);
});

it("lets a cloud task go after a day unused, and says the work may still be there", async () => {
	const stub = env.AGENT.get(env.AGENT.idFromName("cloud-task-expiry"));
	scriptBash(1);
	const run = submit(stub, "one step");
	const cloud = await cloudStarted(stub);
	expect((await wait(stub, await run)).status).toBe("done");
	const mac = await runner(stub, MAC);

	cloudTaskTiming.idleMs = 0;
	const results = scriptBash(1);
	expect((await wait(stub, await submit(stub, "later"))).status).toBe("done");
	expect(mac.calls).toHaveLength(1);
	expect(cloud.calls).toHaveLength(1);
	expect(text(results[0])).toContain("the cloud machine went unused for");
	expect(text(results[0])).toContain("stay_on_cloud with stay=true");
});

it("goes back to the cloud machine when the agent asks to, though the Mac is awake", async () => {
	const stub = env.AGENT.get(env.AGENT.idFromName("cloud-stay-true"));
	const mac = await runner(stub, MAC);
	faux.setResponses([fauxAssistantMessage([fauxToolCall("stay_on_cloud", { stay: true })], { stopReason: "toolUse" }), fauxAssistantMessage("ok")]);
	expect((await wait(stub, await submit(stub, "get the ticker work back"))).status).toBe("done");
	expect(starts).toEqual([]); // a tool that changes nothing on a machine starts none

	scriptBash(1);
	const run = submit(stub, "push it");
	const cloud = await cloudStarted(stub);
	expect((await wait(stub, await run)).status).toBe("done");
	expect(cloud.calls).toHaveLength(1);
	expect(mac.calls).toHaveLength(0);
});

it("pushes from the cloud machine when the user approves late, after the Mac came back (the lost-work incident)", async () => {
	const stub = env.AGENT.get(env.AGENT.idFromName("cloud-late-approval"));
	approvalTiming.waitMs = 300; // nobody answers in time
	const push = "cd ~/cloud/pi-term && git push -u origin pi/live-ticker 2>&1 | tail -5";
	let blocked = "";
	faux.setResponses([
		fauxAssistantMessage([fauxToolCall("bash", { command: "git commit -am ticker" })], { stopReason: "toolUse" }),
		fauxAssistantMessage([fauxToolCall("bash", { command: push })], { stopReason: "toolUse" }),
		(context: { messages: unknown[] }) => {
			blocked = text((context.messages as Message[]).findLast((m) => m.role === "toolResult"));
			return fauxAssistantMessage("The push is waiting for your OK.");
		},
	]);
	const run = submit(stub, "build the ticker and push it");
	const cloud = await cloudStarted(stub);
	expect((await wait(stub, await run)).status).toBe("done");
	expect(blocked).toContain("It still waits in the app");
	expect(blocked).toContain("only ~/cloud is kept");
	type Pending = { id: string; parkedAt?: number; runnerId?: string; kind?: string };
	const pending = async () => ((await (await stub.fetch("https://agent/approvals")).json()) as { pending: Pending[] }).pending;
	const [parked] = await pending();
	expect(parked).toMatchObject({ runnerId: "cloud", kind: "push", parkedAt: expect.any(Number) });

	const mac = await runner(stub, MAC); // the user is back at the Mac
	faux.setResponses([fauxAssistantMessage([fauxToolCall("bash", { command: push })], { stopReason: "toolUse" }), fauxAssistantMessage("Pushed.")]);
	const decided = await stub.fetch(`https://agent/approvals/${parked!.id}`, { method: "POST", body: JSON.stringify({ approve: true }) });
	expect(decided.status).toBe(200);
	// The approval starts the chat again; wait for that run's answer.
	const answered = async () => text(((await (await stub.fetch("https://agent/context")).json()) as Message[]).at(-1)).includes("Pushed.");
	for (let i = 0; i < 300 && !(await answered()); i++) await new Promise((resolve) => setTimeout(resolve, 10));

	expect(cloud.calls.map((call) => call.args[0])).toEqual(["git commit -am ticker", push]);
	expect(mac.calls).toHaveLength(0);
	expect(await pending()).toEqual([]); // the rerun went through without a second card
});

it("starts no cloud machine for a push the user denies before anything ran", async () => {
	const stub = env.AGENT.get(env.AGENT.idFromName("cloud-denied-push"));
	faux.setResponses([fauxAssistantMessage([fauxToolCall("bash", { command: "git push" })], { stopReason: "toolUse" }), fauxAssistantMessage("ok")]);
	const run = submit(stub, "push it");
	type Pending = { id: string; runnerId?: string };
	let pending: Pending[] = [];
	for (let i = 0; i < 200 && pending.length === 0; i++) {
		pending = ((await (await stub.fetch("https://agent/approvals")).json()) as { pending: Pending[] }).pending;
		if (pending.length === 0) await new Promise((resolve) => setTimeout(resolve, 10));
	}
	expect(pending[0]).toMatchObject({ runnerId: "cloud" }); // where it would run, the Mac being away
	await stub.fetch(`https://agent/approvals/${pending[0]!.id}`, { method: "POST", body: JSON.stringify({ approve: false }) });
	expect((await wait(stub, await run)).status).toBe("done");
	expect(starts).toEqual([]);

	// Nor is the chat now tied to the cloud machine: with the Mac back, the next run uses it.
	const mac = await runner(stub, MAC);
	scriptBash(1);
	expect((await wait(stub, await submit(stub, "list files"))).status).toBe("done");
	expect(mac.calls).toHaveLength(1);
	expect(starts).toEqual([]);
});

it("saves ~/cloud when a run on the cloud machine ends, and the next run waits for that save", async () => {
	const stub = env.AGENT.get(env.AGENT.idFromName("cloud-save-run-end"));
	scriptBash(1);
	const run = submit(stub, "one step");
	const cloud = await cloudStarted(stub, false, { holdSaves: true });
	expect((await wait(stub, await run)).status).toBe("done");
	for (let i = 0; i < 200 && cloud.saves.length === 0; i++) await new Promise((resolve) => setTimeout(resolve, 10));
	expect(String(cloud.saves[0]?.args[0])).toContain(".pi-term-saved"); // first, whether anything changed since the last save

	// The user writes again while that save is still packing: the run's first call waits for it.
	scriptBash(1);
	const next = submit(stub, "next step");
	await new Promise((resolve) => setTimeout(resolve, 200));
	expect(cloud.calls).toHaveLength(1);
	cloud.releaseSaves();
	expect((await wait(stub, await next)).status).toBe("done");
	expect(cloud.calls).toHaveLength(2);
});

it("restores the last full save and then each delta in order before the first call, and stores a delta after a call", async () => {
	const stub = env.AGENT.get(env.AGENT.idFromName("cloud-restore-deltas"));
	const run = runInDurableObject as unknown as (stub: DurableObjectStub, fn: (instance: unknown, state: DurableObjectState) => unknown) => Promise<unknown>;
	for (const n of [1, 2]) await env.FILES!.put(`${DELTA_PREFIX}${n}.tgz`, new Uint8Array([n]));
	await run(stub, (_instance, state) => {
		state.storage.kv.put("cloud-workspace", { savedAt: 1 });
		state.storage.kv.put("cloud-deltas", [`${DELTA_PREFIX}1.tgz`, `${DELTA_PREFIX}2.tgz`]);
	});
	scriptBash(1);
	const submitted = submit(stub, "carry on");
	const cloud = await cloudStarted(stub);
	expect((await wait(stub, await submitted)).status).toBe("done");

	const order = cloud.all.map((frame) => String(frame.args[0]));
	const restores = order.filter((command) => command.includes("curl -fsS"));
	expect(restores).toHaveLength(3);
	expect(restores[0]).toContain("--strip-components=1"); // the full save into ~/cloud
	expect(restores.slice(1).every((command) => command.includes("tar -xzf - -C '/Users/test' ||"))).toBe(true); // then the deltas
	const first = order.indexOf("step 0");
	expect(order.findIndex((command) => command.includes("touch cloud/.pi-term-delta"))).toBeLessThan(first); // settled before it
	// The call ran on the machine: what it changed is stored next (here the fake machine refuses it).
	expect(order.slice(first + 1).some((command) => command.includes(".pi-term-delta.new"))).toBe(true);
});

it("sets a delta that won't restore aside with every one after it, and unpacks them into a folder of their own next time", async () => {
	const stub = env.AGENT.get(env.AGENT.idFromName("cloud-delta-fails"));
	const run = runInDurableObject as unknown as (stub: DurableObjectStub, fn: (instance: unknown, state: DurableObjectState) => unknown) => Promise<unknown>;
	const keys = [1, 2, 3].map((n) => `${DELTA_PREFIX}fails-${n}.tgz`);
	for (const key of keys.slice(0, 2)) await env.FILES!.put(key, new Uint8Array([1]));
	await run(stub, (_instance, state) => {
		state.storage.kv.put("cloud-workspace", { savedAt: 1 });
		state.storage.kv.put("cloud-deltas", keys); // the third was recorded, but the object restarted before storing it
	});
	const results = scriptBash(1);
	const submitted = submit(stub, "carry on");
	// The first delta unpacks; the second will not, even when tried again, nor into a folder of its own this time.
	let deltaRestores = 0;
	const cloud = await cloudStarted(stub, false, {
		fails: (command) => (command.includes("tar -xzf - -C '/Users/test' ||") && ++deltaRestores > 1) || command.includes("cloud/recovered/"),
	});
	expect((await wait(stub, await submitted)).status).toBe("done");
	expect(deltaRestores).toBe(3); // the first, then the second twice; the third never stored, so never fetched
	expect(text(results[0])).toContain("could not be restored");
	expect(await env.FILES!.head(keys[1]!)).not.toBeNull(); // kept
	cloud.socket.close(1000, "stopped");
	await waitForRunnerGone(stub, CLOUD.hostname);

	// The next start puts it in a folder for the agent, not over its work, and drops it once there.
	const later = scriptBash(1);
	const again = submit(stub, "next");
	const next = await cloudStarted(stub, false, { nth: 2 });
	expect((await wait(stub, await again)).status).toBe("done");
	expect(next.all.map((frame) => String(frame.args[0])).some((command) => command.includes("cloud/recovered/fails-2"))).toBe(true);
	expect(text(later[0])).toContain("~/cloud/recovered/fails-2");
	expect(await env.FILES!.head(keys[1]!)).toBeNull();
});

it("uses a machine whose full copy would not restore with an empty ~/cloud, tells the agent, and saves nothing over it", async () => {
	const stub = env.AGENT.get(env.AGENT.idFromName("cloud-base-fails"));
	const run = runInDurableObject as unknown as (stub: DurableObjectStub, fn: (instance: unknown, state: DurableObjectState) => unknown) => Promise<unknown>;
	await run(stub, (_instance, state) => state.storage.kv.put("cloud-workspace", { savedAt: 1 }));
	const results = scriptBash(1);
	const submitted = submit(stub, "carry on");
	const cloud = await cloudStarted(stub, false, { fails: (command) => command.includes("--strip-components=1") });
	expect((await wait(stub, await submitted)).status).toBe("done");
	// The call ran there, and the agent was told ~/cloud is empty: another start would find the same broken copy.
	expect(results[0].isError).toBeFalsy();
	expect(cloud.calls.map((call) => String(call.args[0]))).toContain("step 0");
	expect(text(results[0])).toContain("nothing here is saved over it");
	expect(cloud.socket.readyState).toBe(WebSocket.OPEN);
	// Not a failed start: no failure recorded, no mark.
	expect(await run(stub, (_instance, state) => state.storage.kv.get("cloud-start-failed"))).toBeUndefined();
	expect(await run(stub, (_instance, state) => state.storage.kv.get("cloud-unavailable"))).toBeUndefined();
	const saved = (stub as unknown as { saveCloudWorkspace(): Promise<{ saved: boolean; error?: string }> }).saveCloudWorkspace();
	expect(await saved).toEqual({ saved: false, error: "not restored" });
	expect(cloud.all.map((frame) => String(frame.args[0])).some((command) => command.includes("-czf cloud/.pi-term-workspace.tgz"))).toBe(false);
	expect(await run(stub, (_instance, state) => state.storage.kv.get("cloud-restore-incomplete"))).toBe(true);
});

it("reports the cloud machine offline when it does not come up", async () => {
	const stub = env.AGENT.get(env.AGENT.idFromName("cloud-never"));
	cloudTiming.startMs = 200;
	const results = scriptBash(1);
	expect((await wait(stub, await submit(stub, "write a note"))).status).toBe("done");

	expect(starts).toHaveLength(1);
	expect(results[0].isError).toBe(true);
	expect(text(results[0])).toContain("The cloud machine is offline");
});

it("does not start the cloud machine for a message that needs no tools", async () => {
	const stub = env.AGENT.get(env.AGENT.idFromName("cloud-chat-only"));
	faux.setResponses([fauxAssistantMessage("hello!")]);
	expect((await wait(stub, await submit(stub, "hi"))).status).toBe("done");
	expect(starts).toEqual([]); // containers bill while running; a chat turn must not start one
});

it("starts a cloud run in the cloud machine's own folder, not one only the Mac grants", async () => {
	// Never seen any machine: nothing to guess from but "/".
	const fresh = env.AGENT.get(env.AGENT.idFromName("cloud-cwd-fresh"));
	scriptBash(1);
	const first = submit(fresh, "write a note");
	const cloud = await cloudStarted(fresh);
	expect((await wait(fresh, await first)).status).toBe("done");
	expect(cloud.calls.map((call) => call.cwd)).toEqual(["/Users/test/notes"]);

	// The Mac starts somewhere the cloud machine does not have.
	starts.length = 0;
	const stub = env.AGENT.get(env.AGENT.idFromName("cloud-cwd-mac"));
	const mac = await runner(stub, { ...MAC, defaultCwd: "/Users/test/code/project" });
	mac.socket.close(1001, "lid closed");
	await waitForRunnerGone(stub, MAC.hostname);
	scriptBash(1);
	const run = submit(stub, "write a note");
	const other = await cloudStarted(stub);
	expect((await wait(stub, await run)).status).toBe("done");
	expect(other.calls.map((call) => call.cwd)).toEqual(["/Users/test/notes"]);
});

it("restarts the cloud machine once when it stops mid-run, and tells the agent what came back", async () => {
	const stub = env.AGENT.get(env.AGENT.idFromName("cloud-restart"));
	const results = scriptBash(3);
	const run = submit(stub, "install and test");
	await cloudStarted(stub, false, { dieOn: 2 }); // step 1 (say, npm ci) takes the machine down
	const second = await cloudStarted(stub, false, { nth: 2 });
	expect((await wait(stub, await run)).status).toBe("done");

	expect(results[1].isError).toBe(true); // the call the machine died on
	expect(second.calls).toHaveLength(1); // step 2 ran on the new machine
	expect(text(results[2])).toContain("on cloud");
	expect(text(results[2])).toContain("is back as of your last finished call; the call it died on");
	expect(text(results[2])).toContain("files in ~/workspace not yet synced");
	expect(starts).toHaveLength(2);
});

it("does not restart the cloud machine a second time in the same run", async () => {
	const stub = env.AGENT.get(env.AGENT.idFromName("cloud-restart-once"));
	const results = scriptBash(4);
	const run = submit(stub, "install and test");
	await cloudStarted(stub, false, { dieOn: 2 });
	await cloudStarted(stub, false, { nth: 2, dieOn: 1 });
	expect((await wait(stub, await run)).status).toBe("done");

	expect(starts).toHaveLength(2);
	expect(results[2].isError).toBe(true);
	expect(text(results[3])).toContain("The cloud machine is offline");
	// Its one crash restart is spent: not a failed wake, so the machine is not marked unavailable.
	expect(text(results[3])).toContain("is not restarted again in this run");
	expect(await markOf(stub)).toBeUndefined();

	// The next run starts it afresh.
	scriptBash(1);
	const next = submit(stub, "again");
	const third = await cloudStarted(stub, false, { nth: 3 });
	expect((await wait(stub, await next)).status).toBe("done");
	expect(third.calls).toHaveLength(1);
});

/** Scripts tool calls, then an answer; returns the tool results the model saw, one per call. A call waits for its `held`. */
function script(calls: { name: string; args: Record<string, string>; held?: Promise<void> }[]) {
	const results: Message[] = [];
	faux.setResponses([
		...calls.map((call, i) => async (context: { messages: unknown[] }) => {
			const last = (context.messages as Message[]).findLast((m) => m.role === "toolResult");
			if (i > 0 && last) results.push(last);
			await call.held;
			return fauxAssistantMessage([fauxToolCall(call.name, call.args)], { stopReason: "toolUse" });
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
const cloudMachine = (action: "status" | "start") => ({ name: "cloud_machine", args: { action } });

it("tries a failed start again in the same run, and the call goes ahead once it is up", async () => {
	const stub = env.AGENT.get(env.AGENT.idFromName("cloud-start-retry"));
	cloudTiming.startMs = 200;
	cloudTiming.retryMs = 0;
	const results = scriptBash(1);
	const run = submit(stub, "write a note");
	// The first start never says hello; the call starts it again, and that one does.
	const second = await cloudStarted(stub, false, { nth: 2 });
	expect((await wait(stub, await run)).status).toBe("done");

	expect(starts).toHaveLength(2);
	expect(results[0].isError).toBeFalsy();
	expect(text(results[0])).toContain("on cloud");
	expect(second.calls).toHaveLength(1);
	// It never came up for this run before: not a crash, so no crash notice.
	expect(text(results[0])).not.toContain("stopped responding");
});

it("tries a failed start at most three times a run, says why it failed, then stops using the cloud machine", async () => {
	const stub = env.AGENT.get(env.AGENT.idFromName("cloud-start-bounded"));
	cloudTiming.startMs = 100;
	cloudTiming.retryMs = 0;
	startError = "no capacity in this region";
	const results = scriptBash(4);
	expect((await wait(stub, await submit(stub, "write a note"))).status).toBe("done");

	expect(starts).toHaveLength(3);
	expect(results.every((result) => result.isError)).toBe(true);
	expect(text(results[0])).toContain("The cloud machine is offline");
	expect(text(results[0])).toContain("Its last start failed");
	expect(text(results[0])).toContain("no capacity in this region");
	expect(text(results[0])).toContain('cloud_machine with action \\"start\\"');
	// The third failed start marks it unavailable; the call after it doesn't start it again.
	expect(text(results[2])).toContain("No machine is available: the cloud machine failed to start at");
	expect(text(results[3])).toContain("No machine is available");

	// The next run doesn't try the cloud machine: with the Mac asleep, its tools fail at once, saying why.
	startError = undefined;
	const next = scriptBash(1);
	expect((await wait(stub, await submit(stub, "again"))).status).toBe("done");
	expect(starts).toHaveLength(3);
	expect(next[0].isError).toBe(true);
	expect(text(next[0])).toMatch(/No machine is available: the cloud machine failed to start at 20\d\d-[^ ]+ \(no capacity in this region\) and the computer is asleep/);
});

it("records a start that never says hello, and spaces the next try", async () => {
	const stub = env.AGENT.get(env.AGENT.idFromName("cloud-start-spaced"));
	cloudTiming.startMs = 200;
	const results = scriptBash(2);
	expect((await wait(stub, await submit(stub, "write a note"))).status).toBe("done");

	// Calls right after the failure don't start it again: the next try waits retryMs (cloud_machine start waits it out).
	expect(starts).toHaveLength(1);
	expect(text(results[0])).toContain("no hello within 0.2 s");
	expect(text(results[1])).toContain("cloud_machine with action");
});

it("cloud_machine start waits out the spacing and wakes the machine; bash then runs there", async () => {
	const stub = env.AGENT.get(env.AGENT.idFromName("cloud-tool-start"));
	cloudTiming.startMs = 200;
	cloudTiming.retryMs = 300;
	const mac = await runner(stub, MAC);
	// The chat's work is on the cloud machine, so it stays there with the Mac awake.
	faux.setResponses([fauxAssistantMessage([fauxToolCall("stay_on_cloud", { stay: true })], { stopReason: "toolUse" }), fauxAssistantMessage("ok")]);
	expect((await wait(stub, await submit(stub, "back to the cloud work"))).status).toBe("done");

	startError = "container failed to start";
	const results = script([bash("git status"), cloudMachine("start"), bash("ls")]);
	const run = submit(stub, "push it");
	for (let i = 0; i < 500 && starts.length < 1; i++) await new Promise((resolve) => setTimeout(resolve, 10));
	startError = undefined;
	const cloud = await cloudStarted(stub, false, { nth: 2 });
	expect((await wait(stub, await run)).status).toBe("done");

	expect(results[0].isError).toBe(true);
	expect(text(results[0])).toContain("container failed to start");
	// The [warn] line says to try cloud_machine before giving up.
	expect(text(results[0])).toContain("which did not start (container failed to start). Call cloud_machine with action");
	expect(results[1].isError).toBeFalsy();
	expect(text(results[1])).toContain("The cloud machine is up");
	expect(text(results[2])).toContain("on cloud");
	expect(cloud.calls).toHaveLength(1);
	expect(mac.calls).toHaveLength(0);
	expect(starts).toHaveLength(2);
});

it("cloud_machine status says what the machine is doing without starting it, and start wakes it", async () => {
	const stub = env.AGENT.get(env.AGENT.idFromName("cloud-tool-status"));
	const results = script([cloudMachine("status"), cloudMachine("start"), cloudMachine("status")]);
	const run = submit(stub, "is the cloud up?");
	const cloud = await cloudStarted(stub);
	expect((await wait(stub, await run)).status).toBe("done");

	expect(text(results[0])).toContain("The cloud machine is stopped");
	expect(text(results[0])).toContain("No tool has run on a machine yet in this run; they would use the cloud machine");
	expect(text(results[0])).toContain("The user's computer is offline");
	expect(text(results[1])).toContain("The cloud machine is up");
	expect(text(results[2])).toContain("The cloud machine is up (since");
	expect(text(results[2])).toContain("This run's tools use the cloud machine");
	expect(starts).toHaveLength(1);
	expect(cloud.calls).toHaveLength(0);
});

it("cloud_machine start refuses a run whose tools use the user's computer", async () => {
	const stub = env.AGENT.get(env.AGENT.idFromName("cloud-tool-mac"));
	await runner(stub, MAC);
	const results = script([cloudMachine("start"), cloudMachine("status")]);
	expect((await wait(stub, await submit(stub, "start the cloud"))).status).toBe("done");

	expect(results[0].isError).toBe(true);
	expect(text(results[0])).toContain("This run's tools use the user's computer");
	expect(text(results[1])).toContain("they would use the user's computer");
	expect(text(results[1])).toContain("The user's computer is online");
	expect(starts).toEqual([]);
});

/** The tools a request offered the model. */
function toolsOf(context: unknown): string[] {
	const messages = (context as { messages: ModelMessage[] }).messages;
	const system = mergeSystemMessages(messages.filter((m): m is SystemMessage => m.role === "system"));
	return (system?.toolsAdded ?? []).map((tool) => tool.name);
}

it("offers cloud_machine with the machine tools only", async () => {
	const stub = env.AGENT.get(env.AGENT.idFromName("cloud-tool-offered"));
	const make = async (extensions: string[]) => {
		const response = await stub.fetch("https://agent/agents", { method: "POST", body: JSON.stringify({ name: `Agent ${extensions.join(" ")}`, avatar: "A", purpose: "test", model: { provider: "faux", modelId: "tools" }, extensions }) });
		expect(response.status).toBe(201);
		return ((await response.json()) as { conversationId: number }).conversationId;
	};
	const seen: Record<string, string[]> = {};
	const ask = async (who: string, conversation?: number) => {
		faux.setResponses([(context: unknown) => ((seen[who] = toolsOf(context)), fauxAssistantMessage("hi"))]);
		const response = await stub.fetch(`https://agent/submit${conversation === undefined ? "" : `?conversation=${conversation}`}`, { method: "POST", body: JSON.stringify({ text: "hello" }) });
		await wait(stub, ((await response.json()) as { submissionId: number }).submissionId);
	};
	await ask("main");
	await ask("shell", await make(["coding-tools"]));
	await ask("web", await make(["web"]));

	expect(seen.main).toEqual(expect.arrayContaining(["bash", "stay_on_cloud", "cloud_machine"]));
	expect(seen.shell).toEqual(expect.arrayContaining(["bash", "cloud_machine"]));
	expect(seen.web).not.toContain("cloud_machine");
	expect(seen.web).not.toContain("bash");
});

const run = runInDurableObject as unknown as <T>(stub: DurableObjectStub, fn: (instance: any, state: DurableObjectState) => T | Promise<T>) => Promise<T>;
const markOf = (stub: DurableObjectStub) => run(stub, (_instance, state) => state.storage.kv.get<{ at: number; reason: string; checkedAt: number }>("cloud-unavailable"));
const mark = (stub: DurableObjectStub, ago: number, reason = "container failed to start") =>
	run(stub, (_instance, state) => state.storage.kv.put("cloud-unavailable", { at: Date.now() - ago, reason, checkedAt: Date.now() - ago }));

it("after a failed wake, the task pinned to the cloud moves to the Mac at once, and later runs skip the cloud", async () => {
	const stub = env.AGENT.get(env.AGENT.idFromName("cloud-unavailable-moves"));
	cloudTiming.startMs = 100;
	cloudTiming.retryMs = 0;
	const mac = await runner(stub, MAC);
	faux.setResponses([fauxAssistantMessage([fauxToolCall("stay_on_cloud", { stay: true })], { stopReason: "toolUse" }), fauxAssistantMessage("ok")]);
	expect((await wait(stub, await submit(stub, "back to the cloud work"))).status).toBe("done");

	startError = "container failed to start";
	const results = scriptBash(3);
	expect((await wait(stub, await submit(stub, "push it"))).status).toBe("done");
	expect(starts).toHaveLength(3);
	expect(results[0].isError).toBe(true);
	// The third start fails: the machine is marked, and the task's next call runs on the Mac, without its cloud work.
	expect(text(results[1])).toContain("Tools use the user's computer (online) instead, from the next call");
	expect(results.slice(1).map(text).join("")).toContain("so pi-term stops using it until a check starts it");
	expect(results[2].isError).toBeFalsy();
	expect(text(results[2])).toContain("on mac");
	expect(mac.calls).toHaveLength(1);
	const marked = await markOf(stub);
	expect(marked?.reason).toBe("container failed to start");
	// It armed the re-check.
	expect(await run(stub, (_instance, state) => state.storage.getAlarm())).toBeLessThanOrEqual(marked!.checkedAt + cloudRecheck.ms);
	// The task ended as stay_on_cloud stay=false ends it.
	expect(await run(stub, (_instance, state) => state.storage.kv.get("cloud-task"))).toBeUndefined();

	// A new run, and an agent's, go to the Mac without touching the cloud machine; stay_on_cloud stay=true says why.
	startError = undefined;
	const later = script([bash("ls"), { name: "stay_on_cloud", args: { stay: true } as unknown as Record<string, string> }, cloudMachine("status")]);
	expect((await wait(stub, await submit(stub, "and now"))).status).toBe("done");
	expect(text(later[0])).toContain("on mac");
	expect(text(later[1])).toContain("pi-term does not use it until a check starts it");
	expect(text(later[2])).toContain("pi-term is not using it: a wake failed");
	expect(text(later[2])).toContain("container failed to start");
	expect(text(later[2])).toContain("the next automatic check is at");
	expect(await run(stub, (instance) => instance.wouldUseCloud(0))).toBe(false);
	expect(starts).toHaveLength(3);
	expect(mac.calls).toHaveLength(2);
});

it("a failing cloud_machine start marks the cloud machine; a later one that starts it clears the mark, and the run goes on there", async () => {
	const stub = env.AGENT.get(env.AGENT.idFromName("cloud-unavailable-wake"));
	cloudTiming.startMs = 200;
	cloudTiming.retryMs = 0;
	startError = "no capacity";
	let release!: () => void;
	const held = new Promise<void>((resolve) => (release = resolve));
	const results = script([cloudMachine("start"), bash("ls"), { ...cloudMachine("start"), held }, bash("ls")]);
	const submitted = submit(stub, "work while the Mac sleeps");
	// The tool's start (choosing the machine starts it) fails: marked at once, though the run had starts left.
	for (let i = 0; i < 500 && results.length < 2; i++) await new Promise((resolve) => setTimeout(resolve, 10));
	expect(starts).toHaveLength(1);
	expect(results[0].isError).toBe(true);
	expect(text(results[0])).toContain("The cloud machine did not start. Its start failed at");
	expect(text(results[1])).toContain("No machine is available: the cloud machine failed to start");
	expect((await markOf(stub))?.reason).toBe("no capacity");
	// The agent's check is the one start allowed while marked.
	startError = undefined;
	release();
	const cloud = await cloudStarted(stub, false, { nth: 2 });
	expect((await wait(stub, await submitted)).status).toBe("done");
	expect(text(results[2])).toContain("The cloud machine is up again: this run's tools use it from now on");
	expect(results[3].isError).toBeFalsy();
	expect(text(results[3])).toContain("on cloud");
	expect(cloud.calls).toHaveLength(1);
	expect(await markOf(stub)).toBeUndefined();
	expect(starts).toHaveLength(2);
});

it("re-checks a cloud machine marked unavailable at most every 30 minutes, and stops it again when nothing needs it", async () => {
	const stub = env.AGENT.get(env.AGENT.idFromName("cloud-unavailable-recheck"));
	cloudTiming.startMs = 200;
	cloudTiming.retryMs = 0;
	// Not yet due: nothing is started.
	await mark(stub, 10 * 60_000);
	await run(stub, (instance) => instance.recheckCloud());
	expect(starts).toHaveLength(0);
	expect(await run(stub, (instance) => instance.nextDue())).toBe((await markOf(stub))!.checkedAt + cloudRecheck.ms);

	// Due, and it fails again: the mark is renewed with the new reason, and the next check is 30 minutes on.
	await mark(stub, 31 * 60_000);
	startError = "still no capacity";
	await run(stub, (instance) => instance.recheckCloud());
	expect(starts).toHaveLength(1);
	const renewed = await markOf(stub);
	expect(renewed?.reason).toBe("still no capacity");
	expect(Date.now() - renewed!.checkedAt).toBeLessThan(5_000);
	await run(stub, (instance) => instance.recheckCloud());
	expect(starts).toHaveLength(1);

	// Due, and it starts: the mark is cleared, and the machine stopped again since no run uses it.
	await mark(stub, 31 * 60_000);
	startError = undefined;
	const checked = run(stub, (instance) => instance.recheckCloud());
	await cloudStarted(stub, false, { nth: 2 });
	await checked;
	expect(await markOf(stub)).toBeUndefined();
	expect(stops).toBe(1);
	expect(await run(stub, (instance) => instance.recheckDue())).toBeUndefined();
});

it("the alarm runs the cloud re-check", async () => {
	const stub = env.AGENT.get(env.AGENT.idFromName("cloud-unavailable-alarm"));
	cloudTiming.startMs = 100;
	startError = "no capacity";
	await mark(stub, 31 * 60_000);
	await run(stub, (instance) => instance.alarm());
	expect(starts).toHaveLength(1);
	expect((await markOf(stub))?.reason).toBe("no capacity");
});

it("an agent's run skips a cloud machine marked unavailable too: with the Mac asleep its tools fail at once", async () => {
	const stub = env.AGENT.get(env.AGENT.idFromName("cloud-unavailable-agent"));
	await mark(stub, 60_000, "no capacity");
	const response = await stub.fetch("https://agent/agents", { method: "POST", body: JSON.stringify({ name: "Builder", avatar: "B", purpose: "test", model: { provider: "faux", modelId: "tools" }, extensions: ["coding-tools"] }) });
	const { conversationId } = (await response.json()) as { conversationId: number };
	const results = script([bash("ls")]);
	const submitted = await stub.fetch(`https://agent/submit?conversation=${conversationId}`, { method: "POST", body: JSON.stringify({ text: "build it" }) });
	expect((await wait(stub, ((await submitted.json()) as { submissionId: number }).submissionId)).status).toBe("done");
	expect(results[0].isError).toBe(true);
	expect(text(results[0])).toContain("No machine is available: the cloud machine failed to start at");
	expect(text(results[0])).toContain("(no capacity)");
	expect(starts).toHaveLength(0);
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const commands = (machine: { all: CallFrame[] }) => machine.all.map((frame) => String(frame.args[0]));

it("a hello after its start gave up restores ~/cloud before the machine counts as up, and only then clears a failed wake", async () => {
	const stub = env.AGENT.get(env.AGENT.idFromName("cloud-late-hello"));
	cloudTiming.startMs = 200;
	await run(stub, (_instance, state) => state.storage.kv.put("cloud-workspace", { savedAt: 1 }));
	const results = scriptBash(1);
	expect((await wait(stub, await submit(stub, "write a note"))).status).toBe("done");
	expect(text(results[0])).toContain("no hello within 0.2 s");
	await mark(stub, 60_000);

	// The machine says hello late; its restore is held.
	const late = await runner(stub, CLOUD, starts[0].token, true);
	for (let i = 0; i < 200 && !commands(late).some((command) => command.includes("--strip-components=1")); i++) await sleep(10);
	expect(commands(late).some((command) => command.includes("--strip-components=1"))).toBe(true);
	// Not ready yet: the mark and the failed start stay, and nothing is saved over the saved copy.
	expect(await markOf(stub)).toBeDefined();
	expect(await run(stub, (_instance, state) => state.storage.kv.get("cloud-start-failed"))).toBeDefined();
	expect(await (stub as unknown as { saveCloudWorkspace(): Promise<{ saved: boolean; error?: string }> }).saveCloudWorkspace()).toEqual({ saved: false, error: "not restored" });
	late.resume();
	for (let i = 0; i < 200 && (await markOf(stub)) !== undefined; i++) await sleep(10);
	expect(await markOf(stub)).toBeUndefined();
	expect(await run(stub, (_instance, state) => state.storage.kv.get("cloud-start-failed"))).toBeUndefined();
	expect(starts).toHaveLength(1);
});

it("a run's call waits for a late-hello machine's restore, and goes ahead once ~/cloud is back", async () => {
	const stub = env.AGENT.get(env.AGENT.idFromName("cloud-late-hello-gate"));
	cloudTiming.startMs = 200;
	await run(stub, (_instance, state) => state.storage.kv.put("cloud-workspace", { savedAt: 1 }));
	scriptBash(1);
	expect((await wait(stub, await submit(stub, "write a note"))).status).toBe("done");

	const late = await runner(stub, CLOUD, starts[0].token, true);
	const results = scriptBash(1);
	const next = submit(stub, "carry on");
	await sleep(300);
	// The restore is held: the run's call is not sent before it, and no second start replaced the machine.
	expect(commands(late)).not.toContain("step 0");
	expect(starts).toHaveLength(1);
	late.resume();
	expect((await wait(stub, await next)).status).toBe("done");
	const order = commands(late);
	expect(order.findIndex((command) => command.includes("--strip-components=1"))).toBeLessThan(order.indexOf("step 0"));
	expect(text(results[0])).toContain("on cloud");
	expect(starts).toHaveLength(1);
});

it("a retry waiting out its spacing does not start a machine marked unavailable meanwhile", async () => {
	const stub = env.AGENT.get(env.AGENT.idFromName("cloud-retry-marked"));
	cloudTiming.startMs = 100;
	cloudTiming.retryMs = 800;
	startError = "no capacity";
	const results = script([bash("ls"), cloudMachine("start")]);
	const submitted = submit(stub, "work");
	for (let i = 0; i < 500 && results.length < 1; i++) await sleep(10);
	// cloud_machine start is waiting out the spacing when another conversation's wake fails.
	await sleep(250);
	await mark(stub, 0, "failed elsewhere");
	expect((await wait(stub, await submitted)).status).toBe("done");
	expect(starts).toHaveLength(1);
	expect(results[1].isError).toBe(true);
	expect(text(results[1])).toContain("failed elsewhere");
});

it("a check waiting out its spacing does not put back a mark that a ready machine cleared meanwhile", async () => {
	const stub = env.AGENT.get(env.AGENT.idFromName("cloud-check-stale-mark"));
	cloudTiming.startMs = 200;
	scriptBash(1);
	expect((await wait(stub, await submit(stub, "write a note"))).status).toBe("done");
	cloudTiming.retryMs = 800;
	await mark(stub, 0);
	const results = script([cloudMachine("start")]);
	const submitted = submit(stub, "is it up?");
	await sleep(300);
	// The earlier start's machine says hello late, while the check waits: ready, it clears the mark.
	await runner(stub, CLOUD, starts[0].token);
	for (let i = 0; i < 200 && (await markOf(stub)) !== undefined; i++) await sleep(10);
	expect((await wait(stub, await submitted)).status).toBe("done");
	expect(text(results[0])).toContain("The cloud machine is up again");
	expect(await markOf(stub)).toBeUndefined();
	expect(await run(stub, (instance) => instance.wouldUseCloud(0))).toBe(true);
	expect(starts).toHaveLength(1);
});

it("the agents' checks of a machine marked unavailable are bounded until the automatic one, whoever asks", async () => {
	const stub = env.AGENT.get(env.AGENT.idFromName("cloud-check-budget"));
	cloudTiming.startMs = 100;
	cloudTiming.retryMs = 0;
	startError = "no capacity";
	await mark(stub, 60_000);
	const results = script(Array.from({ length: 5 }, () => cloudMachine("start")));
	expect((await wait(stub, await submit(stub, "wake it"))).status).toBe("done");
	expect(starts).toHaveLength(cloudRecheck.checks);
	expect(results.slice(0, 3).every((result) => text(result).includes("still did not start"))).toBe(true);
	expect(text(results[3])).toContain("as many as pi-term allows");
	expect(text(results[4])).toContain("The next automatic check is at");
	// Another conversation's run gets no more.
	const again = script([cloudMachine("start")]);
	expect((await wait(stub, await submit(stub, "and now?"))).status).toBe("done");
	expect(text(again[0])).toContain("as many as pi-term allows");
	expect(starts).toHaveLength(cloudRecheck.checks);

	// The automatic check still runs when due, and the agents' checks count afresh from it.
	await run(stub, (_instance, state) => {
		const marked = state.storage.kv.get<{ at: number; reason: string; checkedAt: number }>("cloud-unavailable")!;
		state.storage.kv.put("cloud-unavailable", { ...marked, checkedAt: Date.now() - 31 * 60_000 });
	});
	await run(stub, (instance) => instance.recheckCloud());
	expect(starts).toHaveLength(cloudRecheck.checks + 1);
	expect((await run(stub, (_instance, state) => state.storage.kv.get<{ checks?: number }>("cloud-unavailable")))?.checks).toBe(0);
});

it("spaces the agents' checks of a machine marked unavailable further each time", async () => {
	const stub = env.AGENT.get(env.AGENT.idFromName("cloud-check-spaced"));
	cloudTiming.startMs = 50;
	cloudTiming.retryMs = 100;
	startError = "no capacity";
	await mark(stub, 60_000);
	const at: number[] = [];
	const results = script(Array.from({ length: 3 }, () => cloudMachine("start")));
	const submitted = submit(stub, "wake it");
	for (let i = 0; i < 500 && starts.length < 3; i++) {
		if (starts.length > at.length) at.push(Date.now());
		await sleep(5);
	}
	at.push(Date.now());
	expect((await wait(stub, await submitted)).status).toBe("done");
	expect(results).toHaveLength(3);
	// 100 ms after the second failure, then 200 ms after the third.
	expect(at[1]! - at[0]!).toBeGreaterThanOrEqual(140);
	expect(at[2]! - at[1]!).toBeGreaterThanOrEqual(240);
});

it("leaves cloud_machine out for an agent whose allowlist keeps no machine tool", async () => {
	const stub = env.AGENT.get(env.AGENT.idFromName("cloud-tool-allowlist"));
	const make = async (tools: string[]) => {
		const response = await stub.fetch("https://agent/agents", { method: "POST", body: JSON.stringify({ name: `Agent ${tools.join(" ")}`, avatar: "A", purpose: "test", model: { provider: "faux", modelId: "tools" }, extensions: ["web", "coding-tools"], tools }) });
		expect(response.status).toBe(201);
		return ((await response.json()) as { conversationId: number }).conversationId;
	};
	const seen: Record<string, string[]> = {};
	const ask = async (who: string, conversation: number) => {
		faux.setResponses([(context: unknown) => ((seen[who] = toolsOf(context)), fauxAssistantMessage("hi"))]);
		const response = await stub.fetch(`https://agent/submit?conversation=${conversation}`, { method: "POST", body: JSON.stringify({ text: "hello" }) });
		await wait(stub, ((await response.json()) as { submissionId: number }).submissionId);
	};
	await ask("web", await make(["web_search"]));
	await ask("read", await make(["read"]));
	expect(seen.web).not.toContain("cloud_machine");
	expect(seen.web).not.toContain("read");
	expect(seen.read).toEqual(expect.arrayContaining(["read", "cloud_machine"]));
	expect(seen.read).not.toContain("bash");
});

it("a check whose machine's full copy won't restore clears the mark: the machine is used with an empty ~/cloud", async () => {
	const stub = env.AGENT.get(env.AGENT.idFromName("cloud-check-unrestored"));
	cloudTiming.retryMs = 0;
	await run(stub, (_instance, state) => state.storage.kv.put("cloud-workspace", { savedAt: 1 }));
	await mark(stub, 60_000);
	const results = script([cloudMachine("start"), bash("ls")]);
	const submitted = submit(stub, "wake it");
	const cloud = await cloudStarted(stub, false, { fails: (command) => command.includes("--strip-components=1") });
	expect((await wait(stub, await submitted)).status).toBe("done");
	expect(results[0].isError).toBeFalsy();
	expect(text(results[0])).toContain("up again");
	expect(await markOf(stub)).toBeUndefined();
	expect(await run(stub, (_instance, state) => state.storage.kv.get("cloud-start-failed"))).toBeUndefined();
	expect(commands(cloud)).toContain("ls");
	expect(await run(stub, (_instance, state) => state.storage.kv.get("cloud-restore-incomplete"))).toBe(true);
});

it("a restore that throws leaves the machine unready: the call fails with why, and a failed-wake mark stays", async () => {
	const stub = env.AGENT.get(env.AGENT.idFromName("cloud-restore-throws"));
	await run(stub, (instance) => {
		instance.restoreCloudWorkspaceNow = async () => {
			throw new Error("the bucket went away");
		};
	});
	await mark(stub, 60_000);
	cloudTiming.retryMs = 0;
	const results = script([cloudMachine("start")]);
	const submitted = submit(stub, "wake it");
	const cloud = await cloudStarted(stub);
	expect((await wait(stub, await submitted)).status).toBe("done");
	expect(results[0].isError).toBe(true);
	expect((await markOf(stub))?.reason).toBe("~/cloud could not be restored (the bucket went away)");
	expect(await run(stub, (_instance, state) => state.storage.kv.get("cloud-restore-incomplete"))).toBe(true);
	expect(cloud.socket.readyState).not.toBe(WebSocket.OPEN);
	expect(await run(stub, (instance) => instance.cloudReady())).toBe(false);
});

it("an already-cancelled check starts nothing and spends no check; one that finds a start under way leaves it running", async () => {
	const stub = env.AGENT.get(env.AGENT.idFromName("cloud-check-aborted"));
	cloudTiming.retryMs = 0;
	await mark(stub, 60_000);
	const cancelled = () => {
		const controller = new AbortController();
		controller.abort();
		return controller.signal;
	};
	expect(await run(stub, (instance) => instance.checkCloud(cancelled(), true))).toEqual({ up: false, reason: "stopped" });
	expect(await run(stub, (instance) => instance.startCloud(cancelled()))).toEqual({ up: false, reason: "stopped" });
	expect(starts).toHaveLength(0);
	expect((await run(stub, (_instance, state) => state.storage.kv.get<{ checks?: number }>("cloud-unavailable")))?.checks).toBeUndefined();

	// A start already under way (the automatic check's): a cancelled caller returns, and the start goes on.
	const checking = run(stub, (instance) => instance.checkCloud(undefined, false));
	for (let i = 0; i < 200 && starts.length < 1; i++) await sleep(10);
	expect(await run(stub, (instance) => instance.checkCloud(cancelled(), true))).toEqual({ up: false, reason: "stopped" });
	await runner(stub, CLOUD, starts[0]!.token);
	expect(await checking).toEqual({ up: true });
	expect(starts).toHaveLength(1);
	expect(await markOf(stub)).toBeUndefined();
});
