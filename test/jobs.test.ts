import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import type { Message, SystemMessage } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { AgentDoc } from "@earendil-works/pi-durable";
import { beforeEach, describe, expect, it } from "vitest";
import { MAX_STEPS } from "../src/conversations/compaction.ts";
import { cloudTiming, setAgentDepsFactory } from "../src/agent-do.ts";
import { forgetInJobs, jobTiming } from "../src/jobs/jobs.ts";
import { mergeSystemMessages } from "../src/memory/extension.ts";
import type { RunnerHello } from "../src/runner/protocol.ts";
import { versions } from "../src/runner/versions.ts";
import { fakeRunner, mintRunnerToken, openRunnerSocket, waitForRunner } from "./helpers.ts";

/** The main chat's model, and the jobs' model: a separate provider, so each test knows which one was asked. */
const main = fauxProvider({ provider: "faux", models: [{ id: "tools" }] });
const cheap = fauxProvider({ provider: "cheap", models: [{ id: "small" }, { id: "pricey", cost: { input: 1_000_000, output: 1_000_000, cacheRead: 0, cacheWrite: 0 } }] });

let page: string;
let gateFetches: number;
/** While set, a gate's fetch waits for it: a check is held part-way, between reading the job and starting its run. */
let gateHold: Promise<void> | undefined;
let starts: { token: string }[];
let jobModel: string;

beforeEach(() => {
	page = "<html><body><h1>Status</h1><p>All green</p><script>var t=1</script></body></html>";
	gateFetches = 0;
	gateHold = undefined;
	starts = [];
	jobModel = "small";
	cloudTiming.startMs = 5_000;
	main.setResponses([]);
	cheap.setResponses([]);
	setAgentDepsFactory(() => {
		const models = createModels();
		models.setProvider(main.provider);
		models.setProvider(cheap.provider);
		return {
			models,
			model: { provider: "faux", modelId: "tools" },
			jobModel: { provider: "cheap", modelId: jobModel },
			cloud: { start: async (options) => void starts.push(options), touch: async () => {} },
			web: { fetchPage: async () => ({ markdown: page, via: "test" }) },
			gateFetch: (async () => {
				gateFetches++;
				await gateHold;
				return new Response(page, { headers: { "content-type": "text/html" } });
			}) as unknown as typeof fetch,
		};
	});
});

const agent = (name: string) => env.AGENT.get(env.AGENT.idFromName(name));

/** Run code inside the object; typed loosely, since the object's own types are too deep for inference here. */
function inside<R>(stub: DurableObjectStub, fn: (instance: any, state: DurableObjectState) => R | Promise<R>): Promise<R> {
	const run = runInDurableObject as unknown as (stub: DurableObjectStub, fn: (instance: any, state: DurableObjectState) => unknown) => Promise<unknown>;
	return run(stub, fn) as Promise<R>;
}

async function call(stub: DurableObjectStub, path: string, init?: RequestInit) {
	const response = await stub.fetch(`https://agent${path}`, init);
	return { status: response.status, body: (await response.json()) as any };
}

async function createJob(stub: DurableObjectStub, draft: Record<string, unknown>) {
	const { status, body } = await call(stub, "/jobs", { method: "POST", body: JSON.stringify(draft) });
	expect(status, JSON.stringify(body)).toBe(200);
	return body as { id: string; nextAt: number };
}

async function job(stub: DurableObjectStub, id: string) {
	return ((await call(stub, "/jobs")).body.jobs as any[]).find((j) => j.id === id);
}

async function reports(stub: DurableObjectStub): Promise<{ title: string; text: string }[]> {
	const json = await inside(stub, async (instance): Promise<string> => {
		const page = await instance.root.entries({}, 500, undefined, BACKGROUND_CONTEXT);
		return JSON.stringify(page.items.filter((entry: any) => entry.kind === "pt.job-report").map((entry: any) => entry.data));
	});
	return JSON.parse(json);
}

const report = (notify: boolean, message: string) => fauxAssistantMessage([fauxToolCall("job_report", { notify, message })], { stopReason: "toolUse" });

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** How long a helper waits for a job; a small cloud machine running the whole suite needs more than 5s. */
const PATIENCE_MS = 15_000;

async function settle(stub: DurableObjectStub, id: string, since: number) {
	for (const deadline = Date.now() + PATIENCE_MS; Date.now() < deadline; ) {
		const current = await job(stub, id);
		const at = Math.max(current?.last?.at ?? 0, current?.lastCheckAt ?? 0);
		if (current !== undefined && !current.running && at >= since) return current;
		await sleep(20);
	}
	throw new Error(`job ${id} never settled: ${JSON.stringify(await job(stub, id))}`);
}

async function until<T>(read: () => Promise<T>, ok: (value: T) => boolean): Promise<T> {
	for (const deadline = Date.now() + PATIENCE_MS; Date.now() < deadline; ) {
		const value = await read();
		if (ok(value)) return value;
		await sleep(20);
	}
	throw new Error(`condition never held: ${JSON.stringify(await read())}`);
}

describe("scheduled jobs", () => {
	it("is proposed by the agent and created only when the user confirms the code", async () => {
		const stub = agent("jobs-propose");
		let proposal = "";
		main.setResponses([
			fauxAssistantMessage(
				[fauxToolCall("schedule", { action: "propose", title: "Status page", prompt: "Tell me when the status changes.", every_minutes: 15, watch_url: "https://status.example.com" })],
				{ stopReason: "toolUse" },
			),
			(context) => {
				proposal = JSON.stringify((context.messages as { role: string; content: unknown }[]).findLast((m) => m.role === "toolResult")?.content);
				return fauxAssistantMessage("Send the code to confirm.");
			},
			fauxAssistantMessage([fauxToolCall("schedule", { action: "list" })], { stopReason: "toolUse" }),
			(context) => {
				listed = JSON.stringify((context.messages as { role: string; content: unknown }[]).findLast((m) => m.role === "toolResult")?.content);
				return fauxAssistantMessage("It still waits for you.");
			},
			fauxAssistantMessage("Scheduled."),
		]);
		let listed = "";
		const asked = await call(stub, "/submit", { method: "POST", body: JSON.stringify({ text: "watch the status page" }) });
		await call(stub, `/wait?submission=${asked.body.submissionId}`);
		const code = proposal.match(/confirm schedule ([a-z0-9]{6})/)?.[1];
		expect(code, proposal).toBeDefined();
		expect((await call(stub, "/jobs")).body.jobs).toHaveLength(0);

		const wrong = await call(stub, "/submit", { method: "POST", body: JSON.stringify({ text: "confirm schedule zzzzzz" }) });
		await call(stub, `/wait?submission=${wrong.body.submissionId}`);
		expect((await call(stub, "/jobs")).body.jobs).toHaveLength(0);
		// The proposal still waits, and list says so with its code: the agent doesn't take it for lapsed and propose again.
		expect(listed).toContain("No scheduled jobs.");
		expect(listed).toContain(`proposing it again makes a second one):\\n${code}: \\"Status page\\"`);
		expect(listed).toContain("can be confirmed until");

		const confirmed = await call(stub, "/submit", { method: "POST", body: JSON.stringify({ text: `confirm schedule ${code}` }) });
		await call(stub, `/wait?submission=${confirmed.body.submissionId}`);
		const jobs = (await call(stub, "/jobs")).body.jobs;
		expect(jobs).toHaveLength(1);
		expect(jobs[0]).toMatchObject({ title: "Status page", createdBy: "agent", machine: "none", gate: { url: "https://status.example.com" } });
	});

	it("a prompt over the limit isn't proposed, and the refusal says how much to cut", async () => {
		const stub = agent("jobs-long-prompt");
		let result = "";
		main.setResponses([
			fauxAssistantMessage([fauxToolCall("schedule", { action: "propose", title: "Brief", prompt: "p".repeat(4_030), daily_at: "08:30" })], { stopReason: "toolUse" }),
			(context) => {
				result = JSON.stringify((context.messages as { role: string; content: unknown }[]).findLast((m) => m.role === "toolResult")?.content);
				return fauxAssistantMessage("Shorter, then.");
			},
		]);
		const asked = await call(stub, "/submit", { method: "POST", body: JSON.stringify({ text: "brief me every morning" }) });
		await stub.fetch(`https://agent/wait?submission=${asked.body.submissionId}`);
		expect(result).toContain("prompt must be 1-4000 characters and this is 4030: cut at least 30");
	});

	it("a plain \"approve\" confirms the one waiting proposal, and a proposal can be dismissed", async () => {
		const stub = agent("jobs-approve");
		const propose = (title: string) => fauxAssistantMessage([fauxToolCall("schedule", { action: "propose", title, prompt: "Tell me.", every_minutes: 15, watch_url: "https://status.example.com" })], { stopReason: "toolUse" });
		main.setResponses([propose("One"), fauxAssistantMessage("ok"), fauxAssistantMessage("ok"), propose("Two"), fauxAssistantMessage("ok"), propose("Three"), fauxAssistantMessage("ok"), fauxAssistantMessage("ok")]);
		const send = async (text: string) => {
			const sent = await call(stub, "/submit", { method: "POST", body: JSON.stringify({ text }) });
			await call(stub, `/wait?submission=${sent.body.submissionId}`);
		};
		await send("watch one");
		expect((await call(stub, "/jobs")).body.proposals).toHaveLength(1);
		await send("approve");
		const first = (await call(stub, "/jobs")).body;
		expect(first.jobs.map((j: { title: string }) => j.title)).toEqual(["One"]);
		expect(first.proposals).toHaveLength(0);

		await send("watch two");
		await send("watch three");
		await send("approve");
		expect((await call(stub, "/jobs")).body.proposals).toHaveLength(2);
		const [code] = (await call(stub, "/jobs")).body.proposals.map((p: { code: string }) => p.code);
		const gone = await call(stub, `/jobs/proposals/${code}`, { method: "DELETE" });
		expect(gone.status).toBe(200);
		expect((await call(stub, "/jobs")).body.proposals).toHaveLength(1);
		expect((await call(stub, `/jobs/proposals/${code}`, { method: "DELETE" })).status).toBe(404);
	});

	it("a resent \"approve\" (same request ID) cannot confirm a proposal that came after it", async () => {
		const stub = agent("jobs-replay");
		const propose = (title: string) => fauxAssistantMessage([fauxToolCall("schedule", { action: "propose", title, prompt: "Tell me.", every_minutes: 15, watch_url: "https://status.example.com" })], { stopReason: "toolUse" });
		main.setResponses([propose("One"), fauxAssistantMessage("ok"), fauxAssistantMessage("ok"), propose("Two"), fauxAssistantMessage("ok"), fauxAssistantMessage("ok")]);
		const send = async (text: string, requestId: string) => {
			const sent = await call(stub, "/submit", { method: "POST", body: JSON.stringify({ text, requestId }) });
			await call(stub, `/wait?submission=${sent.body.submissionId}`);
		};
		await send("watch one", "a");
		await send("approve", "b");
		await send("watch two", "c");
		await send("approve", "b");
		const body = (await call(stub, "/jobs")).body;
		expect(body.jobs.map((j: { title: string }) => j.title)).toEqual(["One"]);
		expect(body.proposals).toHaveLength(1);
	});

	it("an \"approve\" that confirmed nothing (none waiting) and is resent later, with one waiting, still confirms nothing", async () => {
		const stub = agent("jobs-replay-unanswered");
		const propose = (title: string) => fauxAssistantMessage([fauxToolCall("schedule", { action: "propose", title, prompt: "Tell me.", every_minutes: 15, watch_url: "https://status.example.com" })], { stopReason: "toolUse" });
		main.setResponses([fauxAssistantMessage("Nothing to approve."), propose("One"), fauxAssistantMessage("ok"), fauxAssistantMessage("ok")]);
		const send = async (text: string, requestId: string) => {
			const sent = await call(stub, "/submit", { method: "POST", body: JSON.stringify({ text, requestId }) });
			await call(stub, `/wait?submission=${sent.body.submissionId}`);
		};
		await send("approve", "early");
		await send("watch one", "w");
		expect((await call(stub, "/jobs")).body.proposals).toHaveLength(1);
		// The same request again (a page replaying what it never heard acknowledged): the submission is deduplicated, and
		// the approval is not considered a second time.
		await send("approve", "early");
		const body = (await call(stub, "/jobs")).body;
		expect(body.jobs).toHaveLength(0);
		expect(body.proposals).toHaveLength(1);
	});

	it("runs in its own conversation, gated, and reports into the main chat only when there is news", async () => {
		const stub = agent("jobs-gated");
		let seen: { system: string; tools: string[]; input: string } | undefined;
		cheap.setResponses([
			(context) => {
				const messages = context.messages as Message[];
				const system = mergeSystemMessages(messages.filter((m): m is SystemMessage => m.role === "system"));
				const user = messages.find((m) => m.role === "user");
				seen = { system: `${system?.content}\n${Object.values(system?.sections ?? {}).join("\n")}`, tools: (system?.toolsAdded ?? []).map((t) => t.name), input: JSON.stringify(user?.content) };
				return report(true, "All green.");
			},
		]);
		const mainCalls = main.state.callCount;
		let since = Date.now();
		const { id } = await createJob(stub, { title: "Status", prompt: "Report the status.", schedule: { every: 15 }, gate: { url: "https://status.example.com" } });
		expect((await settle(stub, id, since)).last).toMatchObject({ outcome: "reported" });
		expect(seen?.tools).toContain("job_report");
		expect(seen?.tools).toContain("web_fetch");
		expect(seen?.tools).not.toContain("bash"); // machine "none": no files or shell
		expect(seen?.tools).not.toContain("schedule");
		expect(seen?.tools).not.toContain("zoom"); // no memory of the main chat
		expect(seen?.system).toContain("running a scheduled job on your own");
		expect(seen?.input).toContain("first check");
		expect(seen?.input).toContain("All green"); // the gate's reading, without markup
		expect(seen?.input).not.toContain("var t=1");
		expect(await reports(stub)).toEqual([expect.objectContaining({ title: "Status", text: "All green." })]);
		expect(main.state.callCount).toBe(mainCalls); // the main chat's model was never asked
		// Its conversation is no chat's child, so the step limit every chat has is given to it outright.
		const limits: unknown[] = await (runInDurableObject as unknown as (stub: DurableObjectStub, fn: (instance: any) => Promise<unknown[]>) => Promise<unknown[]>)(stub, async (instance) => {
			const ids = (await instance.harness.commit((tx: any) => tx.scanConversations({}, 50), BACKGROUND_CONTEXT)).items.map((each: any) => each.id).filter((each: number) => each !== 1);
			return Promise.all(ids.map(async (each: number) => (await instance.harness.snapshot(AgentDoc, each, BACKGROUND_CONTEXT))?.maxTurns));
		});
		expect(limits.length).toBeGreaterThan(0);
		for (const limit of limits) expect(limit).toBe(MAX_STEPS);

		// Unchanged page: the gate stops the run before any model call.
		const before = cheap.state.callCount;
		since = Date.now();
		await call(stub, `/jobs/${id}/run`, { method: "POST" });
		await settle(stub, id, since);
		expect(gateFetches).toBe(2);
		expect(cheap.state.callCount).toBe(before);

		// Changed, but nothing worth telling: a quiet run leaves the chat alone.
		page = page.replace("All green", "All green (checked)");
		let input = "";
		cheap.setResponses([
			(context) => {
				input = JSON.stringify((context.messages as Message[]).find((m) => m.role === "user")?.content);
				return report(false, "Same status.");
			},
		]);
		since = Date.now();
		await call(stub, `/jobs/${id}/run`, { method: "POST" });
		expect((await settle(stub, id, since)).last).toMatchObject({ outcome: "quiet", text: "Same status." });
		expect(input).toContain("changed since the last check");
		expect(input).toContain("Your last report");
		expect(await reports(stub)).toHaveLength(1);
		// Today's activity has each run that ran: the report and the quiet one (the gated-off run made no run).
		const activity = (await call(stub, "/activity")).body as { events: { kind: string; outcome: string; jobId?: string; text: string }[] };
		expect(activity.events.map((event) => [event.kind, event.outcome, event.jobId, event.text])).toEqual([
			["job", "quiet", id, "Same status."],
			["job", "reported", id, "All green."],
		]);
	}, 60_000); // three job runs, each allowed PATIENCE_MS

	it("keeps keep-alive working while a job's alarm is set far ahead", async () => {
		const stub = agent("jobs-keepalive");
		const { nextAt } = await createJob(stub, { title: "Brief", prompt: "Morning brief.", schedule: { daily: "08:00" } });
		expect(nextAt).toBeGreaterThan(Date.now());
		const alarms = await inside(stub, async (instance, state) => {
			const before = await state.storage.getAlarm();
			await instance.keepAlive();
			return { before, after: await state.storage.getAlarm() };
		});
		expect(alarms.before).toBe(nextAt);
		expect(alarms.after).toBeLessThanOrEqual(Date.now()); // brought forward, not skipped because one was set
		// Once idle, the alarm goes back to the job's time.
		await until(() => inside(stub, (_i, state) => state.storage.getAlarm()), (alarm) => alarm === nextAt);
	});

	it("stops at the daily cap and says so once", async () => {
		const stub = agent("jobs-cap");
		await inside(stub, async (instance, state) => {
			const status = instance.jobs.status();
			const day = new Intl.DateTimeFormat("en-CA", { timeZone: status.timeZone }).format(Date.now());
			state.storage.kv.put(`jobs-spend:${day}`, status.dailyCapUsd + 0.01);
		});
		const calls = cheap.state.callCount;
		const { id } = await createJob(stub, { title: "Costly", prompt: "Do it.", schedule: { every: 60 } });
		const told = () => reports(stub).then((all) => all.filter((r) => r.text.includes("limit for scheduled jobs")));
		await until(told, (all) => all.length === 1);
		for (let i = 0; i < 2; i++) {
			const since = Date.now();
			await call(stub, `/jobs/${id}/run`, { method: "POST" });
			await until(() => job(stub, id), (j) => j.nextAt > since + 30 * 60_000); // the due run was skipped
		}
		expect(cheap.state.callCount).toBe(calls);
		expect(await told()).toHaveLength(1);
	});

	it("pauses a job after three runs in a row end without a report", async () => {
		const stub = agent("jobs-failing");
		let id = "";
		for (let i = 0; i < 3; i++) {
			cheap.setResponses([fauxAssistantMessage("I forgot to report.")]);
			const since = Date.now();
			if (i === 0) id = (await createJob(stub, { title: "Flaky", prompt: "Do it.", schedule: { every: 60 } })).id;
			else await call(stub, `/jobs/${id}/run`, { method: "POST" });
			await settle(stub, id, since);
		}
		expect(await job(stub, id)).toMatchObject({ status: "paused", failures: 3, last: { outcome: "no-report" } });
		expect((await reports(stub)).at(-1)?.text).toContain("Paused after 3 runs");
		const activity = (await call(stub, "/activity")).body as { events: { outcome: string }[]; attention: { kind: string; jobId?: string; text: string }[] };
		expect(activity.events.map((event) => event.outcome)).toEqual(["paused", "failed", "failed"]);
		expect(activity.attention).toEqual([expect.objectContaining({ kind: "job", jobId: id, text: expect.stringContaining("Paused after 3 runs") })]);
		expect((await call(stub, `/jobs/${id}/run`, { method: "POST" })).status).toBe(400); // resume it first
	});

	it("clears a failure from Today until the next one, leaving the job paused and listed", async () => {
		const stub = agent("jobs-clear");
		const { id } = await createJob(stub, { title: "Brief", prompt: "Morning brief.", schedule: { daily: "08:00" } });
		const clear = () => call(stub, `/activity?id=job:${id}`, { method: "DELETE" });
		const attention = async () => ((await call(stub, "/activity")).body.attention as { id: string }[]).map((item) => item.id);
		const fail = () => inside(stub, (instance) => instance.jobs.failed(instance.jobs.get(id), "the run failed", 0));
		expect((await clear()).status).toBe(404); // it hasn't run
		await fail();
		expect((await clear()).status).toBe(200);
		expect(await job(stub, id)).toMatchObject({ status: "active", failures: 1, last: { outcome: "failed", cleared: true } });
		await fail();
		expect((await job(stub, id)).last.cleared).toBeUndefined();
		await fail();
		expect(await attention()).toEqual([`job:${id}`]);
		await clear();
		expect(await attention()).toEqual([]);
		expect(await job(stub, id)).toMatchObject({ status: "paused", failures: 3 });
		// Resumed, it comes back once it has paused itself again.
		await call(stub, `/jobs/${id}/resume`, { method: "POST" });
		for (let i = 0; i < 3; i++) await fail();
		expect(await attention()).toEqual([`job:${id}`]);
		await call(stub, `/jobs/${id}`, { method: "DELETE" });
		expect(await attention()).toEqual([]);
		expect((await clear()).status).toBe(404);
	});

	it("runs a machine job on the cloud machine with its own pin, leaving the main chat's alone", async () => {
		const stub = agent("jobs-cloud");
		cheap.setResponses([fauxAssistantMessage([fauxToolCall("bash", { command: "ls" })], { stopReason: "toolUse" }), report(true, "You have notes.")]);
		// The fake cloud machine connects once it is started, and answers every call.
		const connect = (async () => {
			await until(async () => starts.length, (n) => n > 0);
			const socket = await openRunnerSocket(stub, "cloud", starts[0].token);
			socket.addEventListener("message", (event) => {
				const frame = JSON.parse(event.data as string);
				if (frame.type !== "call") return;
				socket.send(JSON.stringify({ type: "output", id: frame.id, text: "on cloud\n" }));
				socket.send(JSON.stringify({ type: "result", id: frame.id, ok: true, value: { exitCode: 0 } }));
			});
			socket.send(JSON.stringify(CLOUD));
			await waitForRunner(stub, "cloud");
		})();
		const since = Date.now();
		const { id } = await createJob(stub, { title: "Notes", prompt: "List my notes.", schedule: { every: 60 }, machine: "any" });
		await connect;
		expect((await settle(stub, id, since)).last).toMatchObject({ outcome: "reported" });
		expect(starts).toHaveLength(1);
		const pins = await inside(stub, (_i, state) => Object.fromEntries(state.storage.kv.list({ prefix: "pinned-runner" })));
		expect(pins["pinned-runner"]).toBeUndefined(); // the main chat's pin is untouched
		expect(Object.values(pins)).toEqual([expect.objectContaining({ runnerId: "cloud" })]);
	});

	it("waits for the Mac for a Mac-only job, never starting the cloud machine", async () => {
		const stub = agent("jobs-mac");
		const calls = cheap.state.callCount;
		const { id } = await createJob(stub, { title: "On the Mac", prompt: "Check the Mac.", schedule: { every: 60 }, machine: "mac" });
		await until(() => job(stub, id), (j) => typeof j.waitingSince === "number");
		expect(cheap.state.callCount).toBe(calls);
		cheap.setResponses([report(true, "Mac is fine.")]);
		const since = Date.now();
		const mac = await openRunnerSocket(stub, "mac");
		mac.send(JSON.stringify(MAC));
		await waitForRunner(stub, "test-mac");
		expect((await settle(stub, id, since)).last).toMatchObject({ outcome: "reported", text: "Mac is fine." });
		expect(starts).toHaveLength(0);
	});

	it("says a machine that is too old needs an update, not that it stayed asleep", async () => {
		const stub = agent("jobs-old-mac");
		const wait = jobTiming.macWaitMs;
		versions.minProtocol = 1;
		try {
			const mac = await openRunnerSocket(stub, "mac");
			mac.send(JSON.stringify(MAC));
			await until(async () => (await call(stub, "/runners")).body, (rows) => rows[0]?.needsUpdate === true);
			const { id } = await createJob(stub, { title: "On the Mac", prompt: "Check the Mac.", schedule: { every: 60 }, machine: "mac" });
			await until(() => job(stub, id), (j) => typeof j.waitingSince === "number");
			expect((await job(stub, id)).summary).toContain("waiting for the Mac: it needs an update");
			jobTiming.macWaitMs = 0;
			await inside(stub, (instance) => instance.jobs.fireDue());
			expect((await job(stub, id)).last).toMatchObject({ outcome: "skipped" });
			expect((await reports(stub)).map((r) => r.text)).toEqual(["Skipped this run: the Mac needs an update (run `pt update` on it), and this job runs only there."]);
		} finally {
			versions.minProtocol = 0;
			jobTiming.macWaitMs = wait;
		}
	});

	it("lists the user's agents and reads one's chat, but can't message one", async () => {
		const stub = agent("jobs-agents-read");
		const made = await call(stub, "/agents", { method: "POST", body: JSON.stringify({ name: "Remote jobs", purpose: "Find remote jobs", model: { provider: "faux", modelId: "tools" }, extensions: ["web"] }) });
		expect(made.status, JSON.stringify(made.body)).toBe(201);
		const remote = made.body as { id: string; conversationId: number };
		main.setResponses([fauxAssistantMessage("Found 3 remote roles today: Acme, Globex, Initech.")]);
		const asked = await call(stub, `/submit?conversation=${remote.conversationId}`, { method: "POST", body: JSON.stringify({ text: "What did you find?" }) });
		await call(stub, `/wait?submission=${asked.body.submissionId}`);
		await inside(stub, (instance) => instance.harness.waitForIdle(BACKGROUND_CONTEXT));

		const results: string[] = [];
		let tools: string[] = [];
		let system = "";
		const toolResult = (context: any) => JSON.stringify((context.messages as any[]).findLast((m) => m.role === "toolResult")?.content);
		cheap.setResponses([
			(context) => {
				const merged = mergeSystemMessages((context.messages as Message[]).filter((m): m is SystemMessage => m.role === "system"));
				tools = (merged?.toolsAdded ?? []).map((t) => t.name);
				system = Object.values(merged?.sections ?? {}).join("\n");
				return fauxAssistantMessage([fauxToolCall("agents", { action: "list" })], { stopReason: "toolUse" });
			},
			(context) => {
				results.push(toolResult(context));
				return fauxAssistantMessage([fauxToolCall("agents", { action: "read", agentId: remote.id })], { stopReason: "toolUse" });
			},
			(context) => {
				results.push(toolResult(context));
				return fauxAssistantMessage([fauxToolCall("agents", { action: "message", agentId: remote.id, text: "Find more." })], { stopReason: "toolUse" });
			},
			(context) => {
				results.push(toolResult(context));
				return report(true, "Remote jobs: Acme, Globex, Initech.");
			},
		]);
		const since = Date.now();
		const { id } = await createJob(stub, { title: "Remote jobs digest", prompt: "Read the Remote jobs agent and email me its report.", schedule: { every: 15 }, gate: { url: "https://status.example.com" } });
		expect((await settle(stub, id, since)).last).toMatchObject({ outcome: "reported" });
		expect(tools).toContain("agents");
		expect(system).toContain("read their chats (agents), but not message or change them");
		expect(results[0]).toContain(`Remote jobs (id ${remote.id})`);
		expect(results[1]).toContain("Found 3 remote roles today");
		expect(results[2]).toContain("Validation failed for tool \\\"agents\\\"");
		expect(results[2]).not.toContain("Sent");
		const entries = await inside(stub, async (instance) => {
			const conversation = await instance.harness.conversation(remote.conversationId, BACKGROUND_CONTEXT);
			return (await conversation.entries({}, 50, undefined, BACKGROUND_CONTEXT)).items.filter((entry: any) => entry.kind === "pi.user").length;
		});
		expect(entries).toBe(1);
	}, 30_000);

	it("runs a job for another machine only there, and says so once that machine is removed", async () => {
		const stub = agent("jobs-work");
		await mintRunnerToken(stub, "work");
		const bad = async (machine: string) => (await call(stub, "/jobs", { method: "POST", body: JSON.stringify({ title: "x", prompt: "x", schedule: { every: 60 }, machine }) })).body.error as string;
		expect(await bad("nope")).toContain("the id of a machine");
		expect(await bad("cloud")).toContain("the id of a machine");

		const { id } = await createJob(stub, { title: "On work", prompt: "Check work.", schedule: { every: 60 }, machine: "work" });
		await until(() => job(stub, id), (j) => typeof j.waitingSince === "number");
		expect((await job(stub, id)).summary).toContain('waiting for the machine "work"');
		cheap.setResponses([fauxAssistantMessage([fauxToolCall("bash", { command: "uptime" })], { stopReason: "toolUse" }), report(true, "Work is fine.")]);
		const since = Date.now();
		const work = await fakeRunner(stub, { runnerId: "work" });
		expect((await settle(stub, id, since)).last).toMatchObject({ outcome: "reported", text: "Work is fine." });
		expect(work.calls.map((c) => c.args[0])).toEqual(["uptime"]);
		expect(work.calls[0].cwd).toBe("/Users/work");
		expect(starts).toHaveLength(0);

		await stub.fetch("https://agent/runner-tokens?runner=work", { method: "DELETE" });
		expect((await job(stub, id)).summary).toContain('the machine "work" was removed; change where the job runs');
	});

	it("refuses drafts it can't run", async () => {
		const stub = agent("jobs-refuse");
		const bad = async (draft: Record<string, unknown>) => (await call(stub, "/jobs", { method: "POST", body: JSON.stringify(draft) })).body.error as string;
		expect(await bad({ title: "Fast", prompt: "x", schedule: { every: 5 }, gate: { url: "https://a.example" } })).toContain("at least 15");
		expect(await bad({ title: "Ungated", prompt: "x", schedule: { every: 30 } })).toContain("at least 60");
		expect(await bad({ title: "File", prompt: "x", schedule: { every: 60 }, gate: { url: "file:///etc/passwd" } })).toContain("http");
		expect(await bad({ title: "Time", prompt: "x", schedule: { daily: "25:00" } })).toContain("24-hour");
		expect(await bad({ title: "GitHub", prompt: "x", schedule: { every: 60 }, gate: { github: "/repos/a/b" } })).toContain("not set up");
	});
});

const MAC: RunnerHello = { type: "hello", runnerId: "mac", hostname: "test-mac", platform: "darwin", home: "/Users/test", version: "test", defaultCwd: "/Users/test" };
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

describe("agents' scheduled checks", () => {
	const scout = { name: "Scout", purpose: "Watch the status page", model: { provider: "faux", modelId: "tools" }, extensions: ["web"] };
	const makeAgent = async (stub: DurableObjectStub, extra: Record<string, unknown> = {}) => {
		const made = await call(stub, "/agents", { method: "POST", body: JSON.stringify({ ...scout, ...extra }) });
		expect(made.status, JSON.stringify(made.body)).toBe(201);
		return made.body as { id: string; conversationId: number; schedule: unknown; scheduleText: string };
	};
	const read = async (stub: DurableObjectStub, id: string) => (await call(stub, `/agents/${id}`)).body;
	const patch = (stub: DurableObjectStub, id: string, body: unknown) => call(stub, `/agents/${id}`, { method: "PATCH", body: JSON.stringify(body) });
	const checked = (stub: DurableObjectStub, id: string, since: number) => until(() => read(stub, id), (a) => a.lastRun !== null && a.lastRun.at >= since && !a.checking);
	const chat = async (stub: DurableObjectStub, conversationId: number) =>
		inside(stub, async (instance) => {
			const conversation = await instance.harness.conversation(conversationId, BACKGROUND_CONTEXT);
			const page = await conversation.entries({}, 200, undefined, BACKGROUND_CONTEXT);
			return JSON.stringify(([...page.items] as any[]).sort((a, b) => a.id - b.id).map((entry) => ({ kind: entry.kind, model: entry.model, data: entry.data })));
		});
	const userText = (context: any) => {
		const message = (context.messages as Message[]).findLast((m) => m.role === "user");
		return typeof message?.content === "string" ? message.content : JSON.stringify(message?.content ?? "");
	};
	const ask = async (stub: DurableObjectStub, conversationId: number, text: string) => {
		const asked = await call(stub, `/submit?conversation=${conversationId}`, { method: "POST", body: JSON.stringify({ text }) });
		expect(asked.status).toBe(200);
		return asked.body.submissionId as string;
	};
	/** Make the agent's job due now and look, as the alarm would. */
	const dueNow = (stub: DurableObjectStub, agentId: string) =>
		inside(stub, async (instance, state) => {
			const job = instance.jobs.ofAgent(agentId);
			state.storage.kv.put(`job:${job.id}`, { ...job, nextAt: Date.now() - 1 });
			await instance.jobs.fireDue();
		});

	it("runs in the agent's own chat without a reset, on its model, as its unattended work, and writes nothing into the main chat", async () => {
		const stub = agent("agent-ticks-run");
		const made = await makeAgent(stub);
		expect(made).toMatchObject({ schedule: null, scheduleText: "When you message it" });
		const cheapCalls = cheap.state.callCount;
		let tick: any;
		main.setResponses([
			fauxAssistantMessage("Noted."),
			(context) => {
				tick = context;
				return fauxAssistantMessage("Nothing new on the page.");
			},
		]);
		await call(stub, `/wait?submission=${await ask(stub, made.conversationId, "Remember the word kiwi.")}`);
		const since = Date.now();
		const scheduled = await patch(stub, made.id, { schedule: { every: 60 } });
		expect(scheduled.status, JSON.stringify(scheduled.body)).toBe(200);
		expect(scheduled.body).toMatchObject({ schedule: { every: 60 }, gate: null, scheduleText: "Every 1 h" });
		const after = await checked(stub, made.id, since);
		expect(after.lastRun).toMatchObject({ outcome: "answered" });
		expect(after.nextAt).toBeGreaterThan(since + 59 * 60_000);
		expect((await patch(stub, made.id, { schedule: { every: 60 } })).body.nextAt).toBe(after.nextAt);
		// A second look at a finished tick (the watcher's end and the alarm's sweep at once) counts nothing more.
		const twice = await inside(stub, async (instance, state) => {
			const job = instance.jobs.ofAgent(made.id);
			state.storage.kv.put(`job-run:${job.id}`, { jobId: job.id, agentId: made.id, conversationId: made.conversationId, requestId: `tick:${job.id}:7`, input: "x", startedAt: Date.now(), usageAtStart: 0 });
			await Promise.all([instance.jobs.finished(job.id, `tick:${job.id}:7`, "failed", 0, "x"), instance.jobs.finished(job.id, `tick:${job.id}:7`, "failed", 0, "x")]);
			return instance.jobs.ofAgent(made.id).failures;
		});
		expect(twice).toBe(1);
		// The agent's model, not the jobs' small one (whose provider has no answers here), with the chat it had: no reset.
		expect(cheap.state.callCount).toBe(cheapCalls);
		expect(JSON.stringify(tick.messages)).toContain("Remember the word kiwi.");
		expect(userText(tick)).toMatch(/^\[pi-term, not the user: scheduled check, /);
		const transcript = await chat(stub, made.conversationId);
		expect(transcript).toContain("Remember the word kiwi.");
		expect(transcript).toContain("Nothing new on the page.");
		expect(after.today.runs).toBe(1);
		expect(await reports(stub)).toEqual([]);
		expect((await call(stub, "/jobs")).body.jobs).toEqual([]);
		const kept = await inside(stub, (instance, state) => ({
			runs: Array.from(state.storage.kv.list({ prefix: "job-run:" })).length,
			conversation: state.storage.kv.get(`job-conversation:${made.conversationId}`) ?? null,
			job: instance.jobs.ofConversation(made.conversationId) ?? null,
		}));
		expect(kept).toEqual({ runs: 0, conversation: null, job: null });
	});

	it("waits behind the user's turn as a follow-up, and skips the next check while one is queued", async () => {
		const stub = agent("agent-ticks-queued");
		const made = await makeAgent(stub);
		let release!: () => void;
		const gate = new Promise<void>((resolve) => (release = resolve));
		let entered!: () => void;
		const inTurn = new Promise<void>((resolve) => (entered = resolve));
		const seen: string[] = [];
		main.setResponses([
			async (context) => {
				seen.push(userText(context));
				entered();
				await gate;
				return fauxAssistantMessage("Here is your answer.");
			},
			(context) => {
				seen.push(userText(context));
				return fauxAssistantMessage("Checked: nothing new.");
			},
		]);
		const turn = await ask(stub, made.conversationId, "Look into this for me.");
		await inTurn;
		const since = Date.now();
		expect((await patch(stub, made.id, { schedule: { every: 60 } })).status).toBe(200);
		// Looked at now, as the alarm would (which may wait behind the turn under load).
		await dueNow(stub, made.id);
		await until(() => read(stub, made.id), (a) => a.checking === true);
		await dueNow(stub, made.id);
		expect(await inside(stub, (instance) => instance.jobs.ofAgent(made.id).runs)).toBe(1);
		release();
		expect((await call(stub, `/wait?submission=${turn}`)).body.status).toBe("done");
		expect((await checked(stub, made.id, since)).lastRun).toMatchObject({ outcome: "answered" });
		expect(seen).toHaveLength(2);
		expect(seen[0]).toBe("Look into this for me.");
		expect(seen[1]).toMatch(/^\[pi-term, not the user: scheduled check/);
	});

	it("finishes a check whose run ended unseen, and one that never started, from the records at startup", async () => {
		const stub = agent("agent-ticks-restart");
		main.setResponses([fauxAssistantMessage("Checked.")]);
		const since = Date.now();
		const made = await makeAgent(stub, { schedule: { every: 60 } });
		expect(made).toMatchObject({ schedule: { every: 60 }, scheduleText: "Every 1 h" });
		await checked(stub, made.id, since);
		const outcome = await inside(stub, async (instance, state) => {
			const job = instance.jobs.ofAgent(made.id);
			const run = { jobId: job.id, agentId: made.id, conversationId: made.conversationId, input: "x", startedAt: Date.now(), usageAtStart: 0 };
			// The run that answered tick 1 ended while nobody watched: its submission is done.
			state.storage.kv.put(`job-run:${job.id}`, { ...run, requestId: `tick:${job.id}:1` });
			state.storage.kv.put(`job:${job.id}`, { ...job, last: undefined });
			await instance.jobs.reattach();
			const answered = { run: state.storage.kv.get(`job-run:${job.id}`) ?? null, last: instance.jobs.get(job.id).last };
			// One never submitted, held or admitted (a crash before its deliver): it never ran, so it is skipped.
			state.storage.kv.put(`job-run:${job.id}`, { ...run, requestId: `tick:${job.id}:9` });
			await instance.jobs.reattach();
			return { answered, never: { run: state.storage.kv.get(`job-run:${job.id}`) ?? null, last: instance.jobs.get(job.id).last, failures: instance.jobs.get(job.id).failures } };
		});
		expect(outcome.answered).toMatchObject({ run: null, last: { outcome: "answered" } });
		expect(outcome.never).toMatchObject({ run: null, last: { outcome: "skipped" }, failures: 0 });
	});

	it("skips its checks while paused, and starts again from the next slot on resume, with none made up", async () => {
		const stub = agent("agent-ticks-pause");
		main.setResponses([fauxAssistantMessage("Checked.")]);
		const since = Date.now();
		const made = await makeAgent(stub, { schedule: { every: 60 } });
		await checked(stub, made.id, since);
		expect((await patch(stub, made.id, { paused: true })).status).toBe(200);
		await dueNow(stub, made.id);
		const paused = await read(stub, made.id);
		expect(paused.lastRun).toMatchObject({ outcome: "skipped", text: "Scout is paused" });
		expect(paused.today.runs).toBe(1);
		expect(await chat(stub, made.conversationId)).not.toContain("pt.agent-notice");
		const resumedAt = Date.now();
		const resumed = (await patch(stub, made.id, { paused: false })).body;
		expect(resumed.nextAt).toBeGreaterThanOrEqual(resumedAt + 60 * 60_000);
		await new Promise((resolve) => setTimeout(resolve, 200));
		expect((await read(stub, made.id)).today.runs).toBe(1);
		await inside(stub, (instance) => instance.pauseByMain(instance.agents.live(made.id), true));
		await dueNow(stub, made.id);
		const at = Date.now();
		await inside(stub, async (instance) => {
			instance.pauseByMain(instance.agents.live(made.id), false);
			await new Promise((resolve) => setTimeout(resolve, 50));
		});
		expect((await read(stub, made.id)).nextAt).toBeGreaterThanOrEqual(at + 60 * 60_000);
	});

	it("records a check its limits refuse as skipped, not a failure", async () => {
		const stub = agent("agent-ticks-limit");
		main.setResponses([fauxAssistantMessage("Checked.")]);
		const since = Date.now();
		const made = await makeAgent(stub, { schedule: { every: 60 }, runsPerDay: 1 });
		await checked(stub, made.id, since);
		await dueNow(stub, made.id);
		const after = await until(() => read(stub, made.id), (a) => a.lastRun?.outcome === "skipped");
		expect(after.lastRun.text).toContain("paused or over its limit");
		expect(await inside(stub, (instance) => instance.jobs.ofAgent(made.id).failures)).toBe(0);
		expect(await chat(stub, made.conversationId)).toContain("reached its 1 runs for today, so a scheduled check came in without starting a run");
		expect(after).toMatchObject({ status: "paused", pausedReason: "cap" });
	});

	it("agent_report pushes the check's answer under the agent's name and tells Main; a check without it isn't pushed", async () => {
		const stub = agent("agent-ticks-report");
		const pushed: { title: string; body: string }[] = [];
		await inside(stub, (instance) => {
			instance.push.notify = async (message: { title: string; body: string }) => void pushed.push(message);
		});
		// By what each request answers: the agent's and Main's runs go on at once.
		let ticks = 0;
		main.setResponses(
			Array.from({ length: 6 }, () => (context: any) => {
				if ((context.messages as Message[]).at(-1)?.role === "toolResult") return fauxAssistantMessage("Outage on the status page.");
				if (userText(context).startsWith("[Message from agent")) return fauxAssistantMessage("Thanks, noted.");
				if (ticks++ === 0) return fauxAssistantMessage([fauxToolCall("agent_report", { push: true, tellMain: "The status page shows an outage." })], { stopReason: "toolUse" });
				return fauxAssistantMessage("Nothing new.");
			}),
		);
		const since = Date.now();
		const made = await makeAgent(stub, { schedule: { every: 60 } });
		await checked(stub, made.id, since);
		// Its own push (Main's answer to its message is pushed as Main's, apart).
		const scouts = () => pushed.filter((message) => message.title === "Scout");
		await until(
			async () => scouts().length,
			(n) => n >= 1,
		);
		expect(scouts()).toEqual([expect.objectContaining({ title: "Scout", body: "Outage on the status page." })]);
		const root = await inside(stub, async (instance) => JSON.stringify((await instance.root.entries({}, 200, undefined, BACKGROUND_CONTEXT)).items));
		expect(root).toContain(`[Message from agent Scout (${made.id}), not from the user`);
		expect(root).toContain("The status page shows an outage.");
		expect(root).not.toContain("pt.job-report");
		const quiet = Date.now();
		await dueNow(stub, made.id);
		await checked(stub, made.id, quiet);
		await inside(stub, (instance) => instance.threads.settled());
		expect(await chat(stub, made.conversationId)).toContain("Nothing new.");
		expect(scouts()).toHaveLength(1);
		const tools = await inside(stub, async (instance) => {
			const conversation = await instance.harness.conversation(made.conversationId, BACKGROUND_CONTEXT);
			return ((await conversation.agent(BACKGROUND_CONTEXT)).extensions as { tools?: { name: string }[] }[]).flatMap((extension) => (extension.tools ?? []).map((tool) => tool.name));
		});
		expect(tools).toContain("agent_report");
		expect(tools).not.toContain("job_report");
	});

	it("is removed with its schedule and with its agent; a check in flight finishes with no job left", async () => {
		const stub = agent("agent-ticks-remove");
		main.setResponses([fauxAssistantMessage("Checked."), fauxAssistantMessage("Checked again.")]);
		const since = Date.now();
		const made = await makeAgent(stub, { schedule: { daily: "09:00", days: [1, 2] } });
		expect(made.scheduleText).toBe("Daily at 09:00 (Mon, Tue)");
		const removed = (await patch(stub, made.id, { schedule: null })).body;
		expect(removed).toMatchObject({ schedule: null, gate: null, nextAt: null, scheduleText: "When you message it" });
		const other = await makeAgent(stub, { name: "Other", schedule: { every: 60 } });
		await checked(stub, other.id, since);
		expect((await call(stub, `/agents/${other.id}`, { method: "DELETE" })).status).toBe(200);
		expect(await inside(stub, (instance) => instance.jobs.list().length)).toBe(0);
		const purge = await inside(stub, async (instance, state) => {
			state.storage.kv.put("job-run:gone", { jobId: "gone", agentId: other.id, conversationId: other.conversationId, requestId: "tick:gone:1", input: "x", startedAt: 0, usageAtStart: 0 });
			state.storage.kv.put(`job-conversation:${other.conversationId}`, "gone");
			await instance.threads.settled();
			instance.applyPendingPurges();
			return { run: state.storage.kv.get("job-run:gone") ?? null, conversation: state.storage.kv.get(`job-conversation:${other.conversationId}`) ?? null };
		});
		expect(purge).toEqual({ run: null, conversation: null });
	});

	it("a schedule removed or set again while its gate is read isn't written back, and nothing of the old one is delivered", async () => {
		const stub = agent("agent-ticks-stale");
		main.setResponses([fauxAssistantMessage("First look.")]);
		const since = Date.now();
		const made = await makeAgent(stub, { schedule: { every: 60 }, gate: { url: "https://status.example.com" } });
		await checked(stub, made.id, since);
		// A check of what changed on the page, held while its gate is read.
		page = "<html><body><p>Outage</p></body></html>";
		// Set again to a daily time (not due at once), then removed.
		for (const change of [{ schedule: { daily: "03:00" } }, { schedule: null }]) {
			let release!: () => void;
			gateHold = new Promise((resolve) => (release = resolve));
			const fetched = gateFetches;
			const firing = dueNow(stub, made.id);
			await until(async () => gateFetches, (n) => n > fetched);
			expect((await patch(stub, made.id, change)).status).toBe(200);
			release();
			await firing;
			gateHold = undefined;
			const job = await inside(stub, (instance) => instance.jobs.ofAgent(made.id) ?? null);
			if (change.schedule === null) expect(job).toBeNull();
			else expect(job).toMatchObject({ schedule: { daily: "03:00" }, runs: 1 });
			expect(await inside(stub, (instance, state) => Array.from(state.storage.kv.list({ prefix: "job-run:" })).length)).toBe(0);
		}
		expect((await read(stub, made.id)).today.runs).toBe(1);
		expect(await chat(stub, made.conversationId)).not.toContain("changed since the last check");
	});

	it("doesn't count agents' checks against the jobs' budget: five paused agents and a plain job, due together", async () => {
		const stub = agent("agent-ticks-budget");
		cheap.setResponses([report(false, "All fine.")]);
		const agents: { id: string }[] = [];
		for (let i = 0; i < 5; i++) agents.push(await makeAgent(stub, { name: `Scout ${i}` }));
		for (const made of agents) expect((await patch(stub, made.id, { paused: true })).status).toBe(200);
		const since = Date.now();
		const plain = await inside(stub, async (instance) => {
			for (const made of agents) instance.jobs.scheduleAgent(made.id, made.id, { every: 60 }, undefined);
			const job = instance.jobs.store({ title: "Status", prompt: "Check the status page.", schedule: { every: 60 } }, "user");
			// Looked at after the agents' (jobs go oldest first).
			instance.ctx.storage.kv.put(`job:${job.id}`, { ...job, createdAt: Date.now() + 60_000 });
			await instance.jobs.fireDue();
			return job.id;
		});
		const done = await settle(stub, plain, since);
		expect(done.last).toMatchObject({ outcome: "quiet" });
		for (const made of agents) expect((await read(stub, made.id)).lastRun).toMatchObject({ outcome: "skipped" });
		expect((await reports(stub)).map((r) => r.text).join("\n")).not.toContain("limit for scheduled jobs");
	});

	it("a run's start read after its end was handled doesn't bring the tick back to be counted again", async () => {
		const stub = agent("agent-ticks-start-end");
		main.setResponses([fauxAssistantMessage("Checked.")]);
		const since = Date.now();
		const made = await makeAgent(stub, { schedule: { every: 60 } });
		await checked(stub, made.id, since);
		const after = await inside(stub, async (instance, state) => {
			const job = instance.jobs.ofAgent(made.id);
			const requestId = `tick:${job.id}:1`;
			const conversation = await instance.harness.conversation(made.conversationId, BACKGROUND_CONTEXT);
			const submission = await conversation.commit((tx: any) => tx.submissionByRequest(made.conversationId, requestId), BACKGROUND_CONTEXT);
			state.storage.kv.put(`job-run:${job.id}`, { jobId: job.id, agentId: made.id, conversationId: made.conversationId, requestId, input: "x", startedAt: Date.now(), usageAtStart: 0 });
			// The start's spend read is held while the end is handled.
			let release!: () => void;
			const hold = new Promise<void>((resolve) => (release = resolve));
			let entered!: () => void;
			const reading = new Promise<void>((resolve) => (entered = resolve));
			const spentBy = instance.jobs.spentBy;
			instance.jobs.spentBy = async () => {
				entered();
				await hold;
				return 0;
			};
			const started = instance.jobs.runStarted(made.conversationId, [submission.id]);
			await reading;
			instance.jobs.spentBy = spentBy;
			await instance.jobs.finished(job.id, requestId, "failed", 0, "x");
			release();
			await started;
			const run = state.storage.kv.get(`job-run:${job.id}`) ?? null;
			await instance.jobs.settleAgentRuns();
			return { run, failures: instance.jobs.ofAgent(made.id).failures };
		});
		expect(after).toEqual({ run: null, failures: 1 });
	});

	it("a quiet check's answer found unhandled after a restart isn't pushed; one the user asked, or agent_report asked for, is", async () => {
		const stub = agent("agent-ticks-recover-push");
		main.setResponses([fauxAssistantMessage("Nothing new."), fauxAssistantMessage("Here you go.")]);
		const since = Date.now();
		const made = await makeAgent(stub, { schedule: { every: 60 } });
		await checked(stub, made.id, since);
		await inside(stub, (instance) => instance.threads.settled());
		// The run's end handled again as a restart finds it: no inputs, only the entries its end covers.
		const pushes = (extra?: (instance: any, state: DurableObjectState) => void) =>
			inside(stub, async (instance, state) => {
				const pushed: unknown[] = [];
				const notify = instance.push.notify;
				instance.push.notify = async (message: unknown) => void pushed.push(message);
				extra?.(instance, state);
				await instance.pushAnswer(made.conversationId, "Nothing new.", { after: 0, upTo: Number.MAX_SAFE_INTEGER });
				instance.push.notify = notify;
				return pushed.length;
			});
		expect(await pushes()).toBe(0);
		expect(await pushes((_instance, state) => state.storage.kv.put(`agent-push:${made.conversationId}`, ["s1"]))).toBe(1);
		expect(await inside(stub, (_instance, state) => state.storage.kv.get(`agent-push:${made.conversationId}`) ?? null)).toBeNull();
		await call(stub, `/wait?submission=${await ask(stub, made.conversationId, "What's new?")}`);
		await inside(stub, (instance) => instance.threads.settled());
		expect(await pushes()).toBe(1);
	});

	it("tells connected apps when a check moves its next time, with nothing said in the chat: skipped while paused, or an unchanged watch", async () => {
		const stub = agent("agent-ticks-broadcast");
		main.setResponses([fauxAssistantMessage("First look.")]);
		const since = Date.now();
		const made = await makeAgent(stub, { schedule: { every: 60 }, gate: { url: "https://status.example.com" } });
		await checked(stub, made.id, since);
		const broadcasts = () =>
			inside(stub, async (instance) => {
				let count = 0;
				const broadcast = instance.clients.broadcastSummaries;
				instance.clients.broadcastSummaries = () => void count++;
				const job = instance.jobs.ofAgent(made.id);
				instance.ctx.storage.kv.put(`job:${job.id}`, { ...job, nextAt: Date.now() - 1 });
				await instance.jobs.fireDue();
				instance.clients.broadcastSummaries = broadcast;
				return { count, job: instance.jobs.ofAgent(made.id) };
			});
		const unchanged = await broadcasts();
		expect(unchanged.count).toBeGreaterThan(0);
		expect(unchanged.job.nextAt).toBeGreaterThan(Date.now());
		expect((await read(stub, made.id)).today.runs).toBe(1);
		expect((await patch(stub, made.id, { paused: true })).status).toBe(200);
		const paused = await broadcasts();
		expect(paused.count).toBeGreaterThan(0);
		expect(paused.job.last).toMatchObject({ outcome: "skipped" });
	});

	it("a look at a tick that awaited while the tick was finished and the next admitted leaves the next one's record alone", async () => {
		const stub = agent("agent-ticks-stale-settle");
		main.setResponses([fauxAssistantMessage("Checked.")]);
		const since = Date.now();
		const made = await makeAgent(stub, { schedule: { every: 60 } });
		await checked(stub, made.id, since);
		const after = await inside(stub, async (instance, state) => {
			const job = instance.jobs.ofAgent(made.id);
			const record = { jobId: job.id, agentId: made.id, conversationId: made.conversationId, input: "x", startedAt: Date.now(), usageAtStart: 0 };
			// Tick 1's submission is done: the alarm's sweep finds it, and holds on its spend.
			state.storage.kv.put(`job-run:${job.id}`, { ...record, requestId: `tick:${job.id}:1` });
			let release!: () => void;
			const hold = new Promise<void>((resolve) => (release = resolve));
			let entered!: () => void;
			const reading = new Promise<void>((resolve) => (entered = resolve));
			const spentBy = instance.jobs.spentBy;
			instance.jobs.spentBy = async () => {
				entered();
				await hold;
				return 0;
			};
			const sweep = instance.jobs.settleAgentRuns();
			await reading;
			instance.jobs.spentBy = spentBy;
			// Meanwhile the watcher finishes tick 1, and tick 2 is admitted.
			await instance.jobs.finished(job.id, `tick:${job.id}:1`, "failed", 0, "x");
			state.storage.kv.put(`job-run:${job.id}`, { ...record, requestId: `tick:${job.id}:2` });
			release();
			await sweep;
			return { run: (state.storage.kv.get(`job-run:${job.id}`) as any)?.requestId ?? null, failures: instance.jobs.ofAgent(made.id).failures, last: instance.jobs.ofAgent(made.id).last };
		});
		expect(after).toMatchObject({ failures: 1, last: { outcome: "failed" } });
		expect(after.run).toMatch(/:2$/);
	});

	it("a check that finishes after its gate was changed leaves the new watch without a baseline", async () => {
		const stub = agent("agent-ticks-gate-changed");
		main.setResponses([fauxAssistantMessage("First look.")]);
		const since = Date.now();
		const made = await makeAgent(stub, { schedule: { every: 60 }, gate: { url: "https://status.example.com" } });
		await checked(stub, made.id, since);
		const after = await inside(stub, async (instance, state) => {
			const job = instance.jobs.ofAgent(made.id);
			const record = { jobId: job.id, agentId: made.id, conversationId: made.conversationId, input: "x", startedAt: Date.now(), usageAtStart: 0, reading: { hash: "old", excerpt: "Old source" } };
			// A check of the old gate is running when the gate is changed.
			state.storage.kv.put(`job-run:${job.id}`, { ...record, requestId: `tick:${job.id}:5`, gate: job.gate });
			instance.jobs.scheduleAgent(made.id, "Scout", { every: 60 }, { url: "https://other.example.com" });
			await instance.jobs.finished(job.id, `tick:${job.id}:5`, "answered", 0);
			const changed = { hash: instance.jobs.ofAgent(made.id).gateHash ?? null, excerpt: state.storage.kv.get(`job-excerpt:${job.id}`) ?? null };
			// One of the gate it has now sets the baseline.
			state.storage.kv.put(`job-run:${job.id}`, { ...record, requestId: `tick:${job.id}:6`, gate: instance.jobs.ofAgent(made.id).gate });
			await instance.jobs.finished(job.id, `tick:${job.id}:6`, "answered", 0);
			return { changed, same: { hash: instance.jobs.ofAgent(made.id).gateHash ?? null, excerpt: state.storage.kv.get(`job-excerpt:${job.id}`) ?? null } };
		});
		expect(after).toEqual({ changed: { hash: null, excerpt: null }, same: { hash: "old", excerpt: "Old source" } });
	});

	it("an agent deleted while its answer is classified pushes nothing", async () => {
		const stub = agent("agent-ticks-push-deleted");
		const made = await makeAgent(stub);
		await inside(stub, (instance) => {
			instance.pushed = [];
			instance.push.notify = async (message: unknown) => void instance.pushed.push(message);
			const pushesAnswer = instance.pushesAnswer;
			instance.pushesAnswer = async (...args: unknown[]) => {
				instance.classifying();
				await instance.classified;
				return pushesAnswer.apply(instance, args);
			};
			instance.classified = new Promise<void>((resolve) => (instance.release = resolve));
			const classifying = new Promise<void>((resolve) => (instance.classifying = resolve));
			instance.pushing = instance.pushAnswer(made.conversationId, "Done.", { inputs: ["s1"], after: 0, upTo: Number.MAX_SAFE_INTEGER });
			return classifying;
		});
		expect((await call(stub, `/agents/${made.id}`, { method: "DELETE" })).status).toBe(200);
		const pushed = await inside(stub, async (instance) => {
			instance.release();
			await instance.pushing;
			return instance.pushed.length;
		});
		expect(pushed).toBe(0);
	});

	it("agent_report's push asked for survives a restart between classifying the answer and sending it", async () => {
		const stub = agent("agent-ticks-push-restart");
		const made = await makeAgent(stub);
		const result = await inside(stub, async (instance, state) => {
			const key = `agent-push:${made.conversationId}`;
			state.storage.kv.put(key, ["s1"]);
			// The push is classified, and its send is cut short (as a restart would).
			let sending!: () => void;
			const sent = new Promise<void>((resolve) => (sending = resolve));
			let release!: () => void;
			const hold = new Promise<void>((resolve) => (release = resolve));
			instance.push.notify = async () => {
				sending();
				await hold;
			};
			const first = instance.pushAnswer(made.conversationId, "Outage.", { inputs: ["s1"], after: 0, upTo: Number.MAX_SAFE_INTEGER });
			await sent;
			const during = state.storage.kv.get(key) ?? null;
			// The restarted object finds the run's end unhandled, with no inputs: the mark left says it asked.
			const pushed: unknown[] = [];
			instance.push.notify = async (message: unknown) => void pushed.push(message);
			const texts = instance.conversations.texts;
			instance.conversations.texts = () => ["[pi-term, not the user: scheduled check, now]"];
			await instance.pushAnswer(made.conversationId, "Outage.", { after: 0, upTo: Number.MAX_SAFE_INTEGER });
			instance.conversations.texts = texts;
			release();
			await first;
			return { during, pushed: pushed.length, after: state.storage.kv.get(key) ?? null };
		});
		expect(result).toEqual({ during: ["s1"], pushed: 1, after: null });
	});

	it("keeps a daily time given as \"9:00\" as \"09:00\"", async () => {
		const stub = agent("agent-ticks-daily-pad");
		const made = await makeAgent(stub);
		const scheduled = await patch(stub, made.id, { schedule: { daily: "9:00" } });
		expect(scheduled.status, JSON.stringify(scheduled.body)).toBe(200);
		expect(scheduled.body.schedule).toEqual({ daily: "09:00" });
	});
});

it("forget reaches what jobs keep for a later input: excerpts, runs' inputs and readings, reports, and last reports", async () => {
	const changed = await inside(agent("jobs-forget-copies"), (_instance, state) => {
		const kv = state.storage.kv;
		const secret = "the secret plan for the launch";
		kv.put("job-excerpt:j1", `Status: ${secret}`);
		kv.put("job-excerpt:j2", "All green");
		kv.put("job-run:j1", { jobId: "j1", agentId: "a1", conversationId: 7, requestId: "tick:j1:2", input: `Before: ${secret}`, startedAt: 1, usageAtStart: 0, reading: { hash: "h", excerpt: `Now: ${secret}` } });
		kv.put("job-report:j3", { run: "job:j3:1", notify: true, message: `Found ${secret}` });
		kv.put("job:j3", { id: "j3", title: "Watch", last: { at: 1, outcome: "reported", cost: 0, text: `Found ${secret}` } });
		const count = forgetInJobs(kv, (text) => text.split(secret).join("(forgotten)"));
		return { count, kept: JSON.stringify(Array.from(kv.list({ prefix: "job" }))), run: kv.get("job-run:j1") };
	});
	expect(changed.count).toBe(4);
	expect(changed.kept).not.toContain("secret plan");
	expect(changed.kept).toContain("All green");
	expect(changed.run).toMatchObject({ input: "Before: (forgotten)", reading: { hash: "h", excerpt: "Now: (forgotten)" }, requestId: "tick:j1:2" });
});
