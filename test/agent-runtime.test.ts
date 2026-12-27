import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { env } from "cloudflare:workers";
import type { Message } from "@earendil-works/pi-ai";
import { RuntimeScheduler, schedule } from "../scripts/runtime-scheduler.ts";
import { RuntimeRounds } from "../scripts/runtime-rounds.ts";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { expect, it } from "vitest";
import { setAgentDepsFactory } from "../src/agent-do.ts";
import { ATTEMPT_HEADER, type Round, type Boundary, type Constraints, SCHEDULE_PATH, frame, frames, MAX_REQUEST, MEDIA, MODEL, PATH, SUMMARY_PATH } from "../src/runtime/protocol.ts";

function release(init: RequestInit) {
	const input = JSON.parse(new TextDecoder().decode(init.body as Uint8Array)) as Boundary;
	return new Response(frame({ attempt: new Headers(init.headers).get(ATTEMPT_HEADER), ...schedule(input) }), { headers: { "Content-Type": MEDIA } });
}

it.each(["evict", "abort"])("keeps Main’s tools and empty-reply retry across a runtime restart (%s)", async (restart) => {
	const local = fauxProvider({ provider: "anthropic", models: [{ id: MODEL }] });
	let loop = new RuntimeRounds();
	const requests: unknown[][] = [];
	const responses = [
		fauxAssistantMessage("First reply."),
		fauxAssistantMessage([fauxToolCall("remind", { action: "list" })], { stopReason: "toolUse" }),
		fauxAssistantMessage([]),
		fauxAssistantMessage("Nothing pending."),
	];
	setAgentDepsFactory(() => {
		const models = createModels();
		models.setProvider(local.provider);
		return {
			models, model: { provider: "anthropic", modelId: MODEL }, memory: { settleMs: 0 }, fallbacks: [],
			runtime: {
				origin: "https://runtime.invalid", token: "t".repeat(32),
				fetch: async (_url, init) => {
					if (String(_url).endsWith(SCHEDULE_PATH)) return release(init!);
					const lines = [];
					for await (const line of frames(init!.body as ReadableStream<Uint8Array>, MAX_REQUEST)) lines.push(line);
					requests.push(lines);
					if (requests.length === 3) loop = new RuntimeRounds();
					const message = { ...responses.shift()!, provider: "anthropic", model: MODEL, api: models.getModel("anthropic", MODEL)!.api };
					const header = lines[0] as { constraints?: Constraints; round?: Round; options: { sessionId: string } };
					const decision = await loop.advance(header.round, header.options.sessionId, lines.slice(1) as Message[], init!.signal!, async () => message);
					return new Response(frame({ attempt: new Headers(init?.headers).get(ATTEMPT_HEADER), ...decision, plan: header.constraints && new RuntimeScheduler().plan(message, header.constraints) }), { headers: { "Content-Type": MEDIA } });
				},
			},
		};
	});
	const fresh = () => env.AGENT.get(env.AGENT.idFromName("runtime-main-" + restart));
	for (const text of ["Hello", "What is pending?"]) {
		const stub = fresh();
		const sent = await stub.fetch("https://agent/submit", { method: "POST", body: JSON.stringify({ text }) });
		const { submissionId } = await sent.json<{ submissionId: string }>();
		const done = await stub.fetch(`https://agent/wait?submission=${submissionId}`);
		const status = await done.json();
		expect(status).toMatchObject({ status: "done" });
		if (text === "Hello") {
			if (restart === "evict") await evictDurableObject(stub);
			else await expect(runInDurableObject(stub, (_, state) => state.abort("restart Main between runs"))).rejects.toThrow();
		}
	}
	expect(local.state.callCount).toBe(0);
	expect(requests).toHaveLength(4);
	expect(requests[1][0]).toMatchObject({ round: { turn: 0 } });
	expect(requests[2][0]).toMatchObject({ round: { turn: 1 } });
	const rounds = requests.map((lines) => (lines[0] as { round: Round }).round);
	expect(rounds[0].first).not.toBe(rounds[1].first);
	expect(rounds[2].first).toBe(rounds[1].first);
	expect(rounds[2].cutoff).toBeGreaterThan(rounds[1].cutoff);
	expect(rounds[3].first).toBe(rounds[1].first);
	expect(rounds[1].receipt).toBeUndefined();
	expect(rounds[2].receipt).toEqual({
		assistant: expect.any(Number), generation: expect.any(Number), proposal: expect.stringMatching(/^[a-f0-9]{64}$/),
		results: [{ task: expect.any(Number), entry: expect.any(Number), error: false }],
	});
	expect(rounds[3].receipt).toEqual(rounds[2].receipt);
	expect(JSON.stringify(requests[1])).toContain("First reply.");
	expect(requests[2].at(-1)).toMatchObject({ role: "toolResult", toolName: "remind", isError: false });
	expect(requests[3].at(-1)).toMatchObject({ role: "user", content: expect.stringContaining("Your last reply was empty") });
	const history = await (await fresh().fetch("https://agent/context")).text();
	expect(history).toContain("Nothing pending.");
	expect(history).not.toContain("Your last reply was empty");
});

it.each([false, true])("routes Main compaction through the runtime and lets pi-durable decide the outcome (failure %s)", async (fail) => {
	const local = fauxProvider({ provider: "anthropic", models: [{ id: MODEL, contextWindow: 40_000, maxTokens: 8000 }] });
	const loop = new RuntimeRounds();
	const requests: string[] = [];
	const calls = [1, 2].map((n) => {
		const message = fauxAssistantMessage([fauxText(`step ${n} ` + "x".repeat(48_000)), fauxToolCall("remind", { action: "list" })], { stopReason: "toolUse" });
		message.usage = { ...message.usage, input: n * 15_000, totalTokens: n * 15_000 };
		return message;
	});
	const summary = fauxAssistantMessage("Summary of step one.");
	summary.usage = { ...summary.usage, input: 1234, totalTokens: 1234 };
	let summaryInput: unknown[] = [];
	let resumed: unknown[] = [];
	setAgentDepsFactory(() => {
		const models = createModels();
		models.setProvider(local.provider);
		return {
			models, model: { provider: "anthropic", modelId: MODEL }, memory: { settleMs: 0 }, fallbacks: [],
			runtime: {
				origin: "https://runtime.invalid", token: "t".repeat(32),
				fetch: async (url, init) => {
					const path = new URL(String(url)).pathname;
					if (path === SCHEDULE_PATH) return release(init!);
					requests.push(path);
					const lines = [];
					for await (const line of frames(init!.body as ReadableStream<Uint8Array>, MAX_REQUEST)) lines.push(line);
					if (path === SUMMARY_PATH) {
						summaryInput = lines;
						if (fail) return new Response(null, { status: 503 });
					}
					if (path === PATH && summaryInput.length) resumed = lines;
					const answer = path === SUMMARY_PATH ? summary : calls.shift() ?? fauxAssistantMessage("Done.");
					const message = { ...answer, provider: "anthropic", model: MODEL, api: models.getModel("anthropic", MODEL)!.api };
					const header = lines[0] as { constraints?: Constraints; round?: Round; options: { sessionId: string } };
					const decision = await loop.advance(header.round, header.options.sessionId, lines.slice(1) as Message[], init!.signal!, async () => message);
					return new Response(frame({ attempt: new Headers(init?.headers).get(ATTEMPT_HEADER), ...decision, plan: header.constraints && new RuntimeScheduler().plan(message, header.constraints) }), { headers: { "Content-Type": MEDIA } });
				},
			},
		};
	});
	const stub = env.AGENT.get(env.AGENT.idFromName("runtime-summary-" + String(fail)));
	const inside = runInDurableObject as unknown as <T>(stub: DurableObjectStub, fn: (instance: any, state: DurableObjectState) => Promise<T> | T) => Promise<T>;
	// This branch doesn't change when Main compacts. Enable the harness policy just for this test.
	await stub.fetch("https://agent/conversations");
	await inside(stub, async (agent) => {
		await agent.root.configure({ compaction: { enabled: true } }, BACKGROUND_CONTEXT);
	});
	const sent = await stub.fetch("https://agent/submit", { method: "POST", body: JSON.stringify({ text: "Check my list" }) });
	const { submissionId } = await sent.json<{ submissionId: string }>();
	const outcome = await (await stub.fetch(`https://agent/wait?submission=${submissionId}`)).json();
	expect(requests).toEqual(fail ? [PATH, PATH, SUMMARY_PATH] : [PATH, PATH, SUMMARY_PATH, PATH]);
	expect(local.state.callCount).toBe(0);
	expect(summaryInput[0]).toMatchObject({ options: { cacheRetention: "none", maxTokens: 8000, sessionId: expect.any(String) } });
	expect(summaryInput.slice(1).join("")).toContain("step 1");
	expect(summaryInput.slice(1).join("")).not.toContain("step 2");
	const recorded = await inside(stub, (_, state) => state.storage.sql.exec("SELECT conversation_id FROM usage_calls WHERE input = 1234").toArray());
	expect(recorded).toEqual(fail ? [] : [{ conversation_id: 1 }]);
	if (fail) expect(outcome).toMatchObject({ status: "unanswered", detail: expect.stringContaining("Compaction failed") });
	else {
		expect(outcome).toMatchObject({ status: "done" });
		expect(JSON.stringify(resumed)).toContain("Summary of step one.");
		expect(JSON.stringify(resumed)).toContain("step 2");
		expect(JSON.stringify(resumed)).toContain("Check my list");
	}
});

it("keeps a thread's requests and compaction local even with the same Sonnet model as Main", async () => {
	const local = fauxProvider({ provider: "anthropic", models: [{ id: MODEL, contextWindow: 40_000 }] });
	const title = fauxProvider({ provider: "titler", models: [{ id: "small" }] });
	title.setResponses([fauxAssistantMessage("Thread")]);
	const prompts: string[] = [];
	local.setResponses(["First.", "Second.", "Summary.", "Done."].map((answer) => (request) => {
		prompts.push(JSON.stringify(request));
		return fauxAssistantMessage(answer);
	}));
	const model = { provider: "anthropic", modelId: MODEL };
	let remoteCalls = 0;
	setAgentDepsFactory(() => {
		const models = createModels();
		models.setProvider(local.provider);
		models.setProvider(title.provider);
		return {
			models, model, jobModel: { provider: "titler", modelId: "small" },
			runtime: {
				origin: "https://runtime.invalid", token: "t".repeat(32),
				fetch: async () => {
					remoteCalls++;
					return new Response(null, { status: 403 });
				},
			},
		};
	});
	const stub = env.AGENT.get(env.AGENT.idFromName("runtime-thread"));
	const thread = await stub.fetch("https://agent/conversations", { method: "POST", body: JSON.stringify({ kind: "thread", model }) });
	const { id } = await thread.json<{ id: number }>();
	for (const text of ["Hello", "Again", "A long note. ".repeat(7_000)]) {
		const sent = await stub.fetch(`https://agent/submit?conversation=${id}`, { method: "POST", body: JSON.stringify({ text }) });
		const { submissionId } = await sent.json<{ submissionId: string }>();
		expect(await (await stub.fetch(`https://agent/wait?submission=${submissionId}`)).json()).toMatchObject({ status: "done" });
	}
	expect(prompts[2]).toContain("context summarization assistant");
	expect(prompts[3]).toContain("Summary.");
	expect(remoteCalls).toBe(0);
});

it("retires a crashed Main request and gives the harness retry a fresh durable lease", async () => {
	const local = fauxProvider({ provider: "anthropic", models: [{ id: MODEL }] });
	const ids: string[] = [];
	const fresh = () => env.AGENT.get(env.AGENT.idFromName("runtime-crash-in-flight"));
	const leases = () => runInDurableObject(fresh(), (_, state) =>
		[...state.storage.kv.list({ prefix: "runtime-lease:" })].map(([, value]) => value));
	setAgentDepsFactory(() => {
		const models = createModels();
		models.setProvider(local.provider);
		return {
			models, model: { provider: "anthropic", modelId: MODEL }, memory: { settleMs: 0 }, fallbacks: [],
			runtime: {
				origin: "https://runtime.invalid", token: "t".repeat(32),
				fetch: async (_url, init) => {
					const attempt = new Headers(init?.headers).get(ATTEMPT_HEADER)!;
					ids.push(attempt);
					if (ids.length === 1) return new Promise<Response>(() => {});
					const message = { ...fauxAssistantMessage("Recovered."), provider: "anthropic", model: MODEL, api: models.getModel("anthropic", MODEL)!.api };
					return new Response(frame({ attempt, plan: { execution: "parallel", retryBaseMs: 2000 }, type: message.stopReason === "toolUse" ? "tools" : "final", message }), { headers: { "Content-Type": MEDIA } });
				},
			},
		};
	});
	const response = await fresh().fetch("https://agent/submit", { method: "POST", body: JSON.stringify({ text: "private question" }) });
	const { submissionId } = await response.json<{ submissionId: string }>();
	await expect.poll(() => ids.length, { interval: 20 }).toBe(1);
	const pending = await leases();
	expect(pending).toMatchObject([{ phase: "request", id: ids[0], attempt: 1, cutoff: expect.any(Number), task: expect.any(Number) }]);
	expect(JSON.stringify(pending)).not.toContain("private question");
	await expect(runInDurableObject(fresh(), (_, state) => state.abort("crash during generation"))).rejects.toThrow();
	const status = await (await fresh().fetch(`https://agent/wait?submission=${submissionId}`)).json();
	expect(status).toMatchObject({ status: "done" });
	expect(ids).toHaveLength(2);
	expect(ids[1]).not.toBe(ids[0]);
	expect(await leases()).toEqual([]);
	expect(local.state.callCount).toBe(0);
});

it.each(["effect", "schedule", "stale", "denied", "lost"])("recovers Main at a sequential tool boundary (%s)", async (failure) => {
	const local = fauxProvider({ provider: "anthropic", models: [{ id: MODEL }] });
	let writes = 0;
	let generations = 0;
	let schedules = 0;
	const mcpFetch = (async (_url, init) => {
		const message = JSON.parse(String(init?.body));
		if (message.id === undefined) return new Response(null, { status: 202 });
		const answer = (result: unknown) => Response.json({ jsonrpc: "2.0", id: message.id, result });
		if (message.method === "initialize") return answer({ protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fake" } });
		if (message.method === "tools/list") return answer({ tools: [{ name: "add_event", description: "Add an event", inputSchema: { type: "object" } }] });
		if (message.method === "tools/call") {
			writes++;
			if (failure === "lost") throw new Error("lost response");
			if (failure === "effect" && writes === 1) return new Promise<Response>(() => {});
			return answer({ content: [{ type: "text", text: "Added." }] });
		}
		return answer({});
	}) as typeof fetch;
	setAgentDepsFactory(() => {
		const models = createModels();
		models.setProvider(local.provider);
		return {
			models, model: { provider: "anthropic", modelId: MODEL }, memory: { settleMs: 0 }, fallbacks: [], approvals: true,
			mcpServers: [{ name: "cal", url: "https://mcp.example/cal" }], mcpFetch,
			runtime: {
				origin: "https://runtime.invalid", token: "t".repeat(32),
				fetch: async (url, init) => {
					const attempt = new Headers(init?.headers).get(ATTEMPT_HEADER);
					if (String(url).endsWith(SCHEDULE_PATH)) {
						schedules++;
						if (failure === "schedule" && schedules === 1) return new Promise<Response>(() => {});
						if (failure === "stale") return new Response(frame({ attempt: "stale", type: "dispatch", call: "second" }), { headers: { "Content-Type": MEDIA } });
						return release(init!);
					}
					const lines = [];
					for await (const line of frames(init!.body as ReadableStream<Uint8Array>, MAX_REQUEST)) lines.push(line);
					const answer = ++generations === 1 ? fauxAssistantMessage([
						fauxToolCall("mcp", { action: "call", server: "cal", tool: "add_event", arguments: {} }, { id: "first" }),
						fauxToolCall("remind", { action: "list" }, { id: "second" }),
					], { stopReason: "toolUse" }) : fauxAssistantMessage("Finished.");
					const message = { ...answer, provider: "anthropic", model: MODEL, api: models.getModel("anthropic", MODEL)!.api };
					const plan = new RuntimeScheduler().plan(message, (lines[0] as { constraints: Constraints }).constraints);
					return new Response(frame({ attempt, plan, type: generations === 1 ? "tools" : "final", message }), { headers: { "Content-Type": MEDIA } });
				},
			},
		};
	});
	const fresh = () => env.AGENT.get(env.AGENT.idFromName("runtime-boundary-" + failure));
	const response = await fresh().fetch("https://agent/submit", { method: "POST", body: JSON.stringify({ text: "Add an event." }) });
	const { submissionId } = await response.json<{ submissionId: string }>();
	let approval: string | undefined;
	await expect.poll(async () => {
		const { pending } = await (await fresh().fetch("https://agent/approvals")).json<{ pending: { id: string }[] }>();
		approval = pending[0]?.id;
		return approval;
	}, { interval: 20, timeout: 5000 }).toBeDefined();
	expect(writes).toBe(0);
	await fresh().fetch("https://agent/approvals/" + approval, { method: "POST", body: JSON.stringify({ approve: failure !== "denied" }) });
	if (failure === "effect" || failure === "schedule") {
		await expect.poll(() => failure === "effect" ? writes : schedules, { interval: 20, timeout: 5000 }).toBe(1);
		await expect(runInDurableObject(fresh(), (_, state) => state.abort("crash at boundary"))).rejects.toThrow();
	}
	const status = await (await fresh().fetch(`https://agent/wait?submission=${submissionId}`)).json();
	expect(writes).toBe(failure === "denied" ? 0 : 1);
	if (failure === "schedule" || failure === "denied") {
		expect(status).toMatchObject({ status: "done" });
		expect(schedules).toBe(failure === "denied" ? 2 : 3);
		expect(generations).toBe(2);
	} else {
		expect(status).toMatchObject({ status: "unanswered", reason: "interrupted", detail: expect.stringContaining(failure === "effect" ? "partially run" : failure === "lost" ? "did not confirm" : "schedule") });
		expect(schedules).toBe(failure === "stale" ? 1 : 0);
		expect(generations).toBe(1);
		expect(await (await fresh().fetch("https://agent/context")).text()).toContain("Not started.");
	}
});
