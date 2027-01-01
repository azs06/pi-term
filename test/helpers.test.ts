import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { AgentDoc } from "@earendil-works/pi-durable";
import { beforeEach, expect, it } from "vitest";
import { setAgentDepsFactory } from "../src/agent-do.ts";
import { BackgroundHelpers, backgroundTiming } from "../src/helpers/background.ts";
import { MAX_STEPS } from "../src/conversations/compaction.ts";
import { helperTiming, unansweredWhy } from "../src/helpers/extension.ts";

const main = fauxProvider({ provider: "faux", models: [{ id: "tools" }] });
const cheap = fauxProvider({ provider: "cheap", models: [{ id: "small" }, { id: "pricey", cost: { input: 1_000_000, output: 1_000_000, cacheRead: 0, cacheWrite: 0 } }] });
let helperModel: string;

beforeEach(() => {
	helperModel = "small";
	main.setResponses([]);
	cheap.setResponses([]);
	setAgentDepsFactory(() => {
		const models = createModels();
		models.setProvider(main.provider);
		models.setProvider(cheap.provider);
		return { models, model: { provider: "faux", modelId: "tools" }, jobModel: { provider: "cheap", modelId: helperModel } };
	});
});

const agent = (name: string) => env.AGENT.get(env.AGENT.idFromName(name));

type Message = { role: string; content: unknown; isError?: boolean };
const textOf = (m: Message | undefined) => (Array.isArray(m?.content) ? (m.content as { text?: string }[]).map((p) => p.text ?? "").join("") : String(m?.content ?? ""));

async function ask(stub: DurableObjectStub, text: string) {
	const { submissionId } = (await (await stub.fetch("https://agent/submit", { method: "POST", body: JSON.stringify({ text }) })).json()) as { submissionId: number };
	await stub.fetch(`https://agent/wait?submission=${submissionId}`);
}

it("hands a task to a helper on the small model and returns only its answer", async () => {
	const seen: { helperPrompt?: string; toolResult?: Message } = {};
	main.setResponses([
		fauxAssistantMessage([fauxToolCall("helper", { task: "Find the capital of France. Answer with the city only." })], { stopReason: "toolUse" }),
		(context) => {
			seen.toolResult = (context.messages as unknown as Message[]).findLast((m) => m.role === "toolResult");
			return fauxAssistantMessage("It's Paris.");
		},
	]);
	cheap.setResponses([
		(context) => {
			seen.helperPrompt = textOf((context.messages as unknown as Message[]).findLast((m) => m.role === "user"));
			return fauxAssistantMessage("Paris");
		},
	]);
	const stub = agent("helper-answer");
	await ask(stub, "capital of France? use a helper");
	expect(seen.helperPrompt).toBe("Find the capital of France. Answer with the city only.");
	expect(seen.toolResult?.isError).toBeFalsy();
	expect(textOf(seen.toolResult)).toMatch(/^Paris\n\(helper spent \$0\.0000\)$/);
	const context = JSON.stringify((await (await stub.fetch("https://agent/context")).json()) as unknown);
	expect(context).toContain("It's Paris.");
});

it("starts no helper on a task over the limit, and says how much to cut", async () => {
	let result: Message | undefined;
	main.setResponses([
		fauxAssistantMessage([fauxToolCall("helper", { task: "t".repeat(8_200) })], { stopReason: "toolUse" }),
		(context) => {
			result = (context.messages as unknown as Message[]).findLast((m) => m.role === "toolResult");
			return fauxAssistantMessage("Shorter, then.");
		},
	]);
	await ask(agent("helper-long-task"), "look into it all");
	expect(result?.isError).toBe(true);
	expect(textOf(result)).toContain("at most 8,000 characters; this is 8,200. No helper was started. Cut at least 200 characters");
});

it("runs helpers called in one turn at once", async () => {
	let running = 0;
	let most = 0;
	const slow = (answer: string) => async () => {
		running++;
		most = Math.max(most, running);
		await new Promise((resolve) => setTimeout(resolve, 150));
		running--;
		return fauxAssistantMessage(answer);
	};
	main.setResponses([
		fauxAssistantMessage([fauxToolCall("helper", { task: "one" }), fauxToolCall("helper", { task: "two" })], { stopReason: "toolUse" }),
		fauxAssistantMessage("done"),
	]);
	cheap.setResponses([slow("1"), slow("2")]);
	await ask(agent("helper-parallel"), "two helpers");
	expect(most).toBe(2);
});

it("stops a helper that runs past its time limit, and says so", async () => {
	helperTiming.runMs = 100;
	let result: Message | undefined;
	main.setResponses([
		fauxAssistantMessage([fauxToolCall("helper", { task: "take forever" })], { stopReason: "toolUse" }),
		(context) => {
			result = (context.messages as unknown as Message[]).findLast((m) => m.role === "toolResult");
			return fauxAssistantMessage("ok");
		},
	]);
	cheap.setResponses([
		async () => {
			await new Promise((resolve) => setTimeout(resolve, 2_000));
			return fauxAssistantMessage("too late");
		},
	]);
	try {
		await ask(agent("helper-timeout"), "go");
	} finally {
		helperTiming.runMs = 10 * 60_000;
	}
	expect(result?.isError).toBe(true);
	expect(textOf(result)).toContain("The helper was stopped: it ran longer than");
});

it("says a helper whose run gave no answer was stopped, and why, and doesn't pass its last words as an answer", async () => {
	let result: Message | undefined;
	main.setResponses([
		fauxAssistantMessage([fauxToolCall("helper", { task: "look it up" })], { stopReason: "toolUse" }),
		(context) => {
			result = (context.messages as unknown as Message[]).findLast((m) => m.role === "toolResult");
			return fauxAssistantMessage("ok");
		},
	]);
	// It says something on its way to a tool, and its next model call fails.
	cheap.setResponses([
		fauxAssistantMessage([fauxText("Let me look that up."), fauxToolCall("web_fetch", { url: "https://nowhere.invalid/" })], { stopReason: "toolUse" }),
		() => {
			throw new Error("the provider is down");
		},
	]);
	await ask(agent("helper-unanswered"), "go");
	expect(result?.isError).toBe(true);
	expect(textOf(result)).toMatch(/^The helper was stopped: it ended without an answer \(the run failed\)\. Its last words:\nLet me look that up\./);
	expect(unansweredWhy({ status: "done" })).toBeUndefined();
	// Stopped by a hook of its own, or before a restart: nobody here knows why, and it still isn't an answer.
	expect(unansweredWhy({ status: "unanswered", reason: "aborted" })).toBe("it was stopped before it answered");
	expect(unansweredWhy({ status: "unanswered", reason: "turn_limit" })).toBe("it ended without an answer (The task reached its step limit)");
});

it("reports a background helper that gave no answer as stopped, its last words not called an answer", async () => {
	let report = "";
	main.setResponses([
		fauxAssistantMessage([fauxToolCall("helper", { task: "dig", background: true })], { stopReason: "toolUse" }),
		fauxAssistantMessage("Started."),
		(context) => {
			report = textOf((context.messages as unknown as Message[]).findLast((m) => m.role === "user"));
			return fauxAssistantMessage("Noted.");
		},
	]);
	cheap.setResponses([
		fauxAssistantMessage([fauxText("Digging."), fauxToolCall("web_fetch", { url: "https://nowhere.invalid/" })], { stopReason: "toolUse" }),
		() => {
			throw new Error("the provider is down");
		},
	]);
	const stub = agent("helper-background-unanswered");
	await ask(stub, "dig in the background");
	for (let tries = 0; tries < 100 && report === ""; tries++) await new Promise((resolve) => setTimeout(resolve, 50));
	expect(report).toContain("was stopped: it ended without an answer (the run failed). What it said last, which is not an answer:]");
	expect(report).toContain("Digging.");
});

it("gives a background helper the step limit every chat has", async () => {
	main.setResponses([fauxAssistantMessage([fauxToolCall("helper", { task: "dig", background: true })], { stopReason: "toolUse" }), fauxAssistantMessage("Started."), fauxAssistantMessage("Noted.")]);
	cheap.setResponses([fauxAssistantMessage("Dug.")]);
	const stub = agent("helper-background-steps");
	await ask(stub, "dig in the background");
	const limits: unknown[] = await (runInDurableObject as unknown as (stub: DurableObjectStub, fn: (instance: any) => Promise<unknown[]>) => Promise<unknown[]>)(stub, async (instance) => {
		const ids = (await instance.harness.commit((tx: any) => tx.scanConversations({}, 50), BACKGROUND_CONTEXT)).items.map((each: any) => each.id).filter((id: number) => id !== 1);
		return Promise.all(ids.map(async (id: number) => (await instance.harness.snapshot(AgentDoc, id, BACKGROUND_CONTEXT))?.maxTurns));
	});
	expect(limits.length).toBeGreaterThan(0);
	for (const limit of limits) expect(limit).toBe(MAX_STEPS);
});

it("asks the user before a helper's outward action", async () => {
	main.setResponses([
		fauxAssistantMessage([fauxToolCall("helper", { task: "push the branch", machine: true })], { stopReason: "toolUse" }),
		fauxAssistantMessage("done"),
	]);
	cheap.setResponses([
		fauxAssistantMessage([fauxToolCall("bash", { command: "git push origin pi/x" })], { stopReason: "toolUse" }),
		(context) => {
			const last = (context.messages as unknown as Message[]).findLast((m) => m.role === "toolResult");
			return fauxAssistantMessage(textOf(last).includes("denied") ? "The push was denied." : "pushed");
		},
	]);
	const stub = agent("helper-approval");
	const { submissionId } = (await (await stub.fetch("https://agent/submit", { method: "POST", body: JSON.stringify({ text: "go" }) })).json()) as { submissionId: number };
	let pending: { id: string; what: string }[] = [];
	for (let i = 0; i < 200 && pending.length === 0; i++) {
		pending = ((await (await stub.fetch("https://agent/approvals")).json()) as { pending: typeof pending }).pending;
		if (pending.length === 0) await new Promise((resolve) => setTimeout(resolve, 20));
	}
	expect(pending).toMatchObject([{ what: "Push code" }]);
	await stub.fetch(`https://agent/approvals/${pending[0].id}`, { method: "POST", body: JSON.stringify({ approve: false }) });
	await stub.fetch(`https://agent/wait?submission=${submissionId}`);
});

it("sets aside a background run whose report can't be delivered: its place is freed, its report kept and delivered later, once", async () => {
	const inside = runInDurableObject as unknown as <T>(stub: DurableObjectStub, fn: (instance: any, state: DurableObjectState) => Promise<T>) => Promise<T>;
	const retryMs = backgroundTiming.reportRetryMs;
	backgroundTiming.reportRetryMs = 1;
	cheap.setResponses([fauxAssistantMessage("answer one"), fauxAssistantMessage("answer two")]);
	try {
		const outcome = await inside(agent("helper-report-fails"), async (instance, state) => {
			let down = true;
			let failures = 2;
			const tries: string[] = [];
			const delivered: string[] = [];
			const told: string[] = [];
			const helpers = new BackgroundHelpers({
				kv: state.storage.kv,
				harness: () => instance.harness,
				root: () => instance.root,
				agentFor: () => ({ model: { provider: "cheap", modelId: "small" } }),
				// "never" fails while the chat is down; "once" fails its first try only.
				report: async (_into, _deliverTo, report) => {
					tries.push(report.requestId);
					if (report.requestId.endsWith("never") ? down : failures-- > 1) throw new Error("chat unavailable");
					delivered.push(report.content);
					return true;
				},
				keepAlive: async () => {},
				undelivered: (run) => told.push(run.title),
				alarmBy: async () => {},
			});
			const settled = async () => {
				for (let i = 0; i < 200 && helpers.busy; i++) await new Promise((resolve) => setTimeout(resolve, 20));
			};
			await helpers.start("never", "never", "task one", false);
			await settled();
			const kept = helpers.unreported()[0];
			const afterNever = { tries: tries.length, running: helpers.running().length, kept: kept?.undelivered?.attempts, told: [...told], due: helpers.nextDue() === kept?.undelivered?.retryAt };
			// Not due yet: the alarm leaves it be. Due and still failing: tried, and set further off, without telling again.
			helpers.redeliverDue();
			await settled();
			const notDue = tries.length;
			helpers.redeliverDue(kept!.undelivered!.retryAt);
			await settled();
			const later = helpers.unreported()[0].undelivered!;
			const retried = { tries: tries.length, attempts: later.attempts, further: later.retryAt - kept!.undelivered!.retryAt > 0, told: told.length };
			await helpers.start("once", "once", "task two", false);
			await settled();
			const once = tries.filter((id) => id.endsWith("once")).length;
			down = false;
			await helpers.reattach();
			await settled();
			await helpers.reattach();
			await settled();
			return { afterNever, notDue, retried, once, delivered, left: helpers.unreported().length };
		});
		expect(outcome.afterNever).toEqual({ tries: backgroundTiming.reportAttempts, running: 0, kept: backgroundTiming.reportAttempts, told: ["never"], due: true });
		expect(outcome.notDue).toBe(backgroundTiming.reportAttempts);
		expect(outcome.retried).toEqual({ tries: backgroundTiming.reportAttempts + 1, attempts: backgroundTiming.reportAttempts + 1, further: true, told: 1 });
		expect(outcome.once).toBe(2);
		expect(outcome.delivered.filter((report) => report.includes('"never"'))).toHaveLength(1);
		expect(outcome.delivered.filter((report) => report.includes('"never"'))[0]).toContain("answer one");
		expect(outcome.left).toBe(0);
	} finally {
		backgroundTiming.reportRetryMs = retryMs;
	}
});

it("doesn't set aside a report that landed when what follows its delivery fails", async () => {
	const inside = runInDurableObject as unknown as <T>(stub: DurableObjectStub, fn: (instance: any, state: DurableObjectState) => Promise<T>) => Promise<T>;
	cheap.setResponses([fauxAssistantMessage("landed")]);
	const outcome = await inside(agent("helper-report-landed"), async (instance, state) => {
		const reports: string[] = [];
		const told: string[] = [];
		let keepAlives = 0;
		const helpers = new BackgroundHelpers({
			kv: state.storage.kv,
			harness: () => instance.harness,
			root: () => instance.root,
			agentFor: () => ({ model: { provider: "cheap", modelId: "small" } }),
			report: async (_into, _deliverTo, report) => (reports.push(report.requestId), true),
			// The start's call goes through; the one after the delivery throws.
			keepAlive: async () => {
				if (++keepAlives > 1) throw new Error("alarm unavailable");
			},
			undelivered: (run) => told.push(run.title),
		});
		await helpers.start("landed", "landed", "task", false);
		for (let i = 0; i < 200 && helpers.busy; i++) await new Promise((resolve) => setTimeout(resolve, 20));
		return { reports, told, left: helpers.unreported().length };
	});
	expect(outcome).toEqual({ reports: ["background-report:landed"], told: [], left: 0 });
});

it("tries undelivered reports again from the real alarm, a minute or more on, and lets go of one whose thread is gone", async () => {
	const stub = agent("helper-undelivered-alarm");
	const inside = runInDurableObject as unknown as <T>(stub: DurableObjectStub, fn: (instance: any, state: DurableObjectState) => T | Promise<T>) => Promise<T>;
	await stub.fetch("https://agent/helpers");
	await inside(stub, async (instance, state) => {
		const kv = state.storage.kv;
		const base = { task: "t", machine: false, conversationId: 424242, startedAt: Date.now() - 60_000 };
		const undelivered = { report: "[Background helper ...]", attempts: backgroundTiming.reportAttempts, retryAt: Date.now() - 1_000 };
		kv.put("helper-run:stuck", { ...base, id: "stuck", title: "stuck", undelivered });
		kv.put("helper-run:orphan", { ...base, id: "orphan", title: "orphan", deliverTo: 999_999, undelivered });
		// The main chat refuses the stuck one's report (the request ids keep everything else working).
		const root = instance.root;
		const submit = root.submit.bind(root);
		root.submit = async (submission: { requestId?: string }, context: unknown) => {
			if (submission.requestId === "background-report:stuck") throw new Error("chat unavailable");
			return submit(submission, context);
		};
		await state.storage.setAlarm(Date.now() + 3_600_000);
	});
	expect(await runDurableObjectAlarm(stub)).toBe(true);
	await inside(stub, async (instance) => {
		for (let i = 0; i < 200 && instance.background.busy; i++) await new Promise((resolve) => setTimeout(resolve, 20));
	});
	// The firing while the retry ran kept the object awake; the next one, with nothing going, arms the alarm for the retry.
	await runDurableObjectAlarm(stub);
	const after = await inside(stub, async (_instance, state) => ({
		stuck: state.storage.kv.get<any>("helper-run:stuck")?.undelivered,
		orphan: state.storage.kv.get("helper-run:orphan"),
		alarm: await state.storage.getAlarm(),
		now: Date.now(),
	}));
	expect(after.orphan).toBeUndefined();
	expect(after.stuck.attempts).toBe(backgroundTiming.reportAttempts + 1);
	expect(after.stuck.retryAt).toBeGreaterThanOrEqual(after.now + 60_000);
	expect(after.alarm).toBeGreaterThanOrEqual(after.now + 55_000);
	expect(after.alarm).toBeLessThanOrEqual(after.stuck.retryAt);
});

it("runs a background helper without waiting, and brings its answer back as a message", async () => {
	const seen: string[] = [];
	main.setResponses([
		fauxAssistantMessage([fauxToolCall("helper", { task: "Count the moons of Mars.", background: true, title: "moons" })], { stopReason: "toolUse" }),
		(context) => {
			seen.push(textOf((context.messages as unknown as Message[]).findLast((m) => m.role === "toolResult")));
			return fauxAssistantMessage("It's running.");
		},
		(context) => {
			seen.push(textOf((context.messages as unknown as Message[]).findLast((m) => m.role === "user")));
			return fauxAssistantMessage("Mars has two moons.");
		},
	]);
	cheap.setResponses([
		async () => {
			await new Promise((resolve) => setTimeout(resolve, 300));
			return fauxAssistantMessage("Two: Phobos and Deimos.");
		},
	]);
	const stub = agent("helper-background");
	await ask(stub, "how many moons does Mars have? look it up in the background");
	expect(seen[0]).toMatch(/^Started background helper /);
	const running = (await (await stub.fetch("https://agent/helpers")).json()) as { runs: Record<string, unknown>[] };
	expect(running.runs).toEqual([expect.objectContaining({ title: "moons", task: "Count the moons of Mars.", machine: expect.any(Boolean), startedAt: expect.any(Number) })]);
	expect(running.runs[0]).not.toHaveProperty("conversationId");
	for (let i = 0; i < 200 && seen.length < 2; i++) await new Promise((resolve) => setTimeout(resolve, 25));
	expect(seen[1]).toContain('[Background helper "moons" finished.');
	expect(seen[1]).toContain("Two: Phobos and Deimos.");
	for (let i = 0; i < 40; i++) {
		if (!((await (await stub.fetch("https://agent/helpers")).json()) as { runs: unknown[] }).runs.length) break;
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
	expect(((await (await stub.fetch("https://agent/helpers")).json()) as { runs: unknown[] }).runs).toEqual([]);
});
