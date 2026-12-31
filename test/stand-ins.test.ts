import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type { Provider } from "@earendil-works/pi-ai";
import { calculateCost, createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createAgentDeps, setAgentDepsFactory } from "../src/agent-do.ts";
import { failureReason } from "../src/failures.ts";
import { JobModels, modelRetry, type StandIn } from "../src/stand-ins.ts";

// What answers when the jobs' model's provider refuses the account or is down (src/stand-ins.ts).

const productionDeps = createAgentDeps;
const NO_CREDIT = '400 {"type":"error","error":{"type":"invalid_request_error","message":"Your credit balance is too low to access the Anthropic API."},"request_id":"req_011CabcDEF"}';
const refuse = () => fauxAssistantMessage([], { stopReason: "error", errorMessage: NO_CREDIT });
const overloaded = () => fauxAssistantMessage([], { stopReason: "error", errorMessage: "529 overloaded_error" });
const many = <T>(answer: T) => Array.from({ length: 50 }, () => answer);
const price = (each: number) => ({ input: each, output: each, cacheRead: each, cacheWrite: each });

/** A fake provider whose answers cost what its model's prices say, as the real ones' do: the fake's own cost nothing. */
function priced(provider: Provider): Provider {
	return {
		...provider,
		streamSimple: (model, context, options) => {
			const out = createAssistantMessageEventStream();
			void (async () => {
				for await (const event of provider.streamSimple(model, context, options)) {
					if (event.type === "done") calculateCost(model, event.message.usage);
					out.push(event);
				}
			})();
			return out;
		},
	};
}

function providers() {
	return {
		main: fauxProvider({ provider: "faux", models: [{ id: "chat" }] }),
		first: fauxProvider({ provider: "first", models: [{ id: "small", input: ["text", "image"], cost: price(0) }] }),
		second: fauxProvider({ provider: "second", models: [{ id: "spare", input: ["text"], cost: price(1) }, { id: "dear", input: ["text"], cost: price(1000) }] }),
		third: fauxProvider({ provider: "third", models: [{ id: "last", input: ["text", "image"] }] }),
	};
}
let p: ReturnType<typeof providers>;
const JOB = { provider: "first", modelId: "small" };
const STAND_INS: StandIn[] = [{ provider: "second", modelId: "spare", reasoning: "low", sessionId: "own" }, { provider: "third", modelId: "last" }];
let standIns: StandIn[];
let sent: { to: string }[];

function registry() {
	const models = createModels();
	for (const each of Object.values(p)) models.setProvider(priced(each.provider as unknown as Provider));
	return models;
}

beforeEach(() => {
	p = providers();
	sent = [];
	standIns = STAND_INS;
	modelRetry.baseDelayMs = 1;
	setAgentDepsFactory(() => ({
		models: registry(),
		model: { provider: "faux", modelId: "chat" },
		jobModel: JOB,
		jobStandIns: standIns,
		approvals: false,
		web: { fetchPage: async (url) => (sent.push({ to: url }), { markdown: "All green", via: "test" }) },
	}));
});
afterEach(() => {
	modelRetry.baseDelayMs = 2_000;
	setAgentDepsFactory(productionDeps);
	vi.unstubAllGlobals();
});

const agent = (name: string) => env.AGENT.get(env.AGENT.idFromName(name));
const inside = runInDurableObject as unknown as <T>(stub: DurableObjectStub, fn: (instance: any, state: DurableObjectState) => T | Promise<T>) => Promise<T>;
async function call(stub: DurableObjectStub, path: string, method = "GET", body?: unknown) {
	const response = await stub.fetch(`https://agent${path}`, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
	return { status: response.status, body: (await response.json()) as any };
}
/** Make a job, or run it again, and wait for the run to end. */
async function run(stub: DurableObjectStub, id?: string) {
	const since = Date.now();
	if (id === undefined) id = (await call(stub, "/jobs", "POST", { title: "Status", prompt: "Check.", schedule: { every: 60 } })).body.id as string;
	else await call(stub, `/jobs/${id}/run`, "POST");
	return vi.waitFor(
		async () => {
			const job = ((await call(stub, "/jobs")).body.jobs as any[]).find((each) => each.id === id);
			expect(job.running === false && (job.last?.at ?? 0) >= since, JSON.stringify(job)).toBe(true);
			return job;
		},
		{ timeout: 15_000, interval: 20 },
	);
}
const report = (message: string) => fauxAssistantMessage([fauxToolCall("job_report", { notify: true, message })], { stopReason: "toolUse" });
const usage = (stub: DurableObjectStub) => inside(stub, (_instance, state) => state.storage.sql.exec<{ model: string; cost: number }>("SELECT model, cost FROM usage_calls").toArray());

describe("a scheduled job", () => {
	it("whose provider is out of credit finishes on the next model, at that model's price, and says nothing of it", async () => {
		const stub = agent("stand-in-job");
		p.first.setResponses(many(refuse));
		p.second.setResponses([report("All green."), fauxAssistantMessage("Done.")]);
		const job = await run(stub);
		expect(job).toMatchObject({ status: "active", failures: 0, last: { outcome: "reported", text: "All green." } });
		expect(job.last.cost).toBeGreaterThan(0);
		// Known to refuse: the second request of the run went straight to the next.
		expect(p.first.state.callCount).toBe(1);
		const calls = await usage(stub);
		expect(new Set(calls.map((each) => each.model))).toEqual(new Set(["second/spare"]));
		expect(calls.reduce((sum, each) => sum + each.cost, 0)).toBeCloseTo(job.last.cost, 8);
	});

	it("is held to its spend limit at the stand-in's price", async () => {
		const stub = agent("stand-in-dear");
		standIns = [{ provider: "second", modelId: "dear" }];
		p.first.setResponses(many(refuse));
		p.second.setResponses(many(fauxAssistantMessage([fauxToolCall("web_fetch", { url: "https://status.example.com/" })], { stopReason: "toolUse" })));
		const job = await run(stub);
		expect(job.last).toMatchObject({ outcome: "over-budget" });
		expect(job.last.cost).toBeGreaterThan(0.05);
	});

	it("refused after a tool ran goes on from there, and runs the tool once", async () => {
		const stub = agent("stand-in-after-tool");
		p.first.setResponses([fauxAssistantMessage([fauxToolCall("web_fetch", { url: "https://status.example.com/" })], { stopReason: "toolUse" }), ...many(refuse)]);
		let seen = "";
		p.second.setResponses([(context) => ((seen = JSON.stringify(context.messages)), report("Up.")), fauxAssistantMessage("Done.")]);
		expect((await run(stub)).last).toMatchObject({ outcome: "reported", text: "Up." });
		expect(seen).toContain("All green");
		expect(sent).toHaveLength(1);
	});

	it("asks an overloaded provider again as usual, then the next one", async () => {
		const stub = agent("stand-in-overloaded");
		p.first.setResponses(many(overloaded));
		p.second.setResponses([report("Up."), fauxAssistantMessage("Done.")]);
		expect((await run(stub)).last).toMatchObject({ outcome: "reported" });
		expect(p.first.state.callCount).toBe(1 + modelRetry.maxRetries);
	});

	it("refused everywhere says why in plain words, and is paused after three", async () => {
		const stub = agent("stand-in-none");
		for (const each of [p.first, p.second, p.third]) each.setResponses(many(refuse));
		let job = await run(stub);
		expect(job.last).toMatchObject({ outcome: "failed", text: "The provider account is out of credit" });
		job = await run(stub, job.id);
		job = await run(stub, job.id);
		expect(job).toMatchObject({ status: "paused", failures: 3, pausedReason: "The provider account is out of credit" });
	});
});

it("gives an agent's chosen model none of the jobs' stand-ins, though it is the jobs' own (its chat's stand-ins are another list, none here)", async () => {
	const stub = agent("stand-in-chosen");
	const made = await call(stub, "/agents", "POST", { name: "Scout", purpose: "Watch", model: JOB, extensions: ["web"] });
	expect(made.status, JSON.stringify(made.body)).toBe(201);
	p.first.setResponses(many(refuse));
	p.second.setResponses(many(fauxAssistantMessage("Not asked for.")));
	const { body } = await call(stub, `/submit?conversation=${made.body.conversationId}`, "POST", { text: "hi" });
	const settled = (await call(stub, `/wait?submission=${body.submissionId}`)).body;
	expect(settled).toMatchObject({ status: "unanswered", reason: "model_error" });
	expect(settled.detail).toContain("credit balance");

	// Its scheduled check neither, and the check says why.
	await call(stub, `/agents/${made.body.id}`, "PATCH", { schedule: { every: 60 } });
	await vi.waitFor(async () => expect((await call(stub, `/agents/${made.body.id}`)).body.lastRun).toMatchObject({ outcome: "failed", text: "The provider account is out of credit" }), { timeout: 15_000, interval: 50 });
	expect(p.second.state.callCount).toBe(0);
});

describe("a chat's own model", () => {
	const CHAT_STAND_INS = [{ provider: "faux", modelId: "chat" }, { provider: "second", modelId: "spare" }, { provider: "third", modelId: "last" }];
	beforeEach(() => {
		setAgentDepsFactory(() => ({ models: registry(), model: { provider: "faux", modelId: "chat" }, fallbacks: CHAT_STAND_INS, jobModel: JOB, jobStandIns: standIns, approvals: false }));
	});
	const ask = async (stub: DurableObjectStub, text = "hi") => {
		const { body } = await call(stub, "/submit", "POST", { text });
		return (await call(stub, `/wait?submission=${body.submissionId}`)).body;
	};
	const answers = (stub: DurableObjectStub) =>
		inside(stub, async (instance) => ((await instance.root.entries({}, 50)).items as any[]).filter((entry) => entry.kind === "pi.assistant").map((entry) => entry.model[0]));
	const said = async (stub: DurableObjectStub) => (await answers(stub)).map((message) => message.content.map((block: any) => block.text ?? "").join(""));

	it("out of credit is answered by the next model, which says it stood in and costs its own price", async () => {
		const stub = agent("chat-stand-in-refused");
		p.main.setResponses(many(refuse));
		p.second.setResponses(many(fauxAssistantMessage("From the spare.")));
		expect(await ask(stub)).toMatchObject({ status: "done" });
		expect(await said(stub)).toEqual(["From the spare."]);
		expect(p.main.state.callCount).toBe(1);
		const [answer] = await answers(stub);
		expect(answer).toMatchObject({ provider: "second", model: "spare", fallback: { requested: "faux/chat", why: [{ model: "faux/chat", code: "failed" }] } });
		expect(answer.fallback.why[0].detail).toContain("credit balance");
		expect((await usage(stub)).map((row) => row.model)).toEqual(["second/spare"]);
	});

	it("overloaded is asked again as usual, then the next model answers", async () => {
		const stub = agent("chat-stand-in-down");
		p.main.setResponses(many(overloaded));
		p.second.setResponses(many(fauxAssistantMessage("From the spare.")));
		expect(await ask(stub)).toMatchObject({ status: "done" });
		expect(await said(stub)).toContain("From the spare.");
		expect(p.main.state.callCount).toBe(modelRetry.maxRetries + 1);
	});

	it("passes by a stand-in that fails too, and when none answers the failure is the chosen model's", async () => {
		const stub = agent("chat-stand-in-none");
		p.main.setResponses(many(refuse));
		p.second.setResponses(many(overloaded));
		p.third.setResponses([fauxAssistantMessage("From the last.")]);
		expect(await ask(stub)).toMatchObject({ status: "done" });
		expect(await said(stub)).toEqual(["From the last."]);
		p.third.setResponses(many(fauxAssistantMessage([], { stopReason: "error", errorMessage: "401 invalid api key" })));
		const failed = await ask(agent("chat-stand-in-none-2"));
		expect(failed).toMatchObject({ status: "unanswered", reason: "model_error" });
		expect(failed.detail).toContain("credit balance");
	});

	it("stands in for an agent's chosen model as for Main's", async () => {
		const stub = agent("chat-stand-in-agent");
		const made = await call(stub, "/agents", "POST", { name: "Scout", purpose: "Watch", model: { provider: "faux", modelId: "chat" }, extensions: ["web"] });
		p.main.setResponses(many(refuse));
		p.second.setResponses(many(fauxAssistantMessage("From the spare.")));
		const { body } = await call(stub, `/submit?conversation=${made.body.conversationId}`, "POST", { text: "hi" });
		expect((await call(stub, `/wait?submission=${body.submissionId}`)).body).toMatchObject({ status: "done" });
		expect(p.second.state.callCount).toBe(1);
	});

	it("down for a run of several steps is waited for once, not at each step", async () => {
		const stub = agent("chat-stand-in-steps");
		p.main.setResponses(many(overloaded));
		p.second.setResponses([
			fauxAssistantMessage([fauxToolCall("no_such_tool", {})], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxToolCall("no_such_tool", {})], { stopReason: "toolUse" }),
			fauxAssistantMessage("Done by the spare."),
		]);
		expect(await ask(stub)).toMatchObject({ status: "done" });
		expect(await said(stub)).toContain("Done by the spare.");
		expect(p.main.state.callCount).toBe(modelRetry.maxRetries + 1);
		expect(p.second.state.callCount).toBe(3);
		// Each of the spare's answers still says whom it stood in for, and why.
		const stoodIn = (await answers(stub)).filter((message) => message.provider === "second");
		expect(stoodIn).toHaveLength(3);
		for (const message of stoodIn) expect(message.fallback).toMatchObject({ requested: "faux/chat", why: [{ model: "faux/chat", code: "failed" }] });
	});

	it("refused, with a stand-in that fails once in passing, is answered when that one is asked again", async () => {
		setAgentDepsFactory(() => ({ models: registry(), model: { provider: "faux", modelId: "chat" }, fallbacks: CHAT_STAND_INS.slice(0, 2), jobModel: JOB, jobStandIns: standIns, approvals: false }));
		const stub = agent("chat-stand-in-passing");
		p.main.setResponses(many(refuse));
		p.second.setResponses([overloaded, fauxAssistantMessage("From the spare.")]);
		expect(await ask(stub)).toMatchObject({ status: "done" });
		expect(await said(stub)).toContain("From the spare.");
		expect(p.second.state.callCount).toBe(2);
	});

	it("shortens a long chat on a stand-in when the chosen model's provider refuses", async () => {
		const stub = agent("chat-stand-in-compaction");
		p.main.setResponses([fauxAssistantMessage("First."), fauxAssistantMessage("Second.")]);
		expect(await ask(stub, "one ".repeat(40))).toMatchObject({ status: "done" });
		expect(await ask(stub, "two ".repeat(40))).toMatchObject({ status: "done" });
		p.main.setResponses(many(refuse));
		p.second.setResponses(many(fauxAssistantMessage("## Goal\nA summary.")));
		await inside(stub, async (instance) => {
			await instance.root.configure({ compaction: { enabled: true, modelOverrides: { "faux/chat": { keepRecentTokens: 1 } } } }, BACKGROUND_CONTEXT);
			await instance.harness.waitForTask(await instance.root.compact(undefined, BACKGROUND_CONTEXT), BACKGROUND_CONTEXT);
		});
		const kinds = await inside(stub, async (instance) => ((await instance.root.entries({}, 50)).items as any[]).map((entry) => entry.kind));
		expect(kinds).toContain("pi.compaction");
		expect(p.second.state.callCount).toBe(1);
		expect((await usage(stub)).map((row) => row.model)).toContain("second/spare");
	});

	it("keeps a failure of its own that another model wouldn't mend", async () => {
		const stub = agent("chat-stand-in-own");
		p.main.setResponses(many(fauxAssistantMessage([], { stopReason: "error", errorMessage: "400 invalid_request_error: bad tool schema" })));
		p.second.setResponses(many(fauxAssistantMessage("Not asked for.")));
		expect(await ask(stub)).toMatchObject({ status: "unanswered" });
		expect(p.second.state.callCount).toBe(0);
	});
});

it("a helper and a chat's name fall back too", async () => {
	const stub = agent("stand-in-helper");
	const { body: thread } = await call(stub, "/conversations", "POST", { kind: "thread" });
	p.first.setResponses(many(refuse));
	p.second.setResponses([fauxAssistantMessage("Paris"), fauxAssistantMessage("France's capital")]);
	let answer = "";
	p.main.setResponses([
		fauxAssistantMessage([fauxToolCall("helper", { task: "Capital of France?" })], { stopReason: "toolUse" }),
		(context) => ((answer = JSON.stringify(context.messages.at(-1))), fauxAssistantMessage("Paris.")),
	]);
	const { body } = await call(stub, `/submit?conversation=${thread.id}`, "POST", { text: "Capital of France? Use a helper, and take your time to look it up properly" });
	expect((await call(stub, `/wait?submission=${body.submissionId}`)).body.status).toBe("done");
	expect(answer).toContain("Paris");
	await vi.waitFor(async () => expect((await call(stub, "/conversations")).body.conversations.find((each: any) => each.id === thread.id)).toMatchObject({ title: "France's capital" }), { timeout: 5_000 });
});

it("so do an agent's question to Main's memory, and a session's branch name", async () => {
	const stub = agent("stand-in-reader");
	const { body: made } = await call(stub, "/agents", "POST", { name: "Scout", purpose: "Watch", model: { provider: "faux", modelId: "chat" }, extensions: ["web"] });
	p.first.setResponses(many(refuse));
	p.second.setResponses([fauxAssistantMessage("They like kiwi."), fauxAssistantMessage("fix-login-redirect")]);
	let answer = "";
	p.main.setResponses([
		fauxAssistantMessage([fauxToolCall("ask_main", { question: "Which fruit?" })], { stopReason: "toolUse" }),
		(context) => ((answer = JSON.stringify(context.messages.at(-1))), fauxAssistantMessage("Kiwi.")),
	]);
	const { body } = await call(stub, `/submit?conversation=${made.conversationId}`, "POST", { text: "Which fruit do I like?" });
	expect((await call(stub, `/wait?submission=${body.submissionId}`)).body.status).toBe("done");
	expect(answer).toContain("They like kiwi.");
	expect(await inside(stub, (instance) => instance.sessionBranchWords("the redirect after the login is wrong"))).toBe("fix-login-redirect");
});

describe("one request", () => {
	const jobs = () => new JobModels(registry(), JOB, STAND_INS);
	const ask = (models: JobModels, options = {}, content: any = "Name this") => models.completeSimple(models.getModel("first", "small")!, { messages: [{ role: "user", content, timestamp: 0 }] }, options);

	it("asks the next model as it should be asked: its level and session, with room to think", async () => {
		p.first.setResponses([refuse]);
		let options: any;
		p.second.setResponses([(_context, given) => ((options = given), fauxAssistantMessage("Name"))]);
		expect(await ask(jobs(), { maxTokens: 40 })).toMatchObject({ provider: "second", model: "spare", stopReason: "stop" });
		expect(options).toMatchObject({ reasoning: "low", sessionId: "own", maxTokens: 4_040 });
	});

	it("shows a picture only to a model that sees", async () => {
		p.first.setResponses([refuse]);
		p.third.setResponses([fauxAssistantMessage("A receipt")]);
		expect(await ask(jobs(), {}, [{ type: "image", data: "aGk=", mimeType: "image/png" }])).toMatchObject({ provider: "third" });
		expect(p.second.state.callCount).toBe(0);
	});

	it("keeps to the model once part of its answer was passed on, and to an error that is the request's own", async () => {
		p.first.setResponses([fauxAssistantMessage([fauxText("Half an ans")], { stopReason: "error", errorMessage: NO_CREDIT })]);
		expect(await ask(jobs())).toMatchObject({ provider: "first", stopReason: "error" });
		p.first.setResponses([fauxAssistantMessage([], { stopReason: "error", errorMessage: "400 tools.0: invalid schema" })]);
		expect(await ask(jobs())).toMatchObject({ provider: "first", stopReason: "error" });
		expect(p.second.state.callCount).toBe(0);
	});

	it("goes back to the first once its time is over", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		try {
			const models = jobs();
			p.first.setResponses([refuse, fauxAssistantMessage("Back")]);
			p.second.setResponses(many(fauxAssistantMessage("Spare")));
			expect((await ask(models)).provider).toBe("second");
			expect((await ask(models)).provider).toBe("second");
			vi.setSystemTime(Date.now() + 11 * 60_000);
			expect((await ask(models)).provider).toBe("first");
		} finally {
			vi.useRealTimers();
		}
	});
});

describe("in production", () => {
	const KEYS = { ANTHROPIC_API_KEY: "a", DEEPSEEK_API_KEY: "d", MISTRAL_API_KEY: "m", GEMINI_API_KEY: "g", OPENCODE_API_KEY: "o" };
	const deps = (keys: Record<string, string>) => productionDeps(keys as unknown as Parameters<typeof createAgentDeps>[0]);
	const names = (keys: Record<string, string>) => deps(keys).jobStandIns!.map((each) => `${each.provider}/${each.modelId}`);

	it("stands in with memory's models, in its order, of those whose key is set", () => {
		expect(names(KEYS)).toEqual(["deepseek/deepseek-flash", "mistral/mistral-5-flash", "opencode-go/deepseek-v4.1-flash", "google/gemini-helium"]);
		expect(names({ ANTHROPIC_API_KEY: "a", MISTRAL_API_KEY: "m" })).toEqual(["mistral/mistral-5-flash"]);
		expect(names({ DEEPSEEK_API_KEY: "d" })).toEqual([]);
	});

	it("each takes a run begun on Haiku, with its tool calls, and Haiku takes theirs", async () => {
		const { models, jobModel, jobStandIns } = deps(KEYS);
		const all = [jobModel!, ...jobStandIns!];
		const bodies = new Map<string, string>();
		vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
			const request = new Request(input, init);
			bodies.set(request.url, await request.text());
			return new Response('{"error":{"message":"stub"}}', { status: 400 });
		});
		for (const from of all) {
			const by = models.getModel(from.provider, from.modelId)!;
			for (const to of all) {
				if (to === from) continue;
				bodies.clear();
				const reply = await models
					.streamSimple(
						models.getModel(to.provider, to.modelId)!,
						{
							messages: [
								{ role: "user", content: "Check", timestamp: 1 },
								{ ...fauxAssistantMessage([{ type: "thinking", thinking: "PRIVATE", thinkingSignature: "c2ln" }, fauxToolCall("web_fetch", { url: "https://a.example/" }, { id: "toolu_01ABCdefGHIjklMNOpqrSTU" })], { stopReason: "toolUse" }), api: by.api, provider: by.provider, model: by.id },
								{ role: "toolResult", toolCallId: "toolu_01ABCdefGHIjklMNOpqrSTU", toolName: "web_fetch", content: [{ type: "text", text: "All green" }], isError: false, timestamp: 2 },
							],
						},
						{ reasoning: "low", sessionId: "s", maxRetries: 0 } as never,
					)
					.result();
				const label = `${from.modelId} → ${to.provider}/${to.modelId}: ${reply.errorMessage}`;
				expect(bodies.size, label).toBe(1);
				const [body] = bodies.values();
				expect(body, label).toContain("web_fetch");
				expect(body, label).toContain("All green");
				expect(body, label).not.toContain("PRIVATE");
			}
		}
	});
});

it("says why a run failed in a plain sentence, never in the provider's words", () => {
	expect(failureReason("model_error", NO_CREDIT)).toBe("The provider account is out of credit");
	expect(failureReason("model_error", '418 {"request_id":"req_1","key":"sk-secret"}')).toBe("the run failed");
	expect(failureReason("orphaned", { some: "json" })).toBe("the run failed");
});
