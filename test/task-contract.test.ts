import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Message } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { beforeEach, describe, expect, it } from "vitest";
import { setAgentDepsFactory } from "../src/agent-do.ts";
import type { ServerToClient } from "../src/clients.ts";
import { type Contract, decide, freshAuto, limits, newInputs, TASK_CHECK_PREFIX } from "../src/contracts/contracts.ts";
import { entryToMessages } from "../src/memory/log.ts";
import { fakeRunner, mintRunnerToken } from "./helpers.ts";

const faux = fauxProvider({ provider: "faux", models: [{ id: "chat" }] });
const requests: (readonly Message[])[] = [];
beforeEach(() => {
	requests.length = 0;
	setAgentDepsFactory(() => {
		const models = createModels();
		models.setProvider(faux.provider);
		const stream = models.streamSimple.bind(models);
		models.streamSimple = (model, request, options) => {
			requests.push(request.messages);
			return stream(model, request, options);
		};
		return { models, model: { provider: "faux", modelId: "chat" }, jobModel: { provider: "faux", modelId: "chat" }, fallbacks: [] };
	});
});
const inside = runInDurableObject as unknown as <T>(stub: DurableObjectStub, fn: (instance: any) => Promise<T>) => Promise<T>;
const agent = (name: string) => env.AGENT.get(env.AGENT.idFromName(name));

const call = (args: Record<string, any>, name = "task_contract") => fauxAssistantMessage([fauxToolCall(name, args)], { stopReason: "toolUse" });
const start = (checks: { text: string; by?: "user" }[] = [{ text: "the page loads" }]) => call({ action: "start", goal: "Publish the article", checks });
/** A tool call that does something: a new one each time, so it counts as progress. */
const work = (minutes = 60) => call({ action: "set", text: `check in ${minutes}`, in_minutes: minutes }, "remind");
const done = () => call({ action: "done", met: [{ check: 1, evidence: "GET returned 200" }] });
const say = (text: string) => fauxAssistantMessage(text);

const textOf = (message: Message | undefined) => (message === undefined ? "" : typeof message.content === "string" ? message.content : message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n"));
/** What the model was last told in each request, when that was a user message. */
const asked = () =>
	requests.map((messages) => {
		const last = messages.findLast((message) => (message.role as string) !== "system");
		return last?.role === "user" ? textOf(last) : "";
	});

async function send(stub: DurableObjectStub, text = "publish this article", conversation?: number) {
	const url = `https://agent/submit${conversation === undefined ? "" : `?conversation=${conversation}`}`;
	const { submissionId } = (await (await stub.fetch(url, { method: "POST", body: JSON.stringify({ text }) })).json()) as { submissionId: string };
	const settled = (await (await stub.fetch(`https://agent/wait?submission=${submissionId}`)).json()) as { status: string };
	await idle(stub);
	return settled;
}
const idle = (stub: DurableObjectStub) => inside(stub, (instance) => instance.harness.waitForIdle(BACKGROUND_CONTEXT));
const contract = (stub: DurableObjectStub, conversation?: number) => inside<Contract | undefined>(stub, async (instance) => instance.contracts.get(conversation ?? instance.root.id));
const entries = (stub: DurableObjectStub) => inside<any[]>(stub, async (instance) => (await instance.root.entries({ order: "ascending" }, 200, undefined, BACKGROUND_CONTEXT)).items);
const results = async (stub: DurableObjectStub) => (await entries(stub)).filter((entry) => entry.kind === "pi.tool-result").map((entry) => textOf(entry.model[0]));
const carried = async (stub: DurableObjectStub) => (await entries(stub)).filter((entry) => entry.kind === "pi.user" && textOf(entry.model[0]).startsWith(TASK_CHECK_PREFIX));
const until = async (done: () => Promise<boolean> | boolean) => {
	for (let i = 0; i < 200 && !(await done()); i++) await new Promise((resolve) => setTimeout(resolve, 25));
};

describe("a task contract", () => {
	it("carries a turn that ended partway on, until the checks have their evidence", async () => {
		const stub = agent("contract-done");
		faux.setResponses([start(), say("Now I'll publish it."), work(), done(), say("Published: it loads."), say("not asked for")]);
		expect((await send(stub)).status).toBe("done");
		expect(faux.getPendingResponseCount()).toBe(1);
		const after = await contract(stub);
		expect(after).toMatchObject({ state: "done", goal: "Publish the article", checks: [{ text: "the page loads", met: true, evidence: "GET returned 200" }] });
		const nudges = await carried(stub);
		expect(nudges).toHaveLength(1);
		const nudge = textOf(nudges[0].model[0]);
		expect(nudge).toContain(`${TASK_CHECK_PREFIX} 1 of ${limits.continuations}]`);
		expect(nudge).toContain("1. [open] the page loads");
		// PiTerm's words, not the user's: memory keeps none of them.
		expect(entryToMessages(nudges[0])).toEqual([]);
	});

	it("leaves a question, or any chat without one, to end its turn", async () => {
		const stub = agent("contract-none");
		faux.setResponses([say("Four."), say("not asked for")]);
		await send(stub, "what is 2+2?");
		expect(faux.getPendingResponseCount()).toBe(1);
		expect(await contract(stub)).toBeUndefined();
		expect(await carried(stub)).toHaveLength(0);
	});

	it("is marked blocked, and says so, when carrying it on changes nothing", async () => {
		const stub = agent("contract-idle");
		faux.setResponses([start(), say("I'll do it."), say("Yes, doing it."), say("Any moment."), say("not asked for")]);
		await send(stub);
		expect(faux.getPendingResponseCount()).toBe(1);
		expect(await contract(stub)).toMatchObject({ state: "blocked", note: expect.stringContaining("changed nothing") });
		expect(await carried(stub)).toHaveLength(2);
		await until(async () => (await entries(stub)).some((entry) => entry.kind === "pt.agent-notice"));
		expect((await entries(stub)).find((entry) => entry.kind === "pt.agent-notice")?.data.text).toContain('Task "Publish the article" is blocked');
	});

	it("stops at the limit of automatic turns, however busy, and gets them back when the user writes", async () => {
		const stub = agent("contract-limit");
		const turns = Array.from({ length: limits.continuations + 1 }, (_, i) => [work(100 + i), say("More to do.")]).flat();
		faux.setResponses([start(), ...turns, say("not asked for")]);
		await send(stub);
		expect(faux.getPendingResponseCount()).toBe(1);
		expect(await carried(stub)).toHaveLength(limits.continuations);
		expect(await contract(stub)).toMatchObject({ state: "blocked", note: expect.stringContaining("limit of 6") });
		faux.setResponses([call({ action: "update", state: "working" }), work(500), done(), say("Done."), say("not asked for")]);
		await send(stub, "carry on");
		expect(await contract(stub)).toMatchObject({ state: "done", auto: { count: 0 } });
	});

	it("is left alone while it waits for the user, whose reply takes it up again", async () => {
		const stub = agent("contract-waiting");
		faux.setResponses([start(), call({ action: "update", state: "waiting", waiting_for: "user", reason: "Which title?" }), say("Which title?"), say("not asked for")]);
		await send(stub);
		expect(faux.getPendingResponseCount()).toBe(1);
		expect(await contract(stub)).toMatchObject({ state: "waiting", waitingFor: "user", note: "Which title?" });
		requests.length = 0;
		faux.setResponses([say("Good title."), work(), done(), say("Published."), say("not asked for")]);
		await send(stub, "call it Rain");
		// The reminder rides behind their message, saying it comes first; it isn't stored.
		expect(asked()[0]).toContain("The message above comes first");
		expect(await contract(stub)).toMatchObject({ state: "done" });
		expect((await entries(stub)).some((entry) => textOf(entry.model?.[0]).includes("comes first"))).toBe(false);
	});

	it("takes no check as met without a tool result behind it, and sends what only a person can judge to them", async () => {
		const stub = agent("contract-review");
		faux.setResponses([start([{ text: "the page loads" }, { text: "the design looks good", by: "user" }]), done(), call({ action: "update", met: [{ check: 2, evidence: "looks fine" }] }), work(), done(), say("Have a look."), say("not asked for")]);
		await send(stub);
		const [, early, self] = await results(stub);
		expect(early).toContain("no tool call has succeeded");
		expect(self).toContain("the user's to judge");
		expect(faux.getPendingResponseCount()).toBe(1);
		expect(await contract(stub)).toMatchObject({ state: "review" });
		faux.setResponses([call({ action: "done", user_accepted: true }), say("Great.")]);
		await send(stub, "looks good");
		expect(await contract(stub)).toMatchObject({ state: "done", checks: [{ met: true }, { met: true, evidence: "Accepted by the user" }] });
	});

	it("is not carried on while an approval, a helper or a queued message is due", async () => {
		const stub = agent("contract-holds");
		await inside(stub, async (instance) => {
			instance.background.unreported = () => [{ id: "h1" }];
		});
		faux.setResponses([start(), say("The helper is looking."), say("not asked for")]);
		await send(stub);
		expect(faux.getPendingResponseCount()).toBe(1);
		expect(await contract(stub)).toMatchObject({ state: "working", note: "Waiting for a background helper." });
		await inside(stub, async (instance) => {
			instance.background.unreported = () => [];
			instance.approvals.pending = () => [{ conversationId: String(instance.root.id), id: "x" }];
		});
		faux.setResponses([say("Waiting on your approval."), say("not asked for")]);
		await send(stub, "ok?");
		expect(faux.getPendingResponseCount()).toBe(1);
		expect((await contract(stub))?.note).toBe("Waiting for your approval.");
	});

	it("goes on when the machine it waits for connects again, once", async () => {
		const stub = agent("contract-machine");
		faux.setResponses([start(), call({ action: "update", state: "waiting", waiting_for: "machine", reason: "The Mac is asleep." }), say("I'll go on when it wakes."), say("not asked for")]);
		await send(stub);
		expect(await contract(stub)).toMatchObject({ state: "waiting", waitingFor: "machine" });
		requests.length = 0;
		faux.setResponses([work(), done(), say("Published."), say("not asked for")]);
		const token = await mintRunnerToken(stub);
		const runner = await fakeRunner(stub, { token });
		await until(async () => (await contract(stub))?.state === "done");
		await idle(stub);
		expect(asked()[0]).toContain("is connected again");
		const again = await fakeRunner(stub, { token });
		await idle(stub);
		expect(faux.getPendingResponseCount()).toBe(1);
		expect(await carried(stub)).toHaveLength(1);
		expect((await contract(stub))?.auto.count).toBe(1);
		runner.socket.close();
		again.socket.close();
	});

	it("goes on when the machine was back before the turn that waits for it ended", async () => {
		const stub = agent("contract-machine-early");
		const runner = await fakeRunner(stub);
		faux.setResponses([start(), call({ action: "update", state: "waiting", waiting_for: "machine" }), say("It seemed asleep."), work(), done(), say("Published."), say("not asked for")]);
		await send(stub);
		await until(async () => (await contract(stub))?.state === "done");
		await idle(stub);
		expect(faux.getPendingResponseCount()).toBe(1);
		runner.socket.close();
	});

	it("gets no fresh turns by being cancelled and started again", async () => {
		const stub = agent("contract-restart");
		const again = () => [call({ action: "cancel" }), start(), say("Starting over.")];
		faux.setResponses([start(), say("On it."), ...again(), ...again(), ...again(), say("not asked for")]);
		await send(stub);
		// Two turns that changed nothing block it, however often it is made anew.
		expect(await contract(stub)).toMatchObject({ state: "blocked" });
		expect(await carried(stub)).toHaveLength(2);
	});

	it("is pushed on from its card when at rest", async () => {
		const stub = agent("contract-continue");
		faux.setResponses([start(), say("a"), say("b"), say("c")]);
		await send(stub);
		const id = (await contract(stub))!.id;
		faux.setResponses([work(), done(), say("Published."), say("not asked for")]);
		await inside(stub, (instance) => instance.contractAction(instance.root.id, id, "continue", "r1"));
		await idle(stub);
		expect(await contract(stub)).toMatchObject({ state: "done" });
		expect((await contract(stub))?.wake).toBeUndefined();
		expect(faux.getPendingResponseCount()).toBe(1);
	});

	it("stays stopped against anything but the user's own words", async () => {
		const stub = agent("contract-stopped");
		faux.setResponses([start(), call({ action: "update", state: "waiting" }), say("Shall I?")]);
		await send(stub);
		await inside(stub, async (instance) => instance.contracts.stop(instance.root.id));
		// A run that is not the user's (a report coming in) tries to take it up again.
		faux.setResponses([start(), say("Stopped, then.")]);
		await inside(stub, async (instance) => {
			await (await instance.root.submit({ type: "input", content: "[Background helper finished.]", requestId: "background-report:h1" }, BACKGROUND_CONTEXT)).wait(BACKGROUND_CONTEXT);
		});
		await idle(stub);
		expect((await results(stub)).at(-1)).toContain("The user stopped the task");
		expect(await contract(stub)).toMatchObject({ state: "stopped" });
		faux.setResponses([start(), call({ action: "update", state: "waiting" }), say("On it.")]);
		await send(stub, "do publish it after all");
		expect(await contract(stub)).toMatchObject({ state: "waiting" });
	});

	it("marks a later run untrusted when it shows a record written after reading other people's words", async () => {
		const stub = agent("contract-untrusted");
		faux.setResponses([start(), call({ action: "update", state: "waiting" }), say("Shall I?")]);
		await send(stub);
		let chat: any;
		await inside(stub, async (instance) => {
			chat = instance;
			instance.contracts.update(instance.root.id, (c: Contract) => ({ ...c, untrusted: true }));
		});
		let marked = false;
		faux.setResponses([
			async () => {
				marked = await chat.untrusted(String(chat.root.id));
				return call({ action: "update", state: "waiting" });
			},
			say("Still waiting."),
		]);
		await send(stub, "thanks");
		expect(marked).toBe(true);
	});

	it("shows as a card, which Stop takes down for good", async () => {
		const stub = agent("contract-card");
		const response = await stub.fetch("https://agent/client", { headers: { upgrade: "websocket" } });
		const socket = response.webSocket!;
		const frames: ServerToClient[] = [];
		socket.addEventListener("message", (event) => void frames.push(JSON.parse(event.data as string)));
		socket.accept();
		const card = () => frames.findLast((frame) => frame.type === "task")?.task;
		faux.setResponses([start(), call({ action: "update", state: "waiting" }), say("Shall I?")]);
		await send(stub);
		await until(() => card()?.state === "waiting");
		expect(card()).toMatchObject({ goal: "Publish the article", state: "waiting", checks: [{ text: "the page loads", by: "agent" }], turns: 0, maxTurns: limits.continuations });
		socket.send(JSON.stringify({ type: "task_action", id: card()!.id, action: "stop", requestId: "r1" }));
		await until(() => card() === null);
		expect(await contract(stub)).toMatchObject({ state: "stopped" });
		requests.length = 0;
		faux.setResponses([say("Sure."), say("not asked for")]);
		await send(stub, "thanks");
		expect(asked()[0]).toContain("The user stopped your task");
		expect(faux.getPendingResponseCount()).toBe(1);
		socket.close();
	});

	it("ends for good when the user stops the run it is on", async () => {
		const stub = agent("contract-abort");
		const response = await stub.fetch("https://agent/client", { headers: { upgrade: "websocket" } });
		const socket = response.webSocket!;
		socket.accept();
		let reached = () => {};
		const running = new Promise<void>((resolve) => (reached = resolve));
		faux.setResponses([
			start(),
			async () => {
				reached();
				await new Promise((resolve) => setTimeout(resolve, 500));
				return say("Publishing.");
			},
			say("not asked for"),
		]);
		await stub.fetch("https://agent/submit", { method: "POST", body: JSON.stringify({ text: "publish this" }) });
		await running;
		socket.send(JSON.stringify({ type: "abort" }));
		await until(async () => (await contract(stub))?.state === "stopped");
		await idle(stub);
		expect(await contract(stub)).toMatchObject({ state: "stopped" });
		expect(await carried(stub)).toHaveLength(0);
		socket.close();
	});

	it("is kept in a thread, and not offered in a temporary chat", async () => {
		const stub = agent("contract-thread");
		const make = async (kind: string) => ((await (await stub.fetch("https://agent/conversations", { method: "POST", body: JSON.stringify({ kind }) })).json()) as { id: number }).id;
		const thread = await make("thread");
		faux.setResponses([start(), say("Next I'll publish."), work(), done(), say("Done.")]);
		await send(stub, "publish this", thread);
		expect(await contract(stub, thread)).toMatchObject({ state: "done" });
		const temp = await make("temp");
		faux.setResponses([start(), say("Can't.")]);
		await send(stub, "publish this", temp);
		expect(await contract(stub, temp)).toBeUndefined();
	});
});

describe("the rules of a contract", () => {
	const open: Contract = {
		id: "t1",
		conversationId: 1,
		goal: "g",
		checks: [{ text: "c", by: "agent" }],
		state: "working",
		made: ["app publish: article"],
		seen: [],
		auto: freshAuto,
		inputs: ["1"],
		createdAt: 0,
		updatedAt: 0,
	};
	const facts = { taskId: "7", queued: false, spentUsd: 0, inputs: ["1"], now: 10 };

	it("answers the same when a restart asks again, and counts the turn once", () => {
		const first = decide(open, facts);
		expect(first.contract.auto).toMatchObject({ count: 1, since: 10 });
		expect(first.continue).toContain("never do these again:\n- app publish: article");
		const again = decide(first.contract, facts);
		expect(again.continue).toBe(first.continue);
		expect(again.contract.auto.count).toBe(1);
	});

	it("adds nothing when a message is queued or the state isn't working, and blocks at the spend limit", () => {
		expect(decide(open, { ...facts, queued: true })).toEqual({ contract: open });
		for (const state of ["waiting", "blocked", "review", "done", "stopped"] as const) expect(decide({ ...open, state }, facts).continue).toBeUndefined();
		const spent = decide({ ...open, auto: { count: 1, idle: 0, since: 1, progressed: true } }, { ...facts, spentUsd: limits.spendUsd });
		expect(spent.contract).toMatchObject({ state: "blocked", note: expect.stringContaining("cost") });
	});

	it("ends a wait when something new comes in, and gives fresh turns only for the user's own words", () => {
		const waiting: Contract = { ...open, state: "waiting", waitingFor: "helper", waitInputs: ["1"], auto: { count: 3, idle: 0, progressed: false } };
		expect(newInputs(waiting, ["1"], false)).toBe(waiting);
		expect(newInputs(waiting, ["2"], false)).toMatchObject({ state: "working", auto: { count: 3 } });
		expect(newInputs(waiting, ["2"], true)).toMatchObject({ state: "working", auto: { count: 0 } });
		const blocked: Contract = { ...open, state: "blocked", note: "why" };
		expect(newInputs(blocked, ["2"], true)).toMatchObject({ state: "blocked", note: "why" });
	});
});
