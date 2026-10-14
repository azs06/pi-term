import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { beforeEach, expect, it } from "vitest";
import { cloudTaskTiming, cloudTiming, setAgentDepsFactory } from "../src/agent-do.ts";
import { approvalTiming } from "../src/approvals/approvals.ts";
import { DELTA_PREFIX } from "../src/cloud/workspace.ts";
import type { CallFrame, RunnerHello } from "../src/runner/protocol.ts";
import { openRunnerSocket, waitForRunner, waitForRunnerGone } from "./helpers.ts";

const faux = fauxProvider({ provider: "faux", models: [{ id: "tools" }] });

/** Each start of the fake cloud machine: the credential it was given, for the test to connect with. */
let starts: { token: string; home: string }[];

beforeEach(() => {
	starts = [];
	cloudTiming.startMs = 5_000;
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
				start: async (options) => void starts.push(options),
				touch: async () => {},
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

it("saves nothing over a full copy that would not restore", async () => {
	const stub = env.AGENT.get(env.AGENT.idFromName("cloud-base-fails"));
	const run = runInDurableObject as unknown as (stub: DurableObjectStub, fn: (instance: unknown, state: DurableObjectState) => unknown) => Promise<unknown>;
	await run(stub, (_instance, state) => state.storage.kv.put("cloud-workspace", { savedAt: 1 }));
	const results = scriptBash(1);
	const submitted = submit(stub, "carry on");
	const cloud = await cloudStarted(stub, false, { fails: (command) => command.includes("--strip-components=1") });
	expect((await wait(stub, await submitted)).status).toBe("done");
	expect(text(results[0])).toContain("nothing here is saved over it");
	const saved = (stub as unknown as { saveCloudWorkspace(): Promise<{ saved: boolean; error?: string }> }).saveCloudWorkspace();
	expect(await saved).toEqual({ saved: false, error: "not restored" });
	expect(cloud.all.map((frame) => String(frame.args[0])).some((command) => command.includes("-czf cloud/.pi-term-workspace.tgz"))).toBe(false);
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

	// The next run starts it afresh.
	scriptBash(1);
	const next = submit(stub, "again");
	const third = await cloudStarted(stub, false, { nth: 3 });
	expect((await wait(stub, await next)).status).toBe("done");
	expect(third.calls).toHaveLength(1);
});
