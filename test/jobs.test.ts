import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import type { Message, SystemMessage } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { beforeEach, describe, expect, it } from "vitest";
import { cloudTiming, setAgentDepsFactory } from "../src/agent-do.ts";
import { mergeSystemMessages } from "../src/memory/extension.ts";
import type { RunnerHello } from "../src/runner/protocol.ts";
import { fakeRunner, mintRunnerToken, openRunnerSocket, waitForRunner } from "./helpers.ts";

/** The main chat's model, and the jobs' model: a separate provider, so each test knows which one was asked. */
const main = fauxProvider({ provider: "faux", models: [{ id: "tools" }] });
const cheap = fauxProvider({ provider: "cheap", models: [{ id: "small" }, { id: "pricey", cost: { input: 1_000_000, output: 1_000_000, cacheRead: 0, cacheWrite: 0 } }] });

let page: string;
let gateFetches: number;
let starts: { token: string }[];
let jobModel: string;

beforeEach(() => {
	page = "<html><body><h1>Status</h1><p>All green</p><script>var t=1</script></body></html>";
	gateFetches = 0;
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

/** Entries of the main chat that are job reports. */
async function reports(stub: DurableObjectStub): Promise<{ title: string; text: string }[]> {
	const json = await inside(stub, async (instance): Promise<string> => {
		const page = await instance.root.entries({}, 500, undefined, BACKGROUND_CONTEXT);
		return JSON.stringify(page.items.filter((entry: any) => entry.kind === "pt.job-report").map((entry: any) => entry.data));
	});
	return JSON.parse(json);
}

const report = (notify: boolean, message: string) => fauxAssistantMessage([fauxToolCall("job_report", { notify, message })], { stopReason: "toolUse" });

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Wait (alarms fire on their own) until the job has finished a run or a gate check that started after `since`. */
/** How long a helper waits for a job; a half-CPU cloud machine running the whole suite needs more than 5s. */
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
			fauxAssistantMessage("Scheduled."),
			fauxAssistantMessage("Scheduled."),
		]);
		const asked = await call(stub, "/submit", { method: "POST", body: JSON.stringify({ text: "watch the status page" }) });
		await call(stub, `/wait?submission=${asked.body.submissionId}`);
		const code = proposal.match(/confirm schedule ([a-z0-9]{6})/)?.[1];
		expect(code, proposal).toBeDefined();
		expect((await call(stub, "/jobs")).body.jobs).toHaveLength(0);

		const wrong = await call(stub, "/submit", { method: "POST", body: JSON.stringify({ text: "confirm schedule zzzzzz" }) });
		await call(stub, `/wait?submission=${wrong.body.submissionId}`);
		expect((await call(stub, "/jobs")).body.jobs).toHaveLength(0);

		const confirmed = await call(stub, "/submit", { method: "POST", body: JSON.stringify({ text: `confirm schedule ${code}` }) });
		await call(stub, `/wait?submission=${confirmed.body.submissionId}`);
		const jobs = (await call(stub, "/jobs")).body.jobs;
		expect(jobs).toHaveLength(1);
		expect(jobs[0]).toMatchObject({ title: "Status page", createdBy: "agent", machine: "none", gate: { url: "https://status.example.com" } });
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
		expect((await call(stub, `/jobs/${id}/run`, { method: "POST" })).status).toBe(400); // resume it first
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

	it("runs a job for another machine only there, and says so once that machine is removed", async () => {
		const stub = agent("jobs-work");
		await mintRunnerToken(stub, "work");
		const bad = async (machine: string) => (await call(stub, "/jobs", { method: "POST", body: JSON.stringify({ title: "x", prompt: "x", schedule: { every: 60 }, machine }) })).body.error as string;
		expect(await bad("nope")).toContain("paired machine");
		expect(await bad("cloud")).toContain("paired machine");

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
		expect((await job(stub, id)).summary).toContain('the machine "work" was removed; change the job\'s machine');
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
