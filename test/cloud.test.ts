import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { createModels } from "@earendil-works/pi-ai/models";
import type { Message as ModelMessage, SystemMessage } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { beforeEach, expect, inject, it, vi } from "vitest";
import { cloudTaskTiming, cloudTiming, runnerTiming, setAgentDepsFactory } from "../src/agent-do.ts";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { approvalTiming } from "../src/approvals/approvals.ts";
import { DELTA_PREFIX } from "../src/cloud/workspace.ts";
import { mergeSystemMessages } from "../src/memory/extension.ts";
import type { CallFrame, RunnerHello } from "../src/runner/protocol.ts";
import { openRunnerSocket, waitForRunner, waitForRunnerGone } from "./helpers.ts";

const faux = fauxProvider({ provider: "faux", models: [{ id: "tools" }] });

/** Each start of the fake cloud machine: the credential it was given, for the test to connect with. */
let starts: { token: string; home: string; size?: { vcpu: number } }[];
/** Set to make the fake cloud machine's starts throw, as a Box that could not start its container does. */
let startError: string | undefined;
/** Set to hold the fake cloud machine's starts (and any error they throw) until it settles: a start that reports late. */
let startHeld: Promise<void>;
let touches: number;
let rejectTouch: boolean;
/** Set to give the agent a workspace repo (a fake one), so the cloud machine's workspace syncs and a hand-off can reach the Mac. */
let withNotes: boolean;
/** Set to false for a deployment with approvals off (APPROVALS=off). */
let approvalsWanted: boolean | undefined;

beforeEach(() => {
	starts = [];
	startError = undefined;
	touches = 0;
	rejectTouch = false;
	startHeld = Promise.resolve();
	withNotes = false;
	approvalsWanted = undefined;
	cloudTiming.startMs = 5_000;
	// The day's automatic retries are used up here: a failed start is the user's to try again (test/sandbox-start.test.ts has the retries).
	cloudTiming.retriesPerDay = 0;
	cloudTaskTiming.idleMs = 24 * 3_600_000;
	approvalTiming.waitMs = 30 * 60_000;
	setAgentDepsFactory(() => {
		const models = createModels();
		models.setProvider(faux.provider);
		return {
			models,
			model: { provider: "faux", modelId: "tools" },
			// No compactor model here: a long run's view goes ahead unsummarized at once rather than after 90 s.
			cloud: {
				start: async (options) => {
					starts.push(options);
					await startHeld;
					if (startError !== undefined) throw new Error(startError);
				},
				touch: async () => {
					touches++;
					if (rejectTouch) throw new Error("touch lost");
				},
			},
			...(approvalsWanted === false && { approvals: false }),
			...(withNotes && { notes: { credentials: async () => ({ remote: "https://artifacts.example/git/pi-term/notes.git", token: "t", expiresAt: new Date(Date.now() + 3_600_000).toISOString() }) } }),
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
/**
 * What a fake machine also does: `answer` gives a command's output (exit 0 unless it says) before anything else looks at it; `flush`
 * answers notes flushes (true: all pushed; a string: the error); `missing`: which of the files a flush asks about the
 * repo lacks ("unchecked": an older runner, which doesn't say).
 */
type MachineScript = { answer?: (command: string) => string | { text: string; exitCode: number; skipped?: true } | undefined; flush?: true | string; missing?: string[] | "unchecked" };

async function runner(stub: DurableObjectStub, hello: RunnerHello, token?: string, paused = false, dieOn?: number, holdSaves = false, fails?: (command: string) => boolean, script: MachineScript = {}) {
	const socket = await openRunnerSocket(stub, hello.runnerId, token);
	const calls: CallFrame[] = [];
	/** Checks that it is there (`check` frames), answered at once unless the machine is paused (asleep). */
	const checks: number[] = [];
	const saves: CallFrame[] = [];
	/** Every call, in the order it came, the machine's own housekeeping included. */
	const all: CallFrame[] = [];
	/** The commands `script.answer` answered, and the notes flushes asked of it. */
	const answers: string[] = [];
	const flushes: number[] = [];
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
		if (event.data === "pong") return;
		const frame = JSON.parse(event.data as string);
		if (frame.type === "notes" && frame.flush !== undefined && script.flush !== undefined) {
			flushes.push(frame.flush);
			const expected = frame.expect !== undefined && script.flush === true && script.missing !== "unchecked" ? { expected: { missing: script.missing ?? [] } } : {};
			socket.send(JSON.stringify({ type: "notes-flushed", id: frame.flush, ok: script.flush === true, ...(script.flush !== true && { error: script.flush }), ...expected }));
			return;
		}
		if (frame.type === "check") {
			checks.push(frame.id);
			if (!paused) socket.send(JSON.stringify({ type: "result", id: frame.id, ok: true, value: null }));
			return;
		}
		if (frame.type !== "call") return;
		all.push(frame);
		// Saving ~/cloud after a run (src/cloud/workspace.ts) is the machine's housekeeping, not the agent's calls.
		// So is reading where a push goes, before it is approved.
		const args = JSON.stringify(frame.args);
		// Before a bigger machine replaces it: nothing in ~/cloud/projects, unless the test says otherwise.
		const answered = script.answer?.(String(frame.args[0])) ?? (String(frame.args[0]).startsWith("[ -e projects ]") && !fails?.(String(frame.args[0])) ? "done\n" : undefined);
		if (answered !== undefined) {
			answers.push(String(frame.args[0]));
			const { text, exitCode, skipped } = typeof answered === "string" ? { text: answered, exitCode: 0, skipped: undefined } : answered;
			socket.send(JSON.stringify({ type: "output", id: frame.id, text, ...(skipped && { skipped: { bytes: 60, newlines: 1, endsWithNewline: true } }) }));
			socket.send(JSON.stringify({ type: "result", id: frame.id, ok: true, value: { exitCode } }));
			return;
		}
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
		checks,
		saves,
		all,
		answers,
		flushes,
		/** Answer the held housekeeping calls (each fails, so the save gives up). */
		releaseSaves: () => releaseSaves?.(),
		resume() {
			release?.();
			hold = Promise.resolve();
		},
	};
}

/** The cloud machine the fake start asked for (its `nth` start), once the run reaches its first tool call. */
async function cloudStarted(stub: DurableObjectStub, paused = false, { nth = 1, dieOn, holdSaves, fails, script }: { nth?: number; dieOn?: number; holdSaves?: boolean; fails?: (command: string) => boolean; script?: MachineScript } = {}) {
	for (let i = 0; i < 500 && starts.length < nth; i++) await new Promise((resolve) => setTimeout(resolve, 10));
	if (starts.length < nth) throw new Error(`the cloud machine was never started (${nth})`);
	return runner(stub, CLOUD, starts[nth - 1].token, paused, dieOn, holdSaves, fails, script);
}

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

it("checks a Mac that looks connected before a run uses it, and goes to the cloud machine when it doesn't answer", async () => {
	const saved = { ...runnerTiming };
	Object.assign(runnerTiming, { freshMs: 50, answerMs: 200 });
	try {
		const stub = env.AGENT.get(env.AGENT.idFromName("cloud-mac-silent"));
		// Connected and within a minute of its hello, but asleep: it never answers.
		const mac = await runner(stub, { ...MAC, checks: true }, undefined, true);
		const closed = new Promise<number>((resolve) => mac.socket.addEventListener("close", (event) => resolve(event.code)));
		await new Promise((resolve) => setTimeout(resolve, 100));
		const results = scriptBash(1);
		const id = submit(stub, "write a note");
		const cloud = await cloudStarted(stub);
		expect((await wait(stub, await id)).status).toBe("done");

		expect(mac.checks).toHaveLength(1);
		expect(mac.calls).toEqual([]); // nothing of the task
		expect(await closed).toBe(4001);
		expect(cloud.calls).toHaveLength(1);
		expect(text(results[0])).toContain("Ran on the cloud machine.");
	} finally {
		Object.assign(runnerTiming, saved);
	}
});

it("asks a Mac it hasn't heard from lately, and uses it when it answers", async () => {
	const saved = { ...runnerTiming };
	Object.assign(runnerTiming, { freshMs: 50, answerMs: 2_000 });
	try {
		const stub = env.AGENT.get(env.AGENT.idFromName("cloud-mac-checked"));
		const mac = await runner(stub, { ...MAC, checks: true });
		await new Promise((resolve) => setTimeout(resolve, 100));
		const results = scriptBash(1);
		expect((await wait(stub, await submit(stub, "list files"))).status).toBe("done");

		expect(mac.checks).toHaveLength(1);
		expect(mac.calls.map((call) => call.method)).toEqual(["exec"]);
		expect(starts).toEqual([]);
		expect(text(results[0])).toContain("Ran on the user's computer.");
	} finally {
		Object.assign(runnerTiming, saved);
	}
});

it("keeps a Mac whose heartbeat comes during an unanswered check: busy, not asleep", async () => {
	const saved = { ...runnerTiming };
	Object.assign(runnerTiming, { freshMs: 50, answerMs: 500 });
	try {
		const stub = env.AGENT.get(env.AGENT.idFromName("cloud-mac-busy"));
		const mac = await runner(stub, { ...MAC, checks: true }, undefined, true);
		await new Promise((resolve) => setTimeout(resolve, 100));
		const results = scriptBash(1);
		const id = submit(stub, "list files");
		for (let i = 0; i < 100 && mac.checks.length === 0; i++) await new Promise((resolve) => setTimeout(resolve, 10));
		mac.socket.send("ping"); // its heartbeat, while the check goes unanswered
		mac.resume();
		expect((await wait(stub, await id)).status).toBe("done");

		expect(mac.checks).toHaveLength(1);
		expect(mac.calls.map((call) => call.method)).toEqual(["exec"]);
		expect(starts).toEqual([]);
		expect(text(results[0])).toContain("Ran on the user's computer.");
	} finally {
		Object.assign(runnerTiming, saved);
	}
});

it("never checks a runner too old to answer checks: it is trusted for its heartbeats, as before", async () => {
	const saved = { ...runnerTiming };
	Object.assign(runnerTiming, { freshMs: 50, answerMs: 200 });
	try {
		const stub = env.AGENT.get(env.AGENT.idFromName("cloud-mac-old"));
		const mac = await runner(stub, MAC);
		await new Promise((resolve) => setTimeout(resolve, 100));
		const results = scriptBash(1);
		expect((await wait(stub, await submit(stub, "list files"))).status).toBe("done");

		expect(mac.checks).toEqual([]);
		expect(mac.calls).toHaveLength(1);
		expect(text(results[0])).toContain("Ran on the user's computer.");
	} finally {
		Object.assign(runnerTiming, saved);
	}
});

it("moves a run to the cloud machine when the Mac goes away mid-run, and says what stayed behind", async () => {
	const stub = env.AGENT.get(env.AGENT.idFromName("cloud-mac-sleeps"));
	const mac = await runner(stub, MAC, undefined, false, 2); // the Mac falls asleep during step 1
	const results = scriptBash(3);
	const id = submit(stub, "clone and build");
	const cloud = await cloudStarted(stub);
	expect((await wait(stub, await id)).status).toBe("done");

	expect(mac.calls).toHaveLength(2);
	expect(text(results[0])).toContain("Ran on the user's computer.");
	expect(results[1].isError).toBe(true); // the call the Mac went away during
	expect(cloud.calls).toHaveLength(1); // step 2 ran on the cloud machine
	expect(text(results[2])).toContain("on cloud");
	expect(text(results[2])).toContain("The user's computer went offline during this task, so its tools now run on the cloud machine.");
	expect(text(results[2])).toContain("Ran on the cloud machine.");
	expect(starts).toHaveLength(1);
});

it("a run after the Mac went to sleep starts on the cloud machine without saying it lost work it never did", async () => {
	const stub = env.AGENT.get(env.AGENT.idFromName("cloud-mac-slept-between"));
	const mac = await runner(stub, MAC);
	scriptBash(1);
	expect((await wait(stub, await submit(stub, "list files"))).status).toBe("done");
	expect(mac.calls).toHaveLength(1);
	mac.socket.close(1001, "lid closed");
	await waitForRunnerGone(stub, MAC.hostname);

	const results = scriptBash(1);
	const id = submit(stub, "write a note");
	const cloud = await cloudStarted(stub);
	expect((await wait(stub, await id)).status).toBe("done");

	expect(cloud.calls).toHaveLength(1);
	expect(text(results[0])).toContain("Ran on the cloud machine.");
	expect(text(results[0])).not.toContain("went offline during this task");
	expect(text(results[0])).toContain("This chat's tools now run on the cloud machine, not the user's computer: the computer is asleep or offline.");
	expect(text(results[0])).toContain("Both machines use the same home path");
});

it("keeps a task on the cloud machine when the Mac wakes, for this run and the next; the agent's own stay=false only asks the user, and No keeps it there", async () => {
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
	expect(text(next[0])).toContain("this chat stays on the cloud machine");
	expect(text(next[0])).not.toContain("pushed or no longer needed"); // no invitation to let it go

	// The agent, its push done, tries to let go on its own: that only asks the user, and nothing moves meanwhile.
	const released = script([bash("git status"), { name: "stay_on_cloud", args: { stay: false } as unknown as Record<string, string> }, bash("after")]);
	const finishing = submit(stub, "push and finish");
	let asked: Card | undefined;
	for (let i = 0; i < 300 && asked === undefined; i++) {
		asked = (await allCards(stub)).find((each) => each.what === "Move this chat to your Mac?");
		if (asked === undefined) await sleep(10);
	}
	expect(asked?.detail).toContain("Its later runs will use your Mac instead of the cloud machine.");
	expect(asked?.detail).toContain("If anything can't be copied, the chat stays on the cloud machine.");
	expect(await kvGet(stub, "machine-pref")).toBeDefined();
	await answer(stub, asked!.id, false);
	expect((await wait(stub, await finishing)).status).toBe("done");
	expect(text(released[1])).toContain("The user said no: this chat stays on the cloud machine.");
	expect(cloud.calls).toHaveLength(5); // git status, then "after", both on the cloud machine
	expect(mac.calls).toHaveLength(0);
	scriptBash(1);
	expect((await wait(stub, await submit(stub, "again"))).status).toBe("done");
	expect(mac.calls).toHaveLength(0);
	expect(cloud.calls).toHaveLength(6);
});

it("lets a cloud task go after a day unused, saying its work there is kept; no cap since it went there", async () => {
	const stub = env.AGENT.get(env.AGENT.idFromName("cloud-task-expiry"));
	scriptBash(1);
	const run = submit(stub, "one step");
	const cloud = await cloudStarted(stub);
	expect((await wait(stub, await run)).status).toBe("done");
	const mac = await runner(stub, MAC);
	const put = (key: string, value: unknown) => runInDurableObject(stub, (_instance, state) => state.storage.kv.put(key, value));
	const runOnce = async () => {
		const results = scriptBash(1);
		expect((await wait(stub, await submit(stub, "later"))).status).toBe("done");
		return results;
	};

	// Four days since its work went there, but used an hour ago: it stays (no cap since then any more).
	await put("machine-pref", { kind: "fallback", machine: "cloud", from: "mac", since: Date.now() - 96 * 3_600_000, usedAt: Date.now() - 3_600_000 });
	await runOnce();
	expect(cloud.calls).toHaveLength(2);

	cloudTaskTiming.idleMs = 0;
	const results = await runOnce();
	expect(mac.calls).toHaveLength(1);
	expect(cloud.calls).toHaveLength(2);
	expect(text(results[0])).toContain("This chat's tools now run on the user's computer, not the cloud machine: this chat went 0 hours without using the cloud machine; what it left there (under ~/cloud, /tmp's git repositories) is kept in the cloud machine's saved copy, and is there again if this chat goes back.");
	expect(text(results[0])).toContain("Not here: ~/cloud, clones and files in /tmp, and processes started on the cloud machine");
	expect(text(results[0])).toContain("call stay_on_cloud with stay=true");
	expect(await kvGet(stub, "machine-pref")).toBeUndefined();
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
	const answered = async () => text(((await (await stub.fetch("https://agent/context")).json()) as Message[]).at(-1)).includes("Pushed.");
	for (let i = 0; i < 300 && !(await answered()); i++) await new Promise((resolve) => setTimeout(resolve, 10));

	expect(cloud.calls.map((call) => call.args[0])).toEqual(["git commit -am ticker", push]);
	expect(mac.calls).toHaveLength(0);
	expect(await pending()).toEqual([]); // the rerun went through without a second card
});

it("starts no cloud machine for a push the user denies before anything ran", async () => {
	const stub = env.AGENT.get(env.AGENT.idFromName("cloud-denied-push"));
	faux.setResponses([fauxAssistantMessage([fauxToolCall("bash", { command: "git push origin feature/x" })], { stopReason: "toolUse" }), fauxAssistantMessage("ok")]);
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
	// The start is timed stage by stage, each delta on its own with its size, and when the machine began each command.
	const [timing] = (await run(stub, (_instance, state) => state.storage.kv.get("cloud-timings"))) as { kind: string; ok: boolean; stages: { name: string; bytes?: number; waitMs?: number }[] }[];
	expect(timing).toMatchObject({ kind: "start", ok: true });
	expect(timing.stages.map((each) => each.name)).toEqual(["container", "connect", "workspace", "files", "delta", "delta", "settle"]);
	expect(timing.stages.filter((each) => each.name === "delta").map((each) => each.bytes)).toEqual([1, 1]);
	expect(timing.stages.find((each) => each.name === "files")?.waitMs).toBeGreaterThanOrEqual(0);
});

const SNAPSHOT = { id: "s1", size: 5, image: "img@1", nonce: "nonce-1", diskMb: 8000, usedBytes: 4e9 };
const snapshotted = runInDurableObject as unknown as <T>(stub: DurableObjectStub, fn: (instance: any, state: DurableObjectState) => T | Promise<T>) => Promise<T>;

it("starts from the disk's snapshot, putting back only the deltas stored after it", async () => {
	const stub = env.AGENT.get(env.AGENT.idFromName("cloud-snapshot-start"));
	const keys = [1, 2].map((n) => `${DELTA_PREFIX}snap-${n}.tgz`);
	for (const key of keys) await env.FILES!.put(key, new Uint8Array([1]));
	const at = Date.now() - 60_000;
	await snapshotted(stub, (_instance, state) => {
		state.storage.kv.put("cloud-workspace", { savedAt: at - 1 });
		state.storage.kv.put("cloud-deltas", keys);
		state.storage.kv.put("cloud-snapshot", { ...SNAPSHOT, at, usedAt: at, deltas: [keys[0]], complete: true });
	});
	const results = scriptBash(1);
	const submitted = submit(stub, "carry on");
	const cloud = await cloudStarted(stub, false, { script: { answer: (command) => (command.includes("|| cat ") && command.includes(".pi-term-snapshot") ? "nonce-1" : undefined) } });
	expect((starts[0] as any).snapshot).toEqual({ id: "s1", image: "img@1" });
	expect((await wait(stub, await submitted)).status).toBe("done");
	const restores = cloud.all.map((frame) => String(frame.args[0])).filter((command) => command.includes("curl -fsS"));
	expect(restores).toHaveLength(1);
	expect(restores[0]).not.toContain("--strip-components=1");
	expect(text(results[0])).toContain("installed packages too");
	await snapshotted(stub, (_instance, state) => {
		const kept = state.storage.kv.get<any>("cloud-snapshot");
		// It worked, so it can be used again.
		expect(kept.tried).toBeUndefined();
		expect(kept.usedAt).toBeGreaterThan(at);
		expect(state.storage.kv.get("cloud-deltas")).toEqual(keys);
	});
	cloud.socket.close(1000, "stopped");
});

it("restores the saved copy when the machine did not start from the snapshot after all, and doesn't ask for it again", async () => {
	const stub = env.AGENT.get(env.AGENT.idFromName("cloud-snapshot-fallback"));
	const at = Date.now() - 60_000;
	await snapshotted(stub, (_instance, state) => {
		state.storage.kv.put("cloud-workspace", { savedAt: at - 1 });
		state.storage.kv.put("cloud-snapshot", { ...SNAPSHOT, at, usedAt: at, deltas: [], complete: true });
	});
	scriptBash(1);
	const submitted = submit(stub, "carry on");
	const cloud = await cloudStarted(stub, false, { script: { answer: (command) => (command.includes("|| cat ") && command.includes(".pi-term-snapshot") ? "" : undefined) } });
	expect((starts[0] as any).snapshot).toBeDefined();
	expect((await wait(stub, await submitted)).status).toBe("done");
	expect(cloud.all.map((frame) => String(frame.args[0])).filter((command) => command.includes("--strip-components=1"))).toHaveLength(1);
	cloud.socket.close(1000, "stopped");
	await waitForRunnerGone(stub, CLOUD.hostname);
	scriptBash(1);
	const again = submit(stub, "next");
	const next = await cloudStarted(stub, false, { nth: 2 });
	expect((starts[1] as any).snapshot).toBeUndefined();
	expect((await wait(stub, await again)).status).toBe("done");
	next.socket.close(1000, "stopped");
});

it("marks the disk for a snapshot unless the last one has it all, and records what R2 lacks", async () => {
	const stub = env.AGENT.get(env.AGENT.idFromName("cloud-snapshot-take"));
	scriptBash(1);
	const submitted = submit(stub, "work");
	const cloud = await cloudStarted(stub, false, { script: { answer: (command) => (command.startsWith("printf") ? "" : undefined) } });
	expect((await wait(stub, await submitted)).status).toBe("done");
	const marks = () => cloud.all.filter((frame) => String(frame.args[0]).startsWith("printf '%s' 'n")).length;
	await snapshotted(stub, async (instance, state) => {
		const kv = state.storage.kv;
		await instance.savingCloud?.catch(() => undefined);
		for (const key of ["cloud-deltas", "cloud-deltas-paused", "cloud-workspace-failed"]) kv.delete(key);
		kv.put("cloud-workspace", { savedAt: Date.now() - 1 });
		kv.put("cloud-disk", { usedBytes: 4e9, totalBytes: 8e9, freeBytes: 4e9, at: 1 });
		const saved = (as: "saved" | "unchanged" | undefined) => {
			instance.stopSave = as;
			instance.stopCalls = instance.cloudCallsBegun;
		};
		const take = async (id: string, nonce: string) => {
			expect(await instance.prepareCloudSnapshot(nonce)).toBe(true);
			await instance.cloudSnapshotTaken({ id, size: 5, image: "img@1", nonce });
		};
		const kept = () => kv.get<any>("cloud-snapshot");
		saved("saved");
		await take("s1", "n1");
		expect(kept()).toMatchObject({ id: "s1", nonce: "n1", diskMb: 8000, usedBytes: 4e9, deltas: [], complete: true });
		// Nothing changed since, on a disk as full as it was.
		saved("unchanged");
		expect(await instance.prepareCloudSnapshot("n2")).toBe(false);
		// But a call since that save may have changed something.
		await instance.gateCloudCall(async () => undefined);
		await take("s2", "n3");
		expect(kept()).toMatchObject({ id: "s2", complete: false });
		saved("unchanged");
		kv.put("cloud-disk", { usedBytes: 5e9, totalBytes: 8e9, freeBytes: 3e9, at: 2 });
		// s2 has work R2 lacks: this disk, unchanged and without it, never replaces it.
		expect(await instance.prepareCloudSnapshot("n4")).toBe(false);
		// A save cut off by the Box's limit: what the disk has isn't all in R2, whatever an earlier stop found.
		instance.saveCloud = () => new Promise(() => {});
		void instance.saveCloudWorkspace();
		await new Promise((resolve) => setTimeout(resolve, 10));
		await take("s3", "n5");
		expect(kept()).toMatchObject({ id: "s3", complete: false });
		// A failed save; and a delta stored while the snapshot is taken may not be in it.
		saved(undefined);
		kv.put("cloud-workspace-failed", { at: Date.now() + 1, error: "tar" });
		kv.put("cloud-deltas", ["d1"]);
		expect(await instance.prepareCloudSnapshot("n6")).toBe(true);
		kv.put("cloud-deltas", ["d1", "d2"]);
		await instance.cloudSnapshotTaken({ id: "s4", size: 5, image: "img@1", nonce: "n6" });
		expect(kept()).toMatchObject({ id: "s4", deltas: ["d1"], complete: false });
		// One this object doesn't know of (it restarted) is not kept.
		await instance.cloudSnapshotTaken({ id: "s5", size: 5, image: "img@1", nonce: "other" });
		expect(kept().id).toBe("s4");
		// Never one of a ~/cloud that did not come back whole.
		kv.put("cloud-restore-incomplete", true);
		expect(await instance.prepareCloudSnapshot("n7")).toBe(false);
	});
	expect(marks()).toBe(4);
	cloud.socket.close(1000, "stopped");
});

it("on a disk too small for a snapshot with work R2 lacks, stores deltas again, and then never mixes them with it", async () => {
	const stub = env.AGENT.get(env.AGENT.idFromName("cloud-snapshot-smaller"));
	const at = Date.now() - 60_000;
	await snapshotted(stub, (_instance, state) => {
		state.storage.kv.put("cloud-workspace", { savedAt: at - 1 });
		state.storage.kv.put("cloud-deltas-paused", true); // left by a start from it
		state.storage.kv.put("cloud-snapshot", { ...SNAPSHOT, diskMb: 20_000, at, usedAt: at, deltas: [], complete: false });
	});
	scriptBash(1);
	const submitted = submit(stub, "carry on");
	const cloud = await cloudStarted(stub);
	expect((starts[0] as any).snapshot).toBeUndefined();
	expect((await wait(stub, await submitted)).status).toBe("done");
	await snapshotted(stub, async (instance, state) => {
		await instance.savingCloud?.catch(() => undefined);
		const kv = state.storage.kv;
		expect(kv.get("cloud-deltas-paused")).toBeUndefined();
		expect(kv.get<any>("cloud-snapshot").id).toBe("s1"); // still there for a machine that fits
		kv.delete("cloud-deltas");
		expect(instance.snapshotFor(20_000, 1)).toEqual({ id: "s1", image: "img@1" });
		kv.put("cloud-snapshot", { ...kv.get<any>("cloud-snapshot"), tried: undefined });
		kv.put("cloud-deltas", ["made-here"]);
		expect(instance.snapshotFor(20_000, 1)).toBeUndefined();
	});
	cloud.socket.close(1000, "stopped");
});

it("keeps the snapshot's start on record until ~/cloud is ready, so a restart in between takes it for one again", async () => {
	const stub = env.AGENT.get(env.AGENT.idFromName("cloud-snapshot-restart"));
	const at = Date.now() - 60_000;
	await snapshotted(stub, (instance, state) => {
		state.storage.kv.put("cloud-workspace", { savedAt: at - 1 });
		state.storage.kv.put("cloud-snapshot", { ...SNAPSHOT, at, usedAt: at, deltas: [], complete: false });
		const restore = instance.restoreCloudWorkspace.bind(instance);
		instance.restoreCloudWorkspace = async () => {
			await restore();
			// As after a restart: the same machine says hello again, not yet ready.
			expect(state.storage.kv.get<any>("cloud-snapshot").tried).toBeDefined();
			return restore();
		};
	});
	scriptBash(1);
	const submitted = submit(stub, "carry on");
	const cloud = await cloudStarted(stub, false, { script: { answer: (command) => (command.includes("|| cat ") && command.includes(".pi-term-snapshot") ? "nonce-1" : undefined) } });
	expect((await wait(stub, await submitted)).status).toBe("done");
	const commands = cloud.all.map((frame) => String(frame.args[0]));
	expect(commands.filter((command) => command.includes("|| cat ")).length).toBe(2);
	expect(commands.some((command) => command.includes("--strip-components=1"))).toBe(false);
	await snapshotted(stub, (_instance, state) => {
		expect(state.storage.kv.get<any>("cloud-snapshot").tried).toBeUndefined();
		// It has work R2 lacks: no delta is stored on top of that before a full save.
		expect(state.storage.kv.get("cloud-deltas-paused")).toBe(true);
	});
	cloud.socket.close(1000, "stopped");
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
	expect(await run(stub, (_instance, state) => state.storage.kv.get("cloud-start-failed"))).toBeUndefined();
	expect(await run(stub, (_instance, state) => state.storage.kv.get("cloud-unavailable"))).toBeUndefined();
	const saved = (stub as unknown as { saveCloudWorkspace(): Promise<{ saved: boolean; error?: string }> }).saveCloudWorkspace();
	expect(await saved).toEqual({ saved: false, error: "not restored" });
	expect(cloud.all.map((frame) => String(frame.args[0])).some((command) => command.includes("-czf cloud/.pi-term-workspace.tgz"))).toBe(false);
	expect(await run(stub, (_instance, state) => state.storage.kv.get("cloud-restore-incomplete"))).toBe(true);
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
const cloudMachine = (action: "status" | "start", size?: "tiny" | "standard" | "large") => ({ name: "cloud_machine", args: { action, ...(size && { size }) } });

const run = runInDurableObject as unknown as <T>(stub: DurableObjectStub, fn: (instance: any, state: DurableObjectState) => T | Promise<T>) => Promise<T>;
const markOf = (stub: DurableObjectStub) => run(stub, (_instance, state) => state.storage.kv.get<{ at: number; reason: string }>("cloud-unavailable"));
const mark = (stub: DurableObjectStub, ago: number, reason = "container failed to start") => run(stub, (_instance, state) => state.storage.kv.put("cloud-unavailable", { at: Date.now() - ago, reason }));
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const commands = (machine: { all: CallFrame[] }) => machine.all.map((frame) => String(frame.args[0]));

type Card = { id: string; kind?: string; what?: string; detail?: string; conversationId: string; parkedAt?: number; decision?: string; wake?: { at: number; reason: string } };
const allCards = async (stub: DurableObjectStub) => ((await (await stub.fetch("https://agent/approvals")).json()) as { pending: Card[] }).pending;
const cards = async (stub: DurableObjectStub) => ((await (await stub.fetch("https://agent/approvals")).json()) as { pending: Card[] }).pending.filter((card) => card.kind === "cloud-wake");
/** The cloud wake card, once one is asked (and, with `parked`, once nobody waits on it any more). */
/** The agent's own move asks the user first (stay_on_cloud stay=true, use_machine): says yes to that card once it is asked. */
async function approveMove(stub: DurableObjectStub): Promise<Card> {
	for (let i = 0; i < 1500; i++) {
		const found = (await allCards(stub)).find((each) => each.id.startsWith("machine-move:"));
		if (found !== undefined) {
			await answer(stub, found.id, true);
			return found;
		}
		await sleep(10);
	}
	throw new Error("no move card was asked");
}

async function card(stub: DurableObjectStub, parked = false): Promise<Card> {
	for (let i = 0; i < 500; i++) {
		const [found] = await cards(stub);
		if (found !== undefined && (!parked || found.parkedAt !== undefined)) return found;
		await sleep(10);
	}
	throw new Error("no cloud wake card");
}
const answer = (stub: DurableObjectStub, id: string, approve: boolean) => stub.fetch(`https://agent/approvals/${encodeURIComponent(id)}`, { method: "POST", body: JSON.stringify({ approve }) });

it("tries one start a run: a failed one says why, marks the machine at once, and nothing tries it again", async () => {
	const stub = env.AGENT.get(env.AGENT.idFromName("cloud-start-once"));
	cloudTiming.startMs = 100;
	startError = "no capacity in this region";
	const results = scriptBash(3);
	expect((await wait(stub, await submit(stub, "write a note"))).status).toBe("done");

	expect(starts).toHaveLength(1);
	expect(results.every((result) => result.isError)).toBe(true);
	expect(text(results[0])).toContain("no capacity in this region");
	expect(text(results[0])).toContain("No machine is available: the cloud machine failed to start at");
	expect(text(results[0])).toContain('ask with cloud_machine with action \\"start\\" (once; the user approves)');
	expect((await markOf(stub))?.reason).toBe("no capacity in this region");
	expect(await cards(stub)).toEqual([]);

	// The next run doesn't try the cloud machine: with the Mac asleep, its tools fail at once, saying why.
	startError = undefined;
	const next = scriptBash(1);
	expect((await wait(stub, await submit(stub, "again"))).status).toBe("done");
	expect(starts).toHaveLength(1);
	expect(next[0].isError).toBe(true);
	expect(text(next[0])).toMatch(/No machine is available: the cloud machine failed to start at 20\d\d-[^ ]+ \(no capacity in this region\) and the computer is asleep/);
});

it("cloud_machine status says what the machine is doing without starting it, and start wakes it", async () => {
	const stub = env.AGENT.get(env.AGENT.idFromName("cloud-tool-status"));
	const results = script([cloudMachine("status"), cloudMachine("start"), cloudMachine("status")]);
	const submitted = submit(stub, "is the cloud up?");
	const cloud = await cloudStarted(stub);
	expect((await wait(stub, await submitted)).status).toBe("done");

	expect(text(results[0])).toContain("The cloud machine is stopped");
	expect(text(results[0])).toContain("No tool has run on a machine yet in this run; they would use the cloud machine");
	expect(text(results[0])).toContain("The user's computer is offline");
	expect(text(results[1])).toContain("The cloud machine is up");
	expect(text(results[2])).toContain("The cloud machine is up (since");
	expect(text(results[2])).toContain("This run's tools use the cloud machine");
	expect(starts).toHaveLength(1);
	expect(cloud.calls).toHaveLength(0);
	expect(await cards(stub)).toEqual([]);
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

function toolsOf(context: unknown): string[] {
	const messages = (context as { messages: ModelMessage[] }).messages;
	const system = mergeSystemMessages(messages.filter((m): m is SystemMessage => m.role === "system"));
	return (system?.toolsAdded ?? []).map((tool) => tool.name);
}

it("after a failed start, a chat whose work is on the cloud machine waits for it: its tools fail, saying why and the ways out, and never run on the Mac", async () => {
	withNotes = true;
	const stub = env.AGENT.get(env.AGENT.idFromName("cloud-unavailable-strict"));
	cloudTiming.startMs = 100;
	const mac = await runner(stub, MAC_WITH_GIT);
	faux.setResponses([fauxAssistantMessage([fauxToolCall("stay_on_cloud", { stay: true })], { stopReason: "toolUse" }), fauxAssistantMessage("ok")]);
	const move = approveMove(stub);
	expect((await wait(stub, await submit(stub, "back to the cloud work"))).status).toBe("done");
	await move;

	startError = "container failed to start";
	const results = scriptBash(2);
	expect((await wait(stub, await submit(stub, "push it"))).status).toBe("done");
	expect(starts).toHaveLength(1);
	expect(results.every((result) => result.isError)).toBe(true);
	expect(text(results[0])).toContain("The cloud machine could not start (at ");
	expect(text(results[0])).toContain("container failed to start), and this chat's work is there, so its tools wait for it rather than run on the user's computer");
	expect(text(results[0])).toContain('cloud_machine with action \\"start\\" asks them to approve a wake');
	expect(text(results[0])).toContain("stay_on_cloud with stay=false and then force=true (which asks them) moves this chat there without its cloud work");
	expect(results.map(text).join("")).toContain("Chats whose work is on the cloud machine wait for it: their machine tools fail until the user approves a wake or moves the chat.");
	expect(mac.calls).toHaveLength(0);
	expect((await markOf(stub))?.reason).toBe("container failed to start");
	expect(await run(stub, (instance) => instance.nextDue())).toBeUndefined();
	expect(await run(stub, (_instance, state) => state.storage.kv.get("machine-pref"))).toBeDefined();

	startError = undefined;
	const later = script([bash("ls"), { name: "stay_on_cloud", args: { stay: true } as unknown as Record<string, string> }, cloudMachine("status")]);
	expect((await wait(stub, await submit(stub, "and now"))).status).toBe("done");
	expect(later[0].isError).toBe(true);
	expect(text(later[0])).toContain("this chat's work is there, so its tools wait for it");
	expect(text(later[1])).toContain("PiTerm does not use it until the user approves a wake: its tools fail until then");
	expect(text(later[2])).toContain("PiTerm is not using it: its last start failed");
	expect(text(later[2])).toContain("This chat's work is there, so its tools wait for it");
	expect(await run(stub, (instance) => instance.wouldUseCloud(0))).toBe(true);
	expect(starts).toHaveLength(1);
	expect(mac.calls).toHaveLength(0);

	// The user's way off without a wake: stay=false can't copy anything now, so it asks nothing; force asks once.
	const off = script([{ name: "stay_on_cloud", args: { stay: false } as unknown as Record<string, string> }, { name: "stay_on_cloud", args: { stay: false, force: true } as unknown as Record<string, string> }, bash("on the mac")]);
	const moving = submit(stub, "I'll use my Mac");
	const leave = await asked(stub, "Move this chat to your Mac, leaving work behind?");
	expect(leave.detail).toContain("Copying the cloud machine's work failed: the cloud machine can't be reached: its start failed at");
	expect((await allCards(stub)).some((each) => each.what === "Move this chat to your Mac?")).toBe(false);
	await answer(stub, leave.id, true);
	expect((await wait(stub, await moving)).status).toBe("done");
	expect(text(off[0])).toContain("can't be copied to the computer now: the cloud machine can't be reached");
	expect(text(off[0])).toContain("So nothing was asked, and this chat stays on the cloud machine.");
	expect(text(off[1])).toContain("Moved: from your next tool call this chat's tools use the user's computer");
	expect(mac.calls.map((call) => call.args[0])).toEqual(["on the mac"]);
	expect(await run(stub, (_instance, state) => state.storage.kv.get("machine-pref"))).toBeUndefined();
});

it("after a failed first start, a chat with nothing on the cloud machine uses the Mac once it is awake: no task was kept for it", async () => {
	const stub = env.AGENT.get(env.AGENT.idFromName("cloud-unavailable-no-task"));
	cloudTiming.startMs = 100;
	startError = "no capacity";
	const first = scriptBash(1);
	expect((await wait(stub, await submit(stub, "write a note"))).status).toBe("done");
	expect(first[0].isError).toBe(true);
	expect(await run(stub, (_instance, state) => state.storage.kv.get("machine-pref"))).toBeUndefined();
	const mac = await runner(stub, MAC);
	const next = scriptBash(1);
	expect((await wait(stub, await submit(stub, "again"))).status).toBe("done");
	expect(text(next[0])).toContain("on mac");
	expect(mac.calls).toHaveLength(1);
	expect(starts).toHaveLength(1);
});

it("after a failed start, cloud_machine start asks the user; Approve starts once, clears the mark, and the run goes on there", async () => {
	const stub = env.AGENT.get(env.AGENT.idFromName("cloud-wake-approved"));
	startError = "no capacity";
	let release!: () => void;
	const held = new Promise<void>((resolve) => (release = resolve));
	const results = script([cloudMachine("start"), bash("ls"), { ...cloudMachine("start"), held }, bash("ls")]);
	const submitted = submit(stub, "work while the Mac sleeps");
	// The tool's start (choosing the machine starts it) fails: that was the run's one start, and the machine is marked.
	for (let i = 0; i < 500 && results.length < 2; i++) await sleep(10);
	expect(starts).toHaveLength(1);
	expect(results[0].isError).toBe(true);
	expect(text(results[0])).toContain("The cloud machine did not start. Its start failed at");
	expect(text(results[1])).toContain("No machine is available: the cloud machine failed to start");
	expect((await markOf(stub))?.reason).toBe("no capacity");
	expect(await cards(stub)).toEqual([]);

	startError = undefined;
	release();
	const asked = await card(stub);
	expect(asked).toMatchObject({ id: expect.stringMatching(/^cloud-wake:/), wake: { reason: "no capacity" } });
	// Its push says when (the user's clock) and why, and not where tools run, which only the card can keep current.
	expect(asked.detail).toMatch(/^It failed to start at \d\d:\d\d: no capacity\.\nA start bills about a minute of machine time\.$/);
	await sleep(100);
	expect(starts).toHaveLength(1);
	expect((await answer(stub, asked.id, true)).status).toBe(200);
	const cloud = await cloudStarted(stub, false, { nth: 2 });
	expect((await wait(stub, await submitted)).status).toBe("done");
	expect(text(results[2])).toContain("The cloud machine is up again: this run's tools use it from now on");
	expect(results[3].isError).toBeFalsy();
	expect(text(results[3])).toContain("on cloud");
	expect(cloud.calls).toHaveLength(1);
	expect(await markOf(stub)).toBeUndefined();
	expect(starts).toHaveLength(2);
	expect(await cards(stub)).toEqual([]);
});

it("Approve whose start fails keeps the mark with the new reason, and nothing tries again, not even the alarm", async () => {
	const stub = env.AGENT.get(env.AGENT.idFromName("cloud-wake-fails"));
	cloudTiming.startMs = 100;
	await mark(stub, 60_000, "no capacity");
	startError = "still no capacity";
	const results = script([cloudMachine("start"), bash("ls")]);
	const submitted = submit(stub, "wake it");
	await answer(stub, (await card(stub)).id, true);
	expect((await wait(stub, await submitted)).status).toBe("done");
	expect(starts).toHaveLength(1);
	expect(results[0].isError).toBe(true);
	expect(text(results[0])).toContain("The user approved a wake, but the cloud machine still did not start: still no capacity. It is not tried again.");
	expect(text(results[1])).toContain("No machine is available");
	const marked = await markOf(stub);
	expect(marked?.reason).toBe("still no capacity");
	expect(Date.now() - marked!.at).toBeLessThan(5_000);

	await mark(stub, 2 * 3_600_000, "still no capacity");
	await run(stub, (instance) => instance.alarm());
	expect(starts).toHaveLength(1);
	expect(await run(stub, (instance) => instance.nextDue())).toBeUndefined();

	script([cloudMachine("start")]);
	const again = submit(stub, "try once more");
	const second = await card(stub);
	await answer(stub, second.id, false);
	expect((await wait(stub, await again)).status).toBe("done");
	expect(starts).toHaveLength(1);
});

it("Deny starts nothing; the mark stays and the agent hears the user declined", async () => {
	const stub = env.AGENT.get(env.AGENT.idFromName("cloud-wake-declined"));
	await mark(stub, 60_000, "no capacity");
	const results = script([cloudMachine("start")]);
	const submitted = submit(stub, "wake it");
	const asked = await card(stub);
	expect((await answer(stub, asked.id, false)).status).toBe(200);
	expect((await wait(stub, await submitted)).status).toBe("done");
	expect(results[0].isError).toBe(true);
	expect(text(results[0])).toContain('The user denied waking the cloud machine now (\\"Deny\\"): nothing was started');
	expect(text(results[0])).toContain("don't ask again unless the user asks");
	expect(starts).toEqual([]);
	expect((await markOf(stub))?.reason).toBe("no capacity");
	expect(await cards(stub)).toEqual([]);
});

it("one card at a time: a second chat's request waits on the first's, and Approve starts the machine once for both", async () => {
	const stub = env.AGENT.get(env.AGENT.idFromName("cloud-wake-shared"));
	await mark(stub, 60_000, "no capacity");
	const response = await stub.fetch("https://agent/agents", { method: "POST", body: JSON.stringify({ name: "Builder", avatar: "B", purpose: "test", model: { provider: "faux", modelId: "tools" }, extensions: ["coding-tools"] }) });
	const { conversationId } = (await response.json()) as { conversationId: number };
	// Both chats call cloud_machine start, then answer with what they were told (the faux provider's script is shared).
	const results: Message[] = [];
	const answered = (context: { messages: unknown[] }) => {
		results.push((context.messages as Message[]).findLast((m) => m.role === "toolResult")!);
		return fauxAssistantMessage("done");
	};
	const start = fauxAssistantMessage([fauxToolCall("cloud_machine", { action: "start" })], { stopReason: "toolUse" });
	faux.setResponses([start, start, answered, answered]);
	const main = submit(stub, "wake it");
	const asked = await card(stub);
	const other = await stub.fetch(`https://agent/submit?conversation=${conversationId}`, { method: "POST", body: JSON.stringify({ text: "wake it too" }) });
	const otherId = ((await other.json()) as { submissionId: number }).submissionId;
	await sleep(300);
	expect(await cards(stub)).toHaveLength(1);
	expect((await cards(stub))[0]!.id).toBe(asked.id);
	await answer(stub, asked.id, true);
	await cloudStarted(stub);
	expect((await wait(stub, await main)).status).toBe("done");
	expect((await wait(stub, otherId)).status).toBe("done");
	expect(starts).toHaveLength(1);
	expect(results).toHaveLength(2);
	expect(results.every((result) => text(result).includes("The cloud machine is up again"))).toBe(true);
	expect(await markOf(stub)).toBeUndefined();
});

it("two chats asking at the same moment share one card: Deny on it answers both", async () => {
	const stub = env.AGENT.get(env.AGENT.idFromName("cloud-wake-race"));
	await mark(stub, 60_000, "no capacity");
	const response = await stub.fetch("https://agent/agents", { method: "POST", body: JSON.stringify({ name: "Builder", avatar: "B", purpose: "test", model: { provider: "faux", modelId: "tools" }, extensions: ["coding-tools"] }) });
	const { conversationId } = (await response.json()) as { conversationId: number };
	// Both ask in the same turn of the event loop, neither having seen the other's card.
	await run(stub, (instance) => {
		instance.raced = Promise.all([instance.askWake(0, "race-a", BACKGROUND_CONTEXT), instance.askWake(conversationId, "race-b", BACKGROUND_CONTEXT)]);
	});
	const asked = await card(stub);
	await sleep(100);
	expect(await cards(stub)).toHaveLength(1);
	await answer(stub, asked.id, false);
	const answers = await run(stub, (instance) => instance.raced as Promise<{ text: string }[]>);
	expect(answers.map((a) => a.text.includes("Deny"))).toEqual([true, true]);
	expect(starts).toEqual([]);
});

it("an approval stays spent after later wakes: its call run again starts nothing, though another card's start came since", async () => {
	const stub = env.AGENT.get(env.AGENT.idFromName("cloud-wake-replay-later"));
	cloudTiming.startMs = 100;
	await mark(stub, 60_000, "no capacity");
	startError = "still no capacity";
	for (const task of ["first", "second"]) {
		await run(stub, (instance) => {
			instance.asked = instance.askWake(0, task, BACKGROUND_CONTEXT);
		});
		await answer(stub, (await card(stub)).id, true);
		expect((await run(stub, (instance) => instance.asked as Promise<{ text: string }>)).text).toContain("still did not start");
	}
	expect(starts).toHaveLength(2);

	// The first call run again: its approval stands, but its start was made, before the second's.
	startError = undefined;
	const again = await run(stub, (instance) => instance.askWake(0, "first", BACKGROUND_CONTEXT) as Promise<{ text: string }>);
	expect(starts).toHaveLength(2);
	expect(again.text).toContain("its one start was made, but the cloud machine did not start");
	expect(await cards(stub)).toEqual([]);
});

it("a parked card approved late allows one start: its rerun's start and the parked call run again share it", async () => {
	const stub = env.AGENT.get(env.AGENT.idFromName("cloud-wake-parked-replay"));
	approvalTiming.waitMs = 300;
	cloudTiming.startMs = 100;
	await mark(stub, 60_000, "no capacity");
	const first = script([cloudMachine("start")]);
	expect((await wait(stub, await submit(stub, "wake it"))).status).toBe("done");
	expect(text(first[0])).toContain("The request still waits in the app");
	const parked = await card(stub, true);
	const task = parked.id.slice("cloud-wake:".length);

	// Approved late: the chat starts again, and its rerun of the call goes through (its own record) and makes the start.
	startError = "still no capacity";
	const later = script([cloudMachine("start")]);
	await answer(stub, parked.id, true);
	for (let i = 0; i < 300 && later.length === 0; i++) await sleep(10);
	expect(text(later[0])).toContain("still did not start: still no capacity");
	expect(starts).toHaveLength(1);

	// The parked call run again (a restart before its result was kept): the same decision, so its start was made.
	startError = undefined;
	const again = await run(stub, (instance) => instance.askWake(0, task, BACKGROUND_CONTEXT) as Promise<{ text: string }>);
	expect(starts).toHaveLength(1);
	expect(again.text).toContain("its one start was made, but the cloud machine did not start");
	expect(await cards(stub)).toEqual([]);
});

it("a parked card approved late stays spent once that card is pruned: its rerun run again starts nothing", async () => {
	const stub = env.AGENT.get(env.AGENT.idFromName("cloud-wake-parked-pruned"));
	approvalTiming.waitMs = 300;
	cloudTiming.startMs = 100;
	await mark(stub, 60_000, "no capacity");
	script([cloudMachine("start")]);
	expect((await wait(stub, await submit(stub, "wake it"))).status).toBe("done");
	const parked = await card(stub, true);
	startError = "still no capacity";
	const later = script([cloudMachine("start")]);
	await answer(stub, parked.id, true);
	for (let i = 0; i < 300 && later.length === 0; i++) await sleep(10);
	expect(starts).toHaveLength(1);

	// The parked card was decided first, so a day on it is pruned while its rerun's record (decided later) is kept.
	const rerun = await run(stub, (instance, state) => {
		const key = `approval:${parked.id}`;
		state.storage.kv.put(key, { ...(state.storage.kv.get(key) as object), decidedAt: Date.now() - 86_400_001 });
		instance.approvals.prune();
		expect(instance.approvals.find(parked.id)).toBeUndefined();
		const [kept] = [...state.storage.kv.list<{ id: string; resumedFrom?: { id: string } }>({ prefix: "approval:" })].map(([, a]) => a).filter((a) => a.resumedFrom?.id === parked.id);
		return kept.id;
	});

	// The rerun run again (a restart before its result was kept): still the parked card's decision, its start made.
	startError = undefined;
	const again = await run(stub, (instance) => instance.askWake(0, rerun.slice("cloud-wake:".length), BACKGROUND_CONTEXT) as Promise<{ text: string }>);
	expect(starts).toHaveLength(1);
	expect(again.text).toContain("its one start was made, but the cloud machine did not start");
	expect(await cards(stub)).toEqual([]);
});

it("a rerun's approval written before the parked card's time was kept is not read as spent: it makes its one start", async () => {
	const stub = env.AGENT.get(env.AGENT.idFromName("cloud-wake-legacy-resume"));
	cloudTiming.startMs = 100;
	await mark(stub, 60_000, "no capacity");
	// As #144 wrote it: approved by a late answer, naming the parked card by id alone.
	await run(stub, (_instance, state) => {
		state.storage.kv.put("approval:cloud-wake:legacy", { id: "cloud-wake:legacy", what: "Wake the cloud machine again?", conversationId: "0", at: Date.now(), decision: "approved", decidedAt: Date.now(), resumedFrom: { id: "cloud-wake:parked" } });
	});
	await run(stub, (instance) => instance.askWake(0, "legacy", BACKGROUND_CONTEXT));
	expect(starts).toHaveLength(1);
});

it("an approved wake is spent only once its start is asked of the Box: one that ends before (a restart, say) is made by the call run again", async () => {
	const stub = env.AGENT.get(env.AGENT.idFromName("cloud-wake-unspent"));
	await mark(stub, 60_000, "no capacity");
	// Minting the start's credential is cut short, as a restart while it awaits would: the Box's start is never called.
	await run(stub, (instance) => {
		const mint = instance.tokens.mintReserved.bind(instance.tokens);
		instance.tokens.mintReserved = () => {
			instance.tokens.mintReserved = mint;
			return Promise.reject(new Error("restarted"));
		};
		instance.asked = instance.askWake(0, "unspent", BACKGROUND_CONTEXT);
	});
	await answer(stub, (await card(stub)).id, true);
	expect((await run(stub, (instance) => instance.asked as Promise<{ text: string }>)).text).toContain("still did not start: restarted");
	expect(starts).toEqual([]);
	expect(await run(stub, (_instance, state) => [...state.storage.kv.list({ prefix: "cloud-wake-attempt:" })])).toEqual([]);

	// The call run again: its approval was never spent, so it makes its one start.
	const again = run(stub, (instance) => instance.askWake(0, "unspent", BACKGROUND_CONTEXT) as Promise<{ text: string }>);
	await cloudStarted(stub);
	expect((await again).text).toContain("The cloud machine is up again");
	expect(starts).toHaveLength(1);
	expect(await markOf(stub)).toBeUndefined();
});

/**
 * The next start reports an error only after its machine said hello and was readied (the machine is ready, not failed):
 * held from now; the returned function connects the machine, waits for it to be ready, then lets the error through.
 */
function lateStartError(stub: DurableObjectStub, nth = 1) {
	let release!: () => void;
	startHeld = new Promise<void>((resolve) => (release = resolve));
	startError = "the start call timed out";
	return async () => {
		const cloud = await cloudStarted(stub, false, { nth });
		for (let i = 0; i < 200 && !(await run(stub, (instance) => instance.cloudReady())); i++) await sleep(10);
		expect(await run(stub, (instance) => instance.cloudReady())).toBe(true);
		release();
		return cloud;
	};
}

it("remembers the first hello after a failed touch, a short run and a disconnect", async () => {
	const stub = env.AGENT.get(env.AGENT.idFromName("cloud-short-lost-touch"));
	rejectTouch = true;
	const ready = lateStartError(stub);
	scriptBash(1);
	const submitted = submit(stub, "work");
	const cloud = await ready();
	expect((await wait(stub, await submitted)).status).toBe("done");
	expect(cloud.calls).toHaveLength(1);
	expect(touches).toBeGreaterThan(0);
	cloud.socket.close(1001, "offline");
	await waitForRunnerGone(stub, CLOUD.hostname);
	expect(await busy(stub)).toBe(false);
	await run(stub, async (instance) => {
		const stamp = instance.tokens.stamp(CLOUD.runnerId);
		expect(await instance.cloudStartConnected(stamp)).toBe(true);
		expect(await instance.cloudStartConnected(stamp - 1)).toBe(false);
	});
});

it("cleanup of an unused start closes it to late hellos without blocking the next credential", async () => {
	const stub = env.AGENT.get(env.AGENT.idFromName("cloud-late-hello-after-cleanup"));
	const token = await run(stub, (instance) => instance.tokens.mintReserved(CLOUD.runnerId) as Promise<string>);
	const socket = await openRunnerSocket(stub, CLOUD.runnerId, token);
	const closed = new Promise<number>((resolve) => socket.addEventListener("close", (event) => resolve(event.code)));
	await run(stub, async (instance) => {
		const stamp = instance.tokens.stamp(CLOUD.runnerId);
		expect(await instance.cloudStartConnected(stamp)).toBe(false);
	});
	expect(await closed).toBe(4003);
	await expect(openRunnerSocket(stub, CLOUD.runnerId, token)).rejects.toThrow("401");
	scriptBash(1);
	const submitted = submit(stub, "new work");
	const cloud = await cloudStarted(stub);
	expect((await wait(stub, await submitted)).status).toBe("done");
	expect(cloud.calls).toHaveLength(1);
});

it("a restored start with a lost answer touches the machine and keeps the chat there when the Mac returns", async () => {
	withNotes = true;
	const stub = env.AGENT.get(env.AGENT.idFromName("cloud-start-lost-answer"));
	const ready = lateStartError(stub);
	scriptBash(1);
	const submitted = submit(stub, "work");
	const cloud = await ready();
	expect((await wait(stub, await submitted)).status).toBe("done");
	expect(cloud.calls).toHaveLength(1);
	expect(touches).toBeGreaterThan(0);
	const mac = await runner(stub, MAC);
	const results = scriptBash(1);
	expect((await wait(stub, await submit(stub, "carry on"))).status).toBe("done");
	expect(text(results[0])).toContain("on cloud");
	expect(mac.calls).toHaveLength(0);
	expect(starts).toHaveLength(1);
});

it("a start that errors after its machine is ready doesn't mark it: the run's next call uses it", async () => {
	const stub = env.AGENT.get(env.AGENT.idFromName("cloud-start-late-error"));
	const results = scriptBash(2);
	const ready = lateStartError(stub);
	const submitted = submit(stub, "write a note");
	await ready();
	expect((await wait(stub, await submitted)).status).toBe("done");
	expect(await markOf(stub)).toBeUndefined();
	expect(await run(stub, (instance) => instance.wouldUseCloud(0))).toBe(true);
	expect(text(results[1])).toContain("on cloud");
	expect(starts).toHaveLength(1);
});

it("a wake whose start errors after its machine is ready worked: the mark stays cleared", async () => {
	const stub = env.AGENT.get(env.AGENT.idFromName("cloud-wake-late-error"));
	await mark(stub, 60_000, "no capacity");
	await run(stub, (instance) => {
		instance.asked = instance.askWake(0, "late", BACKGROUND_CONTEXT);
	});
	const ready = lateStartError(stub);
	await answer(stub, (await card(stub)).id, true);
	await ready();
	expect((await run(stub, (instance) => instance.asked as Promise<{ text: string }>)).text).toContain("The cloud machine is up again");
	expect(await markOf(stub)).toBeUndefined();
	expect(starts).toHaveLength(1);
});

it("a start whose run gave up waiting still marks the machine when it fails, so no later run starts it again", async () => {
	const stub = env.AGENT.get(env.AGENT.idFromName("cloud-start-cancelled"));
	cloudTiming.startMs = 150;
	await run(stub, async (instance) => {
		const controller = new AbortController();
		const chosen = instance.machineFor(0, controller.signal);
		for (let i = 0; i < 500 && instance.startingCloud === undefined; i++) await sleep(5);
		const boot = instance.startingCloud.done;
		controller.abort();
		await chosen;
		await boot;
	});
	expect(starts).toHaveLength(1);
	expect((await markOf(stub))?.reason).toBe("its runner did not connect within 0.15 s");

	const results = scriptBash(1);
	expect((await wait(stub, await submit(stub, "again"))).status).toBe("done");
	expect(starts).toHaveLength(1);
	expect(text(results[0])).toContain("No machine is available: the cloud machine failed to start at");
});

it("an unanswered card parks; approving it later has the agent ask again, which starts the machine once without a second card", async () => {
	const stub = env.AGENT.get(env.AGENT.idFromName("cloud-wake-parked"));
	approvalTiming.waitMs = 300;
	await mark(stub, 60_000, "no capacity");
	const results = script([cloudMachine("start")]);
	expect((await wait(stub, await submit(stub, "wake it"))).status).toBe("done");
	expect(text(results[0])).toContain("The request still waits in the app");
	expect(text(results[0])).toContain("don't ask again");
	const parked = await card(stub, true);
	expect(starts).toEqual([]);

	const meanwhile = script([cloudMachine("start")]);
	expect((await wait(stub, await submit(stub, "wake it now"))).status).toBe("done");
	expect(text(meanwhile[0])).toContain("a request to wake it already waits in the app");
	expect(await cards(stub)).toHaveLength(1);
	expect(starts).toEqual([]);

	const later = script([cloudMachine("start")]);
	expect((await answer(stub, parked.id, true)).status).toBe(200);
	await cloudStarted(stub);
	for (let i = 0; i < 300 && later.length === 0; i++) await sleep(10);
	expect(text(later[0])).toContain("The cloud machine is up again");
	expect(starts).toHaveLength(1);
	expect(await cards(stub)).toEqual([]);
	expect(await markOf(stub)).toBeUndefined();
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

it("a hello after its start gave up restores ~/cloud before the machine counts as up, and only then clears a failed wake", async () => {
	const stub = env.AGENT.get(env.AGENT.idFromName("cloud-late-hello"));
	cloudTiming.startMs = 200;
	await run(stub, (_instance, state) => state.storage.kv.put("cloud-workspace", { savedAt: 1 }));
	const results = scriptBash(1);
	expect((await wait(stub, await submit(stub, "write a note"))).status).toBe("done");
	expect(text(results[0])).toContain("its runner did not connect within 0.2 s");
	expect(await markOf(stub)).toBeDefined();

	// The machine says hello late; its restore is held.
	const late = await runner(stub, CLOUD, starts[0].token, true);
	for (let i = 0; i < 200 && !commands(late).some((command) => command.includes("--strip-components=1")); i++) await sleep(10);
	expect(commands(late).some((command) => command.includes("--strip-components=1"))).toBe(true);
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
	expect(commands(late)).not.toContain("step 0");
	expect(starts).toHaveLength(1);
	late.resume();
	expect((await wait(stub, await next)).status).toBe("done");
	const order = commands(late);
	expect(order.findIndex((command) => command.includes("--strip-components=1"))).toBeLessThan(order.indexOf("step 0"));
	expect(text(results[0])).toContain("on cloud");
	expect(starts).toHaveLength(1);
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

it("a wake whose machine's full copy won't restore clears the mark: the machine is used with an empty ~/cloud", async () => {
	const stub = env.AGENT.get(env.AGENT.idFromName("cloud-wake-unrestored"));
	await run(stub, (_instance, state) => state.storage.kv.put("cloud-workspace", { savedAt: 1 }));
	await mark(stub, 60_000);
	const results = script([cloudMachine("start"), bash("ls")]);
	const submitted = submit(stub, "wake it");
	await answer(stub, (await card(stub)).id, true);
	const cloud = await cloudStarted(stub, false, { fails: (command) => command.includes("--strip-components=1") });
	expect((await wait(stub, await submitted)).status).toBe("done");
	expect(results[0].isError).toBeFalsy();
	expect(text(results[0])).toContain("up again");
	expect(await markOf(stub)).toBeUndefined();
	expect(await run(stub, (_instance, state) => state.storage.kv.get("cloud-start-failed"))).toBeUndefined();
	expect(commands(cloud)).toContain("ls");
	expect(await run(stub, (_instance, state) => state.storage.kv.get("cloud-restore-incomplete"))).toBe(true);
});

it("a restore that throws leaves the machine unready: the wake fails with why, and the mark stays", async () => {
	const stub = env.AGENT.get(env.AGENT.idFromName("cloud-restore-throws"));
	await run(stub, (instance) => {
		instance.restoreCloudWorkspaceNow = async () => {
			throw new Error("the bucket went away");
		};
	});
	await mark(stub, 60_000);
	const results = script([cloudMachine("start")]);
	const submitted = submit(stub, "wake it");
	await answer(stub, (await card(stub)).id, true);
	const cloud = await cloudStarted(stub);
	expect((await wait(stub, await submitted)).status).toBe("done");
	expect(results[0].isError).toBe(true);
	expect((await markOf(stub))?.reason).toBe("~/cloud could not be restored (the bucket went away)");
	expect(await run(stub, (_instance, state) => state.storage.kv.get("cloud-restore-incomplete"))).toBe(true);
	expect(cloud.socket.readyState).not.toBe(WebSocket.OPEN);
	expect(await run(stub, (instance) => instance.cloudReady())).toBe(false);
	expect(starts).toHaveLength(1);
});

it("an already-cancelled start starts nothing; a cancelled caller of a start under way leaves it running", async () => {
	const stub = env.AGENT.get(env.AGENT.idFromName("cloud-start-aborted"));
	const cancelled = () => {
		const controller = new AbortController();
		controller.abort();
		return controller.signal;
	};
	expect(await run(stub, (instance) => instance.startCloud(cancelled()))).toEqual({ up: false, reason: "stopped" });
	expect(starts).toHaveLength(0);

	const starting = run(stub, (instance) => instance.startCloud(undefined));
	for (let i = 0; i < 200 && starts.length < 1; i++) await sleep(10);
	expect(await run(stub, (instance) => instance.startCloud(cancelled()))).toEqual({ up: false, reason: "stopped" });
	await runner(stub, CLOUD, starts[0]!.token);
	expect(await starting).toEqual({ up: true });
	expect(starts).toHaveLength(1);
});

const submitTo = async (stub: DurableObjectStub, conversationId: number, said: string) =>
	((await (await stub.fetch(`https://agent/submit?conversation=${conversationId}`, { method: "POST", body: JSON.stringify({ text: said }) })).json()) as { submissionId: number }).submissionId;
const newChat = async (stub: DurableObjectStub, kind: "thread" | "temp") => ((await (await stub.fetch("https://agent/conversations", { method: "POST", body: JSON.stringify({ kind }) })).json()) as { id: number }).id;
const newAgent = async (stub: DurableObjectStub) =>
	((await (await stub.fetch("https://agent/agents", { method: "POST", body: JSON.stringify({ name: "Builder", avatar: "B", purpose: "test", model: { provider: "faux", modelId: "tools" }, extensions: ["coding-tools"] }) })).json()) as { conversationId: number }).conversationId;
const kvGet = (stub: DurableObjectStub, key: string) => run(stub, (_instance, state) => state.storage.kv.get(key));

it("a thread, a temporary chat and an agent each keep their own cloud task after the Mac wakes; the main chat stays on the Mac", async () => {
	const stub = env.AGENT.get(env.AGENT.idFromName("cloud-sticky-chats"));
	const mac = await runner(stub, MAC);
	mac.socket.close(1001, "lid closed");
	await waitForRunnerGone(stub, MAC.hostname);
	const chats = [await newChat(stub, "thread"), await newChat(stub, "temp"), await newAgent(stub)];
	scriptBash(1);
	const first = submitTo(stub, chats[0]!, "clone it");
	const cloud = await cloudStarted(stub);
	expect((await wait(stub, await first)).status).toBe("done");
	for (const chat of chats.slice(1)) {
		scriptBash(1);
		expect((await wait(stub, await submitTo(stub, chat, "clone it"))).status).toBe("done");
	}
	expect(cloud.calls).toHaveLength(3);

	// The lid opens: each chat's next run goes where its work is, and says why it is not on the computer.
	const back = await runner(stub, MAC);
	for (const chat of chats) {
		const results = scriptBash(1);
		expect((await wait(stub, await submitTo(stub, chat, "push it"))).status).toBe("done");
		expect(text(results[0])).toContain("Ran on the cloud machine.");
		expect(text(results[0])).toContain("this chat stays on the cloud machine");
		expect(await kvGet(stub, `machine-pref:${chat}`)).toBeDefined();
	}
	expect(cloud.calls).toHaveLength(6);
	expect(back.calls).toHaveLength(0);
	scriptBash(1);
	expect((await wait(stub, await submit(stub, "list files"))).status).toBe("done");
	expect(back.calls).toHaveLength(1);
	expect(await kvGet(stub, "machine-pref")).toBeUndefined();
});

it("a thread on the cloud machine under the main chat's task, from before chats had their own, keeps it as its own", async () => {
	const stub = env.AGENT.get(env.AGENT.idFromName("cloud-sticky-carried-over"));
	const mac = await runner(stub, MAC);
	mac.socket.close(1001, "lid closed");
	await waitForRunnerGone(stub, MAC.hostname);
	const thread = await newChat(stub, "thread");
	scriptBash(1);
	const first = submitTo(stub, thread, "clone it");
	const cloud = await cloudStarted(stub);
	expect((await wait(stub, await first)).status).toBe("done");
	// As it was stored then: the main chat's task, and for the thread only its last run's pin.
	await run(stub, (_instance, state) => {
		state.storage.kv.put("machine-pref", state.storage.kv.get(`machine-pref:${thread}`));
		state.storage.kv.delete(`machine-pref:${thread}`);
		state.storage.kv.delete(`machine-last:${thread}`);
	});
	const back = await runner(stub, MAC);
	const results = scriptBash(1);
	expect((await wait(stub, await submitTo(stub, thread, "push it"))).status).toBe("done");
	expect(text(results[0])).toContain("Ran on the cloud machine.");
	expect(cloud.calls).toHaveLength(2);
	expect(back.calls).toHaveLength(0);
	expect(await kvGet(stub, `machine-pref:${thread}`)).toBeDefined();
});

/** A tick of an agent's schedule as Jobs records one, and its input delivered with the tick's requestId. */
async function tick(stub: DurableObjectStub, agent: number, requestId = "tick:check:1") {
	await run(stub, (_instance, state) => state.storage.kv.put("job-run:check", { jobId: "check", agentId: "a", conversationId: agent, requestId, input: "", startedAt: Date.now(), usageAtStart: 0 }));
	const response = await stub.fetch(`https://agent/submit?conversation=${agent}`, { method: "POST", body: JSON.stringify({ text: "Scheduled check: is the build green?", requestId }) });
	return ((await response.json()) as { submissionId: number }).submissionId;
}

it("an agent's scheduled check on the cloud machine while the Mac sleeps doesn't keep the agent there, nor can it ask to stay", async () => {
	const stub = env.AGENT.get(env.AGENT.idFromName("cloud-tick-not-sticky"));
	const mac = await runner(stub, MAC);
	mac.socket.close(1001, "lid closed");
	await waitForRunnerGone(stub, MAC.hostname);
	const agent = await newAgent(stub);
	const results = script([bash("check the build"), { name: "stay_on_cloud", args: { stay: true } as unknown as Record<string, string> }]);
	const first = tick(stub, agent);
	const cloud = await cloudStarted(stub);
	expect((await wait(stub, await first)).status).toBe("done");
	expect(cloud.calls).toHaveLength(1);
	expect(results[1].isError).toBe(true);
	expect(text(results[1])).toContain("This run is an agent's scheduled check, with nobody there");
	expect(await kvGet(stub, `machine-pref:${agent}`)).toBeUndefined();
	await run(stub, (_instance, state) => state.storage.kv.delete("job-run:check"));
	const back = await runner(stub, MAC);
	scriptBash(1);
	expect((await wait(stub, await submitTo(stub, agent, "check again"))).status).toBe("done");
	expect(back.calls).toHaveLength(1);
	expect(cloud.calls).toHaveLength(1);
});

it("the user's own turn in an agent's chat keeps its cloud work there, though a scheduled check is recorded behind it", async () => {
	const stub = env.AGENT.get(env.AGENT.idFromName("cloud-tick-queued"));
	const mac = await runner(stub, MAC);
	mac.socket.close(1001, "lid closed");
	await waitForRunnerGone(stub, MAC.hostname);
	const agent = await newAgent(stub);
	// A tick waiting behind the user's turn, as Jobs records it before it is delivered.
	await run(stub, (_instance, state) => state.storage.kv.put("job-run:check", { jobId: "check", agentId: "a", conversationId: agent, requestId: "tick:check:1", input: "", startedAt: Date.now(), usageAtStart: 0 }));
	scriptBash(1);
	const first = submitTo(stub, agent, "clone it");
	const cloud = await cloudStarted(stub);
	expect((await wait(stub, await first)).status).toBe("done");
	expect(cloud.calls).toHaveLength(1);
	expect(await kvGet(stub, `machine-pref:${agent}`)).toBeDefined();
});

it("a helper's tools follow the chat that started it: a thread's helper goes to the thread's cloud work, the main chat's to the Mac", async () => {
	const stub = env.AGENT.get(env.AGENT.idFromName("cloud-helper-owner"));
	const thread = await newChat(stub, "thread");
	scriptBash(1);
	const first = submitTo(stub, thread, "clone it");
	const cloud = await cloudStarted(stub);
	expect((await wait(stub, await first)).status).toBe("done");
	const mac = await runner(stub, MAC);

	const helped = () =>
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("helper", { task: "build it", machine: true })], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxToolCall("bash", { command: "helper step" })], { stopReason: "toolUse" }),
			fauxAssistantMessage("built"),
			fauxAssistantMessage("done"),
		]);
	helped();
	expect((await wait(stub, await submitTo(stub, thread, "have a helper build it"))).status).toBe("done");
	expect(commands(cloud)).toContain("helper step");
	expect(mac.calls).toHaveLength(0);

	helped();
	expect((await wait(stub, await submit(stub, "have a helper build it"))).status).toBe("done");
	expect(mac.calls.map((call) => call.args[0])).toEqual(["helper step"]);
	expect(cloud.calls.filter((call) => call.args[0] === "helper step")).toHaveLength(1);
	expect(await kvGet(stub, "machine-pref")).toBeUndefined();
});

it("a late approval of a call asked on the Mac, once the chat's work is on the cloud machine, runs nothing: the agent is told to ask again", async () => {
	const stub = env.AGENT.get(env.AGENT.idFromName("cloud-late-mac-approval"));
	approvalTiming.waitMs = 300; // nobody answers in time
	const push = "cd ~/code/app && git push -u origin pi/fix 2>&1 | tail -5";
	const mac = await runner(stub, MAC);
	faux.setResponses([fauxAssistantMessage([fauxToolCall("bash", { command: push })], { stopReason: "toolUse" }), fauxAssistantMessage("Waiting for your OK.")]);
	expect((await wait(stub, await submit(stub, "push it"))).status).toBe("done");
	type Pending = { id: string; parkedAt?: number; runnerId?: string };
	const pending = async () => ((await (await stub.fetch("https://agent/approvals")).json()) as { pending: Pending[] }).pending;
	const [parked] = await pending();
	expect(parked).toMatchObject({ runnerId: "mac", parkedAt: expect.any(Number) });

	// The lid closes; the next run goes to the cloud machine, and the chat's work is there from then on.
	mac.socket.close(1001, "lid closed");
	await waitForRunnerGone(stub, MAC.hostname);
	scriptBash(1);
	const later = submit(stub, "clone the other repo");
	const cloud = await cloudStarted(stub);
	expect((await wait(stub, await later)).status).toBe("done");
	expect(await kvGet(stub, "machine-pref")).toBeDefined();

	// Back at the Mac, the user approves the old push: nothing runs anywhere; the agent hears why, and its rerun here asks.
	const back = await runner(stub, MAC);
	let told = "";
	let rerun = "";
	faux.setResponses([
		(context: { messages: unknown[] }) => {
			told = JSON.stringify((context.messages as Message[]).findLast((m) => m.role === "user")?.content ?? "");
			return fauxAssistantMessage([fauxToolCall("bash", { command: push })], { stopReason: "toolUse" });
		},
		(context: { messages: unknown[] }) => {
			rerun = text((context.messages as Message[]).findLast((m) => m.role === "toolResult"));
			return fauxAssistantMessage("Asked again.");
		},
	]);
	expect((await answer(stub, parked!.id, true)).status).toBe(200);
	for (let i = 0; i < 300 && rerun === ""; i++) await sleep(10);
	expect(told).toContain("It was not run: it was asked on the user's computer, and this chat's tools now run on the cloud machine");
	expect(back.calls).toHaveLength(0);
	expect(cloud.calls.map((call) => call.args[0])).not.toContain(push);
	expect(rerun).toContain("No answer from the user"); // asked again, on the cloud machine, and nobody answered in time
	expect((await pending()).map((card) => card.runnerId)).toEqual(["cloud"]);
	expect(await kvGet(stub, "machine-pref")).toBeDefined();
});

it("a call approved on the Mac that would now run on the cloud machine (the Mac left while the card waited) doesn't run", async () => {
	const stub = env.AGENT.get(env.AGENT.idFromName("cloud-approved-elsewhere"));
	const push = "cd ~/code/app && git push -u origin pi/fix";
	const mac = await runner(stub, MAC);
	const results = script([bash(push)]);
	const submitted = submit(stub, "push it");
	const [card] = await (async () => {
		for (let i = 0; i < 500; i++) {
			const found = await allCards(stub);
			if (found.length > 0) return found;
			await sleep(10);
		}
		throw new Error("no card");
	})();
	expect(card).toMatchObject({ runnerId: "mac" });
	mac.socket.close(1001, "lid closed");
	await waitForRunnerGone(stub, MAC.hostname);
	await answer(stub, card!.id, true);
	const cloud = await cloudStarted(stub);
	expect((await wait(stub, await submitted)).status).toBe("done");
	expect(text(results[0])).toContain("on the user's computer, but this chat's tools now run on the cloud machine, so it didn't run");
	expect(cloud.calls.map((call) => call.args[0])).not.toContain(push);
	expect(mac.calls).toHaveLength(0);
});

it("stay_on_cloud stay=true takes effect at the next tool call: a run on the Mac moves there midway, and says why", async () => {
	const stub = env.AGENT.get(env.AGENT.idFromName("cloud-stay-true-now"));
	const mac = await runner(stub, MAC);
	const results = script([bash("on the mac"), { name: "stay_on_cloud", args: { stay: true } as unknown as Record<string, string> }, bash("on the cloud")]);
	const submitted = submit(stub, "back to the cloud work, now");
	await approveMove(stub);
	const cloud = await cloudStarted(stub);
	expect((await wait(stub, await submitted)).status).toBe("done");
	expect(mac.calls.map((call) => call.args[0])).toEqual(["on the mac"]);
	expect(cloud.calls.map((call) => call.args[0])).toEqual(["on the cloud"]);
	expect(text(results[1])).toContain("From your next tool call, this chat's tools use the cloud machine");
	expect(text(results[2])).toContain("This chat's tools now run on the cloud machine, not the user's computer: stay_on_cloud was called with stay=true.");
	expect(text(results[2])).toContain("Ran on the cloud machine.");
});

it("stay_on_cloud stay=true before any tool call: the run's first machine call goes to the cloud machine", async () => {
	const stub = env.AGENT.get(env.AGENT.idFromName("cloud-stay-true-first"));
	const mac = await runner(stub, MAC);
	const results = script([{ name: "stay_on_cloud", args: { stay: true } as unknown as Record<string, string> }, bash("on the cloud")]);
	const submitted = submit(stub, "back to the cloud work");
	await approveMove(stub);
	const cloud = await cloudStarted(stub);
	expect((await wait(stub, await submitted)).status).toBe("done");
	expect(cloud.calls.map((call) => call.args[0])).toEqual(["on the cloud"]);
	expect(mac.calls).toHaveLength(0);
	expect(text(results[1])).toContain("Ran on the cloud machine.");
});

const MAC_WITH_GIT: RunnerHello = { ...MAC, git: { name: "Test", email: "test@example.com" } };
const BUSY = "repo\t/Users/test/cloud/app\tpi/fix\t2\t1\t0\t0\t1\nfiles\t0\t0\n";
/** A fake cloud machine's answers to the hand-off script: what it finds, and what writing the hand-off does. */
const handoffMachine = (written: (dest: string) => string, found = BUSY): MachineScript => ({
	flush: true,
	answer: (command) => {
		if (!command.includes("pi-term-handoff")) return undefined;
		const dest = /DEST='([^']*)'/.exec(command)?.[1] ?? "";
		return dest === "" ? `${found}done\n` : `${written(dest)}done\n`;
	},
});
const asked = async (stub: DurableObjectStub, what: string) => {
	for (let i = 0; i < 500; i++) {
		const found = (await allCards(stub)).find((each) => each.what === what);
		if (found !== undefined) return found;
		await sleep(10);
	}
	throw new Error(`no card "${what}"`);
};
async function onCloudMacAwake(stub: DurableObjectStub, script: MachineScript) {
	scriptBash(1);
	const first = submit(stub, "clone and change it");
	const cloud = await cloudStarted(stub, false, { script });
	expect((await wait(stub, await first)).status).toBe("done");
	const mac = await runner(stub, MAC_WITH_GIT);
	return { cloud, mac };
}

it("an approved move carries the cloud machine's work into the synced workspace first, then moves the run to the Mac at once", async () => {
	withNotes = true;
	const stub = env.AGENT.get(env.AGENT.idFromName("cloud-release-approved"));
	const { cloud, mac } = await onCloudMacAwake(
		stub,
		handoffMachine((dest) => `${BUSY.split("\n")[0]}\nsaved\t/Users/test/cloud/app\tcloud-app-1\nfiles\t0\t0\nwrote\tREADME.md\nwrote\tcloud-app-1/repo.bundle\nhandoff\t${dest}\n`),
	);
	const results = script([{ name: "stay_on_cloud", args: { stay: false } as unknown as Record<string, string> }, bash("after")]);
	const run = submit(stub, "I'm at my Mac now: use it");
	const card = await asked(stub, "Move this chat to your Mac?");
	expect(card.detail).toContain(
		"First, PiTerm copies all the work found only on the cloud machine, from every chat that used it, not only this one's, into ~/workspace/pi-term/handoff/<time>/, synced to your Mac: 1 repository with work found only there (~/cloud/app: 2 commits on no remote branch, uncommitted changes).",
	);
	expect(card.detail).toContain("Nothing is pushed.");
	expect(card.detail).toContain("Processes running on the cloud machine (dev servers) don't move.");
	expect(cloud.answers).toHaveLength(1); // the look, for the card; nothing written yet
	expect(await kvGet(stub, "machine-pref")).toBeDefined();
	await answer(stub, card.id, true);
	expect((await wait(stub, await run)).status).toBe("done");

	expect(cloud.answers).toHaveLength(2);
	expect(cloud.answers[1]).toMatch(/DEST='\/Users\/test\/workspace\/pi-term\/handoff\/\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z-1-\d+'/);
	expect(cloud.flushes).toHaveLength(1); // synced before the move
	expect(text(results[0])).toContain("Moved: from your next tool call this chat's tools use the user's computer; work found only on the cloud machine was carried to ~/workspace/pi-term/handoff/");
	expect(mac.calls.map((call) => call.args[0])).toEqual(["after"]);
	expect(text(results[1])).toContain("This chat's tools now run on the user's computer, not the cloud machine: the user approved moving it off the cloud machine; work found only on the cloud machine was carried to ~/workspace/pi-term/handoff/");
	expect(text(results[1])).toContain("its README.md says how to restore each repository");
	expect(text(results[1])).toContain("processes started on the cloud machine (dev servers are not running here)");
	expect(text(results[1])).toContain("a path from the other machine looks valid here but isn't");
	expect(await kvGet(stub, "machine-pref")).toBeUndefined();
	const next = scriptBash(1);
	expect((await wait(stub, await submit(stub, "carry on"))).status).toBe("done");
	expect(mac.calls).toHaveLength(2);
	expect(text(next[0])).not.toContain("now run on");
	// The call run again (a restart before its result was kept) gets the move's own result, and does nothing more.
	const taskId = card.id.slice("cloud-release:".length);
	const inside = runInDurableObject as unknown as <T>(stub: DurableObjectStub, fn: (instance: any) => Promise<T>) => Promise<T>;
	const again = await inside<{ text: string; isError?: boolean }>(stub, (instance) => instance.releaseCloud(1, "machine-pref", false, taskId, BACKGROUND_CONTEXT, "mac", "stay_on_cloud"));
	expect(again.isError).toBeUndefined();
	expect(again.text).toMatch(/^Moved: from your next tool call this chat's tools use the user's computer; work found only on the cloud machine was carried to/);
	expect(cloud.answers).toHaveLength(2);
});

it("use_machine's move off the cloud machine moves the run too once the hand-off is done, so nothing it does after stays behind", async () => {
	withNotes = true;
	const stub = env.AGENT.get(env.AGENT.idFromName("cloud-release-use-machine"));
	const { cloud, mac } = await onCloudMacAwake(
		stub,
		handoffMachine((dest) => `${BUSY.split("\n")[0]}\nsaved\t/Users/test/cloud/app\tcloud-app-1\nfiles\t0\t0\nwrote\tREADME.md\nwrote\tcloud-app-1/repo.bundle\nhandoff\t${dest}\n`),
	);
	const results = script([bash("before"), { name: "use_machine", args: { machine: "primary" } }, bash("after")]);
	const run = submit(stub, "I'm at my Mac now: use it");
	await answer(stub, (await asked(stub, "Move this chat to your Mac?")).id, true);
	expect((await wait(stub, await run)).status).toBe("done");
	expect(cloud.calls.map((call) => call.args[0])).toContain("before");
	expect(text(results[1])).toContain("Moved: from your next tool call this chat's tools use the user's computer; work found only on the cloud machine was carried to ~/workspace/pi-term/handoff/");
	expect(mac.calls.map((call) => call.args[0])).toEqual(["after"]);
	expect(cloud.calls.map((call) => call.args[0])).not.toContain("after");
	expect(text(results[2])).toContain("This chat's tools now run on the user's computer, not the cloud machine: the user approved moving it off the cloud machine");
	expect(await kvGet(stub, "machine-pref")).toBeUndefined();
});

it("a hand-off that fails keeps the chat on the cloud machine; force asks the user again, naming what stays behind, and moves without it", async () => {
	withNotes = true;
	const stub = env.AGENT.get(env.AGENT.idFromName("cloud-release-fails"));
	const why = "repo.bundle is 40 MB, over the 29 MB the workspace sync carries";
	const { cloud, mac } = await onCloudMacAwake(stub, handoffMachine(() => `${BUSY.split("\n")[0]}\nfailed\t/Users/test/cloud/app\t${why}\nfiles\t0\t0\nnothing\n`));
	const results = script([
		{ name: "stay_on_cloud", args: { stay: false } as unknown as Record<string, string> },
		bash("still here"),
		{ name: "stay_on_cloud", args: { stay: false, force: true } as unknown as Record<string, string> },
		bash("after"),
	]);
	const run = submit(stub, "use my Mac");
	await answer(stub, (await asked(stub, "Move this chat to your Mac?")).id, true);
	const leave = await asked(stub, "Move this chat to your Mac, leaving work behind?");
	expect(leave.detail).toContain(`Copying the cloud machine's work failed: /Users/test/cloud/app: ${why}.`);
	expect(leave.detail).toContain("It isn't lost: it stays in the cloud machine's saved ~/cloud (with /tmp's git repositories), and comes back if this chat goes back to the cloud machine.");
	await answer(stub, leave.id, true);
	expect((await wait(stub, await run)).status).toBe("done");

	expect(text(results[0])).toContain("The user approved the move, but the cloud machine's work could not all be carried");
	expect(text(results[0])).toContain(why);
	expect(text(results[0])).toContain("So this chat stays on the cloud machine, and nothing of it was lost.");
	expect(text(results[0])).toContain("force=true");
	expect(cloud.calls.map((call) => call.args[0])).toContain("still here"); // it stayed
	expect(cloud.flushes).toHaveLength(0); // nothing carried, nothing synced
	expect(text(results[2])).toContain("nothing was carried (the user approved leaving it behind");
	expect(mac.calls.map((call) => call.args[0])).toEqual(["after"]);
	expect(text(results[3])).toContain("it stays in the cloud machine's saved ~/cloud, and comes back if this chat goes back there");
	expect(await kvGet(stub, "machine-pref")).toBeUndefined();
});

it("a move can't be carried where the workspace isn't synced: the chat stays on the cloud machine", async () => {
	const stub = env.AGENT.get(env.AGENT.idFromName("cloud-release-no-sync"));
	const { mac } = await onCloudMacAwake(stub, handoffMachine((dest) => `handoff\t${dest}\n`));
	const results = script([{ name: "stay_on_cloud", args: { stay: false } as unknown as Record<string, string> }, bash("after")]);
	const run = submit(stub, "use my Mac");
	await answer(stub, (await asked(stub, "Move this chat to your Mac?")).id, true);
	expect((await wait(stub, await run)).status).toBe("done");
	expect(text(results[0])).toContain("~/workspace is not synced here, so nothing can reach the computer");
	expect(mac.calls).toHaveLength(0);
	expect(await kvGet(stub, "machine-pref")).toBeDefined();
});

it("refuses to ask for a move, with no card, while an approval asked on the cloud machine waits in the chat", async () => {
	const stub = env.AGENT.get(env.AGENT.idFromName("cloud-release-parked"));
	approvalTiming.waitMs = 300; // nobody answers in time
	faux.setResponses([
		fauxAssistantMessage([fauxToolCall("bash", { command: "cd ~/cloud/app && git commit -am fix" })], { stopReason: "toolUse" }),
		fauxAssistantMessage([fauxToolCall("bash", { command: "cd ~/cloud/app && git push -u origin pi/fix" })], { stopReason: "toolUse" }),
		fauxAssistantMessage("Waiting for your OK."),
	]);
	const first = submit(stub, "push it");
	await cloudStarted(stub);
	expect((await wait(stub, await first)).status).toBe("done");
	expect((await allCards(stub))[0]).toMatchObject({ runnerId: "cloud", parkedAt: expect.any(Number) });
	await runner(stub, MAC);

	const results = script([{ name: "stay_on_cloud", args: { stay: false } as unknown as Record<string, string> }]);
	expect((await wait(stub, await submit(stub, "use my Mac"))).status).toBe("done");
	expect(results[0].isError).toBe(true);
	expect(text(results[0])).toContain("An approval asked on the cloud machine still waits in this chat");
	expect((await allCards(stub)).some((each) => each.what === "Move this chat to your Mac?")).toBe(false);
	expect(await kvGet(stub, "machine-pref")).toBeDefined();
});

it("an approved move with the cloud machine stopped starts it, hands off, syncs, and only then moves", async () => {
	withNotes = true;
	const stub = env.AGENT.get(env.AGENT.idFromName("cloud-release-stopped"));
	const machine = handoffMachine((dest) => `${BUSY.split("\n")[0]}\nsaved\t/Users/test/cloud/app\tcloud-app-1\nfiles\t0\t0\nwrote\tREADME.md\nwrote\tcloud-app-1/repo.bundle\nhandoff\t${dest}\n`);
	const { cloud, mac } = await onCloudMacAwake(stub, machine);
	cloud.socket.close(1000, "stopped for idleness");
	await waitForRunnerGone(stub, CLOUD.hostname);

	const results = script([{ name: "stay_on_cloud", args: { stay: false } as unknown as Record<string, string> }, bash("after")]);
	const run = submit(stub, "use my Mac");
	const card = await asked(stub, "Move this chat to your Mac?");
	expect(card.detail).toContain("The cloud machine is stopped, so what it holds can't be listed now. If you approve, PiTerm starts it if it is stopped (about a minute of machine time)");
	expect(card.detail).toContain("That is the whole machine's work, from every chat that used it, not only this one's.");
	expect(starts).toHaveLength(1); // nothing started just to ask
	await answer(stub, card.id, true);
	const again = await cloudStarted(stub, false, { nth: 2, script: machine });
	expect((await wait(stub, await run)).status).toBe("done");
	expect(again.answers).toHaveLength(1);
	expect(again.answers[0]).toContain("DEST='/Users/test/workspace/pi-term/handoff/");
	expect(again.flushes).toHaveLength(1);
	expect(mac.calls.map((call) => call.args[0])).toEqual(["after"]);
	expect(text(results[1])).toContain("the user approved moving it off the cloud machine; work found only on the cloud machine was carried to ~/workspace/pi-term/handoff/");
});

it("a hand-off written but not synced keeps the chat on the cloud machine", async () => {
	withNotes = true;
	const stub = env.AGENT.get(env.AGENT.idFromName("cloud-release-unsynced"));
	const { mac } = await onCloudMacAwake(stub, { ...handoffMachine((dest) => `${BUSY.split("\n")[0]}\nsaved\t/Users/test/cloud/app\tcloud-app-1\nfiles\t0\t0\nwrote\tREADME.md\nwrote\tcloud-app-1/repo.bundle\nhandoff\t${dest}\n`), flush: "git push: rejected" });
	const results = script([{ name: "stay_on_cloud", args: { stay: false } as unknown as Record<string, string> }]);
	const run = submit(stub, "use my Mac");
	await answer(stub, (await asked(stub, "Move this chat to your Mac?")).id, true);
	expect((await wait(stub, await run)).status).toBe("done");
	expect(text(results[0])).toContain("was written on the cloud machine but could not be synced (git push: rejected)");
	expect(text(results[0])).toContain("So this chat stays on the cloud machine");
	expect(mac.calls).toHaveLength(0);
	expect(await kvGet(stub, "machine-pref")).toBeDefined();
});

it("a move card approved late has the agent call stay_on_cloud again, which goes through with its hand-off and no second card", async () => {
	withNotes = true;
	const stub = env.AGENT.get(env.AGENT.idFromName("cloud-release-late"));
	const { cloud, mac } = await onCloudMacAwake(stub, handoffMachine((dest) => `${BUSY.split("\n")[0]}\nsaved\t/Users/test/cloud/app\tcloud-app-1\nfiles\t0\t0\nwrote\tREADME.md\nwrote\tcloud-app-1/repo.bundle\nhandoff\t${dest}\n`));
	approvalTiming.waitMs = 300; // nobody answers in time
	const first = script([{ name: "stay_on_cloud", args: { stay: false } as unknown as Record<string, string> }]);
	expect((await wait(stub, await submit(stub, "use my Mac"))).status).toBe("done");
	expect(text(first[0])).toContain("The request still waits in the app");
	const card = await asked(stub, "Move this chat to your Mac?");
	expect(card.parkedAt).toEqual(expect.any(Number));
	expect(await kvGet(stub, "machine-pref")).toBeDefined();

	let told = "";
	let rerun = "";
	faux.setResponses([
		(context: { messages: unknown[] }) => {
			told = JSON.stringify((context.messages as Message[]).findLast((m) => m.role === "user")?.content ?? "");
			return fauxAssistantMessage([fauxToolCall("stay_on_cloud", { stay: false })], { stopReason: "toolUse" });
		},
		fauxAssistantMessage([fauxToolCall("bash", { command: "after" })], { stopReason: "toolUse" }),
		(context: { messages: unknown[] }) => {
			rerun = text((context.messages as Message[]).findLast((m) => m.role === "toolResult"));
			return fauxAssistantMessage("Moved.");
		},
	]);
	expect((await answer(stub, card.id, true)).status).toBe(200);
	for (let i = 0; i < 300 && rerun === ""; i++) await sleep(10);
	expect(told).toContain("Call stay_on_cloud with stay=false now: it goes through without asking again");
	expect((await allCards(stub)).filter((each) => each.what === "Move this chat to your Mac?")).toEqual([]);
	expect(cloud.answers.filter((command) => !command.includes("DEST=''"))).toHaveLength(1); // the hand-off, once
	expect(mac.calls.map((call) => call.args[0])).toEqual(["after"]);
	expect(rerun).toContain("the user approved moving it off the cloud machine");
	expect(await kvGet(stub, "machine-pref")).toBeUndefined();
});

it("with approvals off, a move still asks with a card: the user's answer is the only way off the cloud machine", async () => {
	approvalsWanted = false;
	const stub = env.AGENT.get(env.AGENT.idFromName("cloud-release-approvals-off"));
	await onCloudMacAwake(stub, handoffMachine(() => ""));
	const results = script([{ name: "stay_on_cloud", args: { stay: false } as unknown as Record<string, string> }]);
	const run = submit(stub, "use my Mac");
	const card = await asked(stub, "Move this chat to your Mac?");
	await answer(stub, card.id, false);
	expect((await wait(stub, await run)).status).toBe("done");
	expect(text(results[0])).toContain("The user said no: this chat stays on the cloud machine.");
	expect(await kvGet(stub, "machine-pref")).toBeDefined();
});

it("a move isn't asked while the cloud machine's saved ~/cloud isn't back on it, and an approved one fails if it isn't by then", async () => {
	withNotes = true;
	const stub = env.AGENT.get(env.AGENT.idFromName("cloud-release-unrestored"));
	const { mac } = await onCloudMacAwake(stub, handoffMachine((dest) => `handoff\t${dest}\n`, "files\t0\t0\n"));
	await run(stub, (_instance, state) => state.storage.kv.put("cloud-restore-incomplete", true));
	const before = script([{ name: "stay_on_cloud", args: { stay: false } as unknown as Record<string, string> }]);
	expect((await wait(stub, await submit(stub, "use my Mac"))).status).toBe("done");
	expect(text(before[0])).toContain("can't be copied to the computer now: the cloud machine's saved ~/cloud could not be restored on it at its last start");
	expect((await allCards(stub)).some((each) => each.what?.startsWith("Move this chat"))).toBe(false);

	// Asked while it was back, approved once it wasn't (changes of the last calls set aside): nothing moves.
	await run(stub, (_instance, state) => {
		state.storage.kv.delete("cloud-restore-incomplete");
		state.storage.kv.delete("handoff-failed:1");
	});
	const results = script([{ name: "stay_on_cloud", args: { stay: false } as unknown as Record<string, string> }]);
	const moving = submit(stub, "use my Mac");
	const card = await asked(stub, "Move this chat to your Mac?");
	await run(stub, (_instance, state) => state.storage.kv.put("cloud-deltas-unrestored", ["cloud-delta-1.tgz"]));
	await answer(stub, card.id, true);
	expect((await wait(stub, await moving)).status).toBe("done");
	expect(text(results[0])).toContain("changes from 1 of the last tool calls on the cloud machine are not restored on it yet");
	expect(text(results[0])).toContain("So this chat stays on the cloud machine");
	expect(mac.calls).toHaveLength(0);
	expect(await kvGet(stub, "machine-pref")).toBeDefined();
});

it("a newer hand-off failure takes back the force card asked about an earlier one", async () => {
	withNotes = true;
	const stub = env.AGENT.get(env.AGENT.idFromName("cloud-release-force-stale"));
	await onCloudMacAwake(stub, handoffMachine(() => ""));
	approvalTiming.waitMs = 300; // nobody answers in time
	await run(stub, (_instance, state) => state.storage.kv.put("handoff-failed:1", { at: Date.now(), failures: ["/Users/test/cloud/a: too big"] }));
	script([{ name: "stay_on_cloud", args: { stay: false, force: true } as unknown as Record<string, string> }]);
	expect((await wait(stub, await submit(stub, "use my Mac anyway"))).status).toBe("done");
	const stale = await asked(stub, "Move this chat to your Mac, leaving work behind?");
	expect(stale.detail).toContain("/Users/test/cloud/a: too big");
	await run(stub, (instance) => instance.handoffFailed(1, ["/Users/test/cloud/b: unreadable"]));
	expect((await allCards(stub)).some((each) => each.id === stale.id)).toBe(false);
	expect((await answer(stub, stale.id, true)).status).not.toBe(200);
});

it("a hand-off the sync didn't carry whole keeps the chat on the cloud machine: a file an ignore rule left out, or a runner that can't say", async () => {
	withNotes = true;
	const written = (dest: string) => `${BUSY.split("\n")[0]}\nsaved\t/Users/test/cloud/app\tcloud-app-1\nfiles\t0\t0\nwrote\tREADME.md\nwrote\tcloud-app-1/repo.bundle\nhandoff\t${dest}\n`;
	for (const [name, missing, said] of [
		["cloud-release-ignored", ["pi-term/handoff/x/cloud-app-1/repo.bundle"], "of the hand-off's files didn't reach the workspace repo"],
		["cloud-release-old-runner", "unchecked", "its runner is older than this check: its image needs rebuilding"],
	] as const) {
		starts = []; // each machine's own start
		const stub = env.AGENT.get(env.AGENT.idFromName(name));
		const machine: MachineScript = { ...handoffMachine(written), missing: missing === "unchecked" ? "unchecked" : [] };
		const { cloud, mac } = await onCloudMacAwake(stub, machine);
		if (missing !== "unchecked") {
			// The file the fake sync leaves out: this hand-off's bundle, whatever its folder is called.
			machine.missing = undefined;
			const answer = machine.answer!;
			machine.answer = (command) => {
				const out = answer(command);
				const dest = /DEST='[^']*\/(pi-term\/handoff\/[^']*)'/.exec(command)?.[1];
				if (dest !== undefined) machine.missing = [`${dest}/cloud-app-1/repo.bundle`];
				return out;
			};
		}
		const results = script([{ name: "stay_on_cloud", args: { stay: false } as unknown as Record<string, string> }]);
		const run = submit(stub, "use my Mac");
		await answer(stub, (await asked(stub, "Move this chat to your Mac?")).id, true);
		expect((await wait(stub, await run)).status).toBe("done");
		expect(cloud.flushes).toHaveLength(1);
		expect(text(results[0])).toContain(said);
		expect(text(results[0])).toContain("So this chat stays on the cloud machine");
		expect(mac.calls).toHaveLength(0);
		expect(await kvGet(stub, "machine-pref")).toBeDefined();
	}
});

it("a move with nothing to carry still syncs the workspace first, and a sync that fails keeps the chat on the cloud machine", async () => {
	withNotes = true;
	const stub = env.AGENT.get(env.AGENT.idFromName("cloud-release-nothing-unsynced"));
	const { cloud, mac } = await onCloudMacAwake(stub, { ...handoffMachine(() => "files\t0\t0\nnothing\n", "files\t0\t0\n"), flush: "git push: rejected" });
	const results = script([{ name: "stay_on_cloud", args: { stay: false } as unknown as Record<string, string> }]);
	const run = submit(stub, "use my Mac");
	await answer(stub, (await asked(stub, "Move this chat to your Mac?")).id, true);
	expect((await wait(stub, await run)).status).toBe("done");
	expect(cloud.flushes).toHaveLength(1);
	expect(text(results[0])).toContain("changes to ~/workspace on the cloud machine could not be synced (git push: rejected)");
	expect(mac.calls).toHaveLength(0);
	expect(await kvGet(stub, "machine-pref")).toBeDefined();
});

it("a move off the cloud machine holds new cloud calls and waits for those running; a held call of the chat that moved isn't sent there", async () => {
	const stub = env.AGENT.get(env.AGENT.idFromName("cloud-release-holds"));
	await run(stub, async (instance) => {
		instance.cloudCalls = 1;
		expect(await instance.holdingCloud(30, async () => "moved")).toBeUndefined();
		instance.cloudCalls = 0;
		const order: string[] = [];
		const moving = instance.holdingCloud(30, async () => {
			order.push("move");
			await sleep(30);
			order.push("moved");
			return "moved";
		});
		const other = instance.gateCloudCall(async () => order.push("another chat's call"));
		expect(await moving).toBe("moved");
		await other;
		expect(order).toEqual(["move", "moved", "another chat's call"]);
		// The chat that moves: its call waits, then is refused, and was never sent.
		instance.ctx.storage.kv.put("pinned-runner:7", { runnerId: "cloud", run: 1, up: true });
		let sent = false;
		const move = instance.holdingCloud(30, async () => {
			await sleep(20);
			instance.ctx.storage.kv.put("pinned-runner:7", { runnerId: "mac", run: 1 });
		});
		const held = instance.gateAgentCall(7, async () => ((sent = true), { ok: true, value: null }));
		await move;
		expect(await held).toMatchObject({ ok: false, error: { message: expect.stringContaining("this chat moved to the user's computer while this call waited") } });
		expect(sent).toBe(false);
		// One that waited for a save first, while the move began, waits for the move too, and is refused the same way.
		instance.ctx.storage.kv.put("pinned-runner:7", { runnerId: "cloud", run: 1, up: true });
		let saved!: () => void;
		instance.savingCloud = new Promise<void>((resolve) => (saved = resolve));
		let sentAfterSave = false;
		const behindSave = instance.gateAgentCall(7, async () => ((sentAfterSave = true), { ok: true, value: null }));
		const moveAfterSave = instance.holdingCloud(30, async () => {
			instance.savingCloud = undefined;
			saved();
			await sleep(20);
			expect(sentAfterSave).toBe(false); // not running alongside the move
			instance.ctx.storage.kv.put("pinned-runner:7", { runnerId: "mac", run: 1 });
		});
		await moveAfterSave;
		expect(await behindSave).toMatchObject({ ok: false });
		expect(sentAfterSave).toBe(false);
		instance.ctx.storage.kv.put("pinned-runner:7", { runnerId: "cloud", run: 1, up: true });
		expect(await instance.gateAgentCall(7, async () => ({ ok: true, value: null }))).toEqual({ ok: true, value: null });
		expect(instance.dispatched.get(7)).toBe("cloud");
	});
});

/** ~/cloud's save works (or fails, saying why); the fake machine can't pack one. */
const savesCloud = (stub: DurableObjectStub, result: { saved: boolean; error?: string }) =>
	run(stub, (instance) => {
		instance.saveCloud = async () => result;
	});
const cpus = () => starts.map((start) => start.size?.vcpu);

it("a task asks for a tiny machine before its first tool, for that start alone", async () => {
	const stub = env.AGENT.get(env.AGENT.idFromName("cloud-size-tiny"));
	const results = script([cloudMachine("start", "tiny"), bash("echo hi"), cloudMachine("start", "tiny")]);
	const submitted = submit(stub, "a small note");
	const cloud = await cloudStarted(stub);
	expect((await wait(stub, await submitted)).status).toBe("done");
	expect(text(results[0])).toContain("The cloud machine is up (tiny, 1 CPU, 1 GiB memory, 8 GB disk)");
	expect(cloud.calls).toHaveLength(1);
	expect(cpus()).toEqual([1]);
	// The next start is the user's size again.
	cloud.socket.close(1001, "stopped");
	await waitForRunnerGone(stub, CLOUD.hostname);
	scriptBash(1);
	const next = submit(stub, "and another");
	await cloudStarted(stub, false, { nth: 2 });
	expect((await wait(stub, await next)).status).toBe("done");
	expect(cpus()).toEqual([1, 2]);
});

it("reports a restored larger machine as up when its start response was lost", async () => {
	const stub = env.AGENT.get(env.AGENT.idFromName("cloud-size-grow-lost-answer"));
	scriptBash(1);
	const first = submit(stub, "work");
	await cloudStarted(stub);
	expect((await wait(stub, await first)).status).toBe("done");
	await savesCloud(stub, { saved: true });
	const ready = lateStartError(stub, 2);
	const results = script([cloudMachine("start", "large"), bash("make")]);
	const submitted = submit(stub, "build it");
	const second = await ready();
	expect((await wait(stub, await submitted)).status).toBe("done");
	expect(text(results[0])).toContain("restarted and is up (large");
	expect(second.calls).toHaveLength(1);
	expect(cpus()).toEqual([2, 4]);
	expect(await markOf(stub)).toBeUndefined();
});

it("a larger size replaces the machine once its work is saved; a smaller one leaves it", async () => {
	const stub = env.AGENT.get(env.AGENT.idFromName("cloud-size-grow"));
	const results = script([bash("make"), cloudMachine("start", "tiny"), cloudMachine("start", "large"), bash("make"), cloudMachine("status")]);
	await savesCloud(stub, { saved: true });
	const submitted = submit(stub, "build it");
	const first = await cloudStarted(stub);
	const second = await cloudStarted(stub, false, { nth: 2 });
	expect((await wait(stub, await submitted)).status).toBe("done");
	expect(text(results[1])).toContain("bigger than you asked for");
	expect(text(results[2])).toContain("restarted and is up (large, 4 CPUs, 12 GiB memory, 20 GB disk)");
	expect(text(results[4])).toContain("large, 4 CPUs");
	expect([first.calls.length, second.calls.length]).toEqual([1, 1]);
	expect(cpus()).toEqual([2, 4]);
	expect(await markOf(stub)).toBeUndefined();
});

it("never restarts it for a larger size when its work can't be saved, or another chat uses it", async () => {
	const stub = env.AGENT.get(env.AGENT.idFromName("cloud-size-refused"));
	const results = script([bash("make"), cloudMachine("start", "large"), bash("make")]);
	await savesCloud(stub, { saved: false, error: "R2 is down" });
	const submitted = submit(stub, "build it");
	const cloud = await cloudStarted(stub);
	expect((await wait(stub, await submitted)).status).toBe("done");
	expect(results[1]!.isError).toBe(true);
	expect(text(results[1])).toContain("could not be saved first (R2 is down)");
	expect(cloud.calls).toHaveLength(2);

	// A thread's run is on it, between two calls.
	await savesCloud(stub, { saved: true });
	const thread = await newChat(stub, "thread");
	let used = false;
	let asked = false;
	faux.setResponses([
		fauxAssistantMessage([fauxToolCall("bash", { command: "serve" })], { stopReason: "toolUse" }),
		async () => {
			used = true;
			while (!asked) await sleep(10);
			return fauxAssistantMessage("done");
		},
		fauxAssistantMessage([fauxToolCall("cloud_machine", { action: "start", size: "large" })], { stopReason: "toolUse" }),
		(context: { messages: unknown[] }) => {
			results.push((context.messages as Message[]).findLast((m) => m.role === "toolResult")!);
			asked = true;
			return fauxAssistantMessage("done");
		},
	]);
	const theirs = submitTo(stub, thread, "serve it");
	await expect.poll(() => used).toBe(true);
	expect((await wait(stub, await submit(stub, "build it big"))).status).toBe("done");
	expect((await wait(stub, await theirs)).status).toBe("done");
	expect(text(results.at(-1))).toContain("another chat is using it");
	expect(cpus()).toEqual([2]);
});

const setSize = async (stub: DurableObjectStub, conversationId: number, sandboxSize: string | null) => {
	const id = await run(stub, (instance) => instance.conversations.agentOf(conversationId) as string);
	expect((await stub.fetch(`https://agent/agents/${id}`, { method: "PATCH", body: JSON.stringify({ sandboxSize }) })).status).toBe(200);
};

it("an agent's work starts the machine at the size the user set for it, and it can't pick another", async () => {
	const stub = env.AGENT.get(env.AGENT.idFromName("cloud-size-agent"));
	const builder = await newAgent(stub);
	await setSize(stub, builder, "tiny");
	const results = script([bash("make"), cloudMachine("start", "large")]);
	const theirs = submitTo(stub, builder, "tidy up");
	const cloud = await cloudStarted(stub);
	expect((await wait(stub, await theirs)).status).toBe("done");
	expect(text(results[1])).toContain("The user set this agent's machine to tiny. So large was not used");
	expect(cpus()).toEqual([1]);
	// The main chat's start is still the size in Settings.
	cloud.socket.close(1001, "stopped");
	await waitForRunnerGone(stub, CLOUD.hostname);
	scriptBash(1);
	const mine = submit(stub, "list files");
	await cloudStarted(stub, false, { nth: 2 });
	expect((await wait(stub, await mine)).status).toBe("done");
	expect(cpus()).toEqual([1, 2]);
});

it("an agent set to a larger size has the smaller machine replaced before its first tool, or uses it as it is", async () => {
	const stub = env.AGENT.get(env.AGENT.idFromName("cloud-size-agent-grow"));
	const builder = await newAgent(stub);
	await setSize(stub, builder, "large");
	scriptBash(1);
	const mine = submit(stub, "list files");
	const first = await cloudStarted(stub);
	expect((await wait(stub, await mine)).status).toBe("done");
	// Its work can't be saved: the agent works on what there is, and hears why.
	await savesCloud(stub, { saved: false, error: "R2 is down" });
	let results = scriptBash(1);
	expect((await wait(stub, await submitTo(stub, builder, "build"))).status).toBe("done");
	expect(text(results[0])).toContain("could not be saved first (R2 is down)");
	expect(first.calls).toHaveLength(2);
	expect(cpus()).toEqual([2]);

	await savesCloud(stub, { saved: true });
	results = scriptBash(1);
	const theirs = submitTo(stub, builder, "build");
	const second = await cloudStarted(stub, false, { nth: 2 });
	expect((await wait(stub, await theirs)).status).toBe("done");
	expect(text(results[0])).toContain("The user set this agent's machine to large. The cloud machine was restarted");
	expect([first.calls.length, second.calls.length]).toEqual([2, 1]);
	expect(cpus()).toEqual([2, 4]);
});

it("an agent's size that fails to start is its run's one start", async () => {
	const stub = env.AGENT.get(env.AGENT.idFromName("cloud-size-agent-fails"));
	const builder = await newAgent(stub);
	await setSize(stub, builder, "large");
	await savesCloud(stub, { saved: true });
	scriptBash(1);
	const mine = submit(stub, "list files");
	await cloudStarted(stub);
	expect((await wait(stub, await mine)).status).toBe("done");
	startError = "no capacity for that size";
	const results = scriptBash(1);
	expect((await wait(stub, await submitTo(stub, builder, "build"))).status).toBe("done");
	expect(results[0]!.isError).toBe(true);
	expect(text(results[0])).toContain("no capacity for that size");
	expect(cpus()).toEqual([2, 4]);
});

/** A message from the app, with the frame's `mentions`: its submission, and the feedback sent to this socket. */
async function say(stub: DurableObjectStub, conversationId: number, said: string, mentions: { agents?: string[]; sandbox?: string }, requestId = crypto.randomUUID(), steer = false) {
	const socket = (await stub.fetch("https://agent/client", { headers: { upgrade: "websocket" } })).webSocket!;
	socket.accept();
	const errors: string[] = [];
	const notices: string[] = [];
	const acked = new Promise<number>((resolve, reject) =>
		socket.addEventListener("message", (event) => {
			const message = JSON.parse(event.data as string) as { type: string; requestId?: string; submissionId?: number; message?: string };
			if (message.type === "error" && message.requestId === requestId) return reject(new Error(message.message));
			if (message.type === "notice") notices.push(message.message ?? "");
			if (message.type === "error") errors.push(message.message ?? "");
			if (message.type === "ack" && message.requestId === requestId) resolve(message.submissionId!);
		}),
	);
	socket.send(JSON.stringify({ type: "submit", text: said, conversationId, requestId, mentions, ...(steer && { steer }) }));
	try {
		return { submission: await acked, errors, notices };
	} finally {
		socket.close();
	}
}

/** Simulate an exception after admission and track the chats whose post-submit work ran. */
async function failTag(stub: DurableObjectStub, failed: number) {
	await run(stub, (instance) => {
		const tag = instance.tagSandbox.bind(instance);
		instance.tagSandbox = async (id: number, ...args: unknown[]) => {
			if (id === failed) throw new Error("test tag failure");
			return tag(id, ...args);
		};
		const submitted = instance.submitted.bind(instance);
		instance.submittedChats = [];
		instance.submitted = (id: number) => {
			instance.submittedChats.push(id);
			return submitted(id);
		};
	});
}

it("acknowledges an accepted message when applying its sandbox size throws", async () => {
	const stub = env.AGENT.get(env.AGENT.idFromName("cloud-tag-throws"));
	const chat = await newChat(stub, "thread");
	faux.setResponses(Array.from({ length: 5 }, () => () => fauxAssistantMessage("ok")));
	await failTag(stub, chat);
	const logged = vi.spyOn(console, "error");
	const result = await say(stub, chat, "@sandbox-large hello", { sandbox: "large" }).catch((error: Error) => ({ refused: error.message }));
	// The sender is told that it failed; the log says why.
	const lines = logged.mock.calls.map((call) => String(call[0]));
	logged.mockRestore();
	expect(lines).toContainEqual(expect.stringMatching(new RegExp(`^sandbox size large not applied to chat ${chat}: .*test tag failure`)));
	const stored = await run(stub, async (instance) => {
		await instance.harness.waitForIdle(BACKGROUND_CONTEXT);
		const conversation = await instance.harness.conversation(chat, BACKGROUND_CONTEXT);
		const page = await conversation.entries({}, 100, undefined, BACKGROUND_CONTEXT);
		return { inputs: page.items.filter((entry: { kind: string }) => entry.kind === "pi.user").length, submitted: instance.submittedChats };
	});
	expect({ ...stored, ...result }).toMatchObject({ inputs: 1, submitted: [chat], submission: expect.any(Number), errors: [expect.stringContaining("couldn't apply the sandbox size")] });
});

it.each([true, false])("a failed size does not interrupt delivery to tagged agents (own chat: %s)", async (own) => {
	const stub = env.AGENT.get(env.AGENT.idFromName(`cloud-tag-throws-agent-${own}`));
	await runner(stub, MAC);
	const builder = await newAgent(stub);
	const id = await run(stub, (instance) => instance.conversations.agentOf(builder) as string);
	const origin = own ? builder : await newChat(stub, "thread");
	faux.setResponses(Array.from({ length: 12 }, () => () => fauxAssistantMessage("ok")));
	await failTag(stub, builder);
	const { errors, submission, notices } = await say(stub, origin, "@Builder @Main @sandbox-large hi", { agents: [id, "main"], sandbox: "large" });
	expect((await wait(stub, submission)).status).toBe("done");
	const submitted = await run(stub, (instance) => instance.submittedChats as number[]);
	expect(submitted).toContain(builder);
	expect(submitted).toContain(1);
	expect(errors).toEqual([expect.stringContaining("couldn't apply the sandbox size")]);
	expect(notices).toEqual([expect.stringContaining("Main")]);
});

it("@sandbox-tiny starts the machine at that size for its message alone, over the agent's own size and its pick", async () => {
	const stub = env.AGENT.get(env.AGENT.idFromName("cloud-tag"));
	const builder = await newAgent(stub);
	await setSize(stub, builder, "large");
	const results = script([cloudMachine("start", "standard"), bash("ls")]);
	const said = say(stub, builder, "@sandbox-small list files", { sandbox: "tiny" });
	const cloud = await cloudStarted(stub);
	const { submission, errors } = await said;
	expect((await wait(stub, submission)).status).toBe("done");
	expect(errors).toEqual([]);
	expect(text(results[0])).toContain("The user tagged this message with the tiny size. So standard was not used");
	cloud.socket.close(1001, "stopped");
	await waitForRunnerGone(stub, CLOUD.hostname);
	// The next message, with no tag, has the agent's own size.
	scriptBash(1);
	const next = submitTo(stub, builder, "build");
	await cloudStarted(stub, false, { nth: 2 });
	expect((await wait(stub, await next)).status).toBe("done");
	expect(cpus()).toEqual([1, 4]);
});

it("@sandbox-large moves a chat on the awake Mac to the cloud machine, where it stays", async () => {
	const stub = env.AGENT.get(env.AGENT.idFromName("cloud-tag-mac"));
	const mac = await runner(stub, MAC);
	const chat = await newChat(stub, "thread");
	const results = script([bash("make")]);
	const said = say(stub, chat, "@sandbox-large build it", { sandbox: "large" }, "same");
	await cloudStarted(stub);
	const { submission, errors, notices } = await said;
	expect((await wait(stub, submission)).status).toBe("done");
	expect(errors).toEqual([]);
	expect(notices).toEqual(["This chat moved to the cloud machine and stays there until you move it back."]);
	expect(mac.calls).toEqual([]);
	expect(text(results[0])).toContain("Ran on the cloud machine.");
	expect(cpus()).toEqual([4]);
	expect(await kvGet(stub, `machine-pref:${chat}`)).toMatchObject({ machine: "cloud" });
	const replay = await say(stub, chat, "@sandbox-large build it", { sandbox: "large" }, "same");
	expect(replay).toEqual({ submission, errors: [], notices: [] });
	faux.setResponses([fauxAssistantMessage("ok")]);
	const again = await say(stub, chat, "@sandbox-standard again", { sandbox: "standard" });
	expect(again.notices).toEqual([]);
	expect((await wait(stub, again.submission)).status).toBe("done");
});

it("a size tagged beside an agent is for the agent's chat, not the one it was typed in", async () => {
	const stub = env.AGENT.get(env.AGENT.idFromName("cloud-tag-agent"));
	await runner(stub, MAC);
	const builder = await newAgent(stub);
	const id = await run(stub, (instance) => instance.conversations.agentOf(builder) as string);
	faux.setResponses(Array.from({ length: 6 }, () => () => fauxAssistantMessage("ok")));
	const chat = await newChat(stub, "thread");
	const { submission, errors, notices } = await say(stub, chat, "@Builder @sandbox-large build it", { agents: [id], sandbox: "large" }, "agent-move");
	expect((await wait(stub, submission)).status).toBe("done");
	expect(errors).toEqual([]);
	expect(notices).toEqual(["Builder's chat moved to the cloud machine and stays there until you move it back."]);
	const replay = await say(stub, chat, "@Builder @sandbox-large build it", { agents: [id], sandbox: "large" }, "agent-move");
	expect(replay).toEqual({ submission, errors: [], notices: [] });
	expect(await kvGet(stub, `machine-pref:${builder}`)).toMatchObject({ kind: "pin", machine: "cloud" });
	expect(await kvGet(stub, `machine-pref:${chat}`)).toBeUndefined();
	expect(await kvGet(stub, `sandbox-tag:${submission}`)).toBeUndefined();
});

it("says why a tagged size did nothing, and keeps the message", async () => {
	const stub = env.AGENT.get(env.AGENT.idFromName("cloud-tag-refused"));
	await mark(stub, 1000, "no capacity");
	faux.setResponses([() => fauxAssistantMessage("ok")]);
	const { submission, errors, notices } = await say(stub, 1, "@sandbox-large hi", { sandbox: "large" });
	expect(notices).toEqual([]);
	expect(errors).toEqual(["The sandbox failed to start (no capacity), so it isn't used until you approve another start. Ask for one in the chat."]);
	expect((await wait(stub, submission)).status).toBe("done");
	// Not a size: ignored, as an unknown agent is.
	faux.setResponses([() => fauxAssistantMessage("ok")]);
	const odd = await say(stub, 1, "hi", { sandbox: "huge" });
	expect(odd.errors).toEqual([]);
	expect(await kvGet(stub, `sandbox-tag:${odd.submission}`)).toBeUndefined();
});

it("two chats starting work at once leave no size behind for a later start", async () => {
	const stub = env.AGENT.get(env.AGENT.idFromName("cloud-size-two"));
	const sizes = await run(stub, async (instance) => {
		const asked: unknown[] = [];
		const boot = instance.bootCloud;
		instance.bootCloud = async (_cloud: unknown, size: unknown) => (asked.push(size), { up: false, reason: "test" });
		const both = [instance.startCloud(undefined, "large"), instance.startCloud(undefined, "tiny")];
		await Promise.all(both);
		await instance.startCloud(undefined);
		instance.bootCloud = boot;
		return asked;
	});
	expect(sizes).toEqual(["large", "standard"]);
});

/** The main chat's folder project, open, with what its scan on the machine prints, and what else is under ~/cloud/projects. */
async function growWithProjects(name: string, { listed, scans = {}, open = true, exitCode }: { listed: string; scans?: Record<string, string>; open?: boolean; exitCode?: number }) {
	const stub = env.AGENT.get(env.AGENT.idFromName(name));
	const made = await stub.fetch("https://agent/projects", { method: "POST", body: JSON.stringify({ kind: "folder", name: "Taxes", open }) });
	expect(made.status).toBe(201);
	const { project } = (await made.json()) as { project: { id: string } };
	await savesCloud(stub, { saved: true });
	const results = script([bash("make"), cloudMachine("start", "large"), bash("make")]);
	const submitted = submit(stub, "build it");
	const answer = (command: string) => {
		if (command.startsWith("[ -e projects ]")) return exitCode === undefined ? listed : undefined;
		const slug = /^cd 'projects\/([^']+)'/.exec(command)?.[1];
		return slug !== undefined && command.includes("find . -mindepth 1") ? (scans[slug] ?? "absent\n") : undefined;
	};
	const fails = (command: string) => exitCode !== undefined && command.startsWith("[ -e projects ]");
	const first = await cloudStarted(stub, false, { script: { answer }, fails });
	return { stub, project, results, submitted, first };
}
const MD5 = "a".repeat(32);
/** test/node/project-scans.ts writes it to the real folder. */
const REPORT = "the user's report\n";

it.each([
	["a file over 95 MB", "big", { listed: "dir taxes\ndone\n", scans: { taxes: "- 120000000 video.mov\ndone\n" } }, "taxes/video.mov"],
	["a name a project can't hold", "bad", { listed: "dir taxes\ndone\n", scans: { taxes: `${MD5} 3 bad\\name\ndone\n` } }, "taxes/bad"],
	["a hidden file no scan lists", "hidden", { listed: "dir taxes\nskip taxes/.env\ndone\n", scans: { taxes: "done\n" } }, "taxes/.env"],
	["a file whose upload failed", "failed", { listed: "dir taxes\ndone\n", scans: { taxes: `${MD5} 3 made.txt\ndone\n` } }, "taxes/made.txt"],
	["a folder of no project", "stray", { listed: "dir stray\ndone\n", scans: { stray: `${MD5} 3 notes.txt\ndone\n` } }, "stray/notes.txt"],
	["a closed project's big file", "closed", { listed: "dir taxes\ndone\n", scans: { taxes: "- 120000000 old.mov\ndone\n" }, open: false }, "taxes/old.mov"],
	["a list cut short", "cut", { listed: "dir taxes\n" }, "could not be copied back first"],
	["a list that failed", "error", { listed: "", exitCode: 3 }, "could not be copied back first"],
] as const)("never replaces the machine over %s in ~/cloud/projects", async (_what, name, setup, said) => {
	const { stub, results, submitted, first } = await growWithProjects(`cloud-grow-${name}`, setup);
	expect((await wait(stub, await submitted)).status).toBe("done");
	expect(results[1]!.isError).toBe(true);
	expect(text(results[1])).toContain("was not restarted at the large size");
	expect(text(results[1])).toContain(said);
	expect(first.socket.readyState).toBe(WebSocket.OPEN);
	expect(cpus()).toEqual([2]);
});

/**
 * Real folders, listed by the real scripts (test/node/project-scans.ts). The base and R2 both hold report.txt, so a list
 * that quietly lacks it reads as the agent having deleted it.
 */
it.each([
	["unreadable", "report.txt"],
	["unlisted folder", "could not be copied back first"],
	["unreached folder", "not every file in ~/cloud/projects/taxes could be read"],
	["closed folder", "could not be copied back first"],
	["hash failure", "md5sum: read error"],
	["hash garbage", "can't be read"],
	["part folder", "taxes/notes.pi-term-part/summary.txt"],
	["carriage return", "taxes/two?parts.txt"],
	["line break", "taxes/report.txt?more"],
	["cut", "came incomplete"],
] as const)("keeps R2's copy and the machine over a real folder: %s", async (name, said) => {
	if (inject("isRoot") && (name === "unreadable" || name.endsWith("ed folder"))) return; // permissions mean nothing to root
	const listing = inject("projectScans")[name === "cut" ? "plain" : name];
	const stub = env.AGENT.get(env.AGENT.idFromName(`cloud-grow-real-${name}`));
	const { project } = (await (await stub.fetch("https://agent/projects", { method: "POST", body: JSON.stringify({ kind: "folder", name: "Taxes" }) })).json()) as { project: { id: string } };
	const file = `https://agent/projects/${project.id}/file?path=report.txt`;
	expect((await stub.fetch(file, { method: "PUT", body: REPORT })).ok).toBe(true);
	const stored = (await env.FILES!.head(`projects/${project.id}/files/report.txt`))!.etag;
	await savesCloud(stub, { saved: true });
	const results = script([bash("make"), cloudMachine("start", "large")]);
	const submitted = submit(stub, "build it");
	for (let i = 0; i < 500 && starts.length === 0; i++) await sleep(10);
	await run(stub, (instance) => instance.projects.setSyncBase(project.id, { stamp: instance.tokens.stamp("cloud"), files: { "report.txt": stored } }));
	const answer = (command: string) => (command.startsWith("[ -e projects ]") ? listing.unsynced : command.startsWith("cd 'projects/taxes'") ? { ...listing.scan, ...(name === "cut" && { skipped: true as const }) } : undefined);
	const first = await cloudStarted(stub, false, { script: { answer } });
	expect((await wait(stub, await submitted)).status).toBe("done");
	expect(results[1]!.isError).toBe(true);
	expect(text(results[1])).toContain(said);
	expect(first.socket.readyState).toBe(WebSocket.OPEN);
	expect(cpus()).toEqual([2]);
	// R2 is as it was, with nothing in the trash, and the base still knows the file.
	expect((await env.FILES!.list({ prefix: `projects/${project.id}/` })).objects.map((object) => object.key)).toEqual([`projects/${project.id}/files/report.txt`]);
	expect(await (await stub.fetch(file)).text()).toBe(REPORT);
	expect(await run(stub, (instance) => instance.projects.syncBase(project.id).files)).toEqual({ "report.txt": stored });
});

it("replaces the machine once every project file is copied back", async () => {
	// Nothing in the folder but what the machine was given: the file is in R2 with the same content.
	const stub = env.AGENT.get(env.AGENT.idFromName("cloud-grow-projects"));
	const { project } = (await (await stub.fetch("https://agent/projects", { method: "POST", body: JSON.stringify({ kind: "folder", name: "Taxes" }) })).json()) as { project: { id: string } };
	await savesCloud(stub, { saved: true });
	const results = script([bash("make"), cloudMachine("start", "large")]);
	const submitted = submit(stub, "build it");
	const answer = (command: string) => (command.startsWith("[ -e projects ]") ? "dir taxes\ndone\n" : command.startsWith("cd 'projects/taxes'") ? `${MD5} 3 a.txt\ndone\n` : undefined);
	for (let i = 0; i < 500 && starts.length === 0; i++) await sleep(10);
	await run(stub, (instance) => instance.projects.setSyncBase(project.id, { stamp: instance.tokens.stamp("cloud"), files: { "a.txt": MD5 } }));
	await cloudStarted(stub, false, { script: { answer } });
	await cloudStarted(stub, false, { nth: 2 });
	expect((await wait(stub, await submitted)).status).toBe("done");
	expect(text(results[1])).toContain("restarted and is up (large");
	expect(cpus()).toEqual([2, 4]);
});

it("a tiny agent restarts a crashed large machine at large, though it asks for tiny", async () => {
	const stub = env.AGENT.get(env.AGENT.idFromName("cloud-size-crash"));
	const builder = await newAgent(stub);
	await setSize(stub, builder, "tiny");
	let used = false;
	let crashed = false;
	// Main's run brought it up large.
	script([cloudMachine("start", "large")]);
	const mine = submit(stub, "build it");
	const first = await cloudStarted(stub);
	expect((await wait(stub, await mine)).status).toBe("done");
	const results: Message[] = [];
	const last = (context: { messages: unknown[] }) => results.push((context.messages as Message[]).findLast((m) => m.role === "toolResult")!);
	faux.setResponses([
		fauxAssistantMessage([fauxToolCall("bash", { command: "ls" })], { stopReason: "toolUse" }),
		async () => {
			used = true;
			while (!crashed) await sleep(10);
			return fauxAssistantMessage([fauxToolCall("cloud_machine", { action: "start", size: "tiny" })], { stopReason: "toolUse" });
		},
		(context: { messages: unknown[] }) => (last(context), fauxAssistantMessage("done")),
	]);
	const theirs = submitTo(stub, builder, "tidy up");
	await expect.poll(() => used).toBe(true);
	first.socket.close(1011, "out of memory");
	await waitForRunnerGone(stub, CLOUD.hostname);
	crashed = true;
	await cloudStarted(stub, false, { nth: 2 });
	expect((await wait(stub, await theirs)).status).toBe("done");
	expect(cpus()).toEqual([4, 4]);
	expect(text(results[0])).toContain("The cloud machine is up (large");
	expect(text(results[0])).toContain("after a crash it restarts no smaller than it was");
});

/** A run of `chat` that has used its machine once, then waits while `steer` is sent, and calls bash again. */
function steered(stub: DurableObjectStub, chat: number, size: string) {
	let used = false;
	let go = false;
	const results: Message[] = [];
	const step = (command: string) => (context: { messages: unknown[] }) => {
		const last = (context.messages as Message[]).findLast((m) => m.role === "toolResult");
		if (last) results.push(last);
		return command === "" ? fauxAssistantMessage("done") : fauxAssistantMessage([fauxToolCall("bash", { command })], { stopReason: "toolUse" });
	};
	faux.setResponses([
		step("one"),
		async (context: { messages: unknown[] }) => {
			used = true;
			while (!go) await sleep(10);
			return step("two")(context);
		},
		step("three"),
		step("four"),
		step(""),
	]);
	const running = submitTo(stub, chat, "build it");
	return {
		results,
		running,
		async steer() {
			await expect.poll(() => used).toBe(true);
			const said = await say(stub, chat, `@sandbox-${size} go on`, { sandbox: size }, crypto.randomUUID(), true);
			go = true;
			return said;
		},
	};
}

it("@sandbox-large steered into a run on the computer leaves it there, and tells the user and the agent", async () => {
	const stub = env.AGENT.get(env.AGENT.idFromName("cloud-tag-steer-mac"));
	const mac = await runner(stub, MAC);
	const chat = await newChat(stub, "thread");
	const work = steered(stub, chat, "large");
	const { submission, errors, notices } = await work.steer();
	expect(notices).toEqual([expect.stringContaining("until you move it back")]);
	expect((await wait(stub, await work.running)).status).toBe("done");
	expect((await wait(stub, submission)).status).toBe("done");
	expect(errors).toEqual([expect.stringContaining("stays there, so it doesn't use the sandbox")]);
	expect(starts).toEqual([]);
	expect(mac.calls).toHaveLength(4);
	const told = work.results.filter((result) => text(result).includes("do NOT run on the cloud machine"));
	expect(told).toHaveLength(1);
	// The next run is on the cloud machine.
	scriptBash(1);
	const next = submitTo(stub, chat, "again");
	await cloudStarted(stub);
	expect((await wait(stub, await next)).status).toBe("done");
	expect(cpus()).toEqual([2]);
});

it("@sandbox-large steered into a run on a smaller cloud machine has the agent ask for the bigger one", async () => {
	const stub = env.AGENT.get(env.AGENT.idFromName("cloud-tag-steer-cloud"));
	const chat = await newChat(stub, "thread");
	const work = steered(stub, chat, "large");
	const cloud = await cloudStarted(stub);
	const { submission, errors } = await work.steer();
	expect((await wait(stub, await work.running)).status).toBe("done");
	expect((await wait(stub, submission)).status).toBe("done");
	expect(errors).toEqual([]);
	expect(cloud.calls).toHaveLength(4);
	const told = work.results.filter((result) => text(result).includes("already on the cloud machine at standard"));
	expect(told).toHaveLength(1);
	expect(cpus()).toEqual([2]);
});

it("a larger machine that doesn't get all of ~/cloud back says so, and how to recover, not that it is as it was", async () => {
	for (const [name, broken, said] of [
		["base", (command: string) => command.includes("--strip-components=1"), "could not be restored on it at its last start"],
		["delta", (command: string) => command.includes("tar -xzf - -C '/Users/test' ||") || command.includes("cloud/recovered/"), "are not restored on it yet"],
	] as const) {
		starts.length = 0;
		const stub = env.AGENT.get(env.AGENT.idFromName(`cloud-grow-unrestored-${name}`));
		const results = script([bash("make"), cloudMachine("start", "large"), cloudMachine("start")]);
		// The save leaves a full copy and a delta, which the new machine can't unpack.
		await env.FILES!.put(`${DELTA_PREFIX}grow-${name}.tgz`, new Uint8Array([1]));
		await run(stub, (instance) => {
			instance.saveCloud = async () => {
				if (starts.length === 1) {
					instance.ctx.storage.kv.put("cloud-workspace", { savedAt: 1 });
					instance.ctx.storage.kv.put("cloud-deltas", [`${DELTA_PREFIX}grow-${name}.tgz`]);
				}
				return { saved: true };
			};
		});
		const submitted = submit(stub, "build it");
		await cloudStarted(stub);
		await cloudStarted(stub, false, { nth: 2, fails: broken });
		expect((await wait(stub, await submitted)).status).toBe("done");
		for (const result of [results[1], results[2]]) {
			expect(text(result)).toContain(said);
			expect(text(result)).toContain("To try again, leave the machine unused until it stops by itself");
			expect(text(result)).not.toContain("back as they were");
		}
		expect(cpus()).toEqual([2, 4]);
	}
});
